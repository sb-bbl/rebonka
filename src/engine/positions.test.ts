import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildCardLookupContext,
  normalizeKaminoObligation,
  RawKaminoObligation,
} from './positions.js';
import { FeasibilityCard } from './types.js';

function makeTestCard(opts: {
  cardId: string;
  symbol: string;
  market: string;
  reserve: string;
  borrowReserve: string;
  borrowSymbol: string;
  yieldApy: number;
  borrowApy: number;
  routing: 'HUMAN_REVIEW' | 'BLOCKED';
}): FeasibilityCard {
  return {
    schemaVersion: 'rebonka-card-v1',
    cardId: opts.cardId,
    cardHash: '0'.repeat(64),
    generatedAt: '2026-12-11T00:00:00.000Z',
    attribution: 'Powered by CoinGecko API',
    asset: {
      symbol: opts.symbol,
      mint: `${opts.symbol}_MINT`,
      coingeckoCoinId: null,
      kaminoMarket: opts.market,
      kaminoMarketName: `${opts.symbol} Market`,
      kaminoMarketListedOn: null,
      kaminoReserve: opts.reserve,
      assetYieldApyPct: opts.yieldApy,
      maxLtv: 0.75,
      maxLeverage: 4,
    },
    requestedSizeUsd: 100000,
    overallStatus: opts.routing === 'BLOCKED' ? 'BLOCKED' : 'PASS',
    routing: opts.routing,
    headline: {
      exitCoveragePct: opts.routing === 'BLOCKED' ? 0.08 : 80,
      kaminoCollateralUsd: 10_000_000,
      summedPoolsReserveUsd: opts.routing === 'BLOCKED' ? 8000 : 8_000_000,
      mainPoolReserveUsd: opts.routing === 'BLOCKED' ? 8000 : 5_000_000,
      summary: 'test',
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
          top10HoldersPct: 20,
          gtScore: 80,
          solanaMintRedeemVerified: true,
          issuerName: null,
        },
        findings: [],
        receiptIds: [],
      },
      entry: {
        status: 'PASS',
        metrics: {
          cgNavPriceUsd: 1,
          cgOnchainPriceUsd: 1,
          kaminoOraclePriceUsd: 1,
          mainPoolPriceUsd: 1,
          poolVsNavPct: 0,
          isStale: false,
          mainPool24hVolUsd: 100000,
          total24hVolUsd: 100000,
          lastTradeTimestamp: null,
          lastTradeAgeHours: 1,
          primaryBorrowSymbol: opts.borrowSymbol,
          primaryBorrowAvailableUsd: 1_000_000,
          primaryBorrowUtilizationPct: 50,
          primaryBorrowApyPct: opts.borrowApy,
          borrowReserves: [
            {
              reserve: opts.borrowReserve,
              symbol: opts.borrowSymbol,
              supplyUsd: 2_000_000,
              borrowUsd: 1_000_000,
              availableUsd: 1_000_000,
              utilizationPct: 50,
              borrowApyPct: opts.borrowApy,
              loopCapacityAtMaxLtvUsd: 333_333,
              netLoopApyAtMaxLtvPct: 10,
              breakEvenBorrowApyPct: 12,
            },
          ],
          loopCapacityAtMaxLtvUsd: 333_333,
          netLoopApyAtMaxLtvPct: 10,
          breakEvenBorrowApyPct: 12,
        },
        findings: [],
        receiptIds: [],
      },
      exit: {
        status: opts.routing === 'BLOCKED' ? 'BLOCKED' : 'PASS',
        metrics: {
          kaminoCollateralUsd: 10_000_000,
          poolsCount: 5,
          mainPoolName: 'pool',
          mainPoolDex: 'orca',
          mainPoolAddress: 'addr',
          mainPoolReserveUsd: opts.routing === 'BLOCKED' ? 8000 : 5_000_000,
          summedPoolsReserveUsd: opts.routing === 'BLOCKED' ? 8000 : 8_000_000,
          exitCoverageMainPoolPct: opts.routing === 'BLOCKED' ? 0.08 : 50,
          exitCoverageAllPoolsPct: opts.routing === 'BLOCKED' ? 0.08 : 80,
          collateralToMainPoolMultiple: 2,
          ohlcvDaysSampled: 90,
          worstSingleDayWickPct: -1,
          daysWickBelowMinus1Pct: 0,
          dexExitClock: 'Seconds',
          issuerRedemptionClock: null,
          maxLtv: 0.75,
          liquidationThreshold: 0.8,
          minLiquidationBonusPct: 2,
          maxLiquidationBonusPct: 5,
          dexLiquidationFeasible: opts.routing !== 'BLOCKED',
          jupiterExitQuotes: [],
        },
        findings: [],
        receiptIds: [],
      },
    },
    receipts: [],
  };
}

