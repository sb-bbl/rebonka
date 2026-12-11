import test from 'node:test';
import assert from 'node:assert/strict';
import { AccountRole } from '@solana/kit';
import { ReceiptRecorder } from '../receipts/recorder.js';
import {
  buildKaminoLoopTransaction,
  buildKitMemoInstruction,
  jupInstructionToKit,
  summarizeSimError,
} from './loop.js';
import { FeasibilityCard } from './types.js';

function makeCard(routing: 'HUMAN_REVIEW' | 'BLOCKED', summedPoolsUsd = 400_000): FeasibilityCard {
  const isBlocked = routing === 'BLOCKED';
  return {
    schemaVersion: 'rebonka-card-v1',
    cardId: isBlocked ? 'nOPAL_HMNm3Z' : 'PST_CyyFAp',
    cardHash: '1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef',
    generatedAt: '2026-12-11T00:00:00.000Z',
    attribution: 'Powered by CoinGecko API',
    asset: {
      symbol: isBlocked ? 'nOPAL' : 'PST',
      mint: '59obFNBzyTBGowrkif5uK7ojS58vsuWz3ZCvg6tfZAGw',
      coingeckoCoinId: null,
      kaminoMarket: 'CyyFApdfEzHM5dVowALutPiL3fZepMrThtQUed77A1KN',
      kaminoMarketName: 'Test Market',
      kaminoMarketListedOn: null,
      kaminoReserve: '5cuL2uZzVyGVh6yDXFaKFd1vBWMEPqskZsPwDMEgjtmk',
      assetYieldApyPct: 10.5,
      maxLtv: 0.75,
      maxLeverage: 4,
    },
    requestedSizeUsd: 50000,
    overallStatus: isBlocked ? 'BLOCKED' : 'PASS',
    routing,
    headline: {
      exitCoveragePct: isBlocked ? 0.08 : 35,
      kaminoCollateralUsd: 10_000_000,
      summedPoolsReserveUsd: isBlocked ? 8000 : summedPoolsUsd,
      mainPoolReserveUsd: isBlocked ? 8000 : summedPoolsUsd,
      summary: isBlocked ? 'Exit blocked' : 'Passes hard checks',
    },
    gates: {
      access: {
        status: 'PASS',
        metrics: {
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
          cgReportedMintAuthority: null,
          cgReportedFreezeAuthority: null,
          authorityDiscrepancy: false,
          cgAuthorityNotReported: false,
          holdersCount: 1000,
          top10HoldersPct: 40,
          gtScore: 70,
          solanaMintRedeemVerified: true,
          issuerName: null,
        },
        findings: [],
        receiptIds: [],
      },
      entry: {
        status: 'PASS',
        metrics: {
          cgNavPriceUsd: 1.15,
          cgOnchainPriceUsd: 1.15,
          kaminoOraclePriceUsd: 1.15,
          mainPoolPriceUsd: 1.15,
          poolVsNavPct: 0,
          isStale: false,
          mainPool24hVolUsd: 100000,
          total24hVolUsd: 100000,
          lastTradeTimestamp: null,
          lastTradeAgeHours: 1,
          primaryBorrowSymbol: 'PYUSD',
          primaryBorrowAvailableUsd: 1_500_000,
          primaryBorrowUtilizationPct: 60,
          primaryBorrowApyPct: 6.5,
          totalBorrowAvailableUsd: 1_500_000,
          borrowReserves: [
            {
              reserve: 'J11HELuMrLs4WywWHpwoagqT5NMgHTGqCexKjrhM1PuU',
              symbol: 'PYUSD',
              supplyUsd: 3_000_000,
              borrowUsd: 1_500_000,
              availableUsd: 1_500_000,
              utilizationPct: 50,
              borrowApyPct: 6.5,
              loopCapacityAtMaxLtvUsd: 500_000,
              netLoopApyAtMaxLtvPct: 22.5,
              breakEvenBorrowApyPct: 14,
            },
          ],
          loopCapacityAtMaxLtvUsd: 500_000,
          netLoopApyAtMaxLtvPct: 22.5,
          breakEvenBorrowApyPct: 14,
        },
        findings: [],
        receiptIds: [],
      },
      exit: {
        status: isBlocked ? 'BLOCKED' : 'PASS',
        metrics: {
          kaminoCollateralUsd: 10_000_000,
          poolsCount: 5,
          mainPoolName: 'PST/USDC',
          mainPoolDex: 'orca',
          mainPoolAddress: 'pool1',
          mainPoolReserveUsd: isBlocked ? 8000 : summedPoolsUsd,
          summedPoolsReserveUsd: isBlocked ? 8000 : summedPoolsUsd,
          exitCoverageMainPoolPct: isBlocked ? 0.08 : 20,
          exitCoverageAllPoolsPct: isBlocked ? 0.08 : 35,
          collateralToMainPoolMultiple: isBlocked ? 1250 : 5,
          ohlcvDaysSampled: 90,
          worstSingleDayWickPct: -1,
          daysWickBelowMinus1Pct: 1,
          dexExitClock: 'Seconds',
          issuerRedemptionClock: null,
          maxLtv: 0.75,
          liquidationThreshold: 0.85,
          minLiquidationBonusPct: 2,
          maxLiquidationBonusPct: 5,
          dexLiquidationFeasible: !isBlocked,
          jupiterExitQuotes: isBlocked
            ? [{ sizeUsd: 100000, tradable: false, error: 'NO_ROUTES_FOUND' }]
            : [{ sizeUsd: 100000, tradable: true, outUsdc: 99950, vsRefNavPct: -0.05, priceImpactPct: 0.05 }],
        },
        findings: isBlocked
          ? [{ code: 'EXIT_COVERAGE_CRITICAL', severity: 'BLOCKED', message: 'Exit coverage < 1%' }]
          : [],
        receiptIds: [],
      },
    },
    receipts: [],
  };
}

