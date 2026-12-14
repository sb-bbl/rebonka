import crypto from 'node:crypto';
import { Decimal } from 'decimal.js';
import {
  AccountRole,
  address,
  appendTransactionMessageInstructions,
  compileTransaction,
  compressTransactionMessageUsingAddressLookupTables,
  createNoopSigner,
  createSolanaRpc,
  createTransactionMessage,
  getBase64EncodedWireTransaction,
  none,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  some,
  type Address,
  type Instruction,
} from '@solana/kit';
import { fetchAllMaybeAddressLookupTable } from '@solana-program/address-lookup-table';
import {
  getAssociatedTokenAddress,
  getCurrentLedgerInstant,
  getDepositWithLeverageIxs,
  getObligationType,
  getUserLutAddressAndSetupIxs,
  getWithdrawWithLeverageIxs,
  KaminoAction,
  KaminoMarket,
  ObligationTypeTag,
  PROGRAM_ID as KLEND_PROGRAM_ID,
  U64_MAX,
  VanillaObligation,
} from '@kamino-finance/klend-sdk';
import { ReceiptMeta, ReceiptRecorder } from '../receipts/recorder.js';
import { SPL_MEMO_PROGRAM_ID, SYSTEM_PROGRAM_ID } from '../clients/solana-tx.js';
import { evaluatePreflightEconomics } from './simulate.js';
import { FeasibilityCard, RoutingDecision } from './types.js';

export interface BuildLoopTxInput {
  card: FeasibilityCard;
  walletAddress: string;
  depositUsd: number;
  leverage: number;
  borrowReserve?: string;
  /** Which token the user is depositing from their wallet: 'sol', 'borrow' (e.g. USDC/PYUSD), or 'collateral' (e.g. PST). */
  depositAsset?: 'sol' | 'borrow' | 'collateral';
  /** Exact SOL amount when user enters deposit in SOL (avoids USD rounding drift). */
  depositSolAmount?: number;
  slippageBps?: number;
  /** Optional explicit override when depositUsd exceeds deterministic safeMaxDepositUsd (never bypasses BLOCKED). */
  acknowledgeCapWarning?: boolean;
  rpcUrl: string;
  jupiterBaseUrl?: string;
  jupiterApiKey?: string;
  kaminoApiBaseUrl?: string;
  feeWallet?: string;
  feeBps?: number;
  kaminoReferrer?: string;
  recorder: ReceiptRecorder;
}

export interface LoopTxBundleItem {
  kind: 'setup_kamino_account' | 'swap_sol_to_deposit' | 'kamino_deposit' | 'kamino_multiply_loop' | 'kamino_withdraw' | 'kamino_unwind_close';
  label: string;
  txBase64: string;
  txSizeBytes: number;
  txSha256: string;
  instructionCount: number;
  lookupTableCount: number;
  simulation: {
    slot: number | null;
    err: unknown;
    errSummary: string | null;
    fatal: boolean;
    unitsConsumed: number | null;
    logs: string[];
  };
}

export interface LoopBuildReport {
  schemaVersion: 'rebonka-loop-v1';
  generatedAt: string;
  attribution: 'Powered by CoinGecko API';
  status: 'READY_TO_SIGN' | 'REFUSED_BLOCKED' | 'REFUSED_SIZE_CAP' | 'BUILD_ERROR';
  cardId: string;
  symbol: string;
  cardHash: string;
  routing: RoutingDecision;
  walletAddress: string;
  kaminoMarket: string;
  kaminoMarketName: string;
  collateralSymbol: string;
  collateralMint: string;
  collateralReserve: string;
  borrowSymbol: string;
  borrowMint: string;
  borrowReserve: string;
  depositAsset: 'sol' | 'borrow' | 'collateral';
  depositSymbol: string;
  depositAmountUi: number;
  targetLeverage: number;
  slippageBps: number;
  fees: {
    jupiterPlatformFeeBps: number;
    feeAccountUsed: string | null;
    kaminoReferrerUsed: string | null;
  };
  preflight: {
    allowed: boolean;
    refusalReason: string | null;
    blockers: string[];
    warnings: string[];
    safeMaxDepositUsd: number;
    withinSafeCap: boolean;
    expectedNetProfitAnnualUsd: number | null;
    expectedNetProfit30dUsd: number | null;
    estimatedExitCostUsd: number | null;
    gainExceedsFriction30d: boolean | null;
  };
  calcs: {
    collateralToDepositUi: number;
    debtToBorrowUi: number;
    swapDebtInUi: number;
    swapExpectedCollOutUi: number;
    flashBorrowReserve: string;
    existingObligationAddress: string | null;
    needsKaminoAccountSetup: boolean;
  } | null;
  transactions: LoopTxBundleItem[];
  memoText: string;
  receipts: ReceiptMeta[];
}

interface JupQuoteWire {
  inAmount?: string;
  outAmount?: string;
  error?: string;
  [key: string]: unknown;
}

interface JupInstructionWire {
  programId: string;
  accounts: Array<{ pubkey: string; isSigner: boolean; isWritable: boolean }>;
  data: string;
}

const MAX_SOLANA_TX_BYTES = 1232;
const WSOL_MINT = 'So11111111111111111111111111111111111111112';
const COMPUTE_BUDGET_PROGRAM_ID = 'ComputeBudget111111111111111111111111111111';
let cachedMarketLuts: { fetchedAt: number; map: Map<string, string> } | null = null;

/**
 * Explicit ComputeBudget instructions (SetComputeUnitLimit + SetComputeUnitPrice).
 * Including SetComputeUnitPrice prevents wallets like Phantom from prepending their own
 * priority-fee instruction at index 0, which would otherwise shift Kamino's hardcoded
 * FlashBorrow/FlashRepay instruction index and revert flash-loan simulations.
 */
function buildComputeBudgetIxs(cuLimit = 1_000_000, microLamports = 20_000n): Instruction[] {
  const limitData = Buffer.alloc(5);
  limitData.writeUInt8(2, 0); // SetComputeUnitLimit discriminator
  limitData.writeUInt32LE(cuLimit, 1);

  const priceData = Buffer.alloc(9);
  priceData.writeUInt8(3, 0); // SetComputeUnitPrice discriminator
  priceData.writeBigUInt64LE(microLamports, 1);

  return [
    { programAddress: address(COMPUTE_BUDGET_PROGRAM_ID), accounts: [], data: new Uint8Array(limitData) },
    { programAddress: address(COMPUTE_BUDGET_PROGRAM_ID), accounts: [], data: new Uint8Array(priceData) },
  ];
}

async function getKaminoMarketLookupTable(kaminoApiBaseUrl: string, marketAddress: string): Promise<string | null> {
  const now = Date.now();
  if (cachedMarketLuts && now - cachedMarketLuts.fetchedAt < 10 * 60 * 1000) {
    return cachedMarketLuts.map.get(marketAddress) ?? null;
  }
  try {
    const res = await fetch(`${kaminoApiBaseUrl.replace(/\/$/, '')}/v2/kamino-market`);
    if (!res.ok) return null;
    const rows = (await res.json()) as Array<{ lendingMarket?: string; lookupTable?: string }>;
    const map = new Map<string, string>();
    for (const r of rows) {
      if (r.lendingMarket && r.lookupTable) map.set(r.lendingMarket, r.lookupTable);
    }
    cachedMarketLuts = { fetchedAt: now, map };
    return map.get(marketAddress) ?? null;
  } catch {
    return null;
  }
}

export function jupInstructionToKit(ix: JupInstructionWire): Instruction {
  return {
    programAddress: address(ix.programId),
    accounts: ix.accounts.map((a) => ({
      address: address(a.pubkey),
      role: a.isSigner
        ? a.isWritable
          ? AccountRole.WRITABLE_SIGNER
          : AccountRole.READONLY_SIGNER
        : a.isWritable
          ? AccountRole.WRITABLE
          : AccountRole.READONLY,
    })),
    data: new Uint8Array(Buffer.from(ix.data, 'base64')),
  };
}

export function buildKitMemoInstruction(memoText: string): Instruction {
  return {
    programAddress: address(SPL_MEMO_PROGRAM_ID),
    accounts: [],
    data: new Uint8Array(Buffer.from(memoText, 'utf8')),
  };
}

const ASSOCIATED_TOKEN_PROGRAM_ID = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL';
const FLASH_BORROW_DISCRIMINATOR = new Uint8Array([135, 231, 52, 167, 7, 52, 212, 193]);
const FLASH_REPAY_DISCRIMINATOR = new Uint8Array([185, 117, 0, 203, 96, 245, 180, 186]);

function hasDiscriminator(data: Uint8Array | undefined, disc: Uint8Array): boolean {
  if (!data || data.length < disc.length) return false;
  for (let i = 0; i < disc.length; i++) {
    if (data[i] !== disc[i]) return false;
  }
  return true;
}

/**
 * Strips selected Associated Token Account creation instructions positioned strictly before
 * Kamino's FlashBorrowReserveLiquidity and updates the u8 `borrowInstructionIndex` (byte 16)
 * inside every FlashRepayReserveLiquidity instruction so the on-chain flash-loan index check
 * remains exact. Returns both the compacted loop instruction list and the hoisted ATA ixs.
 */
