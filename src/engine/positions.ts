import { SYSTEM_PROGRAM_ID } from '../clients/solana-tx.js';
import { round2 } from './math.js';
import { FeasibilityCard, RoutingDecision } from './types.js';

export interface RawKaminoObligationDeposit {
  depositReserve: string;
  depositedAmount: string;
  marketValueSf: string;
}

export interface RawKaminoObligationBorrow {
  borrowReserve: string;
  borrowedAmountSf: string;
  marketValueSf: string;
}

export interface RawKaminoObligation {
  obligationAddress: string;
  obligationTag?: number;
  humanTag?: string;
  state: {
    tag?: string | number;
    lendingMarket: string;
    owner: string;
    deposits?: RawKaminoObligationDeposit[];
    borrows?: RawKaminoObligationBorrow[];
    hasDebt?: number | boolean;
    elevationGroup?: number;
  };
  refreshedStats?: {
    userTotalDeposit?: string;
    userTotalBorrow?: string;
    netAccountValue?: string;
    leverage?: string;
    loanToValue?: string;
    liquidationLtv?: string;
    borrowLimit?: string;
    borrowLiquidationLimit?: string;
  };
}

export interface PositionLeg {
  reserve: string;
  symbol: string;
  cardId: string | null;
  imageUrl: string | null;
  usdValue: number;
  apyPct: number | null;
  routing: RoutingDecision | null;
  exitCoveragePct: number | null;
  sellerSidePoolsUsd: number | null;
}

export interface WalletPosition {
  obligationAddress: string;
  kaminoMarket: string;
  kaminoMarketName: string;
  obligationTag: number;
  humanTag: string;
  /** 'looped' for Multiply/Leverage or any position with active borrow debt; 'unleveraged' for 1.0x supply-only positions. */
  positionType: 'looped' | 'unleveraged';
  primaryCardId: string | null;
  primarySymbol: string;
  primaryImageUrl: string | null;
  depositedUsd: number;
  borrowedUsd: number;
  netValueUsd: number;
  leverage: number;
  ltvPct: number;
  liquidationLtvPct: number | null;
  priceDropToLiqPct: number | null;
  netApyPct: number | null;
  estAnnualProfitUsd: number | null;
  exitHealth: RoutingDecision | 'UNSCANNED';
  exitHealthNote: string;
  deposits: PositionLeg[];
  borrows: PositionLeg[];
  kaminoUrl: string;
}

export interface WalletPositionsReport {
  schemaVersion: 'rebonka-positions-v1';
  generatedAt: string;
  attribution: 'Powered by CoinGecko API';
  walletAddress: string;
  marketsScanned: number;
  summary: {
    activeCount: number;
    loopedCount: number;
    unleveragedCount: number;
    atRiskCount: number;
    totalDepositedUsd: number;
    totalBorrowedUsd: number;
    totalNetValueUsd: number;
    weightedNetApyPct: number | null;
    estAnnualProfitUsd: number | null;
  };
  positions: WalletPosition[];
}

const SF_DIVISOR = 2 ** 60;
const LOOPED_TAGS = new Set([1, 3, 4, 6]); // Multiply, Leverage, MultiplyFixedRate, LeverageFixedRate

function sfToNumber(raw: string | undefined): number {
  if (!raw || raw === '0') return 0;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return n / SF_DIVISOR;
}

function humanTagFromNumber(tag: number, rawHuman?: string): string {
  if (rawHuman && rawHuman.trim()) return rawHuman.trim();
  switch (tag) {
    case 1:
      return 'Multiply';
    case 2:
      return 'Lending';
    case 3:
      return 'Leverage';
    case 4:
      return 'Multiply (Fixed)';
    case 5:
      return 'Lending (Fixed)';
    case 6:
      return 'Leverage (Fixed)';
    default:
      return 'Vanilla';
  }
}

export interface CardLookupContext {
  reserveToCard: Map<string, FeasibilityCard>;
  borrowReserveInfo: Map<string, { symbol: string; borrowApyPct: number; isFixedRate?: boolean }>;
  marketNameByAddr: Map<string, string>;
  symbolLogoMap: Map<string, string>;
  mintLogoMap: Map<string, string>;
}

