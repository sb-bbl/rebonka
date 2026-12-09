import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CoinGeckoClient, CoinGeckoPool, CoinGeckoTokenInfo } from '../clients/coingecko.js';
import { KaminoClient, KaminoMarketSummary, KaminoReserveMetric } from '../clients/kamino.js';
import { JupiterClient, isJupiterQuote } from '../clients/jupiter.js';
import { OnchainMintInspection, SolanaRpcClient } from '../clients/solana-rpc.js';
import { ThresholdsConfig } from '../config/thresholds.js';
import { ReceiptRecorder } from '../receipts/recorder.js';
import {
  buildFeasibilityCard,
  evaluateAccessGate,
  evaluateEntryGate,
  evaluateExitGate,
  loadIssuerRoutes,
} from './gates.js';
import {
  breakEvenBorrowApyPct,
  exitCoveragePct,
  loopCapacityUsd,
  maxLeverageFromLtv,
  netLoopApyPct,
  round2,
} from './math.js';
import {
  AccessMetrics,
  BorrowReserveSnapshot,
  EntryMetrics,
  ExitMetrics,
  ExitQuoteSnapshot,
  FeasibilityCard,
  GateStatus,
} from './types.js';

const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const USDT_MINT = 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB';

export interface ScanOptions {
  minCollateralUsd: number;
  requestedSizeUsd: number;
  symbolFilter?: string;
  mintFilter?: string;
  marketFilter?: string;
  deep: boolean;
  includeJupiter: boolean;
  includeOhlcv: boolean;
  persistOutDir?: string;
}

export interface LeaderboardRow {
  rank: number;
  cardId: string;
  symbol: string;
  mint: string;
  kaminoMarketName: string;
  kaminoMarket: string;
  kaminoCollateralUsd: number;
  mainPoolReserveUsd: number;
  summedPoolsReserveUsd: number;
  exitCoveragePct: number | null;
  collateralToMainPoolMultiple: number | null;
  access: GateStatus;
  entry: GateStatus;
  exit: GateStatus;
  isStale: boolean;
  overallStatus: GateStatus;
  routing: string;
  primaryBorrowSymbol: string | null;
  primaryBorrowAvailableUsd: number | null;
  cardHash: string;
}

export interface LeaderboardReport {
  schemaVersion: 'rebonka-leaderboard-v1';
  generatedAt: string;
  attribution: 'Powered by CoinGecko API';
  marketsScanned: number;
  collateralReservesEvaluated: number;
  uniqueMintsEvaluated: number;
  requestedSizeUsd: number;
  minCollateralUsd: number;
  counts: {
    blocked: number;
    watch: number;
    humanReview: number;
    staleQuotes: number;
    authorityDiscrepancies: number;
    authoritiesNotReported: number;
  };
  marketRegime: {
    btcUsd: number | null;
    btc24hChangePct: number | null;
    solUsd: number | null;
    sol24hChangePct: number | null;
    globalMarketCapChange24hPct: number | null;
  };
  receiptsCount: number;
  leaderboard: LeaderboardRow[];
  cards: FeasibilityCard[];
}

interface MintMarketData {
  mint: string;
  rpc: OnchainMintInspection;
  info: CoinGeckoTokenInfo['data']['attributes'] | null;
  pools: CoinGeckoPool[];
  lastTradeTimestamp: string | null;
  lastTradeAgeHours: number | null;
  worstWickPct: number | null;
  daysBelowMinus1Pct: number;
  ohlcvDays: number;
  jupiterQuotes: ExitQuoteSnapshot[];
  receiptIds: {
    access: string[];
    entry: string[];
    exit: string[];
  };
}

function cgAuthEnabled(v: string | null | undefined): boolean | null {
  if (v === null || v === undefined) return null;
  const s = v.trim().toLowerCase();
  if (s === 'yes' || s === 'true') return true;
  if (s === 'no' || s === 'false' || s === '') return false;
  return true;
}

function num(v: string | number | null | undefined): number {
  if (v === null || v === undefined) return 0;
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function getPoolPriceForMint(pool: CoinGeckoPool, mint: string): number {
  const baseId = pool.relationships?.base_token?.data?.id ?? '';
  const quoteId = pool.relationships?.quote_token?.data?.id ?? '';
  if (baseId.endsWith(mint)) return num(pool.attributes.base_token_price_usd);
  if (quoteId.endsWith(mint)) return num(pool.attributes.quote_token_price_usd);
  return num(pool.attributes.base_token_price_usd);
}

function getPoolTokenSide(pool: CoinGeckoPool, mint: string): 'base' | 'quote' {
  const quoteId = pool.relationships?.quote_token?.data?.id ?? '';
  return quoteId.endsWith(mint) ? 'quote' : 'base';
}

async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIdx = 0;

  async function worker() {
    while (true) {
      const idx = nextIdx++;
      if (idx >= items.length) return;
      results[idx] = await fn(items[idx], idx);
    }
  }

  const workers = Array.from({ length: Math.min(limit, items.length) }, () => worker());
  await Promise.all(workers);
  return results;
}

