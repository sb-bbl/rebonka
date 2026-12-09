import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { getEnv } from '../config/env.js';
import { ReceiptRecorder } from '../receipts/recorder.js';
import { CoinGeckoClient, CoinGeckoPool } from '../clients/coingecko.js';
import { KaminoClient } from '../clients/kamino.js';
import { JupiterClient, isJupiterQuote } from '../clients/jupiter.js';
import { SolanaRpcClient } from '../clients/solana-rpc.js';

const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

interface TargetAsset {
  symbol: string;
  mint: string;
  kaminoMarket: string;
  kaminoReserve: string;
  primaryBorrowReserve?: string;
}

const TARGETS: TargetAsset[] = [
  {
    symbol: 'syrupUSDC',
    mint: 'AvZZF1YaZDziPY2RCK4oJrRVrbN3mTD9NL24hPeaZeUj',
    kaminoMarket: '6WEGfej9B9wjxRs6t4BYpb9iCXd8CpTpJ8fVSNzHCC5y',
    kaminoReserve: 'AwCyCPZYJSZ93xcVKNK7jR8e1BHzJXq1D4bReNuh9woY',
    primaryBorrowReserve: '92qeAka3ZzCGPfJriDXrE7tiNqfATVCAM6ZjjctR3TrS', // PYUSD
  },
  {
    symbol: 'nOPAL',
    mint: 'GArhnnDj3GYhmQeApKVXaRv4TQFwhPcs3SNF6FXsTeXq',
    kaminoMarket: 'HMNm3ZrAvG4zKVv5zpMDA6DKduc612156RUsdAAZf4TC',
    kaminoReserve: 'nusghtnbEsKDW9xKfj2sUwHRrkkot9k8khtsVncQHsH',
    primaryBorrowReserve: '9dAj2Aq3e8K1GKP1a61smvSkMQs8haehzeLjHyvf1D3T', // USDC
  },
  {
    symbol: 'ONyc',
    mint: '5Y8NV33Vv7WbnLfq3zBcKSdYPrk7g2KoiQoe7M2tcxp5',
    kaminoMarket: '47tfyEG9SsdEnUm9cw5kY9BXngQGqu3LBoop9j5uTAv8',
    kaminoReserve: '6ZxkBSJEqsXA3Kdm2PDAzHLUdPTPUK93Lf4bAezec1UQ',
    primaryBorrowReserve: 'AYL4LMc4ZCVyq3Z7XPJGWDM4H9PiWjqXAAuuHBEGVR2Z', // USDC
  },
];

