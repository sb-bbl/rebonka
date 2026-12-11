import { ReceiptMeta } from '../receipts/recorder.js';
import { SolanaRpcClient } from '../clients/solana-rpc.js';
import {
  buildKaminoRefreshReserveInstruction,
  buildLegacyTransactionBase64,
  buildMemoInstruction,
  DEFAULT_SIMULATION_FEE_PAYER,
  KAMINO_LEND_PROGRAM_ID,
  parseKaminoReserveOracles,
  SPL_MEMO_PROGRAM_ID,
} from '../clients/solana-tx.js';
import { netLoopApyPct, round2 } from './math.js';
import { BorrowReserveSnapshot, FeasibilityCard, RoutingDecision } from './types.js';

export interface SimulatePreflightInput {
  card: FeasibilityCard;
  depositUsd: number;
  leverage?: number;
  borrowReserve?: string;
  force?: boolean;
  rpc: SolanaRpcClient;
  feePayer?: string;
}

export interface OraclePriceLogEntry {
  token: string;
  priceUsd: number;
}

export interface PreflightSimulationReport {
  schemaVersion: 'rebonka-sim-v1';
  generatedAt: string;
  attribution: 'Powered by CoinGecko API';
  status: 'SIMULATED_OK' | 'SIMULATED_ERROR' | 'REFUSED_BLOCKED';
  forced: boolean;
  cardId: string;
  symbol: string;
  cardHash: string;
  routing: RoutingDecision;
  kaminoMarket: string;
  kaminoMarketName: string;
  collateralReserve: string;
  borrowSymbol: string | null;
  borrowReserve: string | null;
  params: {
    depositUsd: number;
    leverage: number;
    ltvPct: number;
    positionUsd: number;
    debtUsd: number;
  };
  preflight: {
    allowed: boolean;
    refusalReason: string | null;
    blockers: string[];
    warnings: string[];
    safeMaxDepositUsd: number;
    withinSafeCap: boolean;
    borrowAvailableUsd: number | null;
    borrowApyPct: number | null;
    collateralYieldApyPct: number | null;
    netLoopApyPct: number | null;
    expectedNetProfitAnnualUsd: number | null;
    expectedNetProfit30dUsd: number | null;
    estimatedExitCostUsd: number | null;
    estimatedExitImpactPct: number | null;
    exitQuoteNote: string | null;
    gainExceedsFriction30d: boolean | null;
  };
  onChain: {
    simulated: boolean;
    zeroFundsSpent: true;
    signatureVerified: false;
    rpcCluster: 'mainnet-beta';
    slot: number | null;
    err: unknown;
    unitsConsumed: number | null;
    estimatedFeeLamports: number | null;
    programsInvoked: string[];
    accountsTouched: string[];
    oraclePricesFromLogs: OraclePriceLogEntry[];
    memoText: string;
    logs: string[];
    txSizeBytes: number | null;
    txSha256: string | null;
  };
  receipts: ReceiptMeta[];
}

export function selectBorrowReserveForSimulation(
  card: FeasibilityCard,
  requestedBorrowReserve?: string,
): BorrowReserveSnapshot | null {
  const reserves = card.gates.entry.metrics.borrowReserves;
  if (!reserves || reserves.length === 0) return null;

  if (requestedBorrowReserve) {
    const exact = reserves.find(
      (r) =>
        r.reserve === requestedBorrowReserve ||
        r.symbol.toLowerCase() === requestedBorrowReserve.toLowerCase(),
    );
    if (exact) return exact;
  }

  // Prefer the reserve with the highest currently available borrow liquidity (matches Entry gate).
  return reserves.reduce((best, cur) => (cur.availableUsd > best.availableUsd ? cur : best), reserves[0]!);
}

export function parseKaminoOraclePriceLogs(logs: string[]): OraclePriceLogEntry[] {
  const entries: OraclePriceLogEntry[] = [];
  const re = /Program log:\s+Token:\s+([A-Za-z0-9._-]+)\s+Price:\s+([0-9]+(?:\.[0-9]+)?)/;
  for (const line of logs) {
    const m = line.match(re);
    if (m && m[1] && m[2]) {
      const priceUsd = Number(m[2]);
      if (Number.isFinite(priceUsd)) {
        entries.push({ token: m[1], priceUsd });
      }
    }
  }
  return entries;
}