function chunk<T>(arr: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) {
    out.push(arr.slice(i, i + size));
  }
  return out;
}

export async function runKaminoScan(deps: {
  cg: CoinGeckoClient;
  kamino: KaminoClient;
  jupiter: JupiterClient;
  rpc: SolanaRpcClient;
  recorder: ReceiptRecorder;
  thresholds: ThresholdsConfig;
  options: ScanOptions;
}): Promise<LeaderboardReport> {
  const { cg, kamino, jupiter, rpc, recorder, thresholds, options } = deps;
  const issuerRoutes = loadIssuerRoutes();

  // 1. Fetch global regime + all Kamino markets
  const [globalEnv, regimeEnv, marketsEnv] = await Promise.all([
    cg.getGlobal(),
    cg.getSimplePrices(['bitcoin', 'solana']),
    kamino.getMarkets(),
  ]);

  let markets: KaminoMarketSummary[] = marketsEnv.data;
  if (options.marketFilter) {
    const q = options.marketFilter.toLowerCase();
    markets = markets.filter(
      (m) =>
        m.lendingMarket.toLowerCase() === q ||
        m.name.toLowerCase().includes(q),
    );
  }

  // 2. Fetch reserve metrics for all target Kamino markets
  const marketReservesList = await mapWithConcurrency(markets, 8, async (market) => {
    try {
      const env = await kamino.getMarketReserves(market.lendingMarket);
      return { market, reserves: env.data, receiptId: env.receipt.id };
    } catch {
      return { market, reserves: [] as KaminoReserveMetric[], receiptId: null as string | null };
    }
  });

  // 3. Collect all qualifying collateral reserves
  interface Candidate {
    market: KaminoMarketSummary;
    reserve: KaminoReserveMetric;
    allMarketReserves: KaminoReserveMetric[];
    kaminoReceiptId: string | null;
  }

  const candidates: Candidate[] = [];
  for (const item of marketReservesList) {
    for (const r of item.reserves) {
      const ltv = num(r.maxLtv);
      const supplyUsd = num(r.totalSupplyUsd);
      if (ltv <= 0 || supplyUsd < options.minCollateralUsd) continue;
      if (
        options.symbolFilter &&
        r.liquidityToken.toLowerCase() !== options.symbolFilter.toLowerCase()
      ) {
        continue;
      }
      if (options.mintFilter && r.liquidityTokenMint !== options.mintFilter) {
        continue;
      }
      candidates.push({
        market: item.market,
        reserve: r,
        allMarketReserves: item.reserves,
        kaminoReceiptId: item.receiptId,
      });
    }
  }

  const uniqueMints = Array.from(new Set(candidates.map((c) => c.reserve.liquidityTokenMint)));

  // 4. Batch Solana RPC mint inspection (chunks of 50)
  const rpcMap = new Map<string, { data: OnchainMintInspection; receiptId: string }>();
  for (const mintChunk of chunk(uniqueMints, 50)) {
    const env = await rpc.inspectMints(mintChunk);
    for (const insp of env.data) {
      rpcMap.set(insp.mint, { data: insp, receiptId: env.receipt.id });
    }
  }

  // 5. Batch CoinGecko onchain token prices (chunks of 30)
  const onchainPriceMap = new Map<string, { priceUsd: number | null; receiptId: string }>();
  for (const mintChunk of chunk(uniqueMints, 30)) {
    try {
      const env = await cg.getOnchainTokenPrices(mintChunk);
      for (const mint of mintChunk) {
        const raw = env.data.data.attributes.token_prices[mint];
        onchainPriceMap.set(mint, {
          priceUsd: raw !== null && raw !== undefined ? num(raw) : null,
          receiptId: env.receipt.id,
        });
      }
    } catch {
      for (const mint of mintChunk) {
        onchainPriceMap.set(mint, { priceUsd: null, receiptId: '' });
      }
    }
  }

  // 6. Per-mint CoinGecko /info, /pools, /trades (+ optional /ohlcv)
  const mintDataMap = new Map<string, MintMarketData>();
  const coinIdsToFetch = new Set<string>();

  await mapWithConcurrency(uniqueMints, 4, async (mint) => {
    const rpcEntry = rpcMap.get(mint)!;
    const accessReceipts = [rpcEntry.receiptId];
    const entryReceipts: string[] = [];
    const exitReceipts: string[] = [];

    const onchainP = onchainPriceMap.get(mint);
    if (onchainP?.receiptId) entryReceipts.push(onchainP.receiptId);

    let info: CoinGeckoTokenInfo['data']['attributes'] | null = null;
    try {
      const infoEnv = await cg.getTokenInfo(mint);
      info = infoEnv.data.data.attributes;
      accessReceipts.push(infoEnv.receipt.id);
      if (info.coingecko_coin_id) coinIdsToFetch.add(info.coingecko_coin_id);
    } catch {
      // Token may not have CoinGecko onchain info (e.g., some PT tokens)
    }

    let pools: CoinGeckoPool[] = [];
    try {
      const poolsEnv = await cg.getTokenPools(mint);
      pools = [...poolsEnv.data.data].sort(
        (a, b) => num(b.attributes.reserve_in_usd) - num(a.attributes.reserve_in_usd),
      );
      entryReceipts.push(poolsEnv.receipt.id);
      exitReceipts.push(poolsEnv.receipt.id);
    } catch {
      // No pools indexed on CoinGecko
    }

    const mainPool = pools[0];
    let lastTradeTimestamp: string | null = null;
    let lastTradeAgeHours: number | null = null;
    let worstWickPct: number | null = null;
    let daysBelowMinus1Pct = 0;
    let ohlcvDays = 0;

    if (mainPool) {
      try {
        const tradesEnv = await cg.getPoolTrades(mainPool.attributes.address);
        entryReceipts.push(tradesEnv.receipt.id);
        const latest = tradesEnv.data.data[0];
        if (latest) {
          lastTradeTimestamp = latest.attributes.block_timestamp;
          lastTradeAgeHours = round2((Date.now() - Date.parse(lastTradeTimestamp)) / 3_600_000);
        }
      } catch {
        // Ignore trade fetch failure
      }

      if (options.includeOhlcv || options.deep) {
        try {
          const side = getPoolTokenSide(mainPool, mint);
          const ohlcvEnv = await cg.getPoolOhlcv(mainPool.attributes.address, 'day', {
            limit: 90,
            token: side,
          });
          exitReceipts.push(ohlcvEnv.receipt.id);
          const candles = ohlcvEnv.data.data.attributes.ohlcv_list;
          ohlcvDays = candles.length;
          for (const [, open, , low, close] of candles) {
            const ref = (open + close) / 2;
            if (ref > 0) {
              const wickPct = round2(((low - ref) / ref) * 100);
              if (worstWickPct === null || wickPct < worstWickPct) worstWickPct = wickPct;
              if (wickPct < -1) daysBelowMinus1Pct += 1;
            }
          }
        } catch {
          // Ignore OHLCV failure
        }
      }
    }

    mintDataMap.set(mint, {
      mint,
      rpc: rpcEntry.data,
      info,
      pools,
      lastTradeTimestamp,
      lastTradeAgeHours,
      worstWickPct,
      daysBelowMinus1Pct,
      ohlcvDays,
      jupiterQuotes: [],
      receiptIds: {
        access: accessReceipts,
        entry: entryReceipts,
        exit: exitReceipts,
      },
    });
  });

  // 7. Batch CoinGecko /simple/price for all discovered coin IDs (NAV reference)
  const navPriceMap = new Map<string, { priceUsd: number | null; receiptId: string }>();
  const coinIdsArr = Array.from(coinIdsToFetch);
  for (const idChunk of chunk(coinIdsArr, 50)) {
    try {
      const env = await cg.getSimplePrices(idChunk);
      for (const id of idChunk) {
        navPriceMap.set(id, {
          priceUsd: env.data[id]?.usd ?? null,
          receiptId: env.receipt.id,
        });
      }
    } catch {
      // Ignore batch error
    }
  }

  // 8. Optional Jupiter exit quotes ($10K / $100K / $1M in deep mode, or requestedSizeUsd)
  if (options.includeJupiter || options.deep) {
    const sizes = options.deep
      ? thresholds.exit.standardQuoteSizesUsd
      : [options.requestedSizeUsd];

    await mapWithConcurrency(uniqueMints, 3, async (mint) => {
      const md = mintDataMap.get(mint);
      if (!md) return;
      const outMint = mint === USDC_MINT ? USDT_MINT : USDC_MINT;
      const decimals = md.rpc.decimals ?? md.info?.decimals ?? 6;
      const cgId = md.info?.coingecko_coin_id;
      const navP = cgId ? navPriceMap.get(cgId)?.priceUsd ?? null : null;
      const onchainP = onchainPriceMap.get(mint)?.priceUsd ?? null;
      const refPrice = navP ?? onchainP;
      if (!refPrice || refPrice <= 0) return;

      for (const sizeUsd of sizes) {
        const tokenUnits = sizeUsd / refPrice;
        const raw = BigInt(Math.max(1, Math.round(tokenUnits * 10 ** decimals))).toString();
        try {
          const qEnv = await jupiter.getQuote({
            inputMint: mint,
            outputMint: outMint,
            amountRaw: raw,
            slippageBps: 500,
          });
          md.receiptIds.exit.push(qEnv.receipt.id);
          if (isJupiterQuote(qEnv.data)) {
            const outUsdc = Number(qEnv.data.outAmount) / 1e6;
            const effPrice = outUsdc / tokenUnits;
            md.jupiterQuotes.push({
              sizeUsd,
              tradable: true,
              outUsdc: round2(outUsdc),
              effectivePriceUsd: Number(effPrice.toFixed(4)),
              vsRefNavPct: round2(((effPrice - refPrice) / refPrice) * 100),
              priceImpactPct: Number((num(qEnv.data.priceImpactPct) * 100).toFixed(3)),
              venues: qEnv.data.routePlan.map((r) => r.swapInfo.label ?? r.swapInfo.ammKey),
            });
          } else {
            md.jupiterQuotes.push({
              sizeUsd,
              tradable: false,
              error: qEnv.data.errorCode ?? qEnv.data.error,
            });
          }
        } catch (err) {
          md.jupiterQuotes.push({
            sizeUsd,
            tradable: false,
            requestFailed: true,
            error: err instanceof Error ? err.message : 'Quote error',
          });
        }
      }
    });
  }

  // 8b. Pre-fetch latest hourly Kamino reserve history for all unique borrow reserves
  // so we use Kamino's true actualAvailableLiquidityUsd (post utilization/borrow caps)
  // and net borrow APY (borrowInterestAPY - borrowRewardsApy) rather than naive supply - borrow.
  const now = new Date();
  const sixHoursAgo = new Date(now.getTime() - 6 * 3600 * 1000);
  const threeDaysAgo = new Date(now.getTime() - 3 * 24 * 3600 * 1000);

  interface BorrowLiveSnapshot {
    actualAvailableLiquidityUsd: number | null;
    netBorrowApyPct: number | null;
    isUIDeprecated: boolean;
    receiptId: string;
  }

  const borrowReservePairs = new Map<string, { market: string; reserve: string }>();
  for (const c of candidates) {
    for (const r of c.allMarketReserves) {
      if (
        r.reserve !== c.reserve.reserve &&
        num(r.totalSupplyUsd) > 1000 &&
        (num(r.maxLtv) === 0 || num(r.totalBorrowUsd) > 1000)
      ) {
        const key = `${c.market.lendingMarket}::${r.reserve}`;
        if (!borrowReservePairs.has(key)) {
          borrowReservePairs.set(key, { market: c.market.lendingMarket, reserve: r.reserve });
        }
      }
    }
  }

  const borrowLiveMap = new Map<string, BorrowLiveSnapshot>();
  await mapWithConcurrency(Array.from(borrowReservePairs.entries()), 8, async ([key, pair]) => {
    try {
      let histEnv = await kamino.getReserveHistory(pair.market, pair.reserve, {
        start: sixHoursAgo.toISOString(),
        end: now.toISOString(),
        frequency: 'hour',
      });
      if (!histEnv.data.history.length) {
        histEnv = await kamino.getReserveHistory(pair.market, pair.reserve, {
          start: threeDaysAgo.toISOString(),
          end: now.toISOString(),
          frequency: 'day',
        });
      }
      const latest = histEnv.data.history[histEnv.data.history.length - 1]?.metrics;
      if (latest) {
        const hasActual =
          latest.actualAvailableLiquidityUsd !== undefined &&
          latest.actualAvailableLiquidityUsd !== null &&
          Number.isFinite(Number(latest.actualAvailableLiquidityUsd));
        const grossBorrow = num(latest.borrowInterestAPY);
        const rewardsBorrow = num(latest.borrowRewardsApy);
        const netBorrowApyPct =
          Number.isFinite(latest.borrowInterestAPY)
            ? round2(Math.max(0, (grossBorrow - rewardsBorrow) * 100))
            : null;
        borrowLiveMap.set(key, {
          actualAvailableLiquidityUsd: hasActual
            ? Math.max(0, Number(latest.actualAvailableLiquidityUsd))
            : null,
          netBorrowApyPct,
          isUIDeprecated: Boolean(latest.isUIDeprecated),
          receiptId: histEnv.receipt.id,
        });
      }
    } catch {
      // Fallback to /reserves/metrics snapshot when history endpoint is unavailable
    }
  });

  // 9. Build FeasibilityCard for each candidate (with latest hourly Kamino reserve history)
  const cards = await mapWithConcurrency(candidates, 6, async (c) => {
    const mint = c.reserve.liquidityTokenMint;
    const md = mintDataMap.get(mint)!;
    const issuer = issuerRoutes[mint] ?? null;

    const accessReceipts = [...md.receiptIds.access];
    const entryReceipts = [...md.receiptIds.entry];
    const exitReceipts = [...md.receiptIds.exit];
    if (c.kaminoReceiptId) {
      entryReceipts.push(c.kaminoReceiptId);
      exitReceipts.push(c.kaminoReceiptId);
    }

    const cgId = md.info?.coingecko_coin_id ?? null;
    const navEntry = cgId ? navPriceMap.get(cgId) : undefined;
    const cgNavPriceUsd = navEntry?.priceUsd ?? null;
    if (navEntry?.receiptId) entryReceipts.push(navEntry.receiptId);

    // Always fetch latest Kamino reserve history point for yield APY & liquidation parameters
    let liquidationThreshold: number | null = null;
    let minLiqBonusPct: number | null = null;
    let maxLiqBonusPct: number | null = null;
    let assetYieldApyPct: number | null = null;
    let kaminoOraclePriceUsd: number | null = null;

    try {
      let histEnv = await kamino.getReserveHistory(
        c.market.lendingMarket,
        c.reserve.reserve,
        {
          start: sixHoursAgo.toISOString(),
          end: now.toISOString(),
          frequency: 'hour',
        },
      );
      if (!histEnv.data.history.length) {
        histEnv = await kamino.getReserveHistory(
          c.market.lendingMarket,
          c.reserve.reserve,
          {
            start: threeDaysAgo.toISOString(),
            end: now.toISOString(),
            frequency: 'day',
          },
        );
      }
      exitReceipts.push(histEnv.receipt.id);
      entryReceipts.push(histEnv.receipt.id);
      const latest = histEnv.data.history[histEnv.data.history.length - 1]?.metrics;
      if (latest) {
        liquidationThreshold = latest.liquidationThreshold ?? null;
        minLiqBonusPct =
          latest.minLiquidationBonus !== undefined
            ? round2(latest.minLiquidationBonus * 100)
            : null;
        maxLiqBonusPct =
          latest.maxLiquidationBonus !== undefined
            ? round2(latest.maxLiquidationBonus * 100)
            : null;
        const intrinsicYield = latest.assetYieldApy ? num(latest.assetYieldApy) * 100 : 0;
        const supplyYield = latest.supplyInterestAPY ? num(latest.supplyInterestAPY) * 100 : 0;
        assetYieldApyPct = round2(intrinsicYield > 0 ? intrinsicYield : supplyYield);
        kaminoOraclePriceUsd = num(latest.assetOraclePriceUSD ?? latest.assetPriceUSD) || null;
      }
    } catch {
      // Fallback to reserve supplyApy if history endpoint fails
      assetYieldApyPct = round2(num(c.reserve.supplyApy) * 100);
    }

    const maxLtv = num(c.reserve.maxLtv);
    const maxLev = maxLeverageFromLtv(maxLtv);
    const collateralUsd = Math.round(num(c.reserve.totalSupplyUsd));

    // Borrow reserves in same market (exclude self; borrowable reserves have supply > $1K)
    const rawBorrowReserves = c.allMarketReserves
      .filter(
        (r) =>
          r.reserve !== c.reserve.reserve &&
          num(r.totalSupplyUsd) > 1000 &&
          (num(r.maxLtv) === 0 || num(r.totalBorrowUsd) > 1000),
      )
      .map((r) => {
        const live = borrowLiveMap.get(`${c.market.lendingMarket}::${r.reserve}`);
        if (live?.receiptId && !entryReceipts.includes(live.receiptId)) {
          entryReceipts.push(live.receiptId);
        }
        const supplyUsd = num(r.totalSupplyUsd);
        const borrowUsd = num(r.totalBorrowUsd);
        const availableUsd =
          live?.actualAvailableLiquidityUsd !== null &&
          live?.actualAvailableLiquidityUsd !== undefined
            ? live.actualAvailableLiquidityUsd
            : Math.max(0, supplyUsd - borrowUsd);
        const utilizationPct = supplyUsd > 0 ? round2((borrowUsd / supplyUsd) * 100) : 0;
        const borrowApyPct =
          live?.netBorrowApyPct !== null && live?.netBorrowApyPct !== undefined
            ? live.netBorrowApyPct
            : round2(num(r.borrowApy) * 100);
        const capUsd = loopCapacityUsd(availableUsd, maxLev);
        const netApy =
          assetYieldApyPct !== null ? netLoopApyPct(maxLev, assetYieldApyPct, borrowApyPct) : null;
        const beRate =
          assetYieldApyPct !== null ? breakEvenBorrowApyPct(maxLev, assetYieldApyPct) : null;
        return {
          isUIDeprecated: live?.isUIDeprecated ?? false,
          snapshot: {
            reserve: r.reserve,
            symbol: r.liquidityToken,
            supplyUsd: Math.round(supplyUsd),
            borrowUsd: Math.round(borrowUsd),
            availableUsd: Math.round(availableUsd),
            utilizationPct,
            borrowApyPct,
            loopCapacityAtMaxLtvUsd: capUsd,
            netLoopApyAtMaxLtvPct: netApy,
            breakEvenBorrowApyPct: beRate,
          } as BorrowReserveSnapshot,
        };
      });

    const activeBorrowReserves = rawBorrowReserves.filter((b) => !b.isUIDeprecated);
    const borrowReserves: BorrowReserveSnapshot[] = (
      activeBorrowReserves.length > 0 ? activeBorrowReserves : rawBorrowReserves
    )
      .map((b) => b.snapshot)
      .sort((a, b) => b.supplyUsd - a.supplyUsd);

    const primaryBorrow = borrowReserves[0] ?? null;

    // Pool & staleness metrics
    const mainPool = md.pools[0];
    const mainPoolReserveUsd = mainPool ? Math.round(num(mainPool.attributes.reserve_in_usd)) : 0;
    const summedPoolsReserveUsd = Math.round(
      md.pools.reduce((acc, p) => acc + num(p.attributes.reserve_in_usd), 0),
    );
    const mainPool24hVolUsd = mainPool ? round2(num(mainPool.attributes.volume_usd.h24)) : 0;
    const total24hVolUsd = round2(
      md.pools.reduce((acc, p) => acc + num(p.attributes.volume_usd.h24), 0),
    );
    const mainPoolPriceUsd = mainPool ? getPoolPriceForMint(mainPool, mint) : null;
    const cgOnchainPriceUsd = onchainPriceMap.get(mint)?.priceUsd ?? null;
    const refPrice = cgNavPriceUsd ?? kaminoOraclePriceUsd;
    const poolVsNavPct =
      mainPoolPriceUsd && refPrice && refPrice > 0
        ? round2(((mainPoolPriceUsd - refPrice) / refPrice) * 100)
        : null;

    const isStale =
      !mainPool ||
      mainPool24hVolUsd < thresholds.entry.stalePool24hVolumeUsd ||
      (md.lastTradeAgeHours !== null &&
        md.lastTradeAgeHours > thresholds.entry.staleLastTradeAgeHours);

    // Check if DEX liquidation is feasible (compare $10K exit impact vs maxLiquidationBonus)
    let dexLiquidationFeasible: boolean | null = null;
    const q10k = md.jupiterQuotes.find((q) => q.sizeUsd === 10_000) ?? md.jupiterQuotes[0];
    if (q10k && maxLiqBonusPct !== null) {
      if (!q10k.tradable) {
        dexLiquidationFeasible = false;
      } else if (q10k.priceImpactPct !== undefined) {
        dexLiquidationFeasible = q10k.priceImpactPct < maxLiqBonusPct;
      }
    }

    const top10Pct = md.info?.holders?.distribution_percentage?.top_10
      ? num(md.info.holders.distribution_percentage.top_10)
      : null;

    const accessMetrics: AccessMetrics = {
      tokenStandard: md.rpc.tokenStandard,
      mintExists: md.rpc.exists,
      rpcMintAuthority: md.rpc.mintAuthority,
      rpcFreezeAuthority: md.rpc.freezeAuthority,
      rpcExtensions: md.rpc.extensions.map((e) => e.extension),
      hasTransferHook: md.rpc.riskFlags.hasTransferHook,
      hasPermanentDelegate: md.rpc.riskFlags.hasPermanentDelegate,
      hasDefaultFrozenState: md.rpc.riskFlags.hasDefaultFrozenState,
      hasPausable: md.rpc.riskFlags.hasPausable,
      transferHookProgramId: md.rpc.riskFlags.transferHookProgramId,
      permanentDelegateAddress: md.rpc.riskFlags.permanentDelegate,
      isPaused: md.rpc.riskFlags.isPaused,
      cgReportedMintAuthority: md.info?.mint_authority ?? null,
      cgReportedFreezeAuthority: md.info?.freeze_authority ?? null,
      authorityDiscrepancy:
        Boolean(md.info) &&
        ((Boolean(md.rpc.mintAuthority) && cgAuthEnabled(md.info?.mint_authority) === false) ||
          (Boolean(md.rpc.freezeAuthority) && cgAuthEnabled(md.info?.freeze_authority) === false)),
      cgAuthorityNotReported:
        Boolean(md.info) &&
        ((Boolean(md.rpc.mintAuthority) && cgAuthEnabled(md.info?.mint_authority) === null) ||
          (Boolean(md.rpc.freezeAuthority) && cgAuthEnabled(md.info?.freeze_authority) === null)),
      holdersCount: md.info?.holders?.count ?? null,
      top10HoldersPct: top10Pct,
      gtScore: md.info?.gt_score ?? null,
      solanaMintRedeemVerified: issuer ? issuer.solanaMintRedeemVerified : null,
      issuerName: issuer ? issuer.issuer : null,
    };

    const entryMetrics: EntryMetrics = {
      cgNavPriceUsd,
      cgOnchainPriceUsd,
      kaminoOraclePriceUsd,
      mainPoolPriceUsd,
      poolVsNavPct,
      isStale,
      mainPool24hVolUsd,
      total24hVolUsd,
      lastTradeTimestamp: md.lastTradeTimestamp,
      lastTradeAgeHours: md.lastTradeAgeHours,
      primaryBorrowSymbol: primaryBorrow?.symbol ?? null,
      primaryBorrowAvailableUsd: primaryBorrow?.availableUsd ?? null,
      primaryBorrowUtilizationPct: primaryBorrow?.utilizationPct ?? null,
      primaryBorrowApyPct: primaryBorrow?.borrowApyPct ?? null,
      loopCapacityAtMaxLtvUsd: primaryBorrow?.loopCapacityAtMaxLtvUsd ?? null,
      netLoopApyAtMaxLtvPct: primaryBorrow?.netLoopApyAtMaxLtvPct ?? null,
      breakEvenBorrowApyPct: primaryBorrow?.breakEvenBorrowApyPct ?? null,
      borrowReserves: borrowReserves.slice(0, 5),
    };

    const exitMetrics: ExitMetrics = {
      kaminoCollateralUsd: collateralUsd,
      poolsCount: md.pools.length,
      mainPoolName: mainPool?.attributes.name ?? null,
      mainPoolDex: mainPool?.relationships?.dex?.data?.id ?? null,
      mainPoolAddress: mainPool?.attributes.address ?? null,
      mainPoolReserveUsd,
      summedPoolsReserveUsd,
      exitCoverageMainPoolPct: exitCoveragePct(mainPoolReserveUsd, collateralUsd),
      exitCoverageAllPoolsPct: exitCoveragePct(summedPoolsReserveUsd, collateralUsd),
      collateralToMainPoolMultiple:
        mainPoolReserveUsd > 0 ? Number((collateralUsd / mainPoolReserveUsd).toFixed(1)) : null,
      ohlcvDaysSampled: md.ohlcvDays,
      worstSingleDayWickPct: md.worstWickPct,
      daysWickBelowMinus1Pct: md.daysBelowMinus1Pct,
      dexExitClock: mainPool ? 'Seconds–minutes (Solana DEX)' : 'No Solana DEX pool found',
      issuerRedemptionClock: issuer?.redemptionClock ?? null,
      maxLtv,
      liquidationThreshold,
      minLiquidationBonusPct: minLiqBonusPct,
      maxLiquidationBonusPct: maxLiqBonusPct,
      dexLiquidationFeasible,
      jupiterExitQuotes: md.jupiterQuotes,
    };

    const accessEval = evaluateAccessGate(accessMetrics, thresholds, unique(accessReceipts));
    const entryEval = evaluateEntryGate(entryMetrics, thresholds, unique(entryReceipts));
    const exitEval = evaluateExitGate(
      exitMetrics,
      options.requestedSizeUsd,
      thresholds,
      unique(exitReceipts),
    );

    const cardReceiptIds = new Set([
      ...accessEval.receiptIds,
      ...entryEval.receiptIds,
      ...exitEval.receiptIds,
    ]);
    const cardReceipts = recorder.list().filter((r) => cardReceiptIds.has(r.id));

    return buildFeasibilityCard({
      asset: {
        symbol: c.reserve.liquidityToken,
        mint,
        imageUrl:
          md.info?.image_url && !md.info.image_url.includes('missing.png')
            ? md.info.image_url
            : null,
        coingeckoCoinId: cgId,
        kaminoMarket: c.market.lendingMarket,
        kaminoMarketName: c.market.name,
        kaminoMarketListedOn: c.market.listedOn ?? null,
        kaminoReserve: c.reserve.reserve,
        assetYieldApyPct,
        maxLtv,
      },
      requestedSizeUsd: options.requestedSizeUsd,
      access: accessEval,
      entry: entryEval,
      exit: exitEval,
      thresholds,
      receipts: cardReceipts,
    });
  });

  // Sort by Exit Coverage ascending (lowest / riskiest exit coverage first!)
  cards.sort((a, b) => {
    const ca = a.headline.exitCoveragePct ?? -1;
    const cb = b.headline.exitCoveragePct ?? -1;
    if (ca !== cb) return ca - cb;
    return b.headline.kaminoCollateralUsd - a.headline.kaminoCollateralUsd;
  });

  const leaderboard: LeaderboardRow[] = cards.map((card, i) => ({
    rank: i + 1,
    cardId: card.cardId,
    symbol: card.asset.symbol,
    mint: card.asset.mint,
    kaminoMarketName: card.asset.kaminoMarketName,
    kaminoMarket: card.asset.kaminoMarket,
    kaminoCollateralUsd: card.headline.kaminoCollateralUsd,
    mainPoolReserveUsd: card.headline.mainPoolReserveUsd,
    summedPoolsReserveUsd: card.headline.summedPoolsReserveUsd,
    exitCoveragePct: card.headline.exitCoveragePct,
    collateralToMainPoolMultiple: card.gates.exit.metrics.collateralToMainPoolMultiple,
    access: card.gates.access.status,
    entry: card.gates.entry.status,
    exit: card.gates.exit.status,
    isStale: card.gates.entry.metrics.isStale,
    overallStatus: card.overallStatus,
    routing: card.routing,
    primaryBorrowSymbol: card.gates.entry.metrics.primaryBorrowSymbol,
    primaryBorrowAvailableUsd: card.gates.entry.metrics.primaryBorrowAvailableUsd,
    cardHash: card.cardHash,
  }));

  const report: LeaderboardReport = {
    schemaVersion: 'rebonka-leaderboard-v1',
    generatedAt: now.toISOString(),
    attribution: 'Powered by CoinGecko API',
    marketsScanned: markets.length,
    collateralReservesEvaluated: cards.length,
    uniqueMintsEvaluated: uniqueMints.length,
    requestedSizeUsd: options.requestedSizeUsd,
    minCollateralUsd: options.minCollateralUsd,
    counts: {
      blocked: cards.filter((c) => c.routing === 'BLOCKED').length,
      watch: cards.filter((c) => c.routing === 'WATCH').length,
      humanReview: cards.filter((c) => c.routing === 'HUMAN_REVIEW').length,
      staleQuotes: cards.filter((c) => c.gates.entry.metrics.isStale).length,
      authorityDiscrepancies: cards.filter((c) => c.gates.access.metrics.authorityDiscrepancy)
        .length,
      authoritiesNotReported: cards.filter((c) => c.gates.access.metrics.cgAuthorityNotReported)
        .length,
    },
    marketRegime: {
      btcUsd: regimeEnv.data.bitcoin?.usd ?? null,
      btc24hChangePct: regimeEnv.data.bitcoin?.usd_24h_change ?? null,
      solUsd: regimeEnv.data.solana?.usd ?? null,
      sol24hChangePct: regimeEnv.data.solana?.usd_24h_change ?? null,
      globalMarketCapChange24hPct:
        globalEnv.data.data.market_cap_change_percentage_24h_usd ?? null,
    },
    receiptsCount: recorder.list().length,
    leaderboard,
    cards,
  };

  if (options.persistOutDir) {
    mkdirSync(options.persistOutDir, { recursive: true });
    const cardsDir = join(options.persistOutDir, 'cards');
    mkdirSync(cardsDir, { recursive: true });
    if (!options.symbolFilter && !options.mintFilter && !options.marketFilter) {
      writeFileSync(
        join(options.persistOutDir, 'leaderboard.json'),
        JSON.stringify({ ...report, cards: undefined }, null, 2),
        'utf8',
      );
    }
    for (const card of cards) {
      const safeName = card.cardId.replace(/[^a-zA-Z0-9_-]/g, '_');
      writeFileSync(join(cardsDir, `${safeName}.json`), JSON.stringify(card, null, 2), 'utf8');
    }
  }

  return report;
}

function unique(arr: string[]): string[] {
  return Array.from(new Set(arr.filter(Boolean)));
}
