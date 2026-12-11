import { ReceiptEnvelope, ReceiptRecorder } from '../receipts/recorder.js';

export const SPL_TOKEN_PROGRAM_ID = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
export const TOKEN_2022_PROGRAM_ID = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';

export interface MintExtensionInfo {
  extension: string;
  state: Record<string, unknown>;
}

export interface OnchainMintInspection {
  mint: string;
  exists: boolean;
  ownerProgram: string | null;
  tokenStandard: 'spl-token' | 'token-2022' | 'unknown';
  decimals: number | null;
  supplyRaw: string | null;
  mintAuthority: string | null;
  freezeAuthority: string | null;
  extensions: MintExtensionInfo[];
  riskFlags: {
    hasMintAuthority: boolean;
    hasFreezeAuthority: boolean;
    hasTransferHook: boolean;
    hasPermanentDelegate: boolean;
    hasDefaultFrozenState: boolean;
    hasPausable: boolean;
    hasTransferFee: boolean;
    /** Program the transferHook extension points to; null when the extension is absent or unset. */
    transferHookProgramId: string | null;
    /** Address held by the permanentDelegate extension; null when absent or unset. */
    permanentDelegate: string | null;
    /** True only when the pausable extension is present and transfers are paused right now. */
    isPaused: boolean;
  };
}

export interface RawAccountSnapshot {
  pubkey: string;
  exists: boolean;
  owner: string | null;
  lamports: number;
  dataBase64: string | null;
}

export interface SolanaSimulationResult {
  slot: number | null;
  err: unknown;
  logs: string[];
  unitsConsumed: number | null;
  feeLamports: number | null;
  replacementBlockhash: string | null;
}

interface JsonRpcAccount {
  owner: string;
  lamports: number;
  data:
    | {
        program: string;
        parsed: {
          type: string;
          info: {
            decimals: number;
            freezeAuthority: string | null;
            isInitialized: boolean;
            mintAuthority: string | null;
            supply: string;
            extensions?: MintExtensionInfo[];
          };
        };
      }
    | [string, string];
}

export class SolanaRpcClient {
  constructor(
    private readonly rpcUrl: string,
    private readonly recorder: ReceiptRecorder,
  ) {}

