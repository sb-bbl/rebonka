import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CoinGeckoClient } from '../clients/coingecko.js';
import { KaminoClient } from '../clients/kamino.js';
import { ThresholdsConfig } from '../config/thresholds.js';
import { ReceiptRecorder } from '../receipts/recorder.js';
import { maxLeverageFromLtv, netLoopApyPct, round2 } from './math.js';
import { FeasibilityCard, GateStatus } from './types.js';

export interface ReplayTarget {
  cardId: string;
  symbol: string;
  mint: string;
  imageUrl?: string | null;
  kaminoMarket: string;
  kaminoMarketName: string;
  collateralReserve: string;
  borrowReserve: string;
  borrowSymbol: string;
  defaultMaxLtv?: number;
}

export const ONYC_REPLAY_TARGET: ReplayTarget = {
  cardId: 'ONyc_47tfyE',
  symbol: 'ONyc',
  mint: '5Y8NV33Vv7WbnLfq3zBcKSdYPrk7g2KoiQoe7M2tcxp5',
  kaminoMarket: '47tfyEG9SsdEnUm9cw5kY9BXngQGqu3LBoop9j5uTAv8',
  kaminoMarketName: 'OnRe Market',
  collateralReserve: '6ZxkBSJEqsXA3Kdm2PDAzHLUdPTPUK93Lf4bAezec1UQ',
  borrowReserve: 'AYL4LMc4ZCVyq3Z7XPJGWDM4H9PiWjqXAAuuHBEGVR2Z',
  borrowSymbol: 'USDC',
  defaultMaxLtv: 0.66,
};

export function replayTargetFromCard(card: FeasibilityCard): ReplayTarget | null {
  const primaryBorrow = card.gates.entry.metrics.borrowReserves[0];
  if (!primaryBorrow) return null;
  return {
    cardId: card.cardId,
    symbol: card.asset.symbol,
    mint: card.asset.mint,
    imageUrl: card.asset.imageUrl ?? null,
    kaminoMarket: card.asset.kaminoMarket,
    kaminoMarketName: card.asset.kaminoMarketName,
    collateralReserve: card.asset.kaminoReserve,
    borrowReserve: primaryBorrow.reserve,
    borrowSymbol: primaryBorrow.symbol,
    defaultMaxLtv: card.asset.maxLtv,
  };
}

export interface ReplayDay {
  date: string;
  collateralUsd: number;
  assetYieldApyPct: number | null;
  borrowSupplyUsd: number;
  borrowUsedUsd: number;
  freeBorrowLiquidityUsd: number;
  utilizationPct: number;
  borrowApyPct: number;
  netLoopApyAtMaxLtvPct: number | null;
  positiveCarry: boolean | null;
  poolVolumeUsd: number | null;
  poolDailyWickPct: number | null;
  entryStatus: GateStatus;
  entryReasons: string[];
  exitWickStatus: GateStatus;
}

export interface ReplayAlertEvent {
  date: string;
  gate: 'ENTRY' | 'EXIT_WICK';
  from: GateStatus;
  to: GateStatus;
  freeBorrowLiquidityUsd: number;
  utilizationPct: number;
  borrowApyPct: number;
  reason: string;
}

export interface ReplayReport {
  schemaVersion: 'rebonka-replay-v1';
  generatedAt: string;
  attribution: 'Powered by CoinGecko API';
  asset: ReplayTarget;
  mainPoolAddress: string | null;
  daysRequested: number;
  daysReplayed: number;
  windowStart: string | null;
  windowEnd: string | null;
  summary: {
    positiveCarryDays: number;
    positiveCarryPct: number;
    entryBlockedDays: number;
    entryBlockedPct: number;
    entryWarnDays: number;
    entryPassDays: number;
    minFreeLiquidityUsd: number;
    peakBorrowApyPct: number;
    peakUtilizationPct: number;
    wickAlertDays: number;
    worstWickPct: number | null;
    totalAlertsTriggered: number;
  };
  alerts: ReplayAlertEvent[];
  timeline: ReplayDay[];
  receiptsCount: number;
}