export function buildCardLookupContext(
  cards: FeasibilityCard[],
  mintLogoMap: Map<string, string>,
): CardLookupContext {
  const reserveToCard = new Map<string, FeasibilityCard>();
  const borrowReserveInfo = new Map<string, { symbol: string; borrowApyPct: number; isFixedRate?: boolean }>();
  const marketNameByAddr = new Map<string, string>();
  const symbolLogoMap = new Map<string, string>();

  for (const card of cards) {
    reserveToCard.set(card.asset.kaminoReserve, card);
    if (!marketNameByAddr.has(card.asset.kaminoMarket)) {
      marketNameByAddr.set(card.asset.kaminoMarket, card.asset.kaminoMarketName);
    }
    const img = card.asset.imageUrl ?? mintLogoMap.get(card.asset.mint) ?? null;
    if (img && card.asset.symbol) {
      symbolLogoMap.set(card.asset.symbol.toUpperCase(), img);
    }
    for (const br of card.gates.entry.metrics.borrowReserves ?? []) {
      if (!borrowReserveInfo.has(br.reserve)) {
        borrowReserveInfo.set(br.reserve, {
          symbol: br.symbol,
          borrowApyPct: br.borrowApyPct,
          isFixedRate: br.isFixedRate,
        });
      }
    }
  }

  return { reserveToCard, borrowReserveInfo, marketNameByAddr, symbolLogoMap, mintLogoMap };
}