function num(v: string | number | null | undefined): number {
  if (v === null || v === undefined) return 0;
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function getTokenPriceFromPool(pool: CoinGeckoPool, mint: string): number {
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

async function main() {
  const env = getEnv();
  const runId = `day1_${new Date().toISOString().replace(/[:.]/g, '-')}`;
  const receiptsDir = join(process.cwd(), 'receipts', runId);
  const outDir = join(process.cwd(), 'out');
  mkdirSync(outDir, { recursive: true });

  const recorder = new ReceiptRecorder({ persistDir: receiptsDir });
  const cg = new CoinGeckoClient(env.COINGECKO_API_KEY, env.COINGECKO_BASE_URL, recorder);
  const kamino = new KaminoClient(env.KAMINO_API_BASE_URL, recorder);
  const jupiter = new JupiterClient(env.JUPITER_API_BASE_URL, recorder, env.JUPITER_API_KEY);
  const rpc = new SolanaRpcClient(env.SOLANA_RPC_URL, recorder);

  const now = new Date();
  const ninetyDaysAgo = new Date(now.getTime() - 90 * 24 * 3600 * 1000);
  const threeDaysAgo = new Date(now.getTime() - 3 * 24 * 3600 * 1000);

  // 1. Global context + Onchain prices + RPC mint inspections (batched)
  const [globalEnv, onchainPricesEnv, rpcMintsEnv, regimeEnv] = await Promise.all([
    cg.getGlobal(),
    cg.getOnchainTokenPrices(TARGETS.map((t) => t.mint)),
    rpc.inspectMints(TARGETS.map((t) => t.mint)),
    cg.getSimplePrices(['bitcoin', 'solana']),
  ]);

  const results: Record<string, unknown>[] = [];

  for (let i = 0; i < TARGETS.length; i++) {
    const t = TARGETS[i];
    const rpcMint = rpcMintsEnv.data[i];

    // CoinGecko token info, top holders, pools
    const [infoEnv, holdersEnv, poolsEnv, marketReservesEnv, collatHistoryEnv] = await Promise.all([
      cg.getTokenInfo(t.mint),
      cg.getTopHolders(t.mint),
      cg.getTokenPools(t.mint),
      kamino.getMarketReserves(t.kaminoMarket),
      kamino.getReserveHistory(t.kaminoMarket, t.kaminoReserve, {
        start: threeDaysAgo.toISOString(),
        end: now.toISOString(),
        frequency: 'day',
      }),
    ]);

    const infoAttr = infoEnv.data.data.attributes;
    const cgCoinId = infoAttr.coingecko_coin_id;
    const navPriceEnv = cgCoinId ? await cg.getSimplePrices([cgCoinId]) : null;
    const navPriceUsd = cgCoinId ? navPriceEnv?.data[cgCoinId]?.usd ?? null : null;

    // Sort pools by reserve USD desc
    const pools = [...poolsEnv.data.data].sort(
      (a, b) => num(b.attributes.reserve_in_usd) - num(a.attributes.reserve_in_usd),
    );
    const mainPool = pools[0];
    const mainPoolReserveUsd = mainPool ? num(mainPool.attributes.reserve_in_usd) : 0;
    const summedPoolsReserveUsd = pools.reduce((acc, p) => acc + num(p.attributes.reserve_in_usd), 0);
    const mainPool24hVolUsd = mainPool ? num(mainPool.attributes.volume_usd.h24) : 0;
    const total24hVolUsd = pools.reduce((acc, p) => acc + num(p.attributes.volume_usd.h24), 0);
    const mainPoolPriceUsd = mainPool ? getTokenPriceFromPool(mainPool, t.mint) : null;

    // Pool trades & 90d OHLCV for main pool
    let lastTradeTimestamp: string | null = null;
    let lastTradeAgeHours: number | null = null;
    let worstWickPct: number | null = null;
    let daysBelowMinus1Pct = 0;
    let ohlcvDays = 0;

    if (mainPool) {
      const tokenSide = getPoolTokenSide(mainPool, t.mint);
      const [tradesEnv, ohlcvEnv] = await Promise.all([
        cg.getPoolTrades(mainPool.attributes.address),
        cg.getPoolOhlcv(mainPool.attributes.address, 'day', {
          limit: 90,
          token: tokenSide,
        }),
      ]);

      const latestTrade = tradesEnv.data.data[0];
      if (latestTrade) {
        lastTradeTimestamp = latestTrade.attributes.block_timestamp;
        lastTradeAgeHours = Number(
          ((Date.now() - Date.parse(lastTradeTimestamp)) / 3_600_000).toFixed(2),
        );
      }

      const candles = ohlcvEnv.data.data.attributes.ohlcv_list;
      ohlcvDays = candles.length;
      for (const [, open, , low, close] of candles) {
        const ref = (open + close) / 2;
        if (ref > 0) {
          const wickPct = ((low - ref) / ref) * 100;
          if (worstWickPct === null || wickPct < worstWickPct) {
            worstWickPct = Number(wickPct.toFixed(2));
          }
          if (wickPct < -1) daysBelowMinus1Pct += 1;
        }
      }
    }

    // Kamino collateral & borrow side
    const collatLatest =
      collatHistoryEnv.data.history[collatHistoryEnv.data.history.length - 1]?.metrics;
    const collatReserve = marketReservesEnv.data.find((r) => r.reserve === t.kaminoReserve);
    const collateralUsd = num(collatReserve?.totalSupplyUsd ?? collatLatest?.depositTvl);
    const oraclePriceUsd = num(collatLatest?.assetOraclePriceUSD ?? collatLatest?.assetPriceUSD);
    const maxLtv = num(collatReserve?.maxLtv ?? collatLatest?.loanToValue);
    const maxLeverage = maxLtv > 0 && maxLtv < 1 ? 1 / (1 - maxLtv) : 1;

    // Active borrow reserves in the same Kamino market (maxLtv === 0, totalSupplyUsd > 1000)
    const borrowReserves = marketReservesEnv.data
      .filter((r) => num(r.maxLtv) === 0 && num(r.totalSupplyUsd) > 1000)
      .map((r) => {
        const supplyUsd = num(r.totalSupplyUsd);
        const borrowUsd = num(r.totalBorrowUsd);
        const availUsd = Math.max(0, supplyUsd - borrowUsd);
        const utilPct = supplyUsd > 0 ? (borrowUsd / supplyUsd) * 100 : 0;
        const loopCapUsd = maxLeverage > 1 ? availUsd / (maxLeverage - 1) : 0;
        return {
          reserve: r.reserve,
          symbol: r.liquidityToken,
          supplyUsd: Math.round(supplyUsd),
          borrowUsd: Math.round(borrowUsd),
          availableUsd: Math.round(availUsd),
          utilizationPct: Number(utilPct.toFixed(2)),
          borrowApyPct: Number((num(r.borrowApy) * 100).toFixed(2)),
          loopCapacityAtMaxLtvUsd: Math.round(loopCapUsd),
        };
      })
      .sort((a, b) => b.supplyUsd - a.supplyUsd);

    // Fetch primary borrow reserve history (90d for ONyc calibration, 3d for others)
    let borrowCurve: Array<[number, number]> | undefined;
    let onycCalibration: Record<string, unknown> | undefined;
    if (t.primaryBorrowReserve) {
      const histStart = t.symbol === 'ONyc' ? ninetyDaysAgo : threeDaysAgo;
      const borrowHistEnv = await kamino.getReserveHistory(t.kaminoMarket, t.primaryBorrowReserve, {
        start: histStart.toISOString(),
        end: now.toISOString(),
        frequency: 'day',
      });
      const hist = borrowHistEnv.data.history;
      borrowCurve = hist[hist.length - 1]?.metrics.borrowCurve;

      if (t.symbol === 'ONyc') {
        const shutDays100k = hist.filter((p) => {
          const avail =
            p.metrics.actualAvailableLiquidityUsd !== undefined
              ? num(p.metrics.actualAvailableLiquidityUsd)
              : Math.max(0, num(p.metrics.depositTvl) - num(p.metrics.borrowTvl));
          return avail < 100_000;
        }).length;
        const shutDaysUtil95 = hist.filter((p) => {
          const dep = num(p.metrics.depositTvl);
          const bor = num(p.metrics.borrowTvl);
          return dep > 0 && bor / dep >= 0.95;
        }).length;
        onycCalibration = {
          daysSampled: hist.length,
          daysFreeLiquidityUnder100k: shutDays100k,
          pctDaysFreeLiquidityUnder100k: Number(((shutDays100k / Math.max(1, hist.length)) * 100).toFixed(1)),
          daysUtilOver95Pct: shutDaysUtil95,
          pctDaysUtilOver95Pct: Number(((shutDaysUtil95 / Math.max(1, hist.length)) * 100).toFixed(1)),
        };
      }
    }

    // Jupiter executable exit quotes (token -> USDC) at $1K, $10K, $100K, $1M
    const refPrice = navPriceUsd ?? oraclePriceUsd ?? 1;
    const decimals = rpcMint.decimals ?? infoAttr.decimals ?? 6;
    const quoteSizesUsd = [1_000, 10_000, 100_000, 1_000_000];
    const jupiterQuotes: Array<Record<string, unknown>> = [];

    for (const sizeUsd of quoteSizesUsd) {
      const tokenUnits = sizeUsd / refPrice;
      const amountRaw = BigInt(Math.round(tokenUnits * 10 ** decimals)).toString();
      const qEnv = await jupiter.getQuote({
        inputMint: t.mint,
        outputMint: USDC_MINT,
        amountRaw,
        slippageBps: 500,
      });

      if (isJupiterQuote(qEnv.data)) {
        const outUsdc = Number(qEnv.data.outAmount) / 1e6;
        const effectivePriceUsd = outUsdc / tokenUnits;
        const vsNavPct = ((effectivePriceUsd - refPrice) / refPrice) * 100;
        jupiterQuotes.push({
          sizeUsd,
          tradable: true,
          outUsdc: Number(outUsdc.toFixed(2)),
          effectivePriceUsd: Number(effectivePriceUsd.toFixed(4)),
          vsRefNavPct: Number(vsNavPct.toFixed(2)),
          jupiterPriceImpactPct: Number((num(qEnv.data.priceImpactPct) * 100).toFixed(3)),
          venues: qEnv.data.routePlan.map((r) => r.swapInfo.label ?? r.swapInfo.ammKey),
        });
      } else {
        jupiterQuotes.push({
          sizeUsd,
          tradable: false,
          error: qEnv.data.error,
          errorCode: qEnv.data.errorCode,
        });
      }
    }

    const exitCoverageMainPoolPct =
      collateralUsd > 0 ? Number(((mainPoolReserveUsd / collateralUsd) * 100).toFixed(3)) : null;
    const exitCoverageAllPoolsPct =
      collateralUsd > 0 ? Number(((summedPoolsReserveUsd / collateralUsd) * 100).toFixed(3)) : null;

    const poolVsNavPct =
      mainPoolPriceUsd && refPrice > 0
        ? Number((((mainPoolPriceUsd - refPrice) / refPrice) * 100).toFixed(2))
        : null;

    results.push({
      symbol: t.symbol,
      mint: t.mint,
      coingeckoCoinId: cgCoinId,
      access: {
        tokenStandard: rpcMint.tokenStandard,
        rpcMintAuthority: rpcMint.mintAuthority,
        rpcFreezeAuthority: rpcMint.freezeAuthority,
        rpcExtensions: rpcMint.extensions.map((e) => e.extension),
        cgReportedMintAuthority: infoAttr.mint_authority,
        cgReportedFreezeAuthority: infoAttr.freeze_authority,
        authorityDiscrepancy:
          Boolean(rpcMint.mintAuthority) !== Boolean(infoAttr.mint_authority) ||
          Boolean(rpcMint.freezeAuthority) !== Boolean(infoAttr.freeze_authority),
        holdersCount: infoAttr.holders?.count ?? null,
        top10HoldersPct: infoAttr.holders?.distribution_percentage?.top_10 ?? null,
        top3Holders: holdersEnv.data.data.attributes.holders.slice(0, 3).map((h) => ({
          rank: h.rank,
          address: h.address,
          pct: h.percentage,
        })),
        gtScore: infoAttr.gt_score,
      },
      entry: {
        cgNavPriceUsd: navPriceUsd,
        cgOnchainPriceUsd: num(onchainPricesEnv.data.data.attributes.token_prices[t.mint]),
        kaminoOraclePriceUsd: oraclePriceUsd,
        mainPoolPriceUsd,
        poolVsNavPct,
        mainPool24hVolUsd: Number(mainPool24hVolUsd.toFixed(2)),
        total24hVolUsd: Number(total24hVolUsd.toFixed(2)),
        lastTradeTimestamp,
        lastTradeAgeHours,
        borrowReserves,
        primaryBorrowCurve: borrowCurve,
      },
      exit: {
        kaminoCollateralUsd: Math.round(collateralUsd),
        poolsCount: pools.length,
        mainPoolName: mainPool?.attributes.name ?? null,
        mainPoolDex: mainPool?.relationships?.dex?.data?.id ?? null,
        mainPoolAddress: mainPool?.attributes.address ?? null,
        mainPoolReserveUsd: Math.round(mainPoolReserveUsd),
        summedPoolsReserveUsd: Math.round(summedPoolsReserveUsd),
        exitCoverageMainPoolPct,
        exitCoverageAllPoolsPct,
        collateralToMainPoolMultiple:
          mainPoolReserveUsd > 0 ? Number((collateralUsd / mainPoolReserveUsd).toFixed(1)) : null,
        ohlcvDaysSampled: ohlcvDays,
        worstSingleDayWickPct: worstWickPct,
        daysWickBelowMinus1Pct: daysBelowMinus1Pct,
        kaminoRiskParams: {
          maxLtv,
          liquidationThreshold: collatLatest?.liquidationThreshold ?? null,
          minLiquidationBonus: collatLatest?.minLiquidationBonus ?? null,
          maxLiquidationBonus: collatLatest?.maxLiquidationBonus ?? null,
          assetYieldApyPct: collatLatest?.assetYieldApy
            ? Number((num(collatLatest.assetYieldApy) * 100).toFixed(2))
            : null,
        },
        jupiterExitQuotes: jupiterQuotes,
      },
      ...(onycCalibration ? { onyc90dCalibration: onycCalibration } : {}),
    });
  }

  const report = {
    generatedAt: now.toISOString(),
    poweredBy: 'CoinGecko Pro Onchain API + Kamino Finance API + Jupiter + Solana RPC',
    marketRegime: {
      btcUsd: regimeEnv.data.bitcoin?.usd,
      btc24hChangePct: regimeEnv.data.bitcoin?.usd_24h_change,
      solUsd: regimeEnv.data.solana?.usd,
      sol24hChangePct: regimeEnv.data.solana?.usd_24h_change,
      globalMarketCapChange24hPct: globalEnv.data.data.market_cap_change_percentage_24h_usd,
    },
    receiptsCount: recorder.list().length,
    receiptsDir,
    assets: results,
  };

  const reportPath = join(outDir, 'day1-probe.json');
  writeFileSync(reportPath, JSON.stringify(report, null, 2), 'utf8');
  console.log(JSON.stringify(report, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