export function stripAndHoistAtaIxsFromFlashLoop(
  ixs: Instruction[],
  opts: { existingAtas?: ReadonlySet<string>; hoistAllRemaining?: boolean },
): { loopIxs: Instruction[]; hoistedAtaIxs: Instruction[]; removedCount: number } {
  const borrowIdx = ixs.findIndex(
    (ix) => ix.programAddress === KLEND_PROGRAM_ID && hasDiscriminator(ix.data as Uint8Array | undefined, FLASH_BORROW_DISCRIMINATOR),
  );
  if (borrowIdx <= 0) {
    return { loopIxs: ixs, hoistedAtaIxs: [], removedCount: 0 };
  }

  const existing = opts.existingAtas ?? new Set<string>();
  const hoistAll = Boolean(opts.hoistAllRemaining);
  const loopIxs: Instruction[] = [];
  const hoistedAtaIxs: Instruction[] = [];
  let removedBeforeBorrow = 0;

  for (let i = 0; i < ixs.length; i++) {
    const ix = ixs[i];
    const isPreBorrowAta = i < borrowIdx && ix.programAddress === ASSOCIATED_TOKEN_PROGRAM_ID;
    if (isPreBorrowAta) {
      const ataAddr = ix.accounts?.[1]?.address;
      if (ataAddr && existing.has(ataAddr)) {
        removedBeforeBorrow++;
        continue;
      }
      if (hoistAll) {
        hoistedAtaIxs.push(ix);
        removedBeforeBorrow++;
        continue;
      }
    }
    loopIxs.push(ix);
  }

  if (removedBeforeBorrow === 0) {
    return { loopIxs: ixs, hoistedAtaIxs: [], removedCount: 0 };
  }

  const newBorrowIdx = borrowIdx - removedBeforeBorrow;
  if (
    newBorrowIdx < 0 ||
    newBorrowIdx >= loopIxs.length ||
    !hasDiscriminator(loopIxs[newBorrowIdx].data as Uint8Array | undefined, FLASH_BORROW_DISCRIMINATOR)
  ) {
    // Safety guard: never emit an inconsistent flash-loan index.
    return { loopIxs: ixs, hoistedAtaIxs: [], removedCount: 0 };
  }

  const adjusted = loopIxs.map((ix) => {
    const data = ix.data as Uint8Array | undefined;
    if (
      ix.programAddress === KLEND_PROGRAM_ID &&
      data &&
      data.length === 17 &&
      hasDiscriminator(data, FLASH_REPAY_DISCRIMINATOR)
    ) {
      const patched = new Uint8Array(data);
      patched[16] = newBorrowIdx;
      return { ...ix, data: patched } as Instruction;
    }
    return ix;
  });

  return { loopIxs: adjusted, hoistedAtaIxs, removedCount: removedBeforeBorrow };
}

async function fetchExistingAccountsSet(rpcUrl: string, pubkeys: string[]): Promise<Set<string>> {
  const unique = [...new Set(pubkeys.filter(Boolean))];
  if (unique.length === 0) return new Set();
  try {
    const res = await fetch(rpcUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'getMultipleAccounts',
        params: [unique, { encoding: 'base64', dataSlice: { offset: 0, length: 0 } }],
      }),
    });
    const json = (await res.json()) as { result?: { value?: Array<unknown | null> } };
    const values = json.result?.value ?? [];
    const out = new Set<string>();
    for (let i = 0; i < unique.length; i++) {
      if (values[i] !== null && values[i] !== undefined) out.add(unique[i]);
    }
    return out;
  } catch {
    return new Set();
  }
}

/**
 * Strips Jupiter setup instructions that duplicate work Kamino SDK and our ComputeBudget
 * wrapper already perform:
 *  - ComputeBudget instructions (we pass explicit budgetAndPriorityFeeIxs to klend-sdk)
 *  - Associated Token Account creations for collMint / debtMint (klend-sdk already creates both
 *    idempotently before the swap, and duplicate ATA instructions bloat v0 tx size past 1232 B)
 * Keeps any setup instruction for intermediate-hop mints or non-ATA programs.
 */
export function filterRedundantJupSetupIxs(
  setupIxs: JupInstructionWire[],
  managedMints: readonly string[],
): JupInstructionWire[] {
  const managed = new Set(managedMints);
  return setupIxs.filter((ix) => {
    if (ix.programId === COMPUTE_BUDGET_PROGRAM_ID) return false;
    if (ix.programId === ASSOCIATED_TOKEN_PROGRAM_ID) {
      const mintPubkey = ix.accounts?.[3]?.pubkey;
      if (mintPubkey && managed.has(mintPubkey)) return false;
    }
    return true;
  });
}

export function isJupiterInsufficientFunds(err: unknown, logs: string[]): boolean {
  const text = logs.join('\n');
  if (text.includes('JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4') && text.includes('0x1788')) {
    return true;
  }
  const s = JSON.stringify(err ?? '');
  return s.includes('"Custom":6024') && text.includes('JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4');
}

export function summarizeSimError(
  err: unknown,
  logs: string[],
  hasPrecedingSwap = false,
  hasPrecedingSetup = false,
): string | null {
  if (err === null || err === undefined) return null;
  const text = logs.join('\n');
  const errStr = JSON.stringify(err ?? '');
  const borrowLine = logs.find((l) => l.includes('cannot exceed maximum borrow value'));
  if (borrowLine) {
    return borrowLine.replace(/^Program log:\s*/, '') + ' (borrow factor reduces effective max leverage — try lowering leverage).';
  }
  if (
    text.includes('insufficient lamports') ||
    text.includes('insufficient funds') ||
    text.includes('InsufficientFunds') ||
    isJupiterInsufficientFunds(err, logs) ||
    (!hasPrecedingSwap && errStr.includes('"Custom":1'))
  ) {
    return hasPrecedingSwap
      ? 'Expected before Step 1: Step 1 swaps your SOL first; Step 2 will pass once Step 1 confirms on Solana.'
      : text.includes('insufficient lamports')
        ? 'Wallet does not hold enough SOL for this deposit amount (simulation ran against live on-chain balance).'
        : 'Wallet does not hold enough SOL / token balance for this deposit amount (simulation ran against live on-chain balance).';
  }
  const anchorMsg = text.match(/Error Message:\s*([^\n]+)/);
  if (
    text.includes('owner_user_metadata') ||
    text.includes('AccountOwnedByWrongProgram') ||
    (hasPrecedingSetup && (text.includes('AccountNotInitialized') || errStr.includes('"Custom":3012')))
  ) {
    return 'First-time Kamino wallet: Step 1 initializes your Kamino account and token accounts; the flash-loop passes once Step 1 confirms.';
  }
  if (text.includes('InvalidAccountForFee') || text.includes('AccountNotFound')) {
    return 'Connected wallet needs a small SOL balance (~0.05 SOL) for transaction fees and Kamino Obligation rent.';
  }
  if (text.includes('SlippageToleranceExceeded')) {
    return 'Jupiter swap slippage exceeded tolerance; try increasing slippage or lowering position size.';
  }
  if (anchorMsg && anchorMsg[1]) {
    return `Kamino rejected transaction: ${anchorMsg[1].trim()}`;
  }
  return `Solana simulation returned ${errStr}`;
}

function isFatalSimulationError(
  err: unknown,
  logs: string[],
  hasPrecedingSwap: boolean,
  hasPrecedingSetup: boolean,
): boolean {
  if (err === null || err === undefined) return false;
  const text = logs.join('\n');
  const errStr = JSON.stringify(err ?? '');
  if (
    hasPrecedingSwap &&
    (text.includes('insufficient funds') ||
      text.includes('InsufficientFunds') ||
      isJupiterInsufficientFunds(err, logs))
  ) {
    return false; // Expected before Step 1 swap actually runs on-chain
  }
  if (
    hasPrecedingSetup &&
    (text.includes('owner_user_metadata') ||
      text.includes('AccountOwnedByWrongProgram') ||
      text.includes('AccountNotInitialized') ||
      errStr.includes('"Custom":3012'))
  ) {
    return false; // Expected before Step 1 Kamino account / ATA setup runs on-chain
  }
  return true;
}

async function rpcSimulateBase64(
  rpcUrl: string,
  txBase64: string,
): Promise<{ slot: number | null; err: unknown; unitsConsumed: number | null; logs: string[] }> {
  const res = await fetch(rpcUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'simulateTransaction',
      params: [
        txBase64,
        {
          encoding: 'base64',
          sigVerify: false,
          replaceRecentBlockhash: true,
          commitment: 'processed',
        },
      ],
    }),
  });
  const json = (await res.json()) as {
    result?: {
      context?: { slot?: number };
      value?: { err?: unknown; unitsConsumed?: number | null; logs?: string[] | null };
    };
    error?: { message?: string };
  };
  if (json.error) {
    return {
      slot: null,
      err: json.error,
      unitsConsumed: null,
      logs: [json.error.message ?? JSON.stringify(json.error)],
    };
  }
  const v = json.result?.value;
  return {
    slot: json.result?.context?.slot ?? null,
    err: v?.err ?? null,
    unitsConsumed: typeof v?.unitsConsumed === 'number' ? v.unitsConsumed : null,
    logs: Array.isArray(v?.logs) ? v.logs : [],
  };
}

async function resolveInitializedFeeAccount(
  rpcUrl: string,
  feeWallet: string | undefined,
  feeBps: number,
  outputMint: Address,
): Promise<{ effectiveFeeBps: number; feeAccount: string | null }> {
  if (!feeWallet || !Number.isFinite(feeBps) || feeBps <= 0 || feeBps > 200) {
    return { effectiveFeeBps: 0, feeAccount: null };
  }
  try {
    const ata = await getAssociatedTokenAddress(outputMint, address(feeWallet));
    const res = await fetch(rpcUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'getAccountInfo',
        params: [ata, { encoding: 'base64' }],
      }),
    });
    const json = (await res.json()) as { result?: { value: unknown } };
    if (json.result?.value) {
      return { effectiveFeeBps: Math.round(feeBps), feeAccount: ata };
    }
    return { effectiveFeeBps: 0, feeAccount: null };
  } catch {
    return { effectiveFeeBps: 0, feeAccount: null };
  }
}