export function normalizeKaminoObligation(
  raw: RawKaminoObligation,
  ctx: CardLookupContext,
): WalletPosition | null {
  const stats = raw.refreshedStats;
  const depositedUsd = Number(stats?.userTotalDeposit ?? 0);
  const borrowedUsd = Number(stats?.userTotalBorrow ?? 0);
  const netValueUsd = Number(stats?.netAccountValue ?? Math.max(0, depositedUsd - borrowedUsd));

  if (!Number.isFinite(depositedUsd) || (depositedUsd < 0.01 && borrowedUsd < 0.01)) {
    return null;
  }

  const tag = Number(raw.obligationTag ?? raw.state?.tag ?? 0);
  const humanTag = humanTagFromNumber(tag, raw.humanTag);
  const marketAddr = raw.state.lendingMarket;
  const marketName = ctx.marketNameByAddr.get(marketAddr) ?? `${marketAddr.slice(0, 6)}…${marketAddr.slice(-4)}`;

  const activeDeposits = (raw.state.deposits ?? []).filter(
    (d) => d.depositReserve && d.depositReserve !== SYSTEM_PROGRAM_ID && d.depositedAmount !== '0',
  );
  const activeBorrows = (raw.state.borrows ?? []).filter(
    (b) => b.borrowReserve && b.borrowReserve !== SYSTEM_PROGRAM_ID && b.borrowedAmountSf !== '0',
  );

  // Allocate refreshedStats USD totals proportionally across legs using on-chain marketValueSf weights
  const depWeights = activeDeposits.map((d) => sfToNumber(d.marketValueSf));
  const depWeightSum = depWeights.reduce((s, v) => s + v, 0);
  const deposits: PositionLeg[] = activeDeposits.map((d, idx) => {
    const share =
      activeDeposits.length === 1
        ? 1
        : depWeightSum > 0
          ? depWeights[idx]! / depWeightSum
          : 1 / Math.max(1, activeDeposits.length);
    const card = ctx.reserveToCard.get(d.depositReserve);
    const brFallback = ctx.borrowReserveInfo.get(d.depositReserve);
    const symbol = card?.asset.symbol ?? brFallback?.symbol ?? `${d.depositReserve.slice(0, 4)}…`;
    const imageUrl =
      (card ? card.asset.imageUrl ?? ctx.mintLogoMap.get(card.asset.mint) ?? null : null) ??
      ctx.symbolLogoMap.get(symbol.toUpperCase()) ??
      null;
    return {
      reserve: d.depositReserve,
      symbol,
      cardId: card?.cardId ?? null,
      imageUrl,
      usdValue: round2(depositedUsd * share),
      apyPct: card?.asset.assetYieldApyPct ?? null,
      routing: card?.routing ?? null,
      exitCoveragePct: card?.headline.exitCoveragePct ?? null,
      sellerSidePoolsUsd: card?.headline.summedPoolsReserveUsd ?? null,
    };
  });

  const borWeights = activeBorrows.map((b) => sfToNumber(b.marketValueSf));
  const borWeightSum = borWeights.reduce((s, v) => s + v, 0);
  const borrows: PositionLeg[] = activeBorrows.map((b, idx) => {
    const share =
      activeBorrows.length === 1
        ? 1
        : borWeightSum > 0
          ? borWeights[idx]! / borWeightSum
          : 1 / Math.max(1, activeBorrows.length);
    const brInfo = ctx.borrowReserveInfo.get(b.borrowReserve);
    const card = ctx.reserveToCard.get(b.borrowReserve);
    const symbol = brInfo?.symbol ?? card?.asset.symbol ?? `${b.borrowReserve.slice(0, 4)}…`;
    const imageUrl =
      (card ? card.asset.imageUrl ?? ctx.mintLogoMap.get(card.asset.mint) ?? null : null) ??
      ctx.symbolLogoMap.get(symbol.toUpperCase()) ??
      null;
    return {
      reserve: b.borrowReserve,
      symbol,
      cardId: card?.cardId ?? null,
      imageUrl,
      usdValue: round2(borrowedUsd * share),
      apyPct: brInfo?.borrowApyPct ?? null,
      routing: null,
      exitCoveragePct: null,
      sellerSidePoolsUsd: null,
    };
  });

  const rawLev = Number(stats?.leverage ?? (netValueUsd > 0 ? depositedUsd / netValueUsd : 1));
  const leverage = Number.isFinite(rawLev) && rawLev >= 1 ? round2(rawLev) : 1;
  const ltvRatio = Number(stats?.loanToValue ?? (depositedUsd > 0 ? borrowedUsd / depositedUsd : 0));
  const ltvPct = Number.isFinite(ltvRatio) ? round2(ltvRatio * 100) : 0;
  const liqRatio = Number(stats?.liquidationLtv ?? 0);
  const liquidationLtvPct = Number.isFinite(liqRatio) && liqRatio > 0 ? round2(liqRatio * 100) : null;

  const isLooped = LOOPED_TAGS.has(tag) || leverage > 1.02 || (borrowedUsd > 1 && ltvPct >= 1);
  const priceDropToLiqPct =
    isLooped && liquidationLtvPct && ltvPct > 0
      ? round2(-((1 - ltvPct / liquidationLtvPct) * 100))
      : null;

  // Estimate live annual profit across deposit & borrow legs
  const hasAnyDepositRate = deposits.some((d) => d.apyPct !== null);
  const grossEarnUsd = deposits.reduce((s, d) => s + (d.apyPct !== null ? (d.usdValue * d.apyPct) / 100 : 0), 0);
  const grossBorrowCostUsd = borrows.reduce(
    (s, b) => s + (b.apyPct !== null ? (b.usdValue * b.apyPct) / 100 : 0),
    0,
  );
  const estAnnualProfitUsd = hasAnyDepositRate ? round2(grossEarnUsd - grossBorrowCostUsd) : null;
  const netApyPct =
    estAnnualProfitUsd !== null && netValueUsd > 0 ? round2((estAnnualProfitUsd / netValueUsd) * 100) : null;

  // Cross-reference rebonka's deterministic exit feasibility across collateral legs
  let exitHealth: RoutingDecision | 'UNSCANNED' = 'UNSCANNED';
  let exitHealthNote = 'Collateral reserve not in >=$100K scan snapshot.';
  const scannedDeps = deposits.filter((d) => d.routing !== null);
  if (scannedDeps.length > 0) {
    const blocked = scannedDeps.find((d) => d.routing === 'BLOCKED');
    const watch = scannedDeps.find((d) => d.routing === 'WATCH');
    if (blocked) {
      exitHealth = 'BLOCKED';
      exitHealthNote = `${blocked.symbol} is BLOCKED on rebonka (${blocked.exitCoveragePct ?? 0}% exit coverage). Plan exit carefully.`;
    } else if (watch) {
      exitHealth = 'WATCH';
      exitHealthNote = `${watch.symbol} is on WATCH (${watch.exitCoveragePct ?? '—'}% seller-side exit coverage).`;
    } else {
      exitHealth = 'HUMAN_REVIEW';
      const primary = scannedDeps[0]!;
      const poolNote =
        primary.sellerSidePoolsUsd !== null
          ? `$${Math.round(primary.sellerSidePoolsUsd).toLocaleString('en-US')} seller-side pools`
          : 'exit pools verified';
      exitHealthNote = `Passes hard exit checks (${poolNote}).`;
    }
  }

  const primaryDep = deposits[0];
  return {
    obligationAddress: raw.obligationAddress,
    kaminoMarket: marketAddr,
    kaminoMarketName: marketName,
    obligationTag: tag,
    humanTag,
    positionType: isLooped ? 'looped' : 'unleveraged',
    primaryCardId: primaryDep?.cardId ?? null,
    primarySymbol: primaryDep?.symbol ?? 'Unknown',
    primaryImageUrl: primaryDep?.imageUrl ?? null,
    depositedUsd: round2(depositedUsd),
    borrowedUsd: round2(borrowedUsd),
    netValueUsd: round2(netValueUsd),
    leverage,
    ltvPct,
    liquidationLtvPct,
    priceDropToLiqPct,
    netApyPct,
    estAnnualProfitUsd,
    exitHealth,
    exitHealthNote,
    deposits,
    borrows,
    kaminoUrl:
      isLooped
        ? `https://app.kamino.finance/multiply`
        : `https://app.kamino.finance/lending`,
  };
}