test('normalizeKaminoObligation classifies 1.0x supply-only position as unleveraged', () => {
  const card = makeTestCard({
    cardId: 'SOL_7u3HeH',
    symbol: 'SOL',
    market: '7u3HeHxYDLhnCoErrtycNokbQYbWGzLs6JSDqGAv5PfF',
    reserve: 'd4A2prbA2whesmvHaL88BH6Ewn5N4bTSU2Ze8P6Bc4Q',
    borrowReserve: 'USDC_RES',
    borrowSymbol: 'USDC',
    yieldApy: 2.98,
    borrowApy: 3.76,
    routing: 'HUMAN_REVIEW',
  });
  const ctx = buildCardLookupContext([card], new Map());
  const raw: RawKaminoObligation = {
    obligationAddress: '2JhHHFpG7ygTU8GN6u4yeQxESQ7vmHtQLDK7nxxqQVaS',
    obligationTag: 0,
    humanTag: 'Vanilla',
    state: {
      tag: '0',
      lendingMarket: '7u3HeHxYDLhnCoErrtycNokbQYbWGzLs6JSDqGAv5PfF',
      owner: 'DGqDQZCYFRJKAjEaZfoF7r7KQM54qzM5D92GqFnqdWGK',
      deposits: [
        {
          depositReserve: 'd4A2prbA2whesmvHaL88BH6Ewn5N4bTSU2Ze8P6Bc4Q',
          depositedAmount: '214844645',
          marketValueSf: '13046615793028918404',
        },
      ],
      borrows: [],
    },
    refreshedStats: {
      userTotalDeposit: '14.16',
      userTotalBorrow: '0',
      netAccountValue: '14.16',
      leverage: '1',
      loanToValue: '0',
      liquidationLtv: '0.8',
    },
  };

  const pos = normalizeKaminoObligation(raw, ctx);
  assert.ok(pos);
  assert.equal(pos.positionType, 'unleveraged');
  assert.equal(pos.leverage, 1);
  assert.equal(pos.borrowedUsd, 0);
  assert.equal(pos.priceDropToLiqPct, null);
  assert.equal(pos.exitHealth, 'HUMAN_REVIEW');
  assert.equal(pos.primaryCardId, 'SOL_7u3HeH');
});

test('normalizeKaminoObligation classifies Multiply position with debt as looped and flags BLOCKED collateral', () => {
  const card = makeTestCard({
    cardId: 'nOPAL_HMNm3Z',
    symbol: 'nOPAL',
    market: 'HMNm3Z_MKT',
    reserve: 'NOPAL_RES',
    borrowReserve: 'USDC_RES',
    borrowSymbol: 'USDC',
    yieldApy: 10.5,
    borrowApy: 7.0,
    routing: 'BLOCKED',
  });
  const ctx = buildCardLookupContext([card], new Map());
  const raw: RawKaminoObligation = {
    obligationAddress: 'OBL_LOOP_1',
    obligationTag: 1,
    humanTag: 'Multiply',
    state: {
      tag: '1',
      lendingMarket: 'HMNm3Z_MKT',
      owner: 'OWNER_1',
      deposits: [{ depositReserve: 'NOPAL_RES', depositedAmount: '1000', marketValueSf: '100' }],
      borrows: [{ borrowReserve: 'USDC_RES', borrowedAmountSf: '600', marketValueSf: '60' }],
    },
    refreshedStats: {
      userTotalDeposit: '25000',
      userTotalBorrow: '15000',
      netAccountValue: '10000',
      leverage: '2.5',
      loanToValue: '0.6',
      liquidationLtv: '0.85',
    },
  };

  const pos = normalizeKaminoObligation(raw, ctx);
  assert.ok(pos);
  assert.equal(pos.positionType, 'looped');
  assert.equal(pos.leverage, 2.5);
  assert.equal(pos.ltvPct, 60);
  assert.equal(pos.liquidationLtvPct, 85);
  assert.equal(pos.priceDropToLiqPct, -29.41);
  assert.equal(pos.netApyPct, 15.75); // (25000*10.5% - 15000*7%) / 10000 = 15.75%
  assert.equal(pos.exitHealth, 'BLOCKED');
});

test('normalizeKaminoObligation treats 1.0x Vanilla supply with sub-1% dust debt as unleveraged', () => {
  const card = makeTestCard({
    cardId: 'PST_MKT',
    symbol: 'PST',
    market: 'PST_MARKET',
    reserve: 'PST_RES',
    borrowReserve: 'USDC_RES',
    borrowSymbol: 'USDC',
    yieldApy: 7.2,
    borrowApy: 5.0,
    routing: 'BLOCKED',
  });
  const ctx = buildCardLookupContext([card], new Map());
  const raw: RawKaminoObligation = {
    obligationAddress: 'OBL_DUST_1',
    obligationTag: 0,
    humanTag: 'Vanilla',
    state: {
      tag: '0',
      lendingMarket: 'PST_MARKET',
      owner: 'OWNER_DUST',
      deposits: [{ depositReserve: 'PST_RES', depositedAmount: '610000', marketValueSf: '610000' }],
      borrows: [{ borrowReserve: 'USDC_RES', borrowedAmountSf: '179', marketValueSf: '179' }],
    },
    refreshedStats: {
      userTotalDeposit: '610000',
      userTotalBorrow: '1.79',
      netAccountValue: '609998.21',
      leverage: '1.000003',
      loanToValue: '0.000003',
      liquidationLtv: '0.8',
    },
  };

  const pos = normalizeKaminoObligation(raw, ctx);
  assert.ok(pos);
  assert.equal(pos.positionType, 'unleveraged');
  assert.equal(pos.leverage, 1);
  assert.equal(pos.exitHealth, 'BLOCKED');
});