test('buildKaminoLoopTransaction hard-refuses BLOCKED markets without hitting RPC', async () => {
  const report = await buildKaminoLoopTransaction({
    card: makeCard('BLOCKED'),
    walletAddress: '5tzFkiKscXHK5ZXCGbXZxdw7gTjjD1mBwuoFbhUvuAi9',
    depositUsd: 1000,
    leverage: 2.0,
    acknowledgeCapWarning: true, // even with cap override, BLOCKED must NEVER pass
    rpcUrl: 'http://127.0.0.1:1', // would fail if touched
    recorder: new ReceiptRecorder(),
  });
  assert.equal(report.status, 'REFUSED_BLOCKED');
  assert.equal(report.transactions.length, 0);
  assert.equal(report.preflight.safeMaxDepositUsd, 0);
});

test('buildKaminoLoopTransaction enforces safe exit cap unless explicitly acknowledged', async () => {
  // summedPoolsUsd = 400_000 -> 25% = 100_000 / 2.5x = $40,000 safe cap
  const report = await buildKaminoLoopTransaction({
    card: makeCard('HUMAN_REVIEW', 400_000),
    walletAddress: '5tzFkiKscXHK5ZXCGbXZxdw7gTjjD1mBwuoFbhUvuAi9',
    depositUsd: 100_000,
    leverage: 2.5,
    acknowledgeCapWarning: false,
    rpcUrl: 'http://127.0.0.1:1',
    recorder: new ReceiptRecorder(),
  });
  assert.equal(report.status, 'REFUSED_SIZE_CAP');
  assert.equal(report.preflight.safeMaxDepositUsd, 40_000);
  assert.equal(report.transactions.length, 0);
});

test('jupInstructionToKit maps AccountRole and base64 data accurately', () => {
  const kitIx = jupInstructionToKit({
    programId: 'JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4',
    accounts: [
      { pubkey: '5tzFkiKscXHK5ZXCGbXZxdw7gTjjD1mBwuoFbhUvuAi9', isSigner: true, isWritable: true },
      { pubkey: '11111111111111111111111111111111', isSigner: false, isWritable: false },
    ],
    data: Buffer.from([1, 2, 3, 4]).toString('base64'),
  });
  assert.equal(kitIx.accounts?.[0]?.role, AccountRole.WRITABLE_SIGNER);
  assert.equal(kitIx.accounts?.[1]?.role, AccountRole.READONLY);
  assert.deepEqual(Array.from(kitIx.data ?? []), [1, 2, 3, 4]);
});

test('buildKitMemoInstruction and summarizeSimError work deterministically', () => {
  const memo = buildKitMemoInstruction('rebonka:v1:PST:HUMAN_REVIEW');
  assert.equal(Buffer.from(memo.data ?? []).toString('utf8'), 'rebonka:v1:PST:HUMAN_REVIEW');
  assert.match(summarizeSimError({ InstructionError: [4, { Custom: 3007 }] }, ['owner_user_metadata']) ?? '', /First-time Kamino wallet/);
  assert.match(summarizeSimError({ InstructionError: [2, { Custom: 1 }] }, ['Error: insufficient funds']) ?? '', /enough token balance/);
  assert.equal(summarizeSimError(null, []), null);
});
