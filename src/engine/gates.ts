import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ThresholdsConfig } from '../config/thresholds.js';
import { ReceiptMeta } from '../receipts/recorder.js';
import {
  AccessMetrics,
  EntryMetrics,
  ExitMetrics,
  FeasibilityCard,
  GateEvaluation,
  GateFinding,
  GateStatus,
  IssuerRouteInfo,
  RoutingDecision,
} from './types.js';
import { maxLeverageFromLtv } from './math.js';

const STATUS_RANK: Record<GateStatus, number> = {
  PASS: 0,
  WARN: 1,
  UNKNOWN: 2,
  BLOCKED: 3,
};

function worstStatus(statuses: GateStatus[]): GateStatus {
  let current: GateStatus = 'PASS';
  for (const s of statuses) {
    if (STATUS_RANK[s] > STATUS_RANK[current]) current = s;
  }
  return current;
}

export function loadIssuerRoutes(
  filePath = join(process.cwd(), 'config', 'issuer-routes.json'),
): Record<string, IssuerRouteInfo> {
  try {
    return JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, IssuerRouteInfo>;
  } catch {
    return {};
  }
}

export function evaluateAccessGate(
  metrics: AccessMetrics,
  thresholds: ThresholdsConfig,
  receiptIds: string[],
): GateEvaluation<AccessMetrics> {
  const findings: GateFinding[] = [];
  const t = thresholds.access;

  if (!metrics.mintExists) {
    findings.push({
      code: 'MINT_NOT_FOUND',
      severity: 'BLOCKED',
      message: 'Solana mint account not found on-chain.',
    });
  }

  if (t.blockOnDefaultFrozen && metrics.hasDefaultFrozenState) {
    findings.push({
      code: 'TOKEN_2022_DEFAULT_FROZEN',
      severity: 'BLOCKED',
      message: 'Token-2022 defaultAccountState is frozen (permissioned transfers).',
    });
  }
  // Access is blocked only by what stops a holder from receiving or moving the token today:
  // accounts frozen by default, or transfers paused right now. Issuer powers that exist but are
  // not being exercised (pause authority, permanent delegate) are reported as warnings.
  if (metrics.hasPausable && metrics.isPaused) {
    if (t.blockOnPaused) {
      findings.push({
        code: 'TOKEN_2022_PAUSED',
        severity: 'BLOCKED',
        message: 'Token-2022 pausable extension: transfers are paused on-chain right now.',
      });
    }
  } else if (t.warnOnPausable && metrics.hasPausable) {
    findings.push({
      code: 'TOKEN_2022_PAUSABLE',
      severity: 'WARN',
      message: 'Token-2022 pausable extension: the issuer can pause all transfers (not paused now).',
    });
  }
  if (t.warnOnPermanentDelegate && metrics.permanentDelegateAddress) {
    findings.push({
      code: 'TOKEN_2022_PERMANENT_DELEGATE',
      severity: 'WARN',
      message: `Token-2022 permanentDelegate (${metrics.permanentDelegateAddress.slice(0, 8)}…) can transfer or burn holder tokens.`,
    });
  }
  if (metrics.hasTransferHook) {
    if (metrics.transferHookProgramId) {
      if (t.unknownOnActiveTransferHook) {
        findings.push({
          code: 'TOKEN_2022_TRANSFER_HOOK',
          severity: 'UNKNOWN',
          message: `Token-2022 transferHook runs program ${metrics.transferHookProgramId.slice(0, 8)}… on every transfer; it may enforce an allowlist.`,
          whatWouldResolve:
            'Inspect the hook program or simulate a transfer between two unlisted wallets to confirm transfers are open.',
        });
      }
    } else {
      findings.push({
        code: 'TOKEN_2022_TRANSFER_HOOK_INACTIVE',
        severity: 'PASS',
        message: 'Token-2022 transferHook extension is present with no program set; transfers run no extra logic.',
      });
    }
  }

  if (t.warnOnFreezeAuthority && metrics.rpcFreezeAuthority) {
    findings.push({
      code: 'ACTIVE_FREEZE_AUTHORITY',
      severity: 'WARN',
      message: `Active Solana freezeAuthority (${metrics.rpcFreezeAuthority.slice(0, 8)}…) can freeze token accounts.`,
    });
  }
  if (t.warnOnMintAuthority && metrics.rpcMintAuthority) {
    findings.push({
      code: 'ACTIVE_MINT_AUTHORITY',
      severity: 'WARN',
      message: `Active Solana mintAuthority (${metrics.rpcMintAuthority.slice(0, 8)}…) can mint supply.`,
    });
  }
  if (metrics.authorityDiscrepancy) {
    findings.push({
      code: 'RPC_CG_AUTHORITY_DISCREPANCY',
      severity: 'WARN',
      message:
        'CoinGecko /info reports a mint/freeze authority as disabled while Solana RPC shows it active — on-chain RPC value applied.',
    });
  }
  if (metrics.cgAuthorityNotReported) {
    findings.push({
      code: 'CG_AUTHORITY_NOT_REPORTED',
      severity: 'PASS',
      message:
        'CoinGecko /info has no value for an authority that is active on-chain — read from Solana RPC.',
    });
  }
  if (metrics.top10HoldersPct !== null && metrics.top10HoldersPct >= t.warnTop10HoldersPct) {
    findings.push({
      code: 'HIGH_HOLDER_CONCENTRATION',
      severity: 'WARN',
      message: `Top-10 holders control ${metrics.top10HoldersPct.toFixed(1)}% of Solana supply (${metrics.holdersCount ?? '?'} holders).`,
    });
  }
  if (metrics.gtScore !== null && metrics.gtScore < t.warnGtScoreBelow) {
    findings.push({
      code: 'LOW_GT_SCORE',
      severity: 'WARN',
      message: `CoinGecko onchain score is low (${metrics.gtScore.toFixed(1)}/100).`,
    });
  }

  if (metrics.solanaMintRedeemVerified === false) {
    findings.push({
      code: 'SOLANA_MINT_REDEEM_UNVERIFIED',
      severity: 'UNKNOWN',
      message: `Native Solana primary mint/redemption route for ${metrics.issuerName ?? 'issuer'} is unverified; secondary DEX swap only.`,
      whatWouldResolve:
        'Verify an official Solana-native mint/redemption program or issuer API for direct NAV settlement.',
    });
  }

  const status = findings.length === 0 ? 'PASS' : worstStatus(findings.map((f) => f.severity));
  return { status, metrics, findings, receiptIds };
}