  async inspectMints(mints: string[]): Promise<ReceiptEnvelope<OnchainMintInspection[]>> {
    const body = {
      jsonrpc: '2.0',
      id: 1,
      method: 'getMultipleAccounts',
      params: [mints, { encoding: 'jsonParsed' }],
    };

    const res = await fetch(this.rpcUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

    const json = (await res.json()) as {
      result?: { context?: { slot: number }; value: Array<JsonRpcAccount | null> };
      error?: { code: number; message: string };
    };

    if (!res.ok || json.error || !json.result) {
      throw new Error(`Solana RPC error (${res.status}): ${JSON.stringify(json.error ?? json)}`);
    }

    const inspections: OnchainMintInspection[] = mints.map((mint, idx) => {
      const acc = json.result!.value[idx];
      if (!acc || Array.isArray(acc.data) || acc.data.parsed?.type !== 'mint') {
        return {
          mint,
          exists: Boolean(acc),
          ownerProgram: acc?.owner ?? null,
          tokenStandard: 'unknown',
          decimals: null,
          supplyRaw: null,
          mintAuthority: null,
          freezeAuthority: null,
          extensions: [],
          riskFlags: {
            hasMintAuthority: false,
            hasFreezeAuthority: false,
            hasTransferHook: false,
            hasPermanentDelegate: false,
            hasDefaultFrozenState: false,
            hasPausable: false,
            hasTransferFee: false,
            transferHookProgramId: null,
            permanentDelegate: null,
            isPaused: false,
          },
        };
      }

      const info = acc.data.parsed.info;
      const extensions = info.extensions ?? [];
      const extNames = new Set(extensions.map((e) => e.extension));
      const defaultState = extensions.find((e) => e.extension === 'defaultAccountState');
      const extState = (name: string): Record<string, unknown> | undefined =>
        extensions.find((e) => e.extension === name)?.state;
      const strOrNull = (v: unknown): string | null =>
        typeof v === 'string' && v.length > 0 ? v : null;
      const pausableState = extState('pausable') ?? extState('pausableConfig');
      const isDefaultFrozen =
        defaultState?.state?.accountState === 'frozen' ||
        defaultState?.state?.state === 'frozen';

      return {
        mint,
        exists: true,
        ownerProgram: acc.owner,
        tokenStandard:
          acc.owner === TOKEN_2022_PROGRAM_ID
            ? 'token-2022'
            : acc.owner === SPL_TOKEN_PROGRAM_ID
              ? 'spl-token'
              : 'unknown',
        decimals: info.decimals,
        supplyRaw: info.supply,
        mintAuthority: info.mintAuthority,
        freezeAuthority: info.freezeAuthority,
        extensions,
        riskFlags: {
          hasMintAuthority: Boolean(info.mintAuthority),
          hasFreezeAuthority: Boolean(info.freezeAuthority),
          hasTransferHook: extNames.has('transferHook'),
          hasPermanentDelegate: extNames.has('permanentDelegate'),
          hasDefaultFrozenState: Boolean(isDefaultFrozen),
          hasPausable: extNames.has('pausable') || extNames.has('pausableConfig'),
          hasTransferFee: extNames.has('transferFeeConfig'),
          transferHookProgramId: strOrNull(extState('transferHook')?.programId),
          permanentDelegate: strOrNull(extState('permanentDelegate')?.delegate),
          isPaused: pausableState?.paused === true,
        },
      };
    });

    return this.recorder.record({
      source: 'solana-rpc',
      endpoint: `${this.rpcUrl}#getMultipleAccounts`,
      method: 'POST',
      params: { mints: mints.join(','), slot: json.result.context?.slot },
      httpStatus: res.status,
      data: inspections,
    });
  }

  async getRawAccountsBase64(
    pubkeys: string[],
  ): Promise<ReceiptEnvelope<RawAccountSnapshot[]>> {
    const body = {
      jsonrpc: '2.0',
      id: 1,
      method: 'getMultipleAccounts',
      params: [pubkeys, { encoding: 'base64' }],
    };

    const res = await fetch(this.rpcUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

    const json = (await res.json()) as {
      result?: { context?: { slot: number }; value: Array<JsonRpcAccount | null> };
      error?: { code: number; message: string };
    };

    if (!res.ok || json.error || !json.result) {
      throw new Error(`Solana RPC error (${res.status}): ${JSON.stringify(json.error ?? json)}`);
    }

    const snapshots: RawAccountSnapshot[] = pubkeys.map((pubkey, idx) => {
      const acc = json.result!.value[idx];
      if (!acc) {
        return { pubkey, exists: false, owner: null, lamports: 0, dataBase64: null };
      }
      const dataBase64 = Array.isArray(acc.data) && typeof acc.data[0] === 'string' ? acc.data[0] : null;
      return {
        pubkey,
        exists: true,
        owner: acc.owner,
        lamports: acc.lamports,
        dataBase64,
      };
    });

    return this.recorder.record({
      source: 'solana-rpc',
      endpoint: `${this.rpcUrl}#getMultipleAccounts(base64)`,
      method: 'POST',
      params: { pubkeys: pubkeys.join(','), slot: json.result.context?.slot },
      httpStatus: res.status,
      data: snapshots,
    });
  }

  async simulateTransaction(
    txBase64: string,
    metaParams?: Record<string, string | number | boolean | undefined>,
  ): Promise<ReceiptEnvelope<SolanaSimulationResult>> {
    const body = {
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
    };

    const res = await fetch(this.rpcUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

    const json = (await res.json()) as {
      result?: {
        context?: { slot: number };
        value?: {
          err: unknown;
          logs?: string[] | null;
          unitsConsumed?: number | null;
          fee?: number | null;
          replacementBlockhash?: { blockhash?: string } | null;
        };
      };
      error?: { code: number; message: string };
    };

    if (!res.ok || json.error || !json.result?.value) {
      throw new Error(`Solana RPC simulateTransaction error (${res.status}): ${JSON.stringify(json.error ?? json)}`);
    }

    const v = json.result.value;
    const simResult: SolanaSimulationResult = {
      slot: json.result.context?.slot ?? null,
      err: v.err ?? null,
      logs: Array.isArray(v.logs) ? v.logs : [],
      unitsConsumed: typeof v.unitsConsumed === 'number' ? v.unitsConsumed : null,
      feeLamports: typeof v.fee === 'number' ? v.fee : null,
      replacementBlockhash: v.replacementBlockhash?.blockhash ?? null,
    };

    return this.recorder.record({
      source: 'solana-rpc',
      endpoint: `${this.rpcUrl}#simulateTransaction`,
      method: 'POST',
      params: {
        ...metaParams,
        slot: simResult.slot ?? undefined,
        unitsConsumed: simResult.unitsConsumed ?? undefined,
        ok: simResult.err === null,
      },
      httpStatus: res.status,
      data: simResult,
    });
  }
}
