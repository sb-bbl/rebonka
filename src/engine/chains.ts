import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { FeasibilityCard, GateStatus } from './types.js';
import { round2 } from './math.js';

export type FxRiskClass = 'LOW_SAME_PEG' | 'MEDIUM_CORRELATED' | 'HIGH_CROSS_ASSET';

export interface MatryoshkaLeg {
  step: 1 | 2;
  cardId: string;
  symbol: string;
  kaminoMarket: string;
  kaminoMarketName: string;
  collateralYieldApyPct: number;
  maxLtv: number;
  usedLtv: number;
  liquidationThreshold: number | null;
  liqDropBufferPct: number | null;
  borrowSymbol: string | null;
  borrowApyPct: number | null;
  borrowAvailableUsd: number | null;
  exitCoveragePct: number | null;
  solanaPoolsUsd: number;
  kaminoCollateralUsd: number;
  routing: string;
  accessStatus: GateStatus;
  entryStatus: GateStatus;
  exitStatus: GateStatus;
}

export interface MatryoshkaChain {
  id: string;
  title: string;
  strategyType: 'CROSS_MARKET_2HOP';
  /** Overall safety: SAFE (both legs HUMAN_REVIEW), WATCH (no blockers, >=1 WATCH), BLOCKED (any leg BLOCKED) */
  verdict: 'SAFE' | 'WATCH' | 'BLOCKED';
  fxRisk: FxRiskClass;
  fxRiskReason: string;
  leg1: MatryoshkaLeg;
  leg2: MatryoshkaLeg;
  /** Effective capital multiplier across Leg 1 + Leg 2: 1 + ltv1 */
  effectiveExposureMultiple: number;
  /** Pure deterministic combined Net APY (%) on initial equity = y1 + ltv1 * (y2 - b1) */
  combinedNetApyPct: number;
  /** Standalone hold APY of Leg 1 for comparison */
  leg1StandaloneApyPct: number;
  /** Incremental APY gained by adding Leg 2 = ltv1 * (y2 - b1) */
  incrementalSpreadApyPct: number;
  /** Safe max initial deposit (USD) across all 3 bottlenecks: Leg 1 exit, Leg 1 borrow, Leg 2 exit */
  safeMaxDepositUsd: number;
  bottleneck: string;
  /** Weakest Exit Coverage % across both legs */
  weakestExitCoveragePct: number;
  weakestLeg: 'LEG_1' | 'LEG_2';
  /** Why blocked or cautioned */
  verdictReason: string;
  /** Example step-by-step numbers for $100K deposit */
  example100k: {
    depositUsd: number;
    leg1BorrowUsd: number;
    leg2DepositUsd: number;
    annualProfitUsd: number;
    monthlyProfitUsd: number;
  };
}

export interface ChainsReport {
  generatedAt: string;
  attribution: 'Powered by CoinGecko API';
  ltvSafetyFactor: number;
  cardsAnalyzed: number;
  totalChainsFound: number;
  safeChainsCount: number;
  watchChainsCount: number;
  trapChainsCount: number;
  safeChains: MatryoshkaChain[];
  lowFxSafeChains: MatryoshkaChain[];
  watchChains: MatryoshkaChain[];
  trapChains: MatryoshkaChain[];
}

const STABLE_TOKENS = new Set([
  'USDC', 'USDT', 'PYUSD', 'USDG', 'USDS', 'CASH', 'USD1', 'USX',
  'SYRUPUSDC', 'PST', 'REUSD', 'NOPAL', 'ONYC', 'SRONYC', 'AUTO',
  'PRIME', 'EUROP', 'WYLDS', 'MF-ONE',
]);

const SOL_FAMILY = new Set([
  'SOL', 'WSOL', 'JITOSOL', 'JUPSOL', 'MSOL', 'BSOL', 'HSOL', 'VSOL',
  'DSOL', 'JSOL', 'PSOL', 'INF', 'BONKSOL', 'STRONGSOL', 'PICOSOL',
  'STKESOL', 'LANTENRSOL', 'LANTERNSOL', 'DFDVSOL', 'ASOL', 'RKUSOL',
  'EZSOL', 'KYSOL',
]);