export function evaluateEntryGate(
  metrics: EntryMetrics,
  thresholds: ThresholdsConfig,
  receiptIds: string[],
): GateEvaluation<EntryMetrics> {
  const findings: GateFinding[] = [];
  const t = thresholds.entry;

  // Stale quote detection (first-class state!)
  if (metrics.isStale) {
    findings.push({
      code: 'STALE_POOL_QUOTE',
      severity: 'WARN',
      message: `Pool quote is STALE (24h vol $${metrics.mainPool24hVolUsd.toFixed(2)}, last trade ${metrics.lastTradeAgeHours ?? '?'}h ago). Do not rely on spot pool price.`,
      whatWouldResolve: 'Wait for active two-way DEX volume > $1,000/24h or verify executable Jupiter quote.',
    });
  }

  // Price vs NAV deviation (only flag if not missing)
  if (metrics.poolVsNavPct === null && metrics.cgNavPriceUsd === null) {
    findings.push({
      code: 'NAV_REFERENCE_MISSING',
      severity: 'UNKNOWN',
      message: 'CoinGecko NAV / reference price unavailable for this token.',
      whatWouldResolve: 'Map token mint to its CoinGecko coin ID or verified oracle NAV feed.',
    });
  } else if (metrics.poolVsNavPct !== null && metrics.isStale) {
    // A stale pool's last price is not a tradable price, so a gap against NAV measured on it
    // cannot block Entry. Report the gap as unverified instead.
    if (Math.abs(metrics.poolVsNavPct) >= t.warnPoolVsNavAbsPct) {
      findings.push({
        code: 'POOL_NAV_GAP_UNVERIFIED',
        severity: 'UNKNOWN',
        message: `Last pool price is ${metrics.poolVsNavPct > 0 ? '+' : ''}${metrics.poolVsNavPct}% from the CoinGecko NAV reference, but the pool is stale; the gap is unverified.`,
        whatWouldResolve:
          'Confirm the price with an executable Jupiter quote or a pool with recent two-way volume.',
      });
    }
  } else if (metrics.poolVsNavPct !== null) {
    const absDev = Math.abs(metrics.poolVsNavPct);
    if (absDev >= t.blockedPoolVsNavAbsPct) {
      findings.push({
        code: 'POOL_NAV_DISLOCATION_SEVERE',
        severity: 'BLOCKED',
        message: `Pool price deviates ${metrics.poolVsNavPct > 0 ? '+' : ''}${metrics.poolVsNavPct}% from CoinGecko NAV reference.`,
      });
    } else if (absDev >= t.warnPoolVsNavAbsPct) {
      findings.push({
        code: 'POOL_NAV_DISLOCATION_WARN',
        severity: 'WARN',
        message: `Pool price deviates ${metrics.poolVsNavPct > 0 ? '+' : ''}${metrics.poolVsNavPct}% from CoinGecko NAV reference.`,
      });
    }
  }

  // Kamino borrow side checks (gate on total available liquidity across all active borrow
  // reserves in the market, while still warning if the largest primary reserve is empty)
  const totalAvail = metrics.totalBorrowAvailableUsd ?? metrics.primaryBorrowAvailableUsd;
  const borrowLabel =
    metrics.borrowReserves.length > 1 && metrics.totalBorrowAvailableUsd !== undefined
      ? `market borrow (${metrics.borrowReserves.map((b) => b.symbol).filter((v, i, a) => a.indexOf(v) === i).join('/')})`
      : metrics.primaryBorrowSymbol ?? 'borrow';

  if (totalAvail === null) {
    findings.push({
      code: 'NO_ACTIVE_BORROW_RESERVE',
      severity: 'BLOCKED',
      message: 'No active borrow reserve with supply found in this Kamino market.',
    });
  } else {
    if (totalAvail < t.blockedFreeBorrowLiquidityUsd) {
      findings.push({
        code: 'BORROW_LIQUIDITY_SHUT',
        severity: 'BLOCKED',
        message: `Free ${borrowLabel} liquidity on Kamino is $${Math.round(totalAvail).toLocaleString('en-US')} (< $${t.blockedFreeBorrowLiquidityUsd.toLocaleString('en-US')} threshold).`,
      });
    } else if (totalAvail < t.warnFreeBorrowLiquidityUsd) {
      findings.push({
        code: 'BORROW_LIQUIDITY_TIGHT',
        severity: 'WARN',
        message: `Free ${borrowLabel} liquidity is tight at $${Math.round(totalAvail).toLocaleString('en-US')} (< $${t.warnFreeBorrowLiquidityUsd.toLocaleString('en-US')}).`,
      });
    }

    if (
      metrics.primaryBorrowAvailableUsd !== null &&
      metrics.primaryBorrowAvailableUsd < t.blockedFreeBorrowLiquidityUsd &&
      totalAvail >= t.blockedFreeBorrowLiquidityUsd
    ) {
      findings.push({
        code: 'PRIMARY_BORROW_EMPTY',
        severity: 'WARN',
        message: `Primary ${metrics.primaryBorrowSymbol ?? 'borrow'} reserve has $${Math.round(metrics.primaryBorrowAvailableUsd).toLocaleString('en-US')} free; remaining $${Math.round(totalAvail).toLocaleString('en-US')} sits in secondary market reserves (best: ${metrics.bestBorrowSymbol ?? 'other'}).`,
      });
    }

    const activeUtil =
      metrics.bestBorrowAvailableUsd && metrics.bestBorrowAvailableUsd > 0 && metrics.bestBorrowUtilizationPct !== undefined
        ? metrics.bestBorrowUtilizationPct
        : metrics.primaryBorrowUtilizationPct;
    const activeUtilSym =
      metrics.bestBorrowAvailableUsd && metrics.bestBorrowAvailableUsd > 0 && metrics.bestBorrowSymbol
        ? metrics.bestBorrowSymbol
        : metrics.primaryBorrowSymbol;

    if (activeUtil !== null) {
      if (activeUtil >= t.blockedBorrowUtilizationPct) {
        findings.push({
          code: 'BORROW_UTILIZATION_CRITICAL',
          severity: 'BLOCKED',
          message: `${activeUtilSym} utilization is ${activeUtil}% (>= ${t.blockedBorrowUtilizationPct}%).`,
        });
      } else if (activeUtil >= t.warnBorrowUtilizationPct) {
        findings.push({
          code: 'BORROW_UTILIZATION_HIGH',
          severity: 'WARN',
          message: `${activeUtilSym} utilization is ${activeUtil}% (above ${t.warnBorrowUtilizationPct}% kink zone).`,
        });
      }
    }
  }

  if (metrics.netLoopApyAtMaxLtvPct !== null && metrics.netLoopApyAtMaxLtvPct < 0) {
    findings.push({
      code: 'NEGATIVE_LOOP_CARRY',
      severity: 'WARN',
      message: `Net loop carry at max LTV is negative (${metrics.netLoopApyAtMaxLtvPct}% APY; borrow ${metrics.primaryBorrowApyPct}% vs break-even ${metrics.breakEvenBorrowApyPct}%).`,
    });
  }

  const status = findings.length === 0 ? 'PASS' : worstStatus(findings.map((f) => f.severity));
  return { status, metrics, findings, receiptIds };
}

