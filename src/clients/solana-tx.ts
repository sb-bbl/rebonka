import crypto from 'node:crypto';

export const KAMINO_LEND_PROGRAM_ID = 'KLend2g3cP87fffoy8q1mQqGKjrxjC8boSyAYavgmjD';
export const SPL_MEMO_PROGRAM_ID = 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr';
export const SYSTEM_PROGRAM_ID = '11111111111111111111111111111111';
export const KAMINO_NULL_PUBKEY = 'nu11111111111111111111111111111111111111111';

/**
 * Public, funded System-owned mainnet pubkey used solely as the dry-run feePayer
 * when calling Solana RPC simulateTransaction with sigVerify: false.
 * No signature is created, no private key is used, and 0 lamports are ever spent.
 */
export const DEFAULT_SIMULATION_FEE_PAYER = '5tzFkiKscXHK5ZXCGbXZxdw7gTjjD1mBwuoFbhUvuAi9';

/** Anchor 8-byte discriminator for klend::global:refresh_reserve */
export const KAMINO_REFRESH_RESERVE_DISCRIMINATOR = crypto
  .createHash('sha256')
  .update('global:refresh_reserve')
  .digest()
  .subarray(0, 8);

const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const BASE58_MAP = new Map<string, number>([...BASE58_ALPHABET].map((ch, idx) => [ch, idx]));

/** Fixed byte offsets in Kamino Lend's 8624-byte Reserve account layout (verified on mainnet). */
export const KAMINO_RESERVE_MIN_BYTES = 5256;
export const KAMINO_RESERVE_OFFSETS = {
  lendingMarket: 32,
  scopePrices: 5112,
  switchboardPrice: 5160,
  switchboardTwap: 5192,
  pythPrice: 5224,
} as const;

export interface SolanaAccountMeta {
  pubkey: string;
  isSigner: boolean;
  isWritable: boolean;
}

export interface SolanaInstruction {
  programId: string;
  keys: SolanaAccountMeta[];
  data: Buffer;
}

export interface KaminoReserveOracleAccounts {
  lendingMarket: string;
  pythOracle: string;
  switchboardPriceOracle: string;
  switchboardTwapOracle: string;
  scopePrices: string;
  raw: {
    pythPrice: string;
    switchboardPrice: string;
    switchboardTwap: string;
    scopePrices: string;
  };
}

export function base58Encode(buf: Uint8Array): string {
  let leadingZeros = 0;
  while (leadingZeros < buf.length && buf[leadingZeros] === 0) leadingZeros++;

  const digits: number[] = [];
  for (let i = leadingZeros; i < buf.length; i++) {
    let carry = buf[i]!;
    for (let j = 0; j < digits.length; j++) {
      carry += digits[j]! << 8;
      digits[j] = carry % 58;
      carry = Math.floor(carry / 58);
    }
    while (carry > 0) {
      digits.push(carry % 58);
      carry = Math.floor(carry / 58);
    }
  }

  let out = '1'.repeat(leadingZeros);
  for (let i = digits.length - 1; i >= 0; i--) {
    out += BASE58_ALPHABET[digits[i]!];
  }
  return out;
}

export function base58Decode(str: string, expectedBytes = 32): Buffer {
  let leadingZeros = 0;
  while (leadingZeros < str.length && str[leadingZeros] === '1') leadingZeros++;

  const bytes: number[] = [];
  for (let i = leadingZeros; i < str.length; i++) {
    const val = BASE58_MAP.get(str[i]!);
    if (val === undefined) {
      throw new Error(`Invalid base58 character "${str[i]}" in "${str}"`);
    }
    let carry = val;
    for (let j = 0; j < bytes.length; j++) {
      carry += bytes[j]! * 58;
      bytes[j] = carry & 0xff;
      carry >>= 8;
    }
    while (carry > 0) {
      bytes.push(carry & 0xff);
      carry >>= 8;
    }
  }

  for (let i = 0; i < leadingZeros; i++) bytes.push(0);
  const decoded = Buffer.from(bytes.reverse());
  if (expectedBytes > 0 && decoded.length !== expectedBytes) {
    throw new Error(`Expected ${expectedBytes} bytes for base58 key "${str}", got ${decoded.length}`);
  }
  return decoded;
}

export function encodeShortVec(len: number): Buffer {
  if (len < 0 || !Number.isInteger(len)) {
    throw new Error(`Invalid shortvec length: ${len}`);
  }
  const out: number[] = [];
  let rem = len;
  while (true) {
    let elem = rem & 0x7f;
    rem >>= 7;
    if (rem === 0) {
      out.push(elem);
      break;
    }
    out.push(elem | 0x80);
  }
  return Buffer.from(out);
}

/**
 * Serializes a standard Solana Legacy Transaction with empty (all-zero) signatures
 * suitable for read-only RPC simulateTransaction({ sigVerify: false, replaceRecentBlockhash: true }).
 */
