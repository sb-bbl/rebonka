import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { loadThresholds } from '../config/thresholds.js';
import {
  breakEvenBorrowApyPct,
  exitCoveragePct,
  loopCapacityUsd,
  maxLeverageFromLtv,
  netLoopApyPct,
} from './math.js';
import {
  evaluateAccessGate,
  evaluateEntryGate,
  evaluateExitGate,
  resolveRouting,
} from './gates.js';
import { AccessMetrics, EntryMetrics, ExitMetrics } from './types.js';

const thresholds = loadThresholds();

describe('rebonka deterministic math', () => {
  it('reproduces syrupUSDC and nOPAL loop math', () => {
    const syrupLev = maxLeverageFromLtv(0.88);
    assert.ok(Math.abs(syrupLev - 8.3333) < 0.01);
    assert.equal(breakEvenBorrowApyPct(syrupLev, 4.96), 5.64);
    assert.equal(netLoopApyPct(syrupLev, 4.96, 3.51), 15.59);
    assert.equal(loopCapacityUsd(4_870_000, syrupLev), 664_091);

    const nopalLev = maxLeverageFromLtv(0.75);
    assert.equal(nopalLev, 4);
    assert.equal(breakEvenBorrowApyPct(nopalLev, 10.79), 14.39);
    assert.equal(netLoopApyPct(nopalLev, 10.79, 7.6), 20.36);
  });

  it('computes headline Exit Coverage accurately', () => {
    assert.equal(exitCoveragePct(11_547, 14_976_190), 0.077);
    assert.equal(exitCoveragePct(5_406_498, 41_141_111), 13.141);
    assert.equal(exitCoveragePct(100_000, 0), null);
  });
});

describe('rebonka routing rules (Section 6)', () => {
  it('routes UNKNOWN on Access or Exit to WATCH, but UNKNOWN on Entry to HUMAN_REVIEW', () => {
    assert.equal(resolveRouting('UNKNOWN', 'PASS', 'PASS', thresholds), 'WATCH');
    assert.equal(resolveRouting('PASS', 'PASS', 'UNKNOWN', thresholds), 'WATCH');
    assert.equal(resolveRouting('PASS', 'UNKNOWN', 'PASS', thresholds), 'HUMAN_REVIEW');
    assert.equal(resolveRouting('PASS', 'BLOCKED', 'UNKNOWN', thresholds), 'BLOCKED');
    assert.equal(resolveRouting('WARN', 'WARN', 'WARN', thresholds), 'HUMAN_REVIEW');
  });
});