export async function buildKaminoLoopTransaction(input: BuildLoopTxInput): Promise<LoopBuildReport> {
  const {
    card,
    walletAddress,
    depositUsd,
    leverage,
    borrowReserve,
    depositAsset = 'borrow',
    depositSolAmount,
    slippageBps = 50,
    acknowledgeCapWarning = false,
    rpcUrl,
    jupiterBaseUrl = 'https://lite-api.jup.ag',
    jupiterApiKey,
    kaminoApiBaseUrl = 'https://api.kamino.finance',
    feeWallet,
    feeBps = 0,
    kaminoReferrer,
    recorder,
  } = input;

  if (!Number.isFinite(depositUsd) || depositUsd <= 0) {
    throw new Error('depositUsd must be a positive number');
  }
  if (!Number.isFinite(leverage) || leverage < 1.0) {
    throw new Error('leverage must be at least 1.0x');
  }
  const isPlainDeposit = leverage < 1.05;
  // Validate wallet pubkey syntax cleanly
  const walletAddr = address(walletAddress);

  const econ = evaluatePreflightEconomics(card, depositUsd, leverage, borrowReserve);
  const selectedBorrow = econ.borrow;
  if (!selectedBorrow) {
    throw new Error(`No active borrow reserve found for ${card.asset.symbol}`);
  }

  const memoText = `rebonka:v1:${card.cardId}:${card.routing}:${card.cardHash.slice(0, 16)}:${Math.round(depositUsd)}`;
  const basePreflight = {
    allowed: econ.preflight.allowed,
    refusalReason: econ.preflight.refusalReason,
    blockers: econ.preflight.blockers,
    warnings: econ.preflight.warnings,
    safeMaxDepositUsd: econ.preflight.safeMaxDepositUsd,
    withinSafeCap: econ.preflight.withinSafeCap,
    expectedNetProfitAnnualUsd: econ.preflight.expectedNetProfitAnnualUsd,
    expectedNetProfit30dUsd: econ.preflight.expectedNetProfit30dUsd,
    estimatedExitCostUsd: econ.preflight.estimatedExitCostUsd,
    gainExceedsFriction30d: econ.preflight.gainExceedsFriction30d,
  };

  // Hard deterministic guardrail #1: NEVER build a loop tx for a BLOCKED market.
  if (card.routing === 'BLOCKED') {
    return {
      schemaVersion: 'rebonka-loop-v1',
      generatedAt: new Date().toISOString(),
      attribution: 'Powered by CoinGecko API',
      status: 'REFUSED_BLOCKED',
      cardId: card.cardId,
      symbol: card.asset.symbol,
      cardHash: card.cardHash,
      routing: card.routing,
      walletAddress,
      kaminoMarket: card.asset.kaminoMarket,
      kaminoMarketName: card.asset.kaminoMarketName,
      collateralSymbol: card.asset.symbol,
      collateralMint: card.asset.mint,
      collateralReserve: card.asset.kaminoReserve,
      borrowSymbol: selectedBorrow.symbol,
      borrowMint: '',
      borrowReserve: selectedBorrow.reserve,
      depositAsset,
      depositSymbol: depositAsset === 'sol' ? 'SOL' : depositAsset === 'borrow' ? selectedBorrow.symbol : card.asset.symbol,
      depositAmountUi: depositAsset === 'sol' && depositSolAmount ? depositSolAmount : depositUsd,
      targetLeverage: econ.params.leverage,
      slippageBps,
      fees: { jupiterPlatformFeeBps: 0, feeAccountUsed: null, kaminoReferrerUsed: null },
      preflight: basePreflight,
      calcs: null,
      transactions: [],
      memoText,
      receipts: [],
    };
  }

  // Soft-to-hard guardrail #2: refuse deposits above deterministic safe cap unless explicitly acknowledged.
  if (!econ.preflight.withinSafeCap && !acknowledgeCapWarning) {
    return {
      schemaVersion: 'rebonka-loop-v1',
      generatedAt: new Date().toISOString(),
      attribution: 'Powered by CoinGecko API',
      status: 'REFUSED_SIZE_CAP',
      cardId: card.cardId,
      symbol: card.asset.symbol,
      cardHash: card.cardHash,
      routing: card.routing,
      walletAddress,
      kaminoMarket: card.asset.kaminoMarket,
      kaminoMarketName: card.asset.kaminoMarketName,
      collateralSymbol: card.asset.symbol,
      collateralMint: card.asset.mint,
      collateralReserve: card.asset.kaminoReserve,
      borrowSymbol: selectedBorrow.symbol,
      borrowMint: '',
      borrowReserve: selectedBorrow.reserve,
      depositAsset,
      depositSymbol: depositAsset === 'sol' ? 'SOL' : depositAsset === 'borrow' ? selectedBorrow.symbol : card.asset.symbol,
      depositAmountUi: depositAsset === 'sol' && depositSolAmount ? depositSolAmount : depositUsd,
      targetLeverage: econ.params.leverage,
      slippageBps,
      fees: { jupiterPlatformFeeBps: 0, feeAccountUsed: null, kaminoReferrerUsed: null },
      preflight: {
        ...basePreflight,
        refusalReason: `Deposit $${Math.round(depositUsd).toLocaleString('en-US')} exceeds deterministic safe exit cap $${econ.preflight.safeMaxDepositUsd.toLocaleString('en-US')} at ${econ.params.leverage}x.`,
      },
      calcs: null,
      transactions: [],
      memoText,
      receipts: [],
    };
  }

  const rpc = createSolanaRpc(rpcUrl);
  const owner = createNoopSigner(walletAddr);
  const marketAddr = address(card.asset.kaminoMarket);
  const collReserveAddr = address(card.asset.kaminoReserve);
  const debtReserveAddr = address(selectedBorrow.reserve);

  const market = await KaminoMarket.load(rpc as never, marketAddr, 400, KLEND_PROGRAM_ID);
  if (!market) {
    throw new Error(`Failed to load Kamino market on-chain: ${card.asset.kaminoMarket}`);
  }

  const collReserve = market.getExistingReserveByAddress(collReserveAddr);
  const debtReserve = market.getExistingReserveByAddress(debtReserveAddr);
  const collMint = collReserve.getLiquidityMint();
  const debtMint = debtReserve.getLiquidityMint();
  const collDecimals = Number(collReserve.state.liquidity.mintDecimals);
  const debtDecimals = Number(debtReserve.state.liquidity.mintDecimals);
  const collPriceUsd = collReserve.getOracleMarketPrice();
  const debtPriceUsd = debtReserve.getOracleMarketPrice();

  if (collPriceUsd.lte(0) || debtPriceUsd.lte(0)) {
    throw new Error('Kamino reserve oracle returned zero price');
  }

  const priceDebtToColl = debtPriceUsd.div(collPriceUsd);
  const receipts: ReceiptMeta[] = [];
  const jupHeaders: Record<string, string> = { 'content-type': 'application/json' };
  if (jupiterApiKey) jupHeaders['x-api-key'] = jupiterApiKey;

  const isDebtSol = debtMint === WSOL_MINT;
  const isCollSol = collMint === WSOL_MINT;
  const referrerOpt = kaminoReferrer ? some(address(kaminoReferrer)) : none<Address>();
  const ledgerInstant = await getCurrentLedgerInstant(rpc as never);

  // ==================== 1.0x PLAIN KAMINO DEPOSIT (ZERO DEBT) ====================
  if (isPlainDeposit) {
    const transactions: LoopTxBundleItem[] = [];
    const inputMint: Address =
      depositAsset === 'sol'
        ? address(WSOL_MINT)
        : depositAsset === 'borrow'
          ? debtMint
          : collMint;
    const inputSymbol =
      depositAsset === 'sol' ? 'SOL' : depositAsset === 'borrow' ? selectedBorrow.symbol : card.asset.symbol;
    const needsSwapToColl = inputMint !== collMint;

    let displayDepositAmountUi = 0;
    let collDepositUiDec: Decimal;
    let swapInUi = 0;
    let effectiveFeeBps = 0;
    let feeAccountUsed: string | null = null;

    if (needsSwapToColl) {
      let inAmountRaw: string;
      if (depositAsset === 'sol') {
        const solAmt = depositSolAmount && depositSolAmount > 0 ? depositSolAmount : depositUsd / 60;
        const lamports = Math.max(1_000_000, Math.floor(solAmt * 1e9));
        inAmountRaw = String(lamports);
        displayDepositAmountUi = Number((lamports / 1e9).toFixed(4));
        swapInUi = displayDepositAmountUi;
      } else {
        const amtDec = new Decimal(depositUsd)
          .div(debtPriceUsd)
          .toDecimalPlaces(Math.min(6, debtDecimals), Decimal.ROUND_DOWN);
        inAmountRaw = amtDec.mul(new Decimal(10).pow(debtDecimals)).floor().toFixed(0);
        displayDepositAmountUi = Number(amtDec.toFixed(4));
        swapInUi = displayDepositAmountUi;
      }

      const feeRes = await resolveInitializedFeeAccount(rpcUrl, feeWallet, feeBps, collMint);
      effectiveFeeBps = feeRes.effectiveFeeBps;
      feeAccountUsed = feeRes.feeAccount;
      const feeQuery = effectiveFeeBps > 0 ? `&platformFeeBps=${effectiveFeeBps}` : '';

      const qUrl =
        `${jupiterBaseUrl.replace(/\/$/, '')}/swap/v1/quote` +
        `?inputMint=${inputMint}&outputMint=${collMint}` +
        `&amount=${inAmountRaw}&slippageBps=${Math.round(slippageBps)}${feeQuery}`;
      const qRes = await fetch(qUrl, { headers: jupiterApiKey ? { 'x-api-key': jupiterApiKey } : undefined });
      const qJson = (await qRes.json()) as JupQuoteWire;
      if (!qRes.ok || !qJson.outAmount) {
        throw new Error(`Jupiter ${inputSymbol} -> ${card.asset.symbol} quote failed: ${qJson.error ?? JSON.stringify(qJson)}`);
      }
      receipts.push(
        recorder.record({
          source: 'jupiter',
          endpoint: `${jupiterBaseUrl.replace(/\/$/, '')}/swap/v1/quote`,
          method: 'GET',
          params: { inputMint, outputMint: collMint, amount: inAmountRaw, slippageBps, platformFeeBps: effectiveFeeBps },
          httpStatus: qRes.status,
          data: qJson,
        }).receipt,
      );

      const swapBody: Record<string, unknown> = {
        quoteResponse: qJson,
        userPublicKey: walletAddr,
        wrapAndUnwrapSol: true,
        dynamicComputeUnitLimit: true,
      };
      if (effectiveFeeBps > 0 && feeAccountUsed) swapBody.feeAccount = feeAccountUsed;

      const sRes = await fetch(`${jupiterBaseUrl.replace(/\/$/, '')}/swap/v1/swap`, {
        method: 'POST',
        headers: jupHeaders,
        body: JSON.stringify(swapBody),
      });
      const sJson = (await sRes.json()) as { swapTransaction?: string; error?: string };
      if (!sRes.ok || !sJson.swapTransaction) {
        throw new Error(`Jupiter swap build failed: ${sJson.error ?? JSON.stringify(sJson)}`);
      }
      const swapBytes = Buffer.from(sJson.swapTransaction, 'base64');
      const swapSim = await rpcSimulateBase64(rpcUrl, sJson.swapTransaction);
      transactions.push({
        kind: 'swap_sol_to_deposit',
        label: `Step 1/2: Swap ${displayDepositAmountUi} ${inputSymbol} → ${card.asset.symbol}`,
        txBase64: sJson.swapTransaction,
        txSizeBytes: swapBytes.length,
        txSha256: crypto.createHash('sha256').update(swapBytes).digest('hex'),
        instructionCount: 1,
        lookupTableCount: 1,
        simulation: {
          ...swapSim,
          errSummary: summarizeSimError(swapSim.err, swapSim.logs),
          fatal: swapSim.err !== null,
        },
      });

      collDepositUiDec = new Decimal(qJson.outAmount)
        .div(new Decimal(10).pow(collDecimals))
        .mul(new Decimal(1).minus(new Decimal(slippageBps).div(10_000)))
        .toDecimalPlaces(Math.min(6, collDecimals), Decimal.ROUND_DOWN);
    } else {
      collDepositUiDec =
        depositAsset === 'sol' && isCollSol && depositSolAmount && depositSolAmount > 0
          ? new Decimal(depositSolAmount).toDecimalPlaces(6, Decimal.ROUND_DOWN)
          : new Decimal(depositUsd).div(collPriceUsd).toDecimalPlaces(Math.min(6, collDecimals), Decimal.ROUND_DOWN);
      displayDepositAmountUi = Number(collDepositUiDec.toFixed(4));
    }

    const depositBaseUnits = collDepositUiDec.mul(new Decimal(10).pow(collDecimals)).floor().toFixed(0);
    const depositAction = await KaminoAction.buildDepositTxns({
      kaminoMarket: market,
      amount: depositBaseUnits,
      reserveAddress: collReserveAddr,
      owner,
      obligation: new VanillaObligation(KLEND_PROGRAM_ID),
      useV2Ixs: true,
      scopeRefreshConfig: undefined,
      includeAtaIxs: true,
      initUserMetadata: { skipInitialization: false, skipLutCreation: true },
      referrer: referrerOpt,
      currentLedgerInstant: ledgerInstant,
    });

    const depositIxs = KaminoAction.actionToIxs(depositAction);
    const marketLut = await getKaminoMarketLookupTable(kaminoApiBaseUrl, card.asset.kaminoMarket);
    const lutMap: Record<Address, Address[]> = {};
    if (marketLut) {
      const maybeLuts = await fetchAllMaybeAddressLookupTable(rpc as never, [address(marketLut)]);
      for (const l of maybeLuts) {
        if (l.exists) lutMap[l.address] = [...l.data.addresses];
      }
    }

    const { value: latestBlockhash } = await rpc.getLatestBlockhash().send();
    const compileDep = (ixs: Instruction[]) => {
      const msg = pipe(
        createTransactionMessage({ version: 0 }),
        (m) => setTransactionMessageFeePayerSigner(owner, m),
        (m) => setTransactionMessageLifetimeUsingBlockhash(latestBlockhash, m),
        (m) => appendTransactionMessageInstructions(ixs, m),
        (m) => compressTransactionMessageUsingAddressLookupTables(m, lutMap),
      );
      const txBase64 = getBase64EncodedWireTransaction(compileTransaction(msg));
      const txBytes = Buffer.from(txBase64, 'base64');
      return { txBase64, txBytes, instructionCount: ixs.length };
    };

    let depTx = compileDep([...depositIxs, buildKitMemoInstruction(memoText)]);
    if (depTx.txBytes.length > MAX_SOLANA_TX_BYTES) depTx = compileDep(depositIxs);

    const depSim = await rpcSimulateBase64(rpcUrl, depTx.txBase64);
    receipts.push(
      recorder.record({
        source: 'solana-rpc',
        endpoint: `${rpcUrl}#simulateTransaction(kamino-deposit-1x)`,
        method: 'POST',
        params: {
          cardId: card.cardId,
          wallet: walletAddress,
          depositUsd: Math.round(depositUsd),
          leverage: 1,
          txSizeBytes: depTx.txBytes.length,
          slot: depSim.slot ?? undefined,
          unitsConsumed: depSim.unitsConsumed ?? undefined,
          ok: depSim.err === null,
        },
        httpStatus: 200,
        data: { slot: depSim.slot, err: depSim.err, unitsConsumed: depSim.unitsConsumed, logsTail: depSim.logs.slice(-10) },
      }).receipt,
    );

    transactions.push({
      kind: 'kamino_deposit',
      label: needsSwapToColl
        ? `Step 2/2: Deposit ${Number(collDepositUiDec.toFixed(4))} ${card.asset.symbol} into Kamino (0 debt)`
        : `Deposit ${Number(collDepositUiDec.toFixed(4))} ${card.asset.symbol} into Kamino (0 debt)`,
      txBase64: depTx.txBase64,
      txSizeBytes: depTx.txBytes.length,
      txSha256: crypto.createHash('sha256').update(depTx.txBytes).digest('hex'),
      instructionCount: depTx.instructionCount,
      lookupTableCount: Object.keys(lutMap).length,
      simulation: {
        ...depSim,
        errSummary: summarizeSimError(depSim.err, depSim.logs, needsSwapToColl),
        fatal: isFatalSimulationError(depSim.err, depSim.logs, needsSwapToColl, false),
      },
    });

    return {
      schemaVersion: 'rebonka-loop-v1',
      generatedAt: new Date().toISOString(),
      attribution: 'Powered by CoinGecko API',
      status: 'READY_TO_SIGN',
      cardId: card.cardId,
      symbol: card.asset.symbol,
      cardHash: card.cardHash,
      routing: card.routing,
      walletAddress,
      kaminoMarket: card.asset.kaminoMarket,
      kaminoMarketName: card.asset.kaminoMarketName,
      collateralSymbol: card.asset.symbol,
      collateralMint: collMint,
      collateralReserve: card.asset.kaminoReserve,
      borrowSymbol: selectedBorrow.symbol,
      borrowMint: debtMint,
      borrowReserve: selectedBorrow.reserve,
      depositAsset,
      depositSymbol: inputSymbol,
      depositAmountUi: displayDepositAmountUi,
      targetLeverage: 1,
      slippageBps,
      fees: {
        jupiterPlatformFeeBps: effectiveFeeBps,
        feeAccountUsed,
        kaminoReferrerUsed: kaminoReferrer ?? null,
      },
      preflight: basePreflight,
      calcs: {
        collateralToDepositUi: Number(collDepositUiDec.toFixed(4)),
        debtToBorrowUi: 0,
        swapDebtInUi: swapInUi,
        swapExpectedCollOutUi: needsSwapToColl ? Number(collDepositUiDec.toFixed(4)) : 0,
        flashBorrowReserve: 'none (1.0x)',
        existingObligationAddress: null,
        needsKaminoAccountSetup: false,
      },
      transactions,
      memoText,
      receipts,
    };
  }

  // Guardrail: verify leverage against Kamino's real on-chain borrowFactor & elevation group!
  const pairMaxLev = market.getMaxLeverageForPair(collReserveAddr, debtReserveAddr);
  if (Number.isFinite(pairMaxLev) && pairMaxLev >= 1 && econ.params.leverage > pairMaxLev * 0.96) {
    const safeRec = Math.max(1.1, Math.floor(pairMaxLev * 9.4) / 10);
    const reason =
      econ.params.leverage > pairMaxLev
        ? `Requested ${econ.params.leverage}× exceeds Kamino's real on-chain max leverage of ${pairMaxLev.toFixed(2)}× for ${card.asset.symbol}/${selectedBorrow.symbol} (after borrow factor).`
        : `Requested ${econ.params.leverage}× is too close to Kamino's ${pairMaxLev.toFixed(2)}× max leverage once swap slippage & flash-loan fees are included.`;
    throw new Error(`${reason} Lower leverage to ≤ ${safeRec.toFixed(1)}×.`);
  }

  const needsSolEntrySwap = depositAsset === 'sol' && !isDebtSol && !isCollSol;

  let selectedTokenMint: Address =
    depositAsset === 'collateral' ? collMint : depositAsset === 'sol' && isCollSol ? collMint : debtMint;
  const depositTokenPriceUsd = selectedTokenMint === debtMint ? debtPriceUsd : collPriceUsd;
  const depositDecimals = selectedTokenMint === debtMint ? debtDecimals : collDecimals;

  let depositAmountDec = new Decimal(depositUsd)
    .div(depositTokenPriceUsd)
    .toDecimalPlaces(Math.min(6, depositDecimals), Decimal.ROUND_DOWN);
  let displayDepositSymbol =
    depositAsset === 'sol' ? 'SOL' : depositAsset === 'borrow' ? selectedBorrow.symbol : card.asset.symbol;
  let displayDepositAmountUi = Number(depositAmountDec.toFixed(4));

  // If user enters exact SOL on a native SOL-market (debt or coll is WSOL), use exact SOL amount directly.
  if (depositAsset === 'sol' && (isDebtSol || isCollSol) && depositSolAmount && depositSolAmount > 0) {
    depositAmountDec = new Decimal(depositSolAmount).toDecimalPlaces(6, Decimal.ROUND_DOWN);
    displayDepositAmountUi = Number(depositAmountDec.toFixed(4));
  }

  // Optional pre-step: swap user's SOL -> debtMint via Jupiter when looping a non-SOL market from SOL.
  let solSwapTxItem: LoopTxBundleItem | null = null;
  if (needsSolEntrySwap) {
    const solAmt = depositSolAmount && depositSolAmount > 0 ? depositSolAmount : depositUsd / 60;
    const solLamports = Math.max(1_000_000, Math.floor(solAmt * 1e9)); // min 0.001 SOL
    displayDepositAmountUi = Number((solLamports / 1e9).toFixed(4));

    const solFee = await resolveInitializedFeeAccount(rpcUrl, feeWallet, feeBps, debtMint);
    const feeQuery = solFee.effectiveFeeBps > 0 ? `&platformFeeBps=${solFee.effectiveFeeBps}` : '';
    const qUrl =
      `${jupiterBaseUrl.replace(/\/$/, '')}/swap/v1/quote` +
      `?inputMint=${WSOL_MINT}&outputMint=${debtMint}` +
      `&amount=${solLamports}&slippageBps=${Math.round(slippageBps)}${feeQuery}`;
    const qRes = await fetch(qUrl, { headers: jupiterApiKey ? { 'x-api-key': jupiterApiKey } : undefined });
    const qJson = (await qRes.json()) as JupQuoteWire;
    if (!qRes.ok || !qJson.outAmount) {
      throw new Error(`Jupiter SOL -> ${selectedBorrow.symbol} quote failed: ${qJson.error ?? JSON.stringify(qJson)}`);
    }
    const qRec = recorder.record({
      source: 'jupiter',
      endpoint: `${jupiterBaseUrl.replace(/\/$/, '')}/swap/v1/quote`,
      method: 'GET',
      params: { inputMint: WSOL_MINT, outputMint: debtMint, amount: solLamports, slippageBps },
      httpStatus: qRes.status,
      data: qJson,
    });
    receipts.push(qRec.receipt);

    const swapBody: Record<string, unknown> = {
      quoteResponse: qJson,
      userPublicKey: walletAddr,
      wrapAndUnwrapSol: true,
      dynamicComputeUnitLimit: true,
    };
    if (solFee.effectiveFeeBps > 0 && solFee.feeAccount) {
      swapBody.feeAccount = solFee.feeAccount;
    }
    const sRes = await fetch(`${jupiterBaseUrl.replace(/\/$/, '')}/swap/v1/swap`, {
      method: 'POST',
      headers: jupHeaders,
      body: JSON.stringify(swapBody),
    });
    const sJson = (await sRes.json()) as { swapTransaction?: string; error?: string };
    if (!sRes.ok || !sJson.swapTransaction) {
      throw new Error(`Jupiter SOL swap build failed: ${sJson.error ?? JSON.stringify(sJson)}`);
    }
    const swapBytes = Buffer.from(sJson.swapTransaction, 'base64');
    const swapSim = await rpcSimulateBase64(rpcUrl, sJson.swapTransaction);
    solSwapTxItem = {
      kind: 'swap_sol_to_deposit',
      label: `Swap ${displayDepositAmountUi} SOL → ${selectedBorrow.symbol}`,
      txBase64: sJson.swapTransaction,
      txSizeBytes: swapBytes.length,
      txSha256: crypto.createHash('sha256').update(swapBytes).digest('hex'),
      instructionCount: 1,
      lookupTableCount: 1,
      simulation: {
        ...swapSim,
        errSummary: summarizeSimError(swapSim.err, swapSim.logs),
        fatal: swapSim.err !== null,
      },
    };

    // Use quoted output minus slippage buffer so the subsequent Kamino Multiply tx never underflows.
    const outUi = new Decimal(qJson.outAmount)
      .div(new Decimal(10).pow(debtDecimals))
      .mul(new Decimal(1).minus(new Decimal(slippageBps).div(10_000)));
    depositAmountDec = outUi.toDecimalPlaces(Math.min(6, debtDecimals), Decimal.ROUND_DOWN);
    selectedTokenMint = debtMint;
  }

  const obligationTag = selectedBorrow.isFixedRate
    ? ObligationTypeTag.MultiplyFixedRate
    : ObligationTypeTag.Multiply;
  const obligationType = getObligationType(
    market,
    obligationTag,
    some(collReserveAddr),
    some(debtReserveAddr),
  );
  const existingObligation = await market.getObligationByWallet(walletAddr, obligationType);

  const [userLutAddr, setupIxsNested] = await getUserLutAddressAndSetupIxs(
    market,
    owner,
    referrerOpt,
    false,
  );
  const setupFlat = setupIxsNested.flat();
  const needsKaminoAccountSetup = setupFlat.length > 0;

  const { effectiveFeeBps, feeAccount } = await resolveInitializedFeeAccount(
    rpcUrl,
    feeWallet,
    feeBps,
    collMint,
  );

  const slippagePct = new Decimal(slippageBps).div(100);

  const quoter = async (
    inputs: { inputAmountLamports: Decimal; inputMint: Address; outputMint: Address },
    klendAccounts: Address[],
  ) => {
    const amountRaw = inputs.inputAmountLamports.floor().toFixed(0);
    const maxAccounts = Math.max(14, 52 - klendAccounts.length);
    const feeQuery = effectiveFeeBps > 0 ? `&platformFeeBps=${effectiveFeeBps}` : '';
    const quoteUrl =
      `${jupiterBaseUrl.replace(/\/$/, '')}/swap/v1/quote` +
      `?inputMint=${inputs.inputMint}&outputMint=${inputs.outputMint}` +
      `&amount=${amountRaw}&slippageBps=${Math.round(slippageBps)}&maxAccounts=${maxAccounts}` +
      `&restrictIntermediateTokens=true${feeQuery}`;

    const res = await fetch(quoteUrl, { headers: jupiterApiKey ? { 'x-api-key': jupiterApiKey } : undefined });
    const q = (await res.json()) as JupQuoteWire;
    if (!res.ok || !q.inAmount || !q.outAmount) {
      throw new Error(`Jupiter swap quote failed: ${q.error ?? JSON.stringify(q)}`);
    }
    const envRec = recorder.record({
      source: 'jupiter',
      endpoint: `${jupiterBaseUrl.replace(/\/$/, '')}/swap/v1/quote`,
      method: 'GET',
      params: {
        inputMint: inputs.inputMint,
        outputMint: inputs.outputMint,
        amount: amountRaw,
        slippageBps,
        platformFeeBps: effectiveFeeBps,
      },
      httpStatus: res.status,
      data: q,
    });
    receipts.push(envRec.receipt);

    const inDec = inputs.inputMint === debtMint ? debtDecimals : collDecimals;
    const outDec = inputs.outputMint === debtMint ? debtDecimals : collDecimals;
    const inUi = new Decimal(q.inAmount).div(new Decimal(10).pow(inDec));
    const outUi = new Decimal(q.outAmount).div(new Decimal(10).pow(outDec));
    return { priceAInB: outUi.div(inUi), quoteResponse: q };
  };

  const swapper = async (
    inputs: { inputAmountLamports: Decimal; inputMint: Address; outputMint: Address },
    klendAccounts: Address[],
    quote: { priceAInB: Decimal; quoteResponse?: JupQuoteWire },
  ) => {
    const exactAmountRaw = inputs.inputAmountLamports.floor().toFixed(0);
    let activeQuote = quote;
    if (!quote.quoteResponse || quote.quoteResponse.inAmount !== exactAmountRaw) {
      activeQuote = await quoter(inputs, klendAccounts);
    }
    const reqBody: Record<string, unknown> = {
      quoteResponse: activeQuote.quoteResponse,
      userPublicKey: walletAddr,
      wrapAndUnwrapSol: false,
      useSharedAccounts: false,
    };
    if (effectiveFeeBps > 0 && feeAccount) {
      reqBody.feeAccount = feeAccount;
    }

    const res = await fetch(`${jupiterBaseUrl.replace(/\/$/, '')}/swap/v1/swap-instructions`, {
      method: 'POST',
      headers: jupHeaders,
      body: JSON.stringify(reqBody),
    });
    const body = (await res.json()) as {
      setupInstructions?: JupInstructionWire[];
      swapInstruction?: JupInstructionWire;
      cleanupInstruction?: JupInstructionWire | null;
      addressLookupTableAddresses?: string[];
      error?: string;
    };
    if (!res.ok || !body.swapInstruction) {
      throw new Error(`Jupiter swap-instructions failed: ${body.error ?? JSON.stringify(body)}`);
    }
    const preActionIxs = filterRedundantJupSetupIxs(body.setupInstructions ?? [], [collMint, debtMint]).map(
      jupInstructionToKit,
    );
    const swapIxs = [jupInstructionToKit(body.swapInstruction)];
    if (body.cleanupInstruction) swapIxs.push(jupInstructionToKit(body.cleanupInstruction));
    const lutAddrs = (body.addressLookupTableAddresses ?? []).map((a) => address(a));
    const maybeLuts = lutAddrs.length > 0 ? await fetchAllMaybeAddressLookupTable(rpc as never, lutAddrs) : [];
    const lookupTables = maybeLuts.filter((l): l is Extract<typeof l, { exists: true }> => l.exists);
    return [{ preActionIxs, swapIxs, lookupTables, quote: activeQuote }];
  };

  const leverageResults = await getDepositWithLeverageIxs({
    owner,
    kaminoMarket: market,
    debtReserveAddress: debtReserveAddr,
    collReserveAddress: collReserveAddr,
    depositAmount: depositAmountDec,
    priceDebtToColl,
    slippagePct,
    obligation: existingObligation,
    obligationTypeTagOverride: obligationTag,
    referrer: referrerOpt,
    currentLedgerInstant: ledgerInstant,
    targetLeverage: new Decimal(econ.params.leverage),
    selectedTokenMint,
    scopeRefreshIx: [],
    budgetAndPriorityFeeIxs: buildComputeBudgetIxs(1_100_000, 20_000n),
    quoteBufferBps: new Decimal(10),
    quoter,
    swapper,
    useV2Ixs: true,
  });

  const best = leverageResults[0];
  if (!best) {
    throw new Error('Kamino SDK returned no leverage instructions');
  }

  // Gather Kamino market LUT + existing user LUT + Jupiter swap LUTs for compact v0 compilation
  const extraLutAddrs: Address[] = [];
  const marketLut = await getKaminoMarketLookupTable(kaminoApiBaseUrl, card.asset.kaminoMarket);
  if (marketLut) extraLutAddrs.push(address(marketLut));
  if (!needsKaminoAccountSetup && userLutAddr && userLutAddr !== SYSTEM_PROGRAM_ID) {
    extraLutAddrs.push(userLutAddr);
  }
  const maybeExtraLuts =
    extraLutAddrs.length > 0 ? await fetchAllMaybeAddressLookupTable(rpc as never, extraLutAddrs) : [];
  const extraLuts = maybeExtraLuts.filter((l): l is Extract<typeof l, { exists: true }> => l.exists);

  const lutMap: Record<Address, Address[]> = {};
  const allLuts = [...extraLuts, ...best.lookupTables];
  for (const lut of allLuts) {
    lutMap[lut.address] = [...lut.data.addresses];
  }

  const { value: latestBlockhash } = await rpc.getLatestBlockhash().send();
  const transactions: LoopTxBundleItem[] = [];

  // Main atomic Flash-Loop tx — check if it fits within Solana's 1232-byte MTU.
  // If oversized, first drop already-initialized ATAs; if a Kamino account setup step already
  // runs first, hoist remaining uninitialized ATAs into Step 1 and reindex FlashRepay exactly.
  const compileWithIxs = (ixs: Instruction[]) => {
    const msg = pipe(
      createTransactionMessage({ version: 0 }),
      (m) => setTransactionMessageFeePayerSigner(owner, m),
      (m) => setTransactionMessageLifetimeUsingBlockhash(latestBlockhash, m),
      (m) => appendTransactionMessageInstructions(ixs, m),
      (m) => compressTransactionMessageUsingAddressLookupTables(m, lutMap),
    );
    const compiled = compileTransaction(msg);
    const txBase64 = getBase64EncodedWireTransaction(compiled);
    const txBytes = Buffer.from(txBase64, 'base64');
    return { txBase64, txBytes, instructionCount: ixs.length };
  };

  let loopIxsCandidate: Instruction[] = best.ixs;
  let hoistedSetupAtas: Instruction[] = [];

  let finalTx = compileWithIxs([...loopIxsCandidate, buildKitMemoInstruction(memoText)]);
  if (finalTx.txBytes.length > MAX_SOLANA_TX_BYTES) {
    finalTx = compileWithIxs(loopIxsCandidate);
  }
  if (finalTx.txBytes.length > MAX_SOLANA_TX_BYTES) {
    const preAtaAddrs = loopIxsCandidate
      .filter((ix) => ix.programAddress === ASSOCIATED_TOKEN_PROGRAM_ID)
      .map((ix) => ix.accounts?.[1]?.address)
      .filter((a): a is Address => Boolean(a));
    const existingAtas = await fetchExistingAccountsSet(rpcUrl, preAtaAddrs);
    const compacted = stripAndHoistAtaIxsFromFlashLoop(loopIxsCandidate, {
      existingAtas,
      hoistAllRemaining: needsKaminoAccountSetup,
    });
    if (compacted.removedCount > 0) {
      loopIxsCandidate = compacted.loopIxs;
      hoistedSetupAtas = compacted.hoistedAtaIxs;
      finalTx = compileWithIxs([...loopIxsCandidate, buildKitMemoInstruction(memoText)]);
      if (finalTx.txBytes.length > MAX_SOLANA_TX_BYTES) {
        finalTx = compileWithIxs(loopIxsCandidate);
      }
    }
  }
  if (finalTx.txBytes.length > MAX_SOLANA_TX_BYTES) {
    throw new Error(
      `Compiled loop transaction is ${finalTx.txBytes.length} bytes (exceeds Solana 1232-byte limit). Try a different borrow reserve or lower swap complexity.`,
    );
  }

  // Optional Step 1: one-time Kamino UserMetadata + LUT (+ any hoisted ATA) setup tx for new wallets
  if (needsKaminoAccountSetup) {
    const fullSetupIxs = [...setupFlat, ...hoistedSetupAtas];
    const setupMsg = pipe(
      createTransactionMessage({ version: 0 }),
      (m) => setTransactionMessageFeePayerSigner(owner, m),
      (m) => setTransactionMessageLifetimeUsingBlockhash(latestBlockhash, m),
      (m) => appendTransactionMessageInstructions(fullSetupIxs, m),
    );
    const setupCompiled = compileTransaction(setupMsg);
    const setupBase64 = getBase64EncodedWireTransaction(setupCompiled);
    const setupBytes = Buffer.from(setupBase64, 'base64');
    const setupSim = await rpcSimulateBase64(rpcUrl, setupBase64);
    transactions.push({
      kind: 'setup_kamino_account',
      label: 'Step 1/2: Initialize Kamino Account (one-time)',
      txBase64: setupBase64,
      txSizeBytes: setupBytes.length,
      txSha256: crypto.createHash('sha256').update(setupBytes).digest('hex'),
      instructionCount: fullSetupIxs.length,
      lookupTableCount: 0,
      simulation: {
        ...setupSim,
        errSummary: summarizeSimError(setupSim.err, setupSim.logs),
        fatal: setupSim.err !== null,
      },
    });
  }

  if (solSwapTxItem) {
    transactions.push(solSwapTxItem);
  }

  const loopSim = await rpcSimulateBase64(rpcUrl, finalTx.txBase64);
  const simRec = recorder.record({
    source: 'solana-rpc',
    endpoint: `${rpcUrl}#simulateTransaction(kamino-multiply-loop)`,
    method: 'POST',
    params: {
      cardId: card.cardId,
      wallet: walletAddress,
      depositUsd: Math.round(depositUsd),
      leverage: econ.params.leverage,
      txSizeBytes: finalTx.txBytes.length,
      slot: loopSim.slot ?? undefined,
      unitsConsumed: loopSim.unitsConsumed ?? undefined,
      ok: loopSim.err === null,
    },
    httpStatus: 200,
    data: {
      slot: loopSim.slot,
      err: loopSim.err,
      unitsConsumed: loopSim.unitsConsumed,
      logsTail: loopSim.logs.slice(-15),
    },
  });
  receipts.push(simRec.receipt);

  transactions.push({
    kind: 'kamino_multiply_loop',
    label:
      transactions.length > 0
        ? `Step ${transactions.length + 1}/${transactions.length + 1}: Execute Atomic Kamino Flash-Loop`
        : 'Execute Atomic Kamino Flash-Loop',
    txBase64: finalTx.txBase64,
    txSizeBytes: finalTx.txBytes.length,
    txSha256: crypto.createHash('sha256').update(finalTx.txBytes).digest('hex'),
    instructionCount: finalTx.instructionCount,
    lookupTableCount: Object.keys(lutMap).length,
    simulation: {
      ...loopSim,
      errSummary: summarizeSimError(loopSim.err, loopSim.logs, Boolean(solSwapTxItem), needsKaminoAccountSetup),
      fatal: isFatalSimulationError(loopSim.err, loopSim.logs, Boolean(solSwapTxItem), needsKaminoAccountSetup),
    },
  });

  // Number setup/swap step labels cleanly when multi-step
  if (transactions.length > 1) {
    transactions.forEach((tx, idx) => {
      if (!tx.label.startsWith('Step ')) {
        tx.label = `Step ${idx + 1}/${transactions.length}: ${tx.label}`;
      } else {
        tx.label = tx.label.replace(/^Step \d+\/\d+:/, `Step ${idx + 1}/${transactions.length}:`);
      }
    });
  }

  const calcs = best.initialInputs.calcs;
  return {
    schemaVersion: 'rebonka-loop-v1',
    generatedAt: new Date().toISOString(),
    attribution: 'Powered by CoinGecko API',
    status: 'READY_TO_SIGN',
    cardId: card.cardId,
    symbol: card.asset.symbol,
    cardHash: card.cardHash,
    routing: card.routing,
    walletAddress,
    kaminoMarket: card.asset.kaminoMarket,
    kaminoMarketName: card.asset.kaminoMarketName,
    collateralSymbol: card.asset.symbol,
    collateralMint: collMint,
    collateralReserve: card.asset.kaminoReserve,
    borrowSymbol: selectedBorrow.symbol,
    borrowMint: debtMint,
    borrowReserve: selectedBorrow.reserve,
    depositAsset,
    depositSymbol: displayDepositSymbol,
    depositAmountUi: displayDepositAmountUi,
    targetLeverage: econ.params.leverage,
    slippageBps,
    fees: {
      jupiterPlatformFeeBps: effectiveFeeBps,
      feeAccountUsed: feeAccount,
      kaminoReferrerUsed: kaminoReferrer ?? null,
    },
    preflight: basePreflight,
    calcs: {
      collateralToDepositUi: Number(calcs.collTokenToDeposit.toFixed(4)),
      debtToBorrowUi: Number(calcs.debtTokenToBorrow.toFixed(4)),
      swapDebtInUi: Number(calcs.swapDebtTokenIn.toFixed(4)),
      swapExpectedCollOutUi: Number(calcs.swapCollTokenExpectedOut.toFixed(4)),
      flashBorrowReserve: best.flashLoanInfo.flashBorrowReserve,
      existingObligationAddress: existingObligation ? existingObligation.obligationAddress : null,
      needsKaminoAccountSetup,
    },
    transactions,
    memoText,
    receipts,
  };
}