export async function fetchWalletKaminoPositions(params: {
  walletAddress: string;
  cards: FeasibilityCard[];
  mintLogoMap: Map<string, string>;
  kaminoApiBaseUrl?: string;
  concurrency?: number;
}): Promise<WalletPositionsReport> {
  const {
    walletAddress,
    cards,
    mintLogoMap,
    kaminoApiBaseUrl = 'https://api.kamino.finance',
    concurrency = 12,
  } = params;

  const ctx = buildCardLookupContext(cards, mintLogoMap);
  const uniqueMarkets = [...new Set(cards.map((c) => c.asset.kaminoMarket))];
  const baseUrl = kaminoApiBaseUrl.replace(/\/$/, '');
  const rawObligations: RawKaminoObligation[] = [];

  let cursor = 0;
  const workers = Array.from({ length: Math.min(concurrency, Math.max(1, uniqueMarkets.length)) }, async () => {
    while (cursor < uniqueMarkets.length) {
      const mkt = uniqueMarkets[cursor++]!;
      try {
        const res = await fetch(`${baseUrl}/kamino-market/${mkt}/users/${walletAddress}/obligations`, {
          headers: { accept: 'application/json' },
        });
        if (!res.ok) continue;
        const arr = (await res.json()) as RawKaminoObligation[];
        if (Array.isArray(arr)) {
          for (const item of arr) rawObligations.push(item);
        }
      } catch {
        // Ignore single-market transient timeout so the rest of the portfolio loads cleanly.
      }
    }
  });
  await Promise.all(workers);

  const positions = rawObligations
    .map((o) => normalizeKaminoObligation(o, ctx))
    .filter((p): p is WalletPosition => p !== null)
    .sort((a, b) => b.netValueUsd - a.netValueUsd);

  const totalDepositedUsd = round2(positions.reduce((s, p) => s + p.depositedUsd, 0));
  const totalBorrowedUsd = round2(positions.reduce((s, p) => s + p.borrowedUsd, 0));
  const totalNetValueUsd = round2(positions.reduce((s, p) => s + p.netValueUsd, 0));
  const loopedCount = positions.filter((p) => p.positionType === 'looped').length;
  const unleveragedCount = positions.filter((p) => p.positionType === 'unleveraged').length;
  const atRiskCount = positions.filter((p) => p.exitHealth === 'BLOCKED' || p.exitHealth === 'WATCH').length;

  const withProfit = positions.filter((p) => p.estAnnualProfitUsd !== null);
  const estAnnualProfitUsd =
    withProfit.length > 0 ? round2(withProfit.reduce((s, p) => s + (p.estAnnualProfitUsd ?? 0), 0)) : null;
  const weightedNetApyPct =
    estAnnualProfitUsd !== null && totalNetValueUsd > 0
      ? round2((estAnnualProfitUsd / totalNetValueUsd) * 100)
      : null;

  return {
    schemaVersion: 'rebonka-positions-v1',
    generatedAt: new Date().toISOString(),
    attribution: 'Powered by CoinGecko API',
    walletAddress,
    marketsScanned: uniqueMarkets.length,
    summary: {
      activeCount: positions.length,
      loopedCount,
      unleveragedCount,
      atRiskCount,
      totalDepositedUsd,
      totalBorrowedUsd,
      totalNetValueUsd,
      weightedNetApyPct,
      estAnnualProfitUsd,
    },
    positions,
  };
}