const BTC_FAMILY = new Set(['BTC', 'WBTC', 'CBBTC', 'FBTC', 'ZBTC', 'TBTC']);

function assetFamily(symbol: string): 'STABLE_RWA' | 'SOL' | 'BTC' | 'OTHER' {
  const s = symbol.toUpperCase().replace(/^PT-/, '');
  if (STABLE_TOKENS.has(s) || s.includes('USD') || s.includes('ONYC')) return 'STABLE_RWA';
  if (SOL_FAMILY.has(s) || s.endsWith('SOL')) return 'SOL';
  if (BTC_FAMILY.has(s) || s.includes('BTC')) return 'BTC';
  return 'OTHER';
}

function classifyFxRisk(
  leg1Collat: string,
  leg1Borrow: string,
  leg2Collat: string,
): { fxRisk: FxRiskClass; reason: string } {
  const f1 = assetFamily(leg1Collat);
  const fb = assetFamily(leg1Borrow);
  const f2 = assetFamily(leg2Collat);

  if (f1 === fb && fb === f2 && f1 !== 'OTHER') {
    return {
      fxRisk: 'LOW_SAME_PEG',
      reason: `All legs share the same ${f1 === 'STABLE_RWA' ? 'USD/stable' : f1} peg — minimal FX liquidation risk.`,
    };
  }
  if (fb === f2 && fb !== 'OTHER') {
    return {
      fxRisk: 'MEDIUM_CORRELATED',
      reason: `Borrowed ${leg1Borrow} matches Leg 2 (${leg2Collat}) peg, but Leg 1 (${leg1Collat}) floats vs ${leg1Borrow} debt.`,
    };
  }
  return {
    fxRisk: 'HIGH_CROSS_ASSET',
    reason: `Cross-asset mismatch: ${leg1Collat} collateral vs ${leg1Borrow} debt into ${leg2Collat} — price divergence can trigger liquidation.`,
  };
}

function safeDexCapUsd(card: FeasibilityCard): number {
  if (card.gates.exit.status === 'BLOCKED') return 0;
  const pools = card.gates.exit.metrics.summedPoolsReserveUsd;
  if (pools < 25_000) return 0;
  return Math.floor(pools * 0.25);
}

/**
 * Discovers and ranks 2-hop cross-market "Matryoshka" chains across all scanned Kamino cards:
 *   Leg 1: Deposit Asset A in Market 1 -> Borrow Asset B at rate b1 (using ltv1 = maxLtv1 * safetyFactor)
 *   Leg 2: Swap/bridge Asset B into Asset C -> Deposit Asset C in Market 2 (earning yield y2)
 *
 * Combined Net APY on initial equity:
 *   NetAPY = y1 + ltv1 * (y2 - b1)
 *
 * Bottleneck-aware Safe Max Deposit:
 *   min(
 *     Leg 1 safe DEX exit cap,
 *     Leg 1 free borrow liquidity / ltv1,
 *     Leg 2 safe DEX exit cap / ltv1
 *   )
 */