export interface BuildClosePositionInput {
  walletAddress: string;
  kaminoMarket: string;
  obligationAddress: string;
  /** Optional desired receive token on looped unwind: 'borrow' (e.g. USDC/SOL) or 'collateral'. */
  receiveAsset?: 'borrow' | 'collateral';
  slippageBps?: number;
  rpcUrl: string;
  jupiterBaseUrl?: string;
  jupiterApiKey?: string;
  kaminoApiBaseUrl?: string;
  feeWallet?: string;
  feeBps?: number;
  recorder: ReceiptRecorder;
}

export interface ClosePositionReport {
  schemaVersion: 'rebonka-close-v1';
  generatedAt: string;
  attribution: 'Powered by CoinGecko API';
  status: 'READY_TO_SIGN';
  mode: 'plain_withdraw' | 'leveraged_unwind';
  walletAddress: string;
  kaminoMarket: string;
  obligationAddress: string;
  collateralSymbol: string;
  borrowSymbol: string | null;
  receiveSymbol: string;
  depositedUi: number;
  borrowedUi: number;
  estReceiveUi: number | null;
  slippageBps: number;
  transactions: LoopTxBundleItem[];
  memoText: string;
  receipts: ReceiptMeta[];
}

export async function buildKaminoClosePositionTransaction(
  input: BuildClosePositionInput,
): Promise<ClosePositionReport> {
  const {
    walletAddress,
    kaminoMarket,
    obligationAddress,
    receiveAsset = 'borrow',
    slippageBps = 75,
    rpcUrl,
    jupiterBaseUrl = 'https://lite-api.jup.ag',
    jupiterApiKey,
    kaminoApiBaseUrl = 'https://api.kamino.finance',
    feeWallet,
    feeBps = 0,
    recorder,
  } = input;

  const walletAddr = address(walletAddress);
  const marketAddr = address(kaminoMarket);
  const oblAddr = address(obligationAddress);
  const rpc = createSolanaRpc(rpcUrl);
  const owner = createNoopSigner(walletAddr);

  const market = await KaminoMarket.load(rpc as never, marketAddr, 400, KLEND_PROGRAM_ID);
  if (!market) {
    throw new Error(`Failed to load Kamino market: ${kaminoMarket}`);
  }
  const obligation = await market.getObligationByAddress(oblAddr);
  if (!obligation) {
    throw new Error(`Obligation not found on-chain: ${obligationAddress}`);
  }
  if (obligation.state.owner !== walletAddr) {
    throw new Error('Connected wallet does not own this Kamino obligation.');
  }

  const depositsList = [...obligation.deposits.entries()]
    .map(([reserveAddress, pos]) => ({ reserveAddress, pos }))
    .filter((d) => d.pos.amount.gt(0));
  const borrowsList = [...obligation.borrows.entries()]
    .map(([reserveAddress, pos]) => ({ reserveAddress, pos }))
    .filter((b) => b.pos.amount.gt(0));
  if (depositsList.length === 0) {
    throw new Error('This Kamino obligation has no active collateral deposit to withdraw.');
  }

  const ledgerInstant = await getCurrentLedgerInstant(rpc as never);
  const receipts: ReceiptMeta[] = [];
  const transactions: LoopTxBundleItem[] = [];
  const marketLut = await getKaminoMarketLookupTable(kaminoApiBaseUrl, kaminoMarket);
  const extraLutAddrs: Address[] = marketLut ? [address(marketLut)] : [];

  const [, userMeta] = await market.getUserMetadata(walletAddr);
  if (userMeta?.userLookupTable && userMeta.userLookupTable !== SYSTEM_PROGRAM_ID) {
    extraLutAddrs.push(userMeta.userLookupTable);
  }
  const maybeBaseLuts =
    extraLutAddrs.length > 0 ? await fetchAllMaybeAddressLookupTable(rpc as never, extraLutAddrs) : [];
  const baseLutMap: Record<Address, Address[]> = {};
  for (const l of maybeBaseLuts) {
    if (l.exists) baseLutMap[l.address] = [...l.data.addresses];
  }

  const { value: latestBlockhash } = await rpc.getLatestBlockhash().send();

  // ==================== CASE 1: UNLEVERAGED (ZERO DEBT) -> FULL WITHDRAW ====================
  if (borrowsList.length === 0) {
    const primaryDep = depositsList[0]!;
    const primaryReserve = market.getExistingReserveByAddress(primaryDep.reserveAddress);
    const primaryDec = Number(primaryReserve.state.liquidity.mintDecimals);
    const depositedUi = Number(primaryDep.pos.amount.div(new Decimal(10).pow(primaryDec)).toFixed(6));
    const memoText = `rebonka:v1:close:${obligationAddress.slice(0, 8)}:${primaryReserve.symbol}:1x`;

    for (let i = 0; i < depositsList.length; i++) {
      const dep = depositsList[i]!;
      const resv = market.getExistingReserveByAddress(dep.reserveAddress);
      const dec = Number(resv.state.liquidity.mintDecimals);
      const amtUi = Number(dep.pos.amount.div(new Decimal(10).pow(dec)).toFixed(4));

      const withdrawAction = await KaminoAction.buildWithdrawTxns({
        kaminoMarket: market,
        amount: U64_MAX,
        reserveAddress: dep.reserveAddress,
        owner,
        obligation,
        useV2Ixs: true,
        scopeRefreshConfig: undefined,
        includeAtaIxs: true,
        initUserMetadata: { skipInitialization: true, skipLutCreation: true },
        currentLedgerInstant: ledgerInstant,
      });

      const withdrawIxs = KaminoAction.actionToIxs(withdrawAction);
      const compileWd = (ixs: Instruction[]) => {
        const msg = pipe(
          createTransactionMessage({ version: 0 }),
          (m) => setTransactionMessageFeePayerSigner(owner, m),
          (m) => setTransactionMessageLifetimeUsingBlockhash(latestBlockhash, m),
          (m) => appendTransactionMessageInstructions(ixs, m),
          (m) => compressTransactionMessageUsingAddressLookupTables(m, baseLutMap),
        );
        const txBase64 = getBase64EncodedWireTransaction(compileTransaction(msg));
        const txBytes = Buffer.from(txBase64, 'base64');
        return { txBase64, txBytes, instructionCount: ixs.length };
      };

      let wdTx = compileWd([...withdrawIxs, buildKitMemoInstruction(memoText)]);
      if (wdTx.txBytes.length > MAX_SOLANA_TX_BYTES) wdTx = compileWd(withdrawIxs);

      const sim = await rpcSimulateBase64(rpcUrl, wdTx.txBase64);
      receipts.push(
        recorder.record({
          source: 'solana-rpc',
          endpoint: `${rpcUrl}#simulateTransaction(kamino-withdraw-close)`,
          method: 'POST',
          params: {
            obligation: obligationAddress,
            reserve: dep.reserveAddress,
            symbol: resv.symbol,
            txSizeBytes: wdTx.txBytes.length,
            slot: sim.slot ?? undefined,
            unitsConsumed: sim.unitsConsumed ?? undefined,
            ok: sim.err === null,
          },
          httpStatus: 200,
          data: { slot: sim.slot, err: sim.err, unitsConsumed: sim.unitsConsumed, logsTail: sim.logs.slice(-10) },
        }).receipt,
      );

      transactions.push({
        kind: 'kamino_withdraw',
        label:
          depositsList.length > 1
            ? `Step ${i + 1}/${depositsList.length}: Withdraw all ${amtUi} ${resv.symbol}`
            : `Withdraw all ${amtUi} ${resv.symbol} & Close Position`,
        txBase64: wdTx.txBase64,
        txSizeBytes: wdTx.txBytes.length,
        txSha256: crypto.createHash('sha256').update(wdTx.txBytes).digest('hex'),
        instructionCount: wdTx.instructionCount,
        lookupTableCount: Object.keys(baseLutMap).length,
        simulation: {
          ...sim,
          errSummary: summarizeSimError(sim.err, sim.logs),
          fatal: sim.err !== null,
        },
      });
    }

    return {
      schemaVersion: 'rebonka-close-v1',
      generatedAt: new Date().toISOString(),
      attribution: 'Powered by CoinGecko API',
      status: 'READY_TO_SIGN',
      mode: 'plain_withdraw',
      walletAddress,
      kaminoMarket,
      obligationAddress,
      collateralSymbol: primaryReserve.symbol,
      borrowSymbol: null,
      receiveSymbol: primaryReserve.symbol,
      depositedUi,
      borrowedUi: 0,
      estReceiveUi: depositedUi,
      slippageBps,
      transactions,
      memoText,
      receipts,
    };
  }

  // ==================== CASE 2: LOOPED / LEVERAGED -> ATOMIC FLASH-UNWIND CLOSE ====================
  if (borrowsList.length > 1 || depositsList.length > 1) {
    throw new Error(
      'Multi-asset obligations with multiple borrows/deposits should be repaid leg-by-leg on app.kamino.finance.',
    );
  }

  const collPos = depositsList[0]!;
  const debtPos = borrowsList[0]!;
  const collReserve = market.getExistingReserveByAddress(collPos.reserveAddress);
  const debtReserve = market.getExistingReserveByAddress(debtPos.reserveAddress);
  const collMint = collReserve.getLiquidityMint();
  const debtMint = debtReserve.getLiquidityMint();
  const collDecimals = Number(collReserve.state.liquidity.mintDecimals);
  const debtDecimals = Number(debtReserve.state.liquidity.mintDecimals);
  const collPriceUsd = collReserve.getOracleMarketPrice();
  const debtPriceUsd = debtReserve.getOracleMarketPrice();
  if (collPriceUsd.lte(0) || debtPriceUsd.lte(0)) {
    throw new Error('Kamino reserve oracle returned zero price');
  }

  const depositedDec = collPos.pos.amount.div(new Decimal(10).pow(collDecimals));
  const borrowedDec = debtPos.pos.amount.div(new Decimal(10).pow(debtDecimals));
  const priceCollToDebt = collPriceUsd.div(debtPriceUsd);
  const selectedTokenMint = receiveAsset === 'collateral' ? collMint : debtMint;
  const receiveSymbol = receiveAsset === 'collateral' ? collReserve.symbol : debtReserve.symbol;
  const slippagePct = new Decimal(slippageBps).div(100);
  const jupHeaders: Record<string, string> = { 'content-type': 'application/json' };
  if (jupiterApiKey) jupHeaders['x-api-key'] = jupiterApiKey;

  const { effectiveFeeBps, feeAccount } = await resolveInitializedFeeAccount(
    rpcUrl,
    feeWallet,
    feeBps,
    debtMint,
  );

  const quoter = async (
    inputs: { inputAmountLamports: Decimal; inputMint: Address; outputMint: Address },
    klendAccounts: Address[],
  ) => {
    const amountRaw = inputs.inputAmountLamports.floor().toFixed(0);
    const maxAccounts = Math.max(14, 52 - klendAccounts.length);
    const feeQuery = effectiveFeeBps > 0 ? `&platformFeeBps=${effectiveFeeBps}` : '';
    const quoteUrl =
      `${jupiterBaseUrl.replace(/\/$/, '')}/swap/v1/quote` +
      `?inputMint=${inputs.inputMint}&outputMint=${inputs.outputMint}` +
      `&amount=${amountRaw}&slippageBps=${Math.round(slippageBps)}&maxAccounts=${maxAccounts}` +
      `&restrictIntermediateTokens=true${feeQuery}`;

    const res = await fetch(quoteUrl, { headers: jupiterApiKey ? { 'x-api-key': jupiterApiKey } : undefined });
    const q = (await res.json()) as JupQuoteWire;
    if (!res.ok || !q.inAmount || !q.outAmount) {
      throw new Error(`Jupiter unwind exit quote failed: ${q.error ?? JSON.stringify(q)}`);
    }
    receipts.push(
      recorder.record({
        source: 'jupiter',
        endpoint: `${jupiterBaseUrl.replace(/\/$/, '')}/swap/v1/quote`,
        method: 'GET',
        params: { inputMint: inputs.inputMint, outputMint: inputs.outputMint, amount: amountRaw, slippageBps },
        httpStatus: res.status,
        data: q,
      }).receipt,
    );

    const inDec = inputs.inputMint === debtMint ? debtDecimals : collDecimals;
    const outDec = inputs.outputMint === debtMint ? debtDecimals : collDecimals;
    const inUi = new Decimal(q.inAmount).div(new Decimal(10).pow(inDec));
    const outUi = new Decimal(q.outAmount).div(new Decimal(10).pow(outDec));
    return { priceAInB: outUi.div(inUi), quoteResponse: q };
  };

  const swapper = async (
    inputs: { inputAmountLamports: Decimal; inputMint: Address; outputMint: Address },
    klendAccounts: Address[],
    quote: { priceAInB: Decimal; quoteResponse?: JupQuoteWire },
  ) => {
    const exactAmountRaw = inputs.inputAmountLamports.floor().toFixed(0);
    let activeQuote = quote;
    if (!quote.quoteResponse || quote.quoteResponse.inAmount !== exactAmountRaw) {
      activeQuote = await quoter(inputs, klendAccounts);
    }
    const reqBody: Record<string, unknown> = {
      quoteResponse: activeQuote.quoteResponse,
      userPublicKey: walletAddr,
      wrapAndUnwrapSol: false,
      useSharedAccounts: false,
    };
    if (effectiveFeeBps > 0 && feeAccount) reqBody.feeAccount = feeAccount;
    const res = await fetch(`${jupiterBaseUrl.replace(/\/$/, '')}/swap/v1/swap-instructions`, {
      method: 'POST',
      headers: jupHeaders,
      body: JSON.stringify(reqBody),
    });
    const body = (await res.json()) as {
      setupInstructions?: JupInstructionWire[];
      swapInstruction?: JupInstructionWire;
      cleanupInstruction?: JupInstructionWire | null;
      addressLookupTableAddresses?: string[];
      error?: string;
    };
    if (!res.ok || !body.swapInstruction) {
      throw new Error(`Jupiter unwind swap-instructions failed: ${body.error ?? JSON.stringify(body)}`);
    }
    const preActionIxs = filterRedundantJupSetupIxs(body.setupInstructions ?? [], [collMint, debtMint]).map(
      jupInstructionToKit,
    );
    const swapIxs = [jupInstructionToKit(body.swapInstruction)];
    if (body.cleanupInstruction) swapIxs.push(jupInstructionToKit(body.cleanupInstruction));
    const lutAddrs = (body.addressLookupTableAddresses ?? []).map((a) => address(a));
    const maybeLuts = lutAddrs.length > 0 ? await fetchAllMaybeAddressLookupTable(rpc as never, lutAddrs) : [];
    const lookupTables = maybeLuts.filter((l): l is Extract<typeof l, { exists: true }> => l.exists);
    return [{ preActionIxs, swapIxs, lookupTables, quote: activeQuote }];
  };

  const balResp = await rpc.getBalance(walletAddr).send();
  const userSolBalanceLamports = Number(balResp.value);

  const unwindResults = await getWithdrawWithLeverageIxs({
    owner,
    kaminoMarket: market,
    debtReserveAddress: debtPos.reserveAddress,
    collReserveAddress: collPos.reserveAddress,
    obligation,
    deposited: depositedDec,
    borrowed: borrowedDec,
    referrer: none(),
    currentLedgerInstant: ledgerInstant,
    withdrawAmount: depositedDec,
    priceCollToDebt,
    slippagePct,
    isClosingPosition: true,
    selectedTokenMint,
    scopeRefreshIx: [],
    budgetAndPriorityFeeIxs: buildComputeBudgetIxs(1_100_000, 20_000n),
    quoteBufferBps: new Decimal(15),
    quoter,
    swapper,
    useV2Ixs: true,
    userSolBalanceLamports,
  });

  const best = unwindResults[0];
  if (!best) {
    throw new Error('Kamino SDK returned no unwind instructions');
  }

  const lutMap: Record<Address, Address[]> = { ...baseLutMap };
  for (const lut of best.lookupTables) {
    lutMap[lut.address] = [...lut.data.addresses];
  }

  const memoText = `rebonka:v1:unwind:${obligationAddress.slice(0, 8)}:${collReserve.symbol}`;
  const compileUnwind = (ixs: Instruction[]) => {
    const msg = pipe(
      createTransactionMessage({ version: 0 }),
      (m) => setTransactionMessageFeePayerSigner(owner, m),
      (m) => setTransactionMessageLifetimeUsingBlockhash(latestBlockhash, m),
      (m) => appendTransactionMessageInstructions(ixs, m),
      (m) => compressTransactionMessageUsingAddressLookupTables(m, lutMap),
    );
    const txBase64 = getBase64EncodedWireTransaction(compileTransaction(msg));
    const txBytes = Buffer.from(txBase64, 'base64');
    return { txBase64, txBytes, instructionCount: ixs.length };
  };

  let uwTx = compileUnwind([...best.ixs, buildKitMemoInstruction(memoText)]);
  if (uwTx.txBytes.length > MAX_SOLANA_TX_BYTES) uwTx = compileUnwind(best.ixs);
  if (uwTx.txBytes.length > MAX_SOLANA_TX_BYTES) {
    throw new Error(`Compiled unwind tx is ${uwTx.txBytes.length} bytes (> 1232 byte limit).`);
  }

  const sim = await rpcSimulateBase64(rpcUrl, uwTx.txBase64);
  receipts.push(
    recorder.record({
      source: 'solana-rpc',
      endpoint: `${rpcUrl}#simulateTransaction(kamino-unwind-close)`,
      method: 'POST',
      params: {
        obligation: obligationAddress,
        symbol: collReserve.symbol,
        txSizeBytes: uwTx.txBytes.length,
        slot: sim.slot ?? undefined,
        unitsConsumed: sim.unitsConsumed ?? undefined,
        ok: sim.err === null,
      },
      httpStatus: 200,
      data: { slot: sim.slot, err: sim.err, unitsConsumed: sim.unitsConsumed, logsTail: sim.logs.slice(-12) },
    }).receipt,
  );

  transactions.push({
    kind: 'kamino_unwind_close',
    label: `Atomic Flash-Unwind & Close ${collReserve.symbol}/${debtReserve.symbol}`,
    txBase64: uwTx.txBase64,
    txSizeBytes: uwTx.txBytes.length,
    txSha256: crypto.createHash('sha256').update(uwTx.txBytes).digest('hex'),
    instructionCount: uwTx.instructionCount,
    lookupTableCount: Object.keys(lutMap).length,
    simulation: {
      ...sim,
      errSummary: summarizeSimError(sim.err, sim.logs),
      fatal: sim.err !== null,
    },
  });

  const netEquityUsd = depositedDec.mul(collPriceUsd).minus(borrowedDec.mul(debtPriceUsd));
  const estReceiveUi =
    receiveAsset === 'collateral'
      ? Number(Decimal.max(0, netEquityUsd.div(collPriceUsd)).toFixed(4))
      : Number(Decimal.max(0, netEquityUsd.div(debtPriceUsd)).toFixed(4));

  return {
    schemaVersion: 'rebonka-close-v1',
    generatedAt: new Date().toISOString(),
    attribution: 'Powered by CoinGecko API',
    status: 'READY_TO_SIGN',
    mode: 'leveraged_unwind',
    walletAddress,
    kaminoMarket,
    obligationAddress,
    collateralSymbol: collReserve.symbol,
    borrowSymbol: debtReserve.symbol,
    receiveSymbol,
    depositedUi: Number(depositedDec.toFixed(4)),
    borrowedUi: Number(borrowedDec.toFixed(4)),
    estReceiveUi: Number.isFinite(estReceiveUi) ? estReceiveUi : null,
    slippageBps,
    transactions,
    memoText,
    receipts,
  };
}
