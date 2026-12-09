import { ReceiptEnvelope, ReceiptRecorder } from '../receipts/recorder.js';

export interface JupiterQuoteResponse {
  inputMint: string;
  inAmount: string;
  outputMint: string;
  outAmount: string;
  otherAmountThreshold: string;
  swapMode: string;
  slippageBps: number;
  priceImpactPct: string;
  routePlan: Array<{
    swapInfo: {
      ammKey: string;
      label?: string;
      inputMint: string;
      outputMint: string;
      inAmount: string;
      outAmount: string;
    };
    percent: number;
  }>;
}

export interface JupiterQuoteError {
  error: string;
  errorCode?: string;
}

export class JupiterClient {
  constructor(
    private readonly baseUrl: string,
    private readonly recorder: ReceiptRecorder,
    private readonly apiKey?: string,
  ) {}

  /**
   * Fetches an executable Solana swap quote (used to measure real price impact at $10K / $100K / $1M
   * and test whether thin-pool prices like nOPAL are tradable or stale).
   * Returns null data with a recorded receipt when no route exists.
   */
  async getQuote(params: {
    inputMint: string;
    outputMint: string;
    amountRaw: string;
    slippageBps?: number;
  }): Promise<ReceiptEnvelope<JupiterQuoteResponse | JupiterQuoteError>> {
    const path = '/swap/v1/quote';
    const url = new URL(`${this.baseUrl}${path}`);
    const query = {
      inputMint: params.inputMint,
      outputMint: params.outputMint,
      amount: params.amountRaw,
      slippageBps: params.slippageBps ?? 500,
    };
    for (const [k, v] of Object.entries(query)) {
      url.searchParams.set(k, String(v));
    }

    const headers: Record<string, string> = { accept: 'application/json' };
    if (this.apiKey) headers['x-api-key'] = this.apiKey;

    const res = await fetch(url, { headers });
    const text = await res.text();
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = { error: text };
    }

    return this.recorder.record<JupiterQuoteResponse | JupiterQuoteError>({
      source: 'jupiter',
      endpoint: `${this.baseUrl}${path}`,
      params: query,
      httpStatus: res.status,
      data: parsed as JupiterQuoteResponse | JupiterQuoteError,
    });
  }
}

export function isJupiterQuote(
  data: JupiterQuoteResponse | JupiterQuoteError,
): data is JupiterQuoteResponse {
  return 'outAmount' in data && typeof data.outAmount === 'string';
}
