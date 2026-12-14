import test from 'node:test';
import assert from 'node:assert/strict';
import { AccountRole, address, Instruction } from '@solana/kit';
import { ReceiptRecorder } from '../receipts/recorder.js';
import {
  buildKaminoLoopTransaction,
  buildKitMemoInstruction,
  filterRedundantJupSetupIxs,
  jupInstructionToKit,
  stripAndHoistAtaIxsFromFlashLoop,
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
  assert.match(summarizeSimError({ InstructionError: [0, { Custom: 3012 }] }, ['Error Code: AccountNotInitialized'], false, true) ?? '', /First-time Kamino wallet/);
  assert.match(summarizeSimError({ InstructionError: [2, { Custom: 1 }] }, ['Error: insufficient funds']) ?? '', /enough SOL \/ token balance/);
  assert.match(summarizeSimError({ InstructionError: [3, { Custom: 1 }] }, ['Transfer: insufficient lamports 240000000, need 10000000000']) ?? '', /enough SOL for this deposit/);
  assert.equal(summarizeSimError(null, []), null);
});

test('filterRedundantJupSetupIxs strips duplicate ComputeBudget and managed-mint ATA ixs', () => {
  const collMint = 'AvZZF1YaZDziPY2RCK4oJrRVrbN3mTD9NL24hPeaZeUj';
  const debtMint = '2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo';
  const midMint = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
  const mkAta = (mint: string) => ({
    programId: 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL',
    accounts: [
      { pubkey: '11111111111111111111111111111111', isSigner: true, isWritable: true },
      { pubkey: 'Hf4vXacUu3RMMvjwY2YfoSSDS3rhf3QsxHV2SqdF6266', isSigner: false, isWritable: true },
      { pubkey: '11111111111111111111111111111111', isSigner: false, isWritable: false },
      { pubkey: mint, isSigner: false, isWritable: false },
    ],
    data: 'AQ==',
  });
  const kept = filterRedundantJupSetupIxs(
    [
      { programId: 'ComputeBudget111111111111111111111111111111', accounts: [], data: 'AQ==' },
      mkAta(collMint),
      mkAta(midMint),
      mkAta(debtMint),
    ],
    [collMint, debtMint],
  );
  assert.equal(kept.length, 1);
  assert.equal(kept[0].accounts[3].pubkey, midMint);
});

test('stripAndHoistAtaIxsFromFlashLoop removes pre-borrow ATAs and shifts FlashRepay borrowInstructionIndex', () => {
  const KLEND = address('KLend2g3cP87fffoy8q1mQqGKjrxjC8boSyAYavgmjD');
  const ATOKEN = address('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL');
  const CB = address('ComputeBudget111111111111111111111111111111');
  const ata1 = address('Hf4vXacUu3RMMvjwY2YfoSSDS3rhf3QsxHV2SqdF6266');
  const ata2 = address('5N9eKp25DGHLwSDXe4GrXg1ZHXGMXmvVZg4FYTrx8mpc');
  const owner = address('5tzFkiKscXHK5ZXCGbXZxdw7gTjjD1mBwuoFbhUvuAi9');

  const mkAtaIx = (ata: ReturnType<typeof address>): Instruction => ({
    programAddress: ATOKEN,
    accounts: [
      { address: owner, role: AccountRole.WRITABLE_SIGNER },
      { address: ata, role: AccountRole.WRITABLE },
    ],
    data: new Uint8Array([1]),
  });

  // FlashBorrow at index 3 (after 1 compute budget + 2 ATAs); FlashRepay encodes borrowInstructionIndex = 3 at byte 16
  const flashBorrowData = new Uint8Array([135, 231, 52, 167, 7, 52, 212, 193, 1, 0, 0, 0, 0, 0, 0, 0]);
  const flashRepayData = new Uint8Array([185, 117, 0, 203, 96, 245, 180, 186, 1, 0, 0, 0, 0, 0, 0, 0, 3]);
  const ixs: Instruction[] = [
    { programAddress: CB, accounts: [], data: new Uint8Array([2, 0, 0, 0, 0]) },
    mkAtaIx(ata1),
    mkAtaIx(ata2),
    { programAddress: KLEND, accounts: [], data: flashBorrowData },
    { programAddress: KLEND, accounts: [], data: flashRepayData },
  ];

  // ata1 already exists on-chain, ata2 gets hoisted to Step 1
  const res = stripAndHoistAtaIxsFromFlashLoop(ixs, {
    existingAtas: new Set([ata1]),
    hoistAllRemaining: true,
  });
  assert.equal(res.removedCount, 2);
  assert.equal(res.hoistedAtaIxs.length, 1);
  assert.equal(res.hoistedAtaIxs[0].accounts?.[1]?.address, ata2);
  assert.equal(res.loopIxs.length, 3);
  // FlashBorrow is now at index 1, so FlashRepay byte 16 must be updated from 3 -> 1
  assert.equal((res.loopIxs[2].data as Uint8Array)[16], 1);
  // Original array's buffer must not be mutated
  assert.equal(flashRepayData[16], 3);
});
