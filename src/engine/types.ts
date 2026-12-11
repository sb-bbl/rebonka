import { ReceiptMeta } from '../receipts/recorder.js';

export type GateStatus = 'PASS' | 'WARN' | 'BLOCKED' | 'UNKNOWN';
export type RoutingDecision = 'HUMAN_REVIEW' | 'WATCH' | 'BLOCKED';

export interface IssuerRouteInfo {
  symbol: string;
  issuer: string;
  solanaMintRedeemVerified: boolean;
  redemptionClock: string;
  redemptionChains: string[];
  kycRequiredForDirectRedeem: boolean;
  notes: string;
  whatWouldResolve: string;
}

export interface GateFinding {
  code: string;
  severity: GateStatus;
  message: string;
  whatWouldResolve?: string;
}

export interface GateEvaluation<TMetrics> {
  status: GateStatus;
  metrics: TMetrics;
  findings: GateFinding[];
  receiptIds: string[];
}

export interface AccessMetrics {
  tokenStandard: 'spl-token' | 'token-2022' | 'unknown';
  mintExists: boolean;
  rpcMintAuthority: string | null;
  rpcFreezeAuthority: string | null;
  rpcExtensions: string[];
  hasTransferHook: boolean;
  hasPermanentDelegate: boolean;
  hasDefaultFrozenState: boolean;
  hasPausable: boolean;
  /** Program a transferHook points to; null when the extension is absent or has no program set. */
  transferHookProgramId: string | null;
  /** Address of the permanent delegate; null when the extension is absent or unset. */
  permanentDelegateAddress: string | null;
  /** True when the pausable extension is present and transfers are paused right now. */
  isPaused: boolean;
  cgReportedMintAuthority: string | null;
  cgReportedFreezeAuthority: string | null;
  /** CoinGecko /info explicitly says "no" for an authority that is active on-chain. */
  authorityDiscrepancy: boolean;
  /** CoinGecko /info returned no value for an authority that is active on-chain. */
  cgAuthorityNotReported: boolean;
  holdersCount: number | null;
  top10HoldersPct: number | null;
  gtScore: number | null;
  solanaMintRedeemVerified: boolean | null;
  issuerName: string | null;
}

export interface BorrowReserveSnapshot {
  reserve: string;
  symbol: string;
  /** True when Kamino borrowCurve is flat across utilization (fixed-rate borrow reserve). */
  isFixedRate?: boolean;
  supplyUsd: number;
  borrowUsd: number;
  availableUsd: number;
  utilizationPct: number;
  borrowApyPct: number;
  loopCapacityAtMaxLtvUsd: number;
  netLoopApyAtMaxLtvPct: number | null;
  breakEvenBorrowApyPct: number | null;
}

export interface EntryMetrics {
  cgNavPriceUsd: number | null;
  cgOnchainPriceUsd: number | null;
  kaminoOraclePriceUsd: number | null;
  mainPoolPriceUsd: number | null;
  poolVsNavPct: number | null;
  isStale: boolean;
  mainPool24hVolUsd: number;
  total24hVolUsd: number;
  lastTradeTimestamp: string | null;
  lastTradeAgeHours: number | null;
  primaryBorrowSymbol: string | null;
  primaryBorrowAvailableUsd: number | null;
  primaryBorrowUtilizationPct: number | null;
  primaryBorrowApyPct: number | null;
  /** Sum of actualAvailableLiquidityUsd across all active borrow reserves in this Kamino market. */
  totalBorrowAvailableUsd?: number | null;
  /** Borrow reserve with the highest free borrowable liquidity right now. */
  bestBorrowSymbol?: string | null;
  bestBorrowAvailableUsd?: number | null;
  bestBorrowUtilizationPct?: number | null;
  bestBorrowApyPct?: number | null;
  loopCapacityAtMaxLtvUsd: number | null;
  netLoopApyAtMaxLtvPct: number | null;
  breakEvenBorrowApyPct: number | null;
  borrowReserves: BorrowReserveSnapshot[];
}

export interface ExitQuoteSnapshot {
  /** True when the quote request itself failed (network, rate limit); says nothing about the route. */
  requestFailed?: boolean;
  sizeUsd: number;
  tradable: boolean;
  outUsdc?: number;
  effectivePriceUsd?: number;
  vsRefNavPct?: number;
  priceImpactPct?: number;
  venues?: string[];
  error?: string;
}

export interface ExitMetrics {
  kaminoCollateralUsd: number;
  poolsCount: number;
  mainPoolName: string | null;
  mainPoolDex: string | null;
  mainPoolAddress: string | null;
  /** Seller-side (counterparty token) liquidity in the largest Solana pool. */
  mainPoolReserveUsd: number;
  /** Summed seller-side (counterparty token) exit liquidity across all discovered Solana pools. */
  summedPoolsReserveUsd: number;
  /** Raw two-sided pool TVL (CoinGecko reserve_in_usd) for reference alongside seller-side exit liquidity. */
  totalPoolTvlUsd?: number;
  /** Number of pools whose exact seller-side composition was fetched via CoinGecko include_composition=true. */
  poolsCompositionVerified?: number;
  /** True for fiat-backed stablecoins that redeem 1:1 via issuer/market rather than DEX coverage. */
  exemptFromDexCoverage?: boolean;
  /** Headline metric: mainPoolReserveUsd / kaminoCollateralUsd * 100 */
  exitCoverageMainPoolPct: number | null;
  /** Headline metric: summedPoolsReserveUsd / kaminoCollateralUsd * 100 */
  exitCoverageAllPoolsPct: number | null;
  collateralToMainPoolMultiple: number | null;
  ohlcvDaysSampled: number;
  worstSingleDayWickPct: number | null;
  daysWickBelowMinus1Pct: number;
  dexExitClock: string;
  issuerRedemptionClock: string | null;
  maxLtv: number;
  liquidationThreshold: number | null;
  minLiquidationBonusPct: number | null;
  maxLiquidationBonusPct: number | null;
  dexLiquidationFeasible: boolean | null;
  jupiterExitQuotes: ExitQuoteSnapshot[];
}

export interface FeasibilityCard {
  schemaVersion: 'rebonka-card-v1';
  cardId: string;
  cardHash: string;
  generatedAt: string;
  attribution: 'Powered by CoinGecko API';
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
    maxLeverage: number;
  };
  requestedSizeUsd: number;
  overallStatus: GateStatus;
  routing: RoutingDecision;
  headline: {
    exitCoveragePct: number | null;
    kaminoCollateralUsd: number;
    summedPoolsReserveUsd: number;
    mainPoolReserveUsd: number;
    summary: string;
  };
  gates: {
    access: GateEvaluation<AccessMetrics>;
    entry: GateEvaluation<EntryMetrics>;
    exit: GateEvaluation<ExitMetrics>;
  };
  receipts: ReceiptMeta[];
}