export function buildMatryoshkaChains(
  cards: FeasibilityCard[],
  options?: { ltvSafetyFactor?: number; maxPerBucket?: number },
): ChainsReport {
  const safety = Math.min(0.95, Math.max(0.3, options?.ltvSafetyFactor ?? 0.75));
  const maxPerBucket = options?.maxPerBucket ?? 25;

  // Only consider cards with known yield APY and meaningful collateral
  const usable = cards.filter(
    (c) =>
      c.asset.assetYieldApyPct !== null &&
      c.headline.kaminoCollateralUsd >= 100_000 &&
      c.asset.maxLtv > 0,
  );

  const safeChains: MatryoshkaChain[] = [];
  const watchChains: MatryoshkaChain[] = [];
  const trapChains: MatryoshkaChain[] = [];

  for (const leg1Card of usable) {
    const y1 = leg1Card.asset.assetYieldApyPct!;
    const usedLtv1 = Number((leg1Card.asset.maxLtv * safety).toFixed(3));
    if (usedLtv1 <= 0.1) continue;

    // Pick best borrow reserve on Leg 1 (with > $100K free liquidity and valid borrow APY)
    const borrowOptions = leg1Card.gates.entry.metrics.borrowReserves
      .filter((b) => b.availableUsd >= 100_000 && b.borrowApyPct > 0 && b.borrowApyPct < 25)
      .sort((a, b) => a.borrowApyPct - b.borrowApyPct);

    const bestBorrow = borrowOptions[0];
    if (!bestBorrow) continue;

    const b1 = bestBorrow.borrowApyPct;

    for (const leg2Card of usable) {
      // Skip identical (market + asset)
      if (
        leg1Card.asset.kaminoMarket === leg2Card.asset.kaminoMarket &&
        leg1Card.asset.mint === leg2Card.asset.mint
      ) {
        continue;
      }
      // Skip same symbol in another market unless it meaningfully increases yield
      const y2 = leg2Card.asset.assetYieldApyPct!;
      const spread2 = y2 - b1;
      // Only include chains where Leg 2 actually earns MORE than Leg 1's borrow cost (positive incremental carry!)
      if (spread2 <= 0.25) continue;

      const incrementalSpreadApyPct = round2(usedLtv1 * spread2);
      const combinedNetApyPct = round2(y1 + incrementalSpreadApyPct);
      if (combinedNetApyPct <= y1 + 0.2) continue;

      // Classify verdict across both legs
      let verdict: 'SAFE' | 'WATCH' | 'BLOCKED' = 'SAFE';
      if (leg1Card.routing === 'BLOCKED' || leg2Card.routing === 'BLOCKED') {
        verdict = 'BLOCKED';
      } else if (leg1Card.routing === 'WATCH' || leg2Card.routing === 'WATCH') {
        verdict = 'WATCH';
      }

      // Compute safe max deposit across all 3 bottlenecks
      const leg1DexCap = safeDexCapUsd(leg1Card);
      const leg1BorrowCap = Math.floor(bestBorrow.availableUsd / usedLtv1);
      const leg2DexCap = safeDexCapUsd(leg2Card);
      const leg2ScaledCap = Math.floor(leg2DexCap / usedLtv1);

      const safeMaxDepositUsd =
        verdict === 'BLOCKED'
          ? 0
          : Math.min(leg1DexCap, leg1BorrowCap, leg2ScaledCap);

      let bottleneck = '';
      if (verdict === 'BLOCKED') {
        const badLeg = leg2Card.routing === 'BLOCKED' ? leg2Card : leg1Card;
        bottleneck = `${badLeg.asset.symbol} (${badLeg.asset.kaminoMarketName}) is BLOCKED`;
      } else if (safeMaxDepositUsd === leg1DexCap) {
        bottleneck = `Leg 1 DEX exit (${leg1Card.asset.symbol}: 25% of $${Math.round(leg1Card.gates.exit.metrics.summedPoolsReserveUsd).toLocaleString('en-US')})`;
      } else if (safeMaxDepositUsd === leg2ScaledCap) {
        bottleneck = `Leg 2 DEX exit (${leg2Card.asset.symbol}: 25% of $${Math.round(leg2Card.gates.exit.metrics.summedPoolsReserveUsd).toLocaleString('en-US')})`;
      } else {
        bottleneck = `Leg 1 free ${bestBorrow.symbol} borrow ($${bestBorrow.availableUsd.toLocaleString('en-US')})`;
      }

      const cov1 = leg1Card.headline.exitCoveragePct ?? 0;
      const cov2 = leg2Card.headline.exitCoveragePct ?? 0;
      const weakestExitCoveragePct = round2(Math.min(cov1, cov2));
      const weakestLeg = cov1 <= cov2 ? 'LEG_1' : 'LEG_2';

      const liqT1 = leg1Card.gates.exit.metrics.liquidationThreshold;
      const liqDrop1 = liqT1 ? round2(-((1 - usedLtv1 / liqT1) * 100)) : null;

      const fx = classifyFxRisk(leg1Card.asset.symbol, bestBorrow.symbol, leg2Card.asset.symbol);

      const deposit100k = 100_000;
      const leg1Borrow100k = Math.round(deposit100k * usedLtv1);
      const annualProfit100k = Math.round(deposit100k * (combinedNetApyPct / 100));

      let verdictReason = '';
      if (verdict === 'SAFE') {
        verdictReason = `Both legs pass hard gates. Earn +${incrementalSpreadApyPct}% extra APY via ${bestBorrow.symbol} (${b1}%) → ${leg2Card.asset.symbol} (${y2}%).`;
      } else if (verdict === 'WATCH') {
        const wLeg = leg2Card.routing === 'WATCH' ? leg2Card : leg1Card;
        verdictReason = `Positive spread (+${incrementalSpreadApyPct}%), but ${wLeg.asset.symbol} has unverified native Solana issuer redemption (Watch).`;
      } else {
        const bLeg = leg2Card.routing === 'BLOCKED' ? leg2Card : leg1Card;
        verdictReason = `Trap! Paper APY is ${combinedNetApyPct}%, but ${bLeg.asset.symbol} is BLOCKED (exit coverage ${bLeg.headline.exitCoveragePct ?? 0}%). You cannot unwind cleanly.`;
      }

      const chain: MatryoshkaChain = {
        id: `${leg1Card.cardId}__${bestBorrow.symbol}__${leg2Card.cardId}`,
        title: `${leg1Card.asset.symbol} → borrow ${bestBorrow.symbol} → ${leg2Card.asset.symbol}`,
        strategyType: 'CROSS_MARKET_2HOP',
        verdict,
        fxRisk: fx.fxRisk,
        fxRiskReason: fx.reason,
        leg1: {
          step: 1,
          cardId: leg1Card.cardId,
          symbol: leg1Card.asset.symbol,
          kaminoMarket: leg1Card.asset.kaminoMarket,
          kaminoMarketName: leg1Card.asset.kaminoMarketName,
          collateralYieldApyPct: y1,
          maxLtv: leg1Card.asset.maxLtv,
          usedLtv: usedLtv1,
          liquidationThreshold: liqT1,
          liqDropBufferPct: liqDrop1,
          borrowSymbol: bestBorrow.symbol,
          borrowApyPct: b1,
          borrowAvailableUsd: bestBorrow.availableUsd,
          exitCoveragePct: leg1Card.headline.exitCoveragePct,
          solanaPoolsUsd: leg1Card.gates.exit.metrics.summedPoolsReserveUsd,
          kaminoCollateralUsd: leg1Card.headline.kaminoCollateralUsd,
          routing: leg1Card.routing,
          accessStatus: leg1Card.gates.access.status,
          entryStatus: leg1Card.gates.entry.status,
          exitStatus: leg1Card.gates.exit.status,
        },
        leg2: {
          step: 2,
          cardId: leg2Card.cardId,
          symbol: leg2Card.asset.symbol,
          kaminoMarket: leg2Card.asset.kaminoMarket,
          kaminoMarketName: leg2Card.asset.kaminoMarketName,
          collateralYieldApyPct: y2,
          maxLtv: leg2Card.asset.maxLtv,
          usedLtv: 0,
          liquidationThreshold: leg2Card.gates.exit.metrics.liquidationThreshold,
          liqDropBufferPct: null,
          borrowSymbol: null,
          borrowApyPct: null,
          borrowAvailableUsd: null,
          exitCoveragePct: leg2Card.headline.exitCoveragePct,
          solanaPoolsUsd: leg2Card.gates.exit.metrics.summedPoolsReserveUsd,
          kaminoCollateralUsd: leg2Card.headline.kaminoCollateralUsd,
          routing: leg2Card.routing,
          accessStatus: leg2Card.gates.access.status,
          entryStatus: leg2Card.gates.entry.status,
          exitStatus: leg2Card.gates.exit.status,
        },
        effectiveExposureMultiple: round2(1 + usedLtv1),
        combinedNetApyPct,
        leg1StandaloneApyPct: y1,
        incrementalSpreadApyPct,
        safeMaxDepositUsd,
        bottleneck,
        weakestExitCoveragePct,
        weakestLeg,
        verdictReason,
        example100k: {
          depositUsd: deposit100k,
          leg1BorrowUsd: leg1Borrow100k,
          leg2DepositUsd: leg1Borrow100k,
          annualProfitUsd: annualProfit100k,
          monthlyProfitUsd: Math.round(annualProfit100k / 12),
        },
      };

      if (verdict === 'SAFE') safeChains.push(chain);
      else if (verdict === 'WATCH') watchChains.push(chain);
      else trapChains.push(chain);
    }
  }

  // Deduplicate by (leg1 symbol + borrow + leg2 symbol), keeping highest safeMaxDeposit / combinedNetApy
  const dedupeSort = (arr: MatryoshkaChain[], preferSafeCap: boolean) => {
    const bestByPair = new Map<string, MatryoshkaChain>();
    for (const c of arr) {
      const key = `${c.leg1.symbol}_${c.leg1.borrowSymbol}_${c.leg2.symbol}`;
      const existing = bestByPair.get(key);
      if (
        !existing ||
        (preferSafeCap
          ? c.combinedNetApyPct > existing.combinedNetApyPct && c.safeMaxDepositUsd >= 25_000
          : c.combinedNetApyPct > existing.combinedNetApyPct)
      ) {
        bestByPair.set(key, c);
      }
    }
    return Array.from(bestByPair.values())
      .sort((a, b) => {
        // Prioritize chains with >= $25K safe cap first for SAFE/WATCH
        if (preferSafeCap) {
          const aBig = a.safeMaxDepositUsd >= 25_000 ? 1 : 0;
          const bBig = b.safeMaxDepositUsd >= 25_000 ? 1 : 0;
          if (aBig !== bBig) return bBig - aBig;
        }
        return b.combinedNetApyPct - a.combinedNetApyPct;
      })
      .slice(0, maxPerBucket);
  };

  const topSafe = dedupeSort(safeChains, true);
  const topLowFxSafe = dedupeSort(
    safeChains.filter((c) => c.fxRisk === 'LOW_SAME_PEG'),
    true,
  );
  const topWatch = dedupeSort(watchChains, true);
  const topTraps = dedupeSort(trapChains, false);

  return {
    generatedAt: new Date().toISOString(),
    attribution: 'Powered by CoinGecko API',
    ltvSafetyFactor: safety,
    cardsAnalyzed: usable.length,
    totalChainsFound: safeChains.length + watchChains.length + trapChains.length,
    safeChainsCount: safeChains.length,
    watchChainsCount: watchChains.length,
    trapChainsCount: trapChains.length,
    safeChains: topSafe,
    lowFxSafeChains: topLowFxSafe,
    watchChains: topWatch,
    trapChains: topTraps,
  };
}

export function loadAllCardsFromDir(cardsDir: string): FeasibilityCard[] {
  if (!existsSync(cardsDir)) return [];
  const files = readdirSync(cardsDir).filter((f) => f.endsWith('.json'));
  const cards: FeasibilityCard[] = [];
  for (const f of files) {
    try {
      cards.push(JSON.parse(readFileSync(join(cardsDir, f), 'utf8')) as FeasibilityCard);
    } catch {
      // ignore malformed
    }
  }
  return cards;
}
