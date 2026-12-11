import test from 'node:test';
import assert from 'node:assert/strict';
import {
  base58Decode,
  base58Encode,
  buildKaminoRefreshReserveInstruction,
  buildLegacyTransactionBase64,
  buildMemoInstruction,
  DEFAULT_SIMULATION_FEE_PAYER,
  KAMINO_LEND_PROGRAM_ID,
  KAMINO_NULL_PUBKEY,
  KAMINO_RESERVE_MIN_BYTES,
  KAMINO_RESERVE_OFFSETS,
  parseKaminoReserveOracles,
  SYSTEM_PROGRAM_ID,
} from '../clients/solana-tx.js';
import { SolanaRpcClient } from '../clients/solana-rpc.js';
import { parseKaminoOraclePriceLogs, simulateKaminoPreflightTx } from './simulate.js';
import { FeasibilityCard } from './types.js';

function makeSyntheticReserveBuffer(opts: {
  lendingMarket: string;
  scopePrices: string;
  switchboardPrice: string;
  switchboardTwap: string;
  pythPrice: string;
}): Buffer {
  const buf = Buffer.alloc(KAMINO_RESERVE_MIN_BYTES + 64, 0);
  base58Decode(opts.lendingMarket, 32).copy(buf, KAMINO_RESERVE_OFFSETS.lendingMarket);
  base58Decode(opts.scopePrices, 32).copy(buf, KAMINO_RESERVE_OFFSETS.scopePrices);
  base58Decode(opts.switchboardPrice, 32).copy(buf, KAMINO_RESERVE_OFFSETS.switchboardPrice);
  base58Decode(opts.switchboardTwap, 32).copy(buf, KAMINO_RESERVE_OFFSETS.switchboardTwap);
  base58Decode(opts.pythPrice, 32).copy(buf, KAMINO_RESERVE_OFFSETS.pythPrice);
  return buf;
}