function num(v: string | number | null | undefined): number {
  if (v === null || v === undefined) return 0;
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

export async function runAssetReplay(deps: {
  target: ReplayTarget;
  cg: CoinGeckoClient;
  kamino: KaminoClient;
  recorder: ReceiptRecorder;
  thresholds: ThresholdsConfig;
  days?: number;
  persistFilePath?: string;
}): Promise<ReplayReport> {
  const { target, cg, kamino, recorder, thresholds } = deps;
  const days = deps.days ?? 90;
  const end = new Date();
  const start = new Date(end.getTime() - days * 24 * 3600 * 1000);

  const [collatHistEnv, borrowHistEnv, poolsEnv] = await Promise.all([
    kamino.getReserveHistory(target.kaminoMarket, target.collateralReserve, {
      start: start.toISOString(),
      end: end.toISOString(),
      frequency: 'day',
    }),
    kamino.getReserveHistory(target.kaminoMarket, target.borrowReserve, {
      start: start.toISOString(),
      end: end.toISOString(),
      frequency: 'day',
    }),
    cg.getTokenPools(target.mint).catch(() => null),
  ]);

  const sortedPools = poolsEnv
    ? [...poolsEnv.data.data].sort(
        (a, b) => num(b.attributes.reserve_in_usd) - num(a.attributes.reserve_in_usd),
      )
    : [];
  const mainPool = sortedPools[0] ?? null;

  // Map daily CoinGecko OHLCV by YYYY-MM-DD (no lookahead!)
  const ohlcvByDate = new Map<string, { wickPct: number; volumeUsd: number }>();
  if (mainPool) {
    try {
      const quoteId = mainPool.relationships?.quote_token?.data?.id ?? '';
      const side = quoteId.endsWith(target.mint) ? 'quote' : 'base';
      const ohlcvEnv = await cg.getPoolOhlcv(mainPool.attributes.address, 'day', {
        limit: Math.min(days + 5, 180),
        token: side,
      });
      for (const [tsSec, open, , low, close, volumeUsd] of ohlcvEnv.data.data.attributes.ohlcv_list) {
        const dateStr = new Date(tsSec * 1000).toISOString().slice(0, 10);
        const ref = (open + close) / 2;
        const wickPct = ref > 0 ? round2(((low - ref) / ref) * 100) : 0;
        ohlcvByDate.set(dateStr, { wickPct, volumeUsd: round2(volumeUsd) });
      }
    } catch {
      // Pool OHLCV unavailable
    }
  }

  // Index collateral history by YYYY-MM-DD
  const collatByDate = new Map<
    string,
    { collateralUsd: number; yieldApyPct: number | null; maxLtv: number }
  >();
  for (const pt of collatHistEnv.data.history) {
    const dateStr = pt.timestamp.slice(0, 10);
    const intrinsic = pt.metrics.assetYieldApy ? num(pt.metrics.assetYieldApy) * 100 : 0;
    const supply = pt.metrics.supplyInterestAPY ? num(pt.metrics.supplyInterestAPY) * 100 : 0;
    collatByDate.set(dateStr, {
      collateralUsd: Math.round(num(pt.metrics.depositTvl)),
      yieldApyPct: round2(intrinsic > 0 ? intrinsic : supply),
      maxLtv: pt.metrics.loanToValue || target.defaultMaxLtv || 0.75,
    });
  }

  const timeline: ReplayDay[] = [];
  const alerts: ReplayAlertEvent[] = [];
  let prevEntryStatus: GateStatus | null = null;
  let prevWickStatus: GateStatus | null = null;

  for (const pt of borrowHistEnv.data.history) {
    const date = pt.timestamp.slice(0, 10);
    const m = pt.metrics;
    const supplyUsd = Math.round(num(m.depositTvl));
    const borrowUsd = Math.round(num(m.borrowTvl));
    const freeUsd =
      m.actualAvailableLiquidityUsd !== undefined
        ? Math.round(num(m.actualAvailableLiquidityUsd))
        : Math.max(0, supplyUsd - borrowUsd);
    const utilizationPct = supplyUsd > 0 ? round2((borrowUsd / supplyUsd) * 100) : 0;
    const grossBorrow = num(m.borrowInterestAPY);
    const rewardsBorrow = num(m.borrowRewardsApy);
    const borrowApyPct = round2(Math.max(0, (grossBorrow - rewardsBorrow) * 100));

    const coll = collatByDate.get(date);
    const collateralUsd = coll?.collateralUsd ?? 0;
    const yieldApyPct = coll?.yieldApyPct ?? null;
    const maxLev = maxLeverageFromLtv(coll?.maxLtv ?? target.defaultMaxLtv ?? 0.75);
    const netLoop =
      yieldApyPct !== null ? netLoopApyPct(maxLev, yieldApyPct, borrowApyPct) : null;
    const positiveCarry = netLoop !== null ? netLoop > 0 : null;

    const cgDay = ohlcvByDate.get(date);

    // Deterministic Entry Gate evaluation using config/thresholds.json
    const entryReasons: string[] = [];
    let entryStatus: GateStatus = 'PASS';

    if (freeUsd < thresholds.entry.blockedFreeBorrowLiquidityUsd) {
      entryStatus = 'BLOCKED';
      entryReasons.push(
        `free ${target.borrowSymbol} $${freeUsd.toLocaleString('en-US')} < $${thresholds.entry.blockedFreeBorrowLiquidityUsd.toLocaleString('en-US')}`,
      );
    } else if (freeUsd < thresholds.entry.warnFreeBorrowLiquidityUsd) {
      entryStatus = 'WARN';
      entryReasons.push(
        `free ${target.borrowSymbol} $${freeUsd.toLocaleString('en-US')} < $${thresholds.entry.warnFreeBorrowLiquidityUsd.toLocaleString('en-US')}`,
      );
    }

    if (utilizationPct >= thresholds.entry.blockedBorrowUtilizationPct) {
      entryStatus = 'BLOCKED';
      entryReasons.push(`utilization ${utilizationPct}% >= ${thresholds.entry.blockedBorrowUtilizationPct}%`);
    } else if (utilizationPct >= thresholds.entry.warnBorrowUtilizationPct && entryStatus === 'PASS') {
      entryStatus = 'WARN';
      entryReasons.push(`utilization ${utilizationPct}% >= ${thresholds.entry.warnBorrowUtilizationPct}%`);
    }

    // Deterministic Exit Wick check from CoinGecko OHLCV
    let exitWickStatus: GateStatus = 'PASS';
    if (cgDay && cgDay.wickPct <= thresholds.exit.warnWorst90dWickPct) {
      exitWickStatus = 'WARN';
    }

    if (prevEntryStatus !== null && entryStatus !== prevEntryStatus) {
      alerts.push({
        date,
        gate: 'ENTRY',
        from: prevEntryStatus,
        to: entryStatus,
        freeBorrowLiquidityUsd: freeUsd,
        utilizationPct,
        borrowApyPct,
        reason:
          entryReasons.length > 0
            ? entryReasons.join('; ')
            : `free ${target.borrowSymbol} recovered to $${freeUsd.toLocaleString('en-US')} (util ${utilizationPct}%)`,
      });
    }
    if (prevWickStatus !== null && exitWickStatus === 'WARN' && prevWickStatus !== 'WARN') {
      alerts.push({
        date,
        gate: 'EXIT_WICK',
        from: prevWickStatus,
        to: exitWickStatus,
        freeBorrowLiquidityUsd: freeUsd,
        utilizationPct,
        borrowApyPct,
        reason: `CoinGecko pool OHLCV wick ${cgDay?.wickPct}% (<= ${thresholds.exit.warnWorst90dWickPct}%)`,
      });
    }

    prevEntryStatus = entryStatus;
    prevWickStatus = exitWickStatus;

    timeline.push({
      date,
      collateralUsd,
      assetYieldApyPct: yieldApyPct,
      borrowSupplyUsd: supplyUsd,
      borrowUsedUsd: borrowUsd,
      freeBorrowLiquidityUsd: freeUsd,
      utilizationPct,
      borrowApyPct,
      netLoopApyAtMaxLtvPct: netLoop,
      positiveCarry,
      poolVolumeUsd: cgDay?.volumeUsd ?? null,
      poolDailyWickPct: cgDay?.wickPct ?? null,
      entryStatus,
      entryReasons,
      exitWickStatus,
    });
  }

  const totalDays = timeline.length;
  const positiveCarryDays = timeline.filter((d) => d.positiveCarry === true).length;
  const entryBlockedDays = timeline.filter((d) => d.entryStatus === 'BLOCKED').length;
  const entryWarnDays = timeline.filter((d) => d.entryStatus === 'WARN').length;
  const entryPassDays = timeline.filter((d) => d.entryStatus === 'PASS').length;
  const wickAlertDays = timeline.filter((d) => d.exitWickStatus === 'WARN').length;
  const worstWickPct = timeline.reduce<number | null>((min, d) => {
    if (d.poolDailyWickPct === null) return min;
    return min === null || d.poolDailyWickPct < min ? d.poolDailyWickPct : min;
  }, null);

  const report: ReplayReport = {
    schemaVersion: 'rebonka-replay-v1',
    generatedAt: end.toISOString(),
    attribution: 'Powered by CoinGecko API',
    asset: target,
    mainPoolAddress: mainPool?.attributes.address ?? null,
    daysRequested: days,
    daysReplayed: totalDays,
    windowStart: timeline[0]?.date ?? null,
    windowEnd: timeline[timeline.length - 1]?.date ?? null,
    summary: {
      positiveCarryDays,
      positiveCarryPct: totalDays > 0 ? round2((positiveCarryDays / totalDays) * 100) : 0,
      entryBlockedDays,
      entryBlockedPct: totalDays > 0 ? round2((entryBlockedDays / totalDays) * 100) : 0,
      entryWarnDays,
      entryPassDays,
      minFreeLiquidityUsd:
        timeline.length > 0
          ? timeline.reduce(
              (min, d) => Math.min(min, d.freeBorrowLiquidityUsd),
              Number.POSITIVE_INFINITY,
            )
          : 0,
      peakBorrowApyPct: timeline.reduce((max, d) => Math.max(max, d.borrowApyPct), 0),
      peakUtilizationPct: timeline.reduce((max, d) => Math.max(max, d.utilizationPct), 0),
      wickAlertDays,
      worstWickPct,
      totalAlertsTriggered: alerts.length,
    },
    alerts,
    timeline,
    receiptsCount: recorder.list().length,
  };

  if (deps.persistFilePath) {
    mkdirSync(join(deps.persistFilePath, '..'), { recursive: true });
    writeFileSync(deps.persistFilePath, JSON.stringify(report, null, 2), 'utf8');
  }

  return report;
}

export async function runOnycReplay(deps: {
  cg: CoinGeckoClient;
  kamino: KaminoClient;
  recorder: ReceiptRecorder;
  thresholds: ThresholdsConfig;
  days?: number;
  persistOutDir?: string;
}): Promise<ReplayReport> {
  return runAssetReplay({
    target: ONYC_REPLAY_TARGET,
    cg: deps.cg,
    kamino: deps.kamino,
    recorder: deps.recorder,
    thresholds: deps.thresholds,
    days: deps.days,
    persistFilePath: deps.persistOutDir
      ? join(deps.persistOutDir, 'replay-onyc-90d.json')
      : undefined,
  });
}