describe('rebonka deterministic gates', () => {
  it('warns on an idle permanentDelegate instead of blocking, and notes authorities CoinGecko does not report', () => {
    const metrics: AccessMetrics = {
      tokenStandard: 'token-2022',
      mintExists: true,
      rpcMintAuthority: '2Q755RWTf9Wbw3JSY3zwmpLv7k2pfezsTbVmrsMjKoSM',
      rpcFreezeAuthority: '2Q755RWTf9Wbw3JSY3zwmpLv7k2pfezsTbVmrsMjKoSM',
      rpcExtensions: ['permanentDelegate'],
      hasTransferHook: false,
      hasPermanentDelegate: true,
      hasDefaultFrozenState: false,
      hasPausable: false,
      transferHookProgramId: null,
      permanentDelegateAddress: '2Q755RWTf9Wbw3JSY3zwmpLv7k2pfezsTbVmrsMjKoSM',
      isPaused: false,
      cgReportedMintAuthority: null,
      cgReportedFreezeAuthority: null,
      authorityDiscrepancy: false,
      cgAuthorityNotReported: true,
      holdersCount: 297,
      top10HoldersPct: 98.4,
      gtScore: 37.6,
      solanaMintRedeemVerified: false,
      issuerName: 'Nest Credit',
    };

    const res = evaluateAccessGate(metrics, thresholds, ['r1']);
    assert.equal(res.status, 'UNKNOWN'); // issuer route unverified; the delegate alone is a WARN
    assert.equal(
      res.findings.find((f) => f.code === 'TOKEN_2022_PERMANENT_DELEGATE')?.severity,
      'WARN',
    );
    assert.ok(res.findings.some((f) => f.code === 'CG_AUTHORITY_NOT_REPORTED'));
    assert.ok(!res.findings.some((f) => f.code === 'RPC_CG_AUTHORITY_DISCREPANCY'));
  });

  it('warns on a discrepancy only when CoinGecko says "no" and the chain says active', () => {
    const metrics: AccessMetrics = {
      tokenStandard: 'spl-token',
      mintExists: true,
      rpcMintAuthority: null,
      rpcFreezeAuthority: null,
      rpcExtensions: [],
      hasTransferHook: false,
      hasPermanentDelegate: false,
      hasDefaultFrozenState: false,
      hasPausable: false,
      transferHookProgramId: null,
      permanentDelegateAddress: null,
      isPaused: false,
      cgReportedMintAuthority: 'no',
      cgReportedFreezeAuthority: 'no',
      authorityDiscrepancy: true,
      cgAuthorityNotReported: false,
      holdersCount: 5000,
      top10HoldersPct: 20,
      gtScore: 90,
      solanaMintRedeemVerified: null,
      issuerName: null,
    };

    const res = evaluateAccessGate(metrics, thresholds, ['r1']);
    assert.equal(res.status, 'WARN');
    assert.ok(res.findings.some((f) => f.code === 'RPC_CG_AUTHORITY_DISCREPANCY'));

    const missing = evaluateAccessGate(
      { ...metrics, authorityDiscrepancy: false, cgAuthorityNotReported: true },
      thresholds,
      ['r1'],
    );
    assert.equal(missing.status, 'PASS');
  });

  it('blocks Access only on frozen-by-default accounts or a live pause', () => {
    // Shape of a tokenized stock: pausable (not paused), delegate set, hook with no program.
    const openCompliance: AccessMetrics = {
      tokenStandard: 'token-2022',
      mintExists: true,
      rpcMintAuthority: null,
      rpcFreezeAuthority: null,
      rpcExtensions: ['pausableConfig', 'permanentDelegate', 'transferHook', 'defaultAccountState'],
      hasTransferHook: true,
      hasPermanentDelegate: true,
      hasDefaultFrozenState: false,
      hasPausable: true,
      transferHookProgramId: null,
      permanentDelegateAddress: '2Q755RWTf9Wbw3JSY3zwmpLv7k2pfezsTbVmrsMjKoSM',
      isPaused: false,
      cgReportedMintAuthority: null,
      cgReportedFreezeAuthority: null,
      authorityDiscrepancy: false,
      cgAuthorityNotReported: false,
      holdersCount: 5000,
      top10HoldersPct: 20,
      gtScore: 90,
      solanaMintRedeemVerified: null,
      issuerName: null,
    };

    const open = evaluateAccessGate(openCompliance, thresholds, ['r1']);
    assert.equal(open.status, 'WARN');
    assert.ok(open.findings.some((f) => f.code === 'TOKEN_2022_PAUSABLE'));
    assert.ok(open.findings.some((f) => f.code === 'TOKEN_2022_TRANSFER_HOOK_INACTIVE'));

    const paused = evaluateAccessGate({ ...openCompliance, isPaused: true }, thresholds, ['r1']);
    assert.equal(paused.status, 'BLOCKED');
    assert.ok(paused.findings.some((f) => f.code === 'TOKEN_2022_PAUSED'));

    const frozen = evaluateAccessGate(
      { ...openCompliance, hasDefaultFrozenState: true },
      thresholds,
      ['r1'],
    );
    assert.equal(frozen.status, 'BLOCKED');

    const liveHook = evaluateAccessGate(
      { ...openCompliance, transferHookProgramId: 'HookProgram1111111111111111111111111111111' },
      thresholds,
      ['r1'],
    );
    assert.equal(liveHook.status, 'UNKNOWN');
    assert.ok(liveHook.findings.find((f) => f.code === 'TOKEN_2022_TRANSFER_HOOK')?.whatWouldResolve);
  });

  it('flags stale quote and blocks shut borrow liquidity on Entry', () => {
    const metrics: EntryMetrics = {
      cgNavPriceUsd: 1.12,
      cgOnchainPriceUsd: 1.099,
      kaminoOraclePriceUsd: 1.122,
      mainPoolPriceUsd: 1.099,
      poolVsNavPct: -1.85,
      isStale: true,
      mainPool24hVolUsd: 5.62,
      total24hVolUsd: 5.62,
      lastTradeTimestamp: '2026-12-07T18:20:26Z',
      lastTradeAgeHours: 19.71,
      primaryBorrowSymbol: 'USDC',
      primaryBorrowAvailableUsd: 50_000,
      primaryBorrowUtilizationPct: 99.5,
      primaryBorrowApyPct: 12.0,
      loopCapacityAtMaxLtvUsd: 16_667,
      netLoopApyAtMaxLtvPct: 7.0,
      breakEvenBorrowApyPct: 14.39,
      borrowReserves: [],
    };

    const res = evaluateEntryGate(metrics, thresholds, ['r2']);
    assert.equal(res.status, 'BLOCKED');
    assert.ok(res.findings.some((f) => f.code === 'STALE_POOL_QUOTE'));
    assert.ok(res.findings.some((f) => f.code === 'BORROW_LIQUIDITY_SHUT'));

    // Same stale pool with healthy borrow liquidity and a -5% gap: the gap alone must not block.
    const healthyBorrow: EntryMetrics = {
      ...metrics,
      poolVsNavPct: -5,
      primaryBorrowAvailableUsd: 5_000_000,
      primaryBorrowUtilizationPct: 60,
    };
    const stale = evaluateEntryGate(healthyBorrow, thresholds, ['r2']);
    assert.equal(stale.status, 'UNKNOWN');
    assert.ok(stale.findings.find((f) => f.code === 'POOL_NAV_GAP_UNVERIFIED')?.whatWouldResolve);
    assert.ok(!stale.findings.some((f) => f.code === 'POOL_NAV_DISLOCATION_SEVERE'));

    // The same gap on an actively traded pool still blocks.
    const live = evaluateEntryGate({ ...healthyBorrow, isStale: false }, thresholds, ['r2']);
    assert.equal(live.status, 'BLOCKED');
    assert.ok(live.findings.some((f) => f.code === 'POOL_NAV_DISLOCATION_SEVERE'));
  });

  it('reports UNKNOWN on Exit when no sell quote exists or the request failed', () => {
    const metrics: ExitMetrics = {
      kaminoCollateralUsd: 10_000_000,
      poolsCount: 5,
      mainPoolName: 'X / USDC',
      mainPoolDex: 'orca',
      mainPoolAddress: 'pool',
      mainPoolReserveUsd: 8_000_000,
      summedPoolsReserveUsd: 9_000_000,
      exitCoverageMainPoolPct: 80,
      exitCoverageAllPoolsPct: 90,
      collateralToMainPoolMultiple: 1.25,
      ohlcvDaysSampled: 0,
      worstSingleDayWickPct: null,
      daysWickBelowMinus1Pct: 0,
      dexExitClock: 'Seconds–minutes (Solana DEX)',
      issuerRedemptionClock: null,
      maxLtv: 0.75,
      liquidationThreshold: 0.85,
      minLiquidationBonusPct: 2,
      maxLiquidationBonusPct: 5,
      dexLiquidationFeasible: null,
      jupiterExitQuotes: [],
    };

    const none = evaluateExitGate(metrics, 100_000, thresholds, ['r3']);
    assert.equal(none.status, 'UNKNOWN');
    assert.ok(none.findings.find((f) => f.code === 'EXIT_QUOTE_MISSING')?.whatWouldResolve);

    const failed = evaluateExitGate(
      {
        ...metrics,
        jupiterExitQuotes: [
          { sizeUsd: 100_000, tradable: false, requestFailed: true, error: 'HTTP 429' },
        ],
      },
      100_000,
      thresholds,
      ['r3'],
    );
    assert.equal(failed.status, 'UNKNOWN');
    assert.ok(!failed.findings.some((f) => f.code === 'NO_EXECUTABLE_EXIT_ROUTE'));

    const quoted = evaluateExitGate(
      {
        ...metrics,
        jupiterExitQuotes: [
          {
            sizeUsd: 100_000,
            tradable: true,
            outUsdc: 99_900,
            effectivePriceUsd: 0.999,
            vsRefNavPct: -0.1,
            priceImpactPct: 0.05,
            venues: ['Orca'],
          },
        ],
      },
      100_000,
      thresholds,
      ['r3'],
    );
    assert.equal(quoted.status, 'PASS');
  });

  it('blocks nOPAL on Exit due to 0.077% exit coverage and NO_ROUTES_FOUND at $100K', () => {
    const metrics: ExitMetrics = {
      kaminoCollateralUsd: 14_976_190,
      poolsCount: 2,
      mainPoolName: 'nOPAL / USDC',
      mainPoolDex: 'meteora',
      mainPoolAddress: '7gQAo33EVZkZx4md4wy4ydqdMnk6Y2869Ah1C6WLdUgp',
      mainPoolReserveUsd: 10_879,
      summedPoolsReserveUsd: 11_547,
      exitCoverageMainPoolPct: 0.073,
      exitCoverageAllPoolsPct: 0.077,
      collateralToMainPoolMultiple: 1376.7,
      ohlcvDaysSampled: 74,
      worstSingleDayWickPct: -19.36,
      daysWickBelowMinus1Pct: 34,
      dexExitClock: 'Seconds–minutes (Solana DEX)',
      issuerRedemptionClock: '1–4 days (off-Solana)',
      maxLtv: 0.75,
      liquidationThreshold: 0.85,
      minLiquidationBonusPct: 2,
      maxLiquidationBonusPct: 5,
      dexLiquidationFeasible: false,
      jupiterExitQuotes: [
        {
          sizeUsd: 10_000,
          tradable: true,
          outUsdc: 7900.25,
          effectivePriceUsd: 0.8848,
          vsRefNavPct: -21,
          priceImpactPct: 19.367,
          venues: ['Meteora DLMM'],
        },
        {
          sizeUsd: 100_000,
          tradable: false,
          error: 'NO_ROUTES_FOUND',
        },
      ],
    };

    const res = evaluateExitGate(metrics, 100_000, thresholds, ['r3']);
    assert.equal(res.status, 'BLOCKED');
    assert.ok(res.findings.some((f) => f.code === 'EXIT_COVERAGE_CRITICAL'));
    assert.ok(res.findings.some((f) => f.code === 'NO_EXECUTABLE_EXIT_ROUTE'));
    assert.ok(res.findings.some((f) => f.code === 'DEX_LIQUIDATION_UNPROFITABLE'));
  });
});