function makeSampleCard(routing: 'HUMAN_REVIEW' | 'BLOCKED'): FeasibilityCard {
  const isBlocked = routing === 'BLOCKED';
  return {
    schemaVersion: 'rebonka-card-v1',
    cardId: isBlocked ? 'nOPAL_HMNm3Z' : 'PST_CyyFAp',
    cardHash: 'abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789',
    generatedAt: '2026-12-11T00:00:00.000Z',
    attribution: 'Powered by CoinGecko API',
    asset: {
      symbol: isBlocked ? 'nOPAL' : 'PST',
      mint: 'So11111111111111111111111111111111111111112',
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
      summedPoolsReserveUsd: isBlocked ? 8000 : 3_500_000,
      mainPoolReserveUsd: isBlocked ? 8000 : 2_000_000,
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
          mainPoolReserveUsd: isBlocked ? 8000 : 2_000_000,
          summedPoolsReserveUsd: isBlocked ? 8000 : 3_500_000,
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

test('base58 round-trip handles all-zero System Program, Kamino null pubkey, and KLend', () => {
  for (const key of [SYSTEM_PROGRAM_ID, KAMINO_NULL_PUBKEY, KAMINO_LEND_PROGRAM_ID, DEFAULT_SIMULATION_FEE_PAYER]) {
    const raw = base58Decode(key, 32);
    assert.equal(raw.length, 32);
    assert.equal(base58Encode(raw), key);
  }
});

test('parseKaminoReserveOracles extracts lendingMarket and normalizes both null pubkey variants', () => {
  const scope = '3t4JZcueEzTbVP6kLxXrL3VpWx45jDer4eqysweBchNH';
  const market = 'CyyFApdfEzHM5dVowALutPiL3fZepMrThtQUed77A1KN';
  const buf = makeSyntheticReserveBuffer({
    lendingMarket: market,
    scopePrices: scope,
    switchboardPrice: SYSTEM_PROGRAM_ID,
    switchboardTwap: KAMINO_NULL_PUBKEY,
    pythPrice: KAMINO_NULL_PUBKEY,
  });

  const parsed = parseKaminoReserveOracles(buf);
  assert.equal(parsed.lendingMarket, market);
  assert.equal(parsed.scopePrices, scope);
  assert.equal(parsed.switchboardPriceOracle, KAMINO_LEND_PROGRAM_ID);
  assert.equal(parsed.switchboardTwapOracle, KAMINO_LEND_PROGRAM_ID);
  assert.equal(parsed.pythOracle, KAMINO_LEND_PROGRAM_ID);
});

test('buildLegacyTransactionBase64 produces deterministic wire bytes', () => {
  const oracles = parseKaminoReserveOracles(
    makeSyntheticReserveBuffer({
      lendingMarket: 'CyyFApdfEzHM5dVowALutPiL3fZepMrThtQUed77A1KN',
      scopePrices: '3t4JZcueEzTbVP6kLxXrL3VpWx45jDer4eqysweBchNH',
      switchboardPrice: KAMINO_NULL_PUBKEY,
      switchboardTwap: KAMINO_NULL_PUBKEY,
      pythPrice: KAMINO_NULL_PUBKEY,
    }),
  );
  const ixs = [
    buildKaminoRefreshReserveInstruction('5cuL2uZzVyGVh6yDXFaKFd1vBWMEPqskZsPwDMEgjtmk', oracles),
    buildMemoInstruction('rebonka:v1:PST_CyyFAp:HUMAN_REVIEW:abcdef0123456789:50000'),
  ];
  const a = buildLegacyTransactionBase64(DEFAULT_SIMULATION_FEE_PAYER, ixs);
  const b = buildLegacyTransactionBase64(DEFAULT_SIMULATION_FEE_PAYER, ixs);
  assert.equal(a.txBase64, b.txBase64);
  assert.equal(a.txSha256, b.txSha256);
  assert.ok(a.txSizeBytes > 150);
});

test('parseKaminoOraclePriceLogs extracts live token prices from program logs', () => {
  const parsed = parseKaminoOraclePriceLogs([
    'Program KLend2g3cP87fffoy8q1mQqGKjrxjC8boSyAYavgmjD invoke [1]',
    'Program log: Instruction: RefreshReserve',
    'Program log: Token: PST Price: 1.1530',
    'Program log: Token: PYUSD Price: 0.9997',
  ]);
  assert.deepEqual(parsed, [
    { token: 'PST', priceUsd: 1.153 },
    { token: 'PYUSD', priceUsd: 0.9997 },
  ]);
});

test('simulateKaminoPreflightTx refuses BLOCKED markets before touching RPC', async () => {
  let rpcCalled = false;
  const fakeRpc = {
    getRawAccountsBase64: async () => {
      rpcCalled = true;
      throw new Error('Should not be called for BLOCKED card');
    },
    simulateTransaction: async () => {
      rpcCalled = true;
      throw new Error('Should not be called for BLOCKED card');
    },
  } as unknown as SolanaRpcClient;

  const report = await simulateKaminoPreflightTx({
    card: makeSampleCard('BLOCKED'),
    depositUsd: 100_000,
    rpc: fakeRpc,
  });

  assert.equal(rpcCalled, false);
  assert.equal(report.status, 'REFUSED_BLOCKED');
  assert.equal(report.onChain.simulated, false);
  assert.equal(report.onChain.zeroFundsSpent, true);
  assert.equal(report.preflight.safeMaxDepositUsd, 0);
  assert.ok(report.preflight.blockers.length >= 1);
});

test('simulateKaminoPreflightTx executes Kamino RefreshReserve + Memo for allowed markets', async () => {
  const buf = makeSyntheticReserveBuffer({
    lendingMarket: 'CyyFApdfEzHM5dVowALutPiL3fZepMrThtQUed77A1KN',
    scopePrices: '3t4JZcueEzTbVP6kLxXrL3VpWx45jDer4eqysweBchNH',
    switchboardPrice: KAMINO_NULL_PUBKEY,
    switchboardTwap: KAMINO_NULL_PUBKEY,
    pythPrice: KAMINO_NULL_PUBKEY,
  });
  const base64 = buf.toString('base64');

  const fakeRpc = {
    getRawAccountsBase64: async (pubkeys: string[]) => ({
      data: pubkeys.map((pubkey) => ({
        pubkey,
        exists: true,
        owner: KAMINO_LEND_PROGRAM_ID,
        lamports: 44460160,
        dataBase64: base64,
      })),
      receipt: {
        id: '001_solana-rpc_accounts',
        source: 'solana-rpc' as const,
        endpoint: 'mock#getMultipleAccounts',
        method: 'POST',
        timestamp: '2026-12-11T00:00:00.000Z',
        httpStatus: 200,
        sha256: '1111',
      },
    }),
    simulateTransaction: async () => ({
      data: {
        slot: 480163811,
        err: null,
        unitsConsumed: 73156,
        feeLamports: 5000,
        replacementBlockhash: 'AgxnHGcVhVo2AJzzfzepcfGKxChLJQN6LaZshMErwqw2',
        logs: [
          'Program log: Token: PST Price: 1.1530',
          'Program log: Token: PYUSD Price: 0.9997',
          'Program MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr success',
        ],
      },
      receipt: {
        id: '002_solana-rpc_sim',
        source: 'solana-rpc' as const,
        endpoint: 'mock#simulateTransaction',
        method: 'POST',
        timestamp: '2026-12-11T00:00:00.000Z',
        httpStatus: 200,
        sha256: '2222',
      },
    }),
  } as unknown as SolanaRpcClient;

  const report = await simulateKaminoPreflightTx({
    card: makeSampleCard('HUMAN_REVIEW'),
    depositUsd: 50_000,
    leverage: 2.5,
    rpc: fakeRpc,
  });

  assert.equal(report.status, 'SIMULATED_OK');
  assert.equal(report.onChain.simulated, true);
  assert.equal(report.onChain.zeroFundsSpent, true);
  assert.equal(report.onChain.unitsConsumed, 73156);
  assert.equal(report.onChain.slot, 480163811);
  assert.equal(report.receipts.length, 2);
  assert.deepEqual(report.onChain.oraclePricesFromLogs, [
    { token: 'PST', priceUsd: 1.153 },
    { token: 'PYUSD', priceUsd: 0.9997 },
  ]);
  assert.equal(report.preflight.gainExceedsFriction30d, true);
});
