import { FeasibilityCard } from './types.js';

function fmtCompactUsd(v: number | null | undefined): string {
  if (v === null || v === undefined) return 'n/a';
  if (v >= 1_000_000) return `$${(v / 1_000_000).toFixed(2)}M`;
  if (v >= 1_000) return `$${(v / 1_000).toFixed(1)}K`;
  return `$${Math.round(v)}`;
}

export function summarizeCardReason(c: FeasibilityCard): { primaryReason: string; shortTags: string[] } {
  const allFindings = [
    ...(c.gates?.exit?.findings ?? []).map((f) => ({ gate: 'Exit', ...f })),
    ...(c.gates?.entry?.findings ?? []).map((f) => ({ gate: 'Entry', ...f })),
    ...(c.gates?.access?.findings ?? []).map((f) => ({ gate: 'Access', ...f })),
  ];

  const shortTags: string[] = [];
  const ex = c.gates?.exit?.metrics;
  const en = c.gates?.entry?.metrics;
  const ac = c.gates?.access?.metrics;

  if (c.routing === 'BLOCKED') {
    if (ex?.summedPoolsReserveUsd === 0) {
      shortTags.push('No Solana DEX pools ($0)');
    } else if (typeof ex?.exitCoverageAllPoolsPct === 'number' && ex.exitCoverageAllPoolsPct < 1) {
      shortTags.push(
        `Tiny exit pool (${ex.exitCoverageAllPoolsPct}% cov: ${fmtCompactUsd(ex.summedPoolsReserveUsd)} vs ${fmtCompactUsd(ex.kaminoCollateralUsd)})`,
      );
    }
    if (c.gates?.exit?.findings?.some((f) => f.code === 'NO_EXECUTABLE_EXIT_ROUTE')) {
      shortTags.push(`No ${fmtCompactUsd(c.requestedSizeUsd)} swap route`);
    } else if (c.gates?.exit?.findings?.some((f) => f.code === 'EXIT_PRICE_IMPACT_CRITICAL')) {
      shortTags.push('Exit slippage >5%');
    }
    if (c.gates?.entry?.findings?.some((f) => f.code === 'BORROW_LIQUIDITY_SHUT')) {
      shortTags.push(
        `Borrow empty (${fmtCompactUsd(en?.primaryBorrowAvailableUsd)} free ${en?.primaryBorrowSymbol ?? ''})`.trim(),
      );
    } else if (c.gates?.entry?.findings?.some((f) => f.code === 'NO_ACTIVE_BORROW_RESERVE')) {
      shortTags.push('No active borrow reserve');
    } else if (c.gates?.entry?.findings?.some((f) => f.code === 'BORROW_UTILIZATION_CRITICAL')) {
      shortTags.push(`Borrow util ${en?.primaryBorrowUtilizationPct}%`);
    }
    if (c.gates?.entry?.findings?.some((f) => f.code === 'POOL_NAV_DISLOCATION_SEVERE')) {
      shortTags.push(`Pool price ${en?.poolVsNavPct}% vs NAV`);
    }
    if (c.gates?.access?.status === 'BLOCKED') {
      const exts: string[] = [];
      if (ac?.hasDefaultFrozenState) exts.push('accounts frozen by default');
      if (ac?.isPaused) exts.push('transfers paused');
      if (exts.length > 0) shortTags.push(`Token-2022 restricted (${exts.join(', ')})`);
    }
    const primaryReason =
      shortTags.slice(0, 2).join(' · ') ||
      allFindings.find((f) => f.severity === 'BLOCKED')?.message ||
      'Blocked by hard gate threshold';
    return { primaryReason, shortTags };
  }

  if (c.routing === 'WATCH') {
    if (c.gates?.access?.findings?.some((f) => f.code === 'SOLANA_MINT_REDEEM_UNVERIFIED')) {
      shortTags.push('Solana mint/redeem unverified');
    }
    if (typeof ex?.exitCoverageAllPoolsPct === 'number' && ex.exitCoverageAllPoolsPct < 25) {
      shortTags.push(`Thin exit (${ex.exitCoverageAllPoolsPct}% cov)`);
    }
    if (typeof en?.primaryBorrowUtilizationPct === 'number' && en.primaryBorrowUtilizationPct >= 90) {
      shortTags.push(`High borrow util (${en.primaryBorrowUtilizationPct}%)`);
    }
    const primaryReason =
      shortTags.slice(0, 2).join(' · ') ||
      allFindings.find((f) => f.severity === 'UNKNOWN')?.message ||
      'Waiting on unverified Access/Exit route';
    return { primaryReason, shortTags };
  }

  // HUMAN_REVIEW
  if (typeof ex?.exitCoverageAllPoolsPct === 'number' && ex.exitCoverageAllPoolsPct >= 25) {
    shortTags.push(`Healthy exit (${ex.exitCoverageAllPoolsPct.toFixed(1)}% cov)`);
  } else if (typeof ex?.exitCoverageAllPoolsPct === 'number') {
    shortTags.push(`Moderate exit (${ex.exitCoverageAllPoolsPct.toFixed(1)}% cov)`);
  }
  if (typeof en?.primaryBorrowAvailableUsd === 'number') {
    shortTags.push(`${fmtCompactUsd(en.primaryBorrowAvailableUsd)} free ${en.primaryBorrowSymbol ?? ''}`.trim());
  }
  if (en?.isStale) shortTags.push('Stale DEX volume');
  const primaryReason = shortTags.slice(0, 2).join(' · ') || 'Passes hard gates; ready for review';
  return { primaryReason, shortTags };
}
