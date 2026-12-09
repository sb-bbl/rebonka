/**
 * Deterministic DeFi looping & exit-coverage formulas for rebonka.
 * All card numbers come from these pure functions — never LLM estimation.
 */

export function maxLeverageFromLtv(maxLtv: number): number {
  if (!Number.isFinite(maxLtv) || maxLtv <= 0 || maxLtv >= 1) return 1;
  return 1 / (1 - maxLtv);
}

/**
 * Net leveraged loop APY: L * y - (L - 1) * b
 * Inputs and output are in percentage points (e.g. 5.18 means 5.18%).
 */
export function netLoopApyPct(leverage: number, yieldApyPct: number, borrowApyPct: number): number {
  return Number((leverage * yieldApyPct - (leverage - 1) * borrowApyPct).toFixed(2));
}

/**
 * Break-even borrow rate where net loop APY equals 0: b_be = (L * y) / (L - 1)
 */
export function breakEvenBorrowApyPct(leverage: number, yieldApyPct: number): number | null {
  if (leverage <= 1) return null;
  return Number(((leverage * yieldApyPct) / (leverage - 1)).toFixed(2));
}

/**
 * Max initial equity size (USD) that can be looped to target leverage given available borrow liquidity:
 * equity = availableBorrowUsd / (L - 1)
 */
export function loopCapacityUsd(availableBorrowUsd: number, leverage: number): number {
  if (leverage <= 1 || availableBorrowUsd <= 0) return 0;
  return Math.round(availableBorrowUsd / (leverage - 1));
}

/**
 * Headline rebonka metric: Exit Coverage (%) = (poolReserveUsd / kaminoCollateralUsd) * 100
 */
export function exitCoveragePct(poolReserveUsd: number, kaminoCollateralUsd: number): number | null {
  if (!Number.isFinite(kaminoCollateralUsd) || kaminoCollateralUsd <= 0) return null;
  return Number(((poolReserveUsd / kaminoCollateralUsd) * 100).toFixed(3));
}

export function round2(v: number): number {
  return Number(v.toFixed(2));
}