export function evaluateExitGate(
  metrics: ExitMetrics,
  requestedSizeUsd: number,
  thresholds: ThresholdsConfig,
  receiptIds: string[],
): GateEvaluation<ExitMetrics> {
  const findings: GateFinding[] = [];
  const t = thresholds.exit;

  const coverage = metrics.exitCoverageAllPoolsPct;
  if (metrics.exemptFromDexCoverage) {
    findings.push({
      code: 'FIAT_STABLE_REDEMPTION_EXEMPT',
      severity: 'PASS',
      message:
        'Fiat-backed stablecoin collateral exits via 1:1 issuer/market redemption rather than DEX pool-to-collateral coverage.',
    });
  } else if (coverage === null) {
    findings.push({
      code: 'EXIT_COVERAGE_UNKNOWN',
      severity: 'UNKNOWN',
      message: 'Exit coverage could not be computed (missing Kamino collateral TVL).',
      whatWouldResolve: 'Verify Kamino reserve collateral TVL.',
    });
  } else if (coverage < t.blockedExitCoveragePct) {
    findings.push({
      code: 'EXIT_COVERAGE_CRITICAL',
      severity: 'BLOCKED',
      message: `Exit coverage is ${coverage}% (seller-side Solana pools $${metrics.summedPoolsReserveUsd.toLocaleString('en-US')} vs Kamino collateral $${metrics.kaminoCollateralUsd.toLocaleString('en-US')}; ${metrics.collateralToMainPoolMultiple ?? '∞'}× main pool).`,
    });
  } else if (coverage < t.warnExitCoveragePct) {
    findings.push({
      code: 'EXIT_COVERAGE_THIN',
      severity: 'WARN',
      message: `Exit coverage is ${coverage}% (< ${t.warnExitCoveragePct}% target; seller-side pools $${metrics.summedPoolsReserveUsd.toLocaleString('en-US')} vs $${metrics.kaminoCollateralUsd.toLocaleString('en-US')} collateral).`,
    });
  }

  // Evaluate the Jupiter quote closest to requestedSizeUsd. Without an executable quote the
  // gate has not seen a sell route, so it reports UNKNOWN instead of passing on pool size alone.
  if (metrics.jupiterExitQuotes.length === 0) {
    findings.push({
      code: 'EXIT_QUOTE_MISSING',
      severity: 'UNKNOWN',
      message: `No Jupiter sell quote was fetched for a $${requestedSizeUsd.toLocaleString('en-US')} exit; executable depth is unverified.`,
      whatWouldResolve:
        'Run the scan with Jupiter quotes enabled (default) or a deep probe for this asset.',
    });
  } else {
    const matchedQuote =
      metrics.jupiterExitQuotes.find((q) => q.sizeUsd >= requestedSizeUsd) ??
      metrics.jupiterExitQuotes[metrics.jupiterExitQuotes.length - 1];

    if (matchedQuote.requestFailed) {
      findings.push({
        code: 'EXIT_QUOTE_REQUEST_FAILED',
        severity: 'UNKNOWN',
        message: `Jupiter quote request for $${matchedQuote.sizeUsd.toLocaleString('en-US')} failed (${matchedQuote.error ?? 'no response'}); executable depth is unverified.`,
        whatWouldResolve: 'Retry the quote; a failed request is not evidence of a missing route.',
      });
    } else if (!matchedQuote.tradable) {
      findings.push({
        code: 'NO_EXECUTABLE_EXIT_ROUTE',
        severity: 'BLOCKED',
        message: `Jupiter returned no swap route to exit $${matchedQuote.sizeUsd.toLocaleString('en-US')} (${matchedQuote.error ?? 'NO_ROUTES_FOUND'}).`,
      });
    } else {
      if (
        matchedQuote.priceImpactPct !== undefined &&
        matchedQuote.priceImpactPct >= t.blockedPriceImpactPct
      ) {
        findings.push({
          code: 'EXIT_PRICE_IMPACT_CRITICAL',
          severity: 'BLOCKED',
          message: `Jupiter exit at $${matchedQuote.sizeUsd.toLocaleString('en-US')} suffers ${matchedQuote.priceImpactPct}% price impact (>= ${t.blockedPriceImpactPct}% limit).`,
        });
      } else if (
        matchedQuote.priceImpactPct !== undefined &&
        matchedQuote.priceImpactPct >= t.warnPriceImpactPct
      ) {
        findings.push({
          code: 'EXIT_PRICE_IMPACT_ELEVATED',
          severity: 'WARN',
          message: `Jupiter exit at $${matchedQuote.sizeUsd.toLocaleString('en-US')} has ${matchedQuote.priceImpactPct}% price impact.`,
        });
      }

      if (
        matchedQuote.vsRefNavPct !== undefined &&
        matchedQuote.vsRefNavPct <= t.blockedEffectiveDiscountVsNavPct
      ) {
        findings.push({
          code: 'EXIT_DISCOUNT_SEVERE',
          severity: 'BLOCKED',
          message: `Executable exit price at $${matchedQuote.sizeUsd.toLocaleString('en-US')} is ${matchedQuote.vsRefNavPct}% below NAV.`,
        });
      } else if (
        matchedQuote.vsRefNavPct !== undefined &&
        matchedQuote.vsRefNavPct <= t.warnEffectiveDiscountVsNavPct
      ) {
        findings.push({
          code: 'EXIT_DISCOUNT_WARN',
          severity: 'WARN',
          message: `Executable exit price at $${matchedQuote.sizeUsd.toLocaleString('en-US')} is ${matchedQuote.vsRefNavPct}% below NAV.`,
        });
      }
    }
  }

  if (metrics.dexLiquidationFeasible === false) {
    findings.push({
      code: 'DEX_LIQUIDATION_UNPROFITABLE',
      severity: 'WARN',
      message: `Solana DEX exit loss exceeds Kamino max liquidation bonus (${metrics.maxLiquidationBonusPct ?? '?'}%); liquidations must rely on off-DEX / issuer redemption (${metrics.issuerRedemptionClock ?? 'unverified'}).`,
    });
  }

  if (
    metrics.worstSingleDayWickPct !== null &&
    metrics.worstSingleDayWickPct <= t.warnWorst90dWickPct
  ) {
    findings.push({
      code: 'HISTORICAL_WICK_RISK',
      severity: 'WARN',
      message: `90d pool OHLCV shows worst single-day wick of ${metrics.worstSingleDayWickPct}% (${metrics.daysWickBelowMinus1Pct} days below -1%).`,
    });
  }

  const status = findings.length === 0 ? 'PASS' : worstStatus(findings.map((f) => f.severity));
  return { status, metrics, findings, receiptIds };
}

