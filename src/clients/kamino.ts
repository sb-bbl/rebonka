import { ReceiptEnvelope, ReceiptRecorder } from '../receipts/recorder.js';

export interface KaminoMarketSummary {
  lendingMarket: string;
  name: string;
  description?: string;
  listedOn?: string;
  isPrimary?: boolean;
  isCurated?: boolean;
  lookupTable?: string;
}

export interface KaminoReserveMetric {
  reserve: string;
  liquidityToken: string;
  liquidityTokenMint: string;
  maxLtv: string;
  borrowApy: string;
  supplyApy: string;
  totalSupply: string;
  totalBorrow: string;
  totalBorrowUsd: string;
  totalSupplyUsd: string;
}

export interface KaminoReserveHistoryPoint {
  timestamp: string;
  metrics: {
    status: string;
    symbol: string;
    decimals: number;
    borrowTvl: string;
    depositTvl: string;
    borrowCurve: Array<[number, number]>;
    loanToValue: number;
    liquidationThreshold?: number;
    minLiquidationBonus?: number;
    maxLiquidationBonus?: number;
    mintAddress: string;
    totalSupply: string;
    totalBorrows: string;
    assetPriceUSD: string;
    assetOraclePriceUSD?: string;
    assetYieldApy?: string;
    borrowInterestAPY: number;
    borrowRewardsApy?: string | number;
    supplyInterestAPY: number;
    supplyRewardsApy?: string | number;
    reserveDepositLimit?: string;
    reserveBorrowLimit?: string;
    actualAvailableLiquidity?: string;
    actualAvailableLiquidityUsd?: string;
    isUIDeprecated?: boolean;
  };
}

export interface KaminoReserveHistoryResponse {
  reserve: string;
  history: KaminoReserveHistoryPoint[];
}

export class KaminoClient {
  constructor(
    private readonly baseUrl: string,
    private readonly recorder: ReceiptRecorder,
  ) {}

  private async get<T>(
    path: string,
    params?: Record<string, string | number | boolean | undefined>,
  ): Promise<ReceiptEnvelope<T>> {
    const url = new URL(`${this.baseUrl}${path}`);
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        if (v !== undefined) url.searchParams.set(k, String(v));
      }
    }

    const res = await fetch(url, { headers: { accept: 'application/json' } });
    const text = await res.text();
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = { raw: text };
    }

    if (!res.ok) {
      throw new Error(
        `Kamino API ${res.status} on ${path}: ${JSON.stringify(parsed).slice(0, 300)}`,
      );
    }

    return this.recorder.record<T>({
      source: 'kamino',
      endpoint: `${this.baseUrl}${path}`,
      params,
      httpStatus: res.status,
      data: parsed as T,
    });
  }

  getMarkets() {
    return this.get<KaminoMarketSummary[]>('/v2/kamino-market');
  }

  getMarketReserves(marketPubkey: string) {
    return this.get<KaminoReserveMetric[]>(`/kamino-market/${marketPubkey}/reserves/metrics`);
  }

  getReserveHistory(
    marketPubkey: string,
    reservePubkey: string,
    options: { start: string; end: string; frequency?: 'hour' | 'day' },
  ) {
    return this.get<KaminoReserveHistoryResponse>(
      `/kamino-market/${marketPubkey}/reserves/${reservePubkey}/metrics/history`,
      {
        env: 'mainnet-beta',
        start: options.start,
        end: options.end,
        frequency: options.frequency ?? 'day',
      },
    );
  }
}