export function buildLegacyTransactionBase64(
  feePayer: string,
  instructions: SolanaInstruction[],
): { txBase64: string; txSizeBytes: number; txSha256: string; accountKeys: string[] } {
  const metas = new Map<string, SolanaAccountMeta>();
  const touch = (pubkey: string, isSigner: boolean, isWritable: boolean): void => {
    const existing = metas.get(pubkey);
    if (!existing) {
      metas.set(pubkey, { pubkey, isSigner, isWritable });
    } else {
      existing.isSigner = existing.isSigner || isSigner;
      existing.isWritable = existing.isWritable || isWritable;
    }
  };

  touch(feePayer, true, true);
  for (const ix of instructions) {
    for (const k of ix.keys) {
      touch(k.pubkey, k.isSigner, k.isWritable);
    }
    touch(ix.programId, false, false);
  }

  const ordered = [...metas.values()].sort((a, b) => {
    if (a.pubkey === feePayer) return -1;
    if (b.pubkey === feePayer) return 1;
    if (a.isSigner !== b.isSigner) return a.isSigner ? -1 : 1;
    if (a.isWritable !== b.isWritable) return a.isWritable ? -1 : 1;
    return a.pubkey.localeCompare(b.pubkey);
  });

  const numRequiredSignatures = ordered.filter((m) => m.isSigner).length;
  const numReadonlySignedAccounts = ordered.filter((m) => m.isSigner && !m.isWritable).length;
  const numReadonlyUnsignedAccounts = ordered.filter((m) => !m.isSigner && !m.isWritable).length;
  const indexByPubkey = new Map<string, number>(ordered.map((m, idx) => [m.pubkey, idx]));

  const header = Buffer.from([
    numRequiredSignatures,
    numReadonlySignedAccounts,
    numReadonlyUnsignedAccounts,
  ]);
  const keyBuffers = ordered.map((m) => base58Decode(m.pubkey, 32));
  const recentBlockhash = Buffer.alloc(32, 0);

  const compiledInstructions = instructions.map((ix) => {
    const programIdIndex = indexByPubkey.get(ix.programId);
    if (programIdIndex === undefined) {
      throw new Error(`Program ID missing from account list: ${ix.programId}`);
    }
    const keyIndices = Buffer.from(
      ix.keys.map((k) => {
        const idx = indexByPubkey.get(k.pubkey);
        if (idx === undefined) throw new Error(`Account key missing: ${k.pubkey}`);
        return idx;
      }),
    );
    return Buffer.concat([
      Buffer.from([programIdIndex]),
      encodeShortVec(keyIndices.length),
      keyIndices,
      encodeShortVec(ix.data.length),
      ix.data,
    ]);
  });

  const message = Buffer.concat([
    header,
    encodeShortVec(ordered.length),
    ...keyBuffers,
    recentBlockhash,
    encodeShortVec(compiledInstructions.length),
    ...compiledInstructions,
  ]);

  const txBytes = Buffer.concat([
    encodeShortVec(numRequiredSignatures),
    Buffer.alloc(64 * numRequiredSignatures, 0),
    message,
  ]);

  return {
    txBase64: txBytes.toString('base64'),
    txSizeBytes: txBytes.length,
    txSha256: crypto.createHash('sha256').update(txBytes).digest('hex'),
    accountKeys: ordered.map((m) => m.pubkey),
  };
}

/**
 * Extracts lendingMarket and live oracle pubkeys from a Kamino Lend Reserve account buffer.
 * Anchor encodes absent optional oracle accounts by passing the program ID itself (KLend2g...).
 */
export function parseKaminoReserveOracles(accountData: Buffer): KaminoReserveOracleAccounts {
  if (accountData.length < KAMINO_RESERVE_MIN_BYTES) {
    throw new Error(
      `Kamino reserve account data too short (${accountData.length} bytes, expected >= ${KAMINO_RESERVE_MIN_BYTES})`,
    );
  }
  const readPk = (offset: number): string => base58Encode(accountData.subarray(offset, offset + 32));
  const normalizeOptionalOracle = (pubkey: string): string =>
    pubkey === SYSTEM_PROGRAM_ID || pubkey === KAMINO_NULL_PUBKEY ? KAMINO_LEND_PROGRAM_ID : pubkey;

  const lendingMarket = readPk(KAMINO_RESERVE_OFFSETS.lendingMarket);
  const scopePrices = readPk(KAMINO_RESERVE_OFFSETS.scopePrices);
  const switchboardPrice = readPk(KAMINO_RESERVE_OFFSETS.switchboardPrice);
  const switchboardTwap = readPk(KAMINO_RESERVE_OFFSETS.switchboardTwap);
  const pythPrice = readPk(KAMINO_RESERVE_OFFSETS.pythPrice);

  return {
    lendingMarket,
    pythOracle: normalizeOptionalOracle(pythPrice),
    switchboardPriceOracle: normalizeOptionalOracle(switchboardPrice),
    switchboardTwapOracle: normalizeOptionalOracle(switchboardTwap),
    scopePrices: normalizeOptionalOracle(scopePrices),
    raw: {
      pythPrice,
      switchboardPrice,
      switchboardTwap,
      scopePrices,
    },
  };
}

export function buildKaminoRefreshReserveInstruction(
  reserveAddress: string,
  oracles: KaminoReserveOracleAccounts,
): SolanaInstruction {
  return {
    programId: KAMINO_LEND_PROGRAM_ID,
    keys: [
      { pubkey: reserveAddress, isSigner: false, isWritable: true },
      { pubkey: oracles.lendingMarket, isSigner: false, isWritable: false },
      { pubkey: oracles.pythOracle, isSigner: false, isWritable: false },
      { pubkey: oracles.switchboardPriceOracle, isSigner: false, isWritable: false },
      { pubkey: oracles.switchboardTwapOracle, isSigner: false, isWritable: false },
      { pubkey: oracles.scopePrices, isSigner: false, isWritable: false },
    ],
    data: KAMINO_REFRESH_RESERVE_DISCRIMINATOR,
  };
}

export function buildMemoInstruction(memoText: string): SolanaInstruction {
  return {
    programId: SPL_MEMO_PROGRAM_ID,
    keys: [],
    data: Buffer.from(memoText, 'utf8'),
  };
}