export function evaluatePreflightEconomics(
  card: FeasibilityCard,
  depositUsd: number,
  leverageInput?: number,
  requestedBorrowReserve?: string,
) {
  const maxLev = Math.max(1, card.asset.maxLeverage || 1);
  const defaultLev = maxLev > 1 ? Math.min(maxLev, Math.max(1, Number((1 + (maxLev - 1) * 0.5).toFixed(2)))) : 1;
  const leverage = Number(
    Math.min(maxLev, Math.max(1, leverageInput ?? defaultLev)).toFixed(2),
  );
  const positionUsd = round2(depositUsd * leverage);
  const debtUsd = round2(positionUsd - depositUsd);
  const ltvPct = leverage > 1 ? round2(((leverage - 1) / leverage) * 100) : 0;

  const borrow = selectBorrowReserveForSimulation(card, requestedBorrowReserve);
  const borrowAvailableUsd = borrow?.availableUsd ?? card.gates.entry.metrics.totalBorrowAvailableUsd ?? null;
  const borrowApyPct = borrow?.borrowApyPct ?? card.gates.entry.metrics.primaryBorrowApyPct ?? null;
  const collateralYieldApyPct = card.asset.assetYieldApyPct;

  const loopApy =
    collateralYieldApyPct !== null && borrowApyPct !== null
      ? netLoopApyPct(leverage, collateralYieldApyPct, borrowApyPct)
      : collateralYieldApyPct !== null && leverage === 1
        ? round2(collateralYieldApyPct)
        : null;

  const expectedNetProfitAnnualUsd = loopApy !== null ? round2((depositUsd * loopApy) / 100) : null;
  const expectedNetProfit30dUsd =
    expectedNetProfitAnnualUsd !== null ? round2((expectedNetProfitAnnualUsd * 30) / 365) : null;

  // Deterministic safe max deposit cap (matches web UI):
  // - $0 if routing is BLOCKED
  // - min(25% of seller-side pools / leverage, borrowAvailable / (leverage - 1))
  let safeMaxDepositUsd = 0;
  if (card.routing !== 'BLOCKED') {
    const caps: number[] = [];
    if (!card.gates.exit.metrics.exemptFromDexCoverage) {
      const sellerPools = card.gates.exit.metrics.summedPoolsReserveUsd;
      caps.push((sellerPools * 0.25) / leverage);
    }
    if (leverage > 1 && borrowAvailableUsd !== null) {
      caps.push(borrowAvailableUsd / (leverage - 1));
    }
    safeMaxDepositUsd = caps.length > 0 ? Math.max(0, Math.floor(Math.min(...caps))) : Math.floor(depositUsd);
  }

  // Estimate instant exit cost from Jupiter quotes (honest about quote upper bound)
  const tradableQuotes = (card.gates.exit.metrics.jupiterExitQuotes ?? [])
    .filter((q) => q.tradable && typeof q.vsRefNavPct === 'number')
    .sort((a, b) => a.sizeUsd - b.sizeUsd);

  let estimatedExitCostUsd: number | null = null;
  let estimatedExitImpactPct: number | null = null;
  let exitQuoteNote: string | null = null;

  if (tradableQuotes.length > 0) {
    const match =
      tradableQuotes.find((q) => q.sizeUsd >= positionUsd) ?? tradableQuotes[tradableQuotes.length - 1]!;
    const impactPct = match.vsRefNavPct!;
    estimatedExitImpactPct = round2(impactPct);
    // Negative vsRefNavPct is a loss on exit; treat positive vsRefNavPct as 0 friction cost.
    estimatedExitCostUsd = impactPct < 0 ? round2((Math.abs(impactPct) / 100) * positionUsd) : 0;
    if (positionUsd > match.sizeUsd) {
      exitQuoteNote = `Extrapolated from $${match.sizeUsd.toLocaleString('en-US')} Jupiter quote (actual slippage at $${Math.round(positionUsd).toLocaleString('en-US')} may be higher)`;
    } else {
      exitQuoteNote = `Quoted by Jupiter at $${match.sizeUsd.toLocaleString('en-US')}`;
    }
  } else if (card.gates.exit.metrics.exemptFromDexCoverage) {
    estimatedExitCostUsd = 0;
    estimatedExitImpactPct = 0;
    exitQuoteNote = 'Fiat stablecoin (1:1 redemption exempt from DEX coverage)';
  } else {
    exitQuoteNote = 'No tradable Jupiter exit quote available';
  }

  const gainExceedsFriction30d =
    expectedNetProfit30dUsd !== null && estimatedExitCostUsd !== null
      ? expectedNetProfit30dUsd > estimatedExitCostUsd
      : null;

  const blockers: string[] = [];
  const warnings: string[] = [];
  for (const gate of [card.gates.access, card.gates.entry, card.gates.exit]) {
    for (const f of gate.findings) {
      if (f.severity === 'BLOCKED') blockers.push(`[${f.code}] ${f.message}`);
      else if (f.severity === 'WARN' || f.severity === 'UNKNOWN') warnings.push(`[${f.code}] ${f.message}`);
    }
  }

  const withinSafeCap = card.routing !== 'BLOCKED' && depositUsd <= safeMaxDepositUsd;
  if (card.routing !== 'BLOCKED' && !withinSafeCap) {
    warnings.push(
      `[SIZE_EXCEEDS_SAFE_CAP] Requested deposit $${Math.round(depositUsd).toLocaleString('en-US')} exceeds deterministic safe cap $${safeMaxDepositUsd.toLocaleString('en-US')} at ${leverage}x`,
    );
  }
  if (leverage > 1 && borrowAvailableUsd !== null && debtUsd > borrowAvailableUsd) {
    warnings.push(
      `[DEBT_EXCEEDS_BORROW_LIQ] Borrowed debt $${Math.round(debtUsd).toLocaleString('en-US')} exceeds available ${borrow?.symbol ?? 'borrow'} liquidity $${Math.round(borrowAvailableUsd).toLocaleString('en-US')}`,
    );
  }
  if (expectedNetProfitAnnualUsd !== null && expectedNetProfitAnnualUsd <= 0) {
    warnings.push(`[NEGATIVE_CARRY] Expected net APY is ${loopApy}% (${expectedNetProfitAnnualUsd}/yr)`);
  }
  if (gainExceedsFriction30d === false) {
    warnings.push(
      `[FRICTION_EXCEEDS_30D_GAIN] 30d net gain ($${expectedNetProfit30dUsd}) does not cover instant exit cost ($${estimatedExitCostUsd})`,
    );
  }

  return {
    borrow,
    params: { depositUsd: round2(depositUsd), leverage, ltvPct, positionUsd, debtUsd },
    preflight: {
      allowed: card.routing !== 'BLOCKED',
      refusalReason:
        card.routing === 'BLOCKED'
          ? `Refused before on-chain simulation: ${card.asset.symbol} is BLOCKED (${blockers[0] ?? card.headline.summary})`
          : null,
      blockers,
      warnings,
      safeMaxDepositUsd,
      withinSafeCap,
      borrowAvailableUsd,
      borrowApyPct,
      collateralYieldApyPct,
      netLoopApyPct: loopApy,
      expectedNetProfitAnnualUsd,
      expectedNetProfit30dUsd,
      estimatedExitCostUsd,
      estimatedExitImpactPct,
      exitQuoteNote,
      gainExceedsFriction30d,
    },
  };
}