/**
 * Routing rule from judge feedback Section 6:
 * - Any BLOCKED -> BLOCKED
 * - UNKNOWN on Access or Exit -> WATCH
 * - UNKNOWN on Entry (with no BLOCKED) -> HUMAN_REVIEW (with unknown shown)
 * - Only PASS / WARN -> HUMAN_REVIEW
 */
export function resolveRouting(
  access: GateStatus,
  entry: GateStatus,
  exit: GateStatus,
  thresholds: ThresholdsConfig,
): RoutingDecision {
  if (access === 'BLOCKED' || entry === 'BLOCKED' || exit === 'BLOCKED') {
    return 'BLOCKED';
  }
  if (access === 'UNKNOWN') return thresholds.routing.unknownAccessGoesTo;
  if (exit === 'UNKNOWN') return thresholds.routing.unknownExitGoesTo;
  if (entry === 'UNKNOWN') return thresholds.routing.unknownEntryGoesTo;
  return 'HUMAN_REVIEW';
}

export function buildFeasibilityCard(input: {
  asset: {
    symbol: string;
    mint: string;
    imageUrl?: string | null;
    coingeckoCoinId: string | null;
    kaminoMarket: string;
    kaminoMarketName: string;
    kaminoMarketListedOn: string | null;
    kaminoReserve: string;
    assetYieldApyPct: number | null;
    maxLtv: number;
  };
  requestedSizeUsd: number;
  access: GateEvaluation<AccessMetrics>;
  entry: GateEvaluation<EntryMetrics>;
  exit: GateEvaluation<ExitMetrics>;
  thresholds: ThresholdsConfig;
  receipts: ReceiptMeta[];
}): FeasibilityCard {
  const overallStatus = worstStatus([
    input.access.status,
    input.entry.status,
    input.exit.status,
  ]);
  const routing = resolveRouting(
    input.access.status,
    input.entry.status,
    input.exit.status,
    input.thresholds,
  );
  const generatedAt = new Date().toISOString();
  const cardId = `${input.asset.symbol}_${input.asset.kaminoMarket.slice(0, 6)}`;
  const maxLeverage = Number(maxLeverageFromLtv(input.asset.maxLtv).toFixed(2));

  const cov = input.exit.metrics.exitCoverageAllPoolsPct;
  const summary =
    cov !== null
      ? `$${input.exit.metrics.kaminoCollateralUsd.toLocaleString('en-US')} Kamino collateral vs $${input.exit.metrics.summedPoolsReserveUsd.toLocaleString('en-US')} Solana pools (${cov}% exit coverage) -> ${routing}`
      : `Kamino collateral $${input.exit.metrics.kaminoCollateralUsd.toLocaleString('en-US')} -> ${routing}`;

  const bodyForHash = {
    schemaVersion: 'rebonka-card-v1' as const,
    cardId,
    attribution: 'Powered by CoinGecko API' as const,
    asset: {
      ...input.asset,
      maxLeverage,
    },
    requestedSizeUsd: input.requestedSizeUsd,
    overallStatus,
    routing,
    headline: {
      exitCoveragePct: cov,
      kaminoCollateralUsd: input.exit.metrics.kaminoCollateralUsd,
      summedPoolsReserveUsd: input.exit.metrics.summedPoolsReserveUsd,
      mainPoolReserveUsd: input.exit.metrics.mainPoolReserveUsd,
      summary,
    },
    gates: {
      access: input.access,
      entry: input.entry,
      exit: input.exit,
    },
    receipts: input.receipts,
  };

  // Hash strictly over deterministic card contents (excluding generatedAt timestamp)
  const cardHash = createHash('sha256')
    .update(JSON.stringify(bodyForHash))
    .digest('hex');

  return {
    ...bodyForHash,
    generatedAt,
    cardHash,
  };
}