export async function simulateKaminoPreflightTx(
  input: SimulatePreflightInput,
): Promise<PreflightSimulationReport> {
  const { card, depositUsd, leverage, borrowReserve, force = false, rpc } = input;
  const feePayer = input.feePayer ?? DEFAULT_SIMULATION_FEE_PAYER;

  if (!Number.isFinite(depositUsd) || depositUsd <= 0) {
    throw new Error(`Invalid depositUsd: ${depositUsd}`);
  }

  const econ = evaluatePreflightEconomics(card, depositUsd, leverage, borrowReserve);
  const memoText = `rebonka:v1:${card.cardId}:${card.routing}:${card.cardHash.slice(0, 16)}:${Math.round(econ.params.depositUsd)}`;

  // Hard deterministic guardrail: refuse BLOCKED collateral unless explicitly forced for inspection.
  if (!econ.preflight.allowed && !force) {
    return {
      schemaVersion: 'rebonka-sim-v1',
      generatedAt: new Date().toISOString(),
      attribution: 'Powered by CoinGecko API',
      status: 'REFUSED_BLOCKED',
      forced: false,
      cardId: card.cardId,
      symbol: card.asset.symbol,
      cardHash: card.cardHash,
      routing: card.routing,
      kaminoMarket: card.asset.kaminoMarket,
      kaminoMarketName: card.asset.kaminoMarketName,
      collateralReserve: card.asset.kaminoReserve,
      borrowSymbol: econ.borrow?.symbol ?? null,
      borrowReserve: econ.borrow?.reserve ?? null,
      params: econ.params,
      preflight: econ.preflight,
      onChain: {
        simulated: false,
        zeroFundsSpent: true,
        signatureVerified: false,
        rpcCluster: 'mainnet-beta',
        slot: null,
        err: null,
        unitsConsumed: null,
        estimatedFeeLamports: null,
        programsInvoked: [],
        accountsTouched: [],
        oraclePricesFromLogs: [],
        memoText,
        logs: [],
        txSizeBytes: null,
        txSha256: null,
      },
      receipts: [],
    };
  }

  const reservesToRefresh = [card.asset.kaminoReserve];
  if (econ.borrow && econ.borrow.reserve !== card.asset.kaminoReserve) {
    reservesToRefresh.push(econ.borrow.reserve);
  }

  const receipts: ReceiptMeta[] = [];
  const rawAccountsEnv = await rpc.getRawAccountsBase64(reservesToRefresh);
  receipts.push(rawAccountsEnv.receipt);

  const instructions = [];
  for (let i = 0; i < reservesToRefresh.length; i++) {
    const reserveAddr = reservesToRefresh[i]!;
    const acc = rawAccountsEnv.data[i];
    if (!acc || !acc.exists || !acc.dataBase64) {
      throw new Error(`Kamino reserve account not found on-chain: ${reserveAddr}`);
    }
    if (acc.owner !== KAMINO_LEND_PROGRAM_ID) {
      throw new Error(`Reserve ${reserveAddr} is owned by ${acc.owner}, expected ${KAMINO_LEND_PROGRAM_ID}`);
    }
    const oracles = parseKaminoReserveOracles(Buffer.from(acc.dataBase64, 'base64'));
    instructions.push(buildKaminoRefreshReserveInstruction(reserveAddr, oracles));
  }

  instructions.push(buildMemoInstruction(memoText));

  const built = buildLegacyTransactionBase64(feePayer, instructions);
  const simEnv = await rpc.simulateTransaction(built.txBase64, {
    cardId: card.cardId,
    depositUsd: Math.round(econ.params.depositUsd),
    leverage: econ.params.leverage,
    forced: force,
  });
  receipts.push(simEnv.receipt);

  const sim = simEnv.data;
  const oraclePricesFromLogs = parseKaminoOraclePriceLogs(sim.logs);

  return {
    schemaVersion: 'rebonka-sim-v1',
    generatedAt: new Date().toISOString(),
    attribution: 'Powered by CoinGecko API',
    status: sim.err === null ? 'SIMULATED_OK' : 'SIMULATED_ERROR',
    forced: force && !econ.preflight.allowed,
    cardId: card.cardId,
    symbol: card.asset.symbol,
    cardHash: card.cardHash,
    routing: card.routing,
    kaminoMarket: card.asset.kaminoMarket,
    kaminoMarketName: card.asset.kaminoMarketName,
    collateralReserve: card.asset.kaminoReserve,
    borrowSymbol: econ.borrow?.symbol ?? null,
    borrowReserve: econ.borrow?.reserve ?? null,
    params: econ.params,
    preflight: econ.preflight,
    onChain: {
      simulated: true,
      zeroFundsSpent: true,
      signatureVerified: false,
      rpcCluster: 'mainnet-beta',
      slot: sim.slot,
      err: sim.err,
      unitsConsumed: sim.unitsConsumed,
      estimatedFeeLamports: sim.feeLamports,
      programsInvoked: [KAMINO_LEND_PROGRAM_ID, SPL_MEMO_PROGRAM_ID],
      accountsTouched: built.accountKeys,
      oraclePricesFromLogs,
      memoText,
      logs: sim.logs,
      txSizeBytes: built.txSizeBytes,
      txSha256: built.txSha256,
    },
    receipts,
  };
}
