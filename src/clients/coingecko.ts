import { ReceiptEnvelope, ReceiptRecorder } from '../receipts/recorder.js';

export interface CoinGeckoTokenInfo {
  data: {
    id: string;
    type: string;
    attributes: {
      address: string;
      name: string;
      symbol: string;
      decimals: number;
      image_url?: string | null;
      coingecko_coin_id: string | null;
      websites: string[];
      twitter_handle: string | null;
      gt_score: number | null;
      gt_score_details: Record<string, number> | null;
      gt_verified?: boolean;
      holders: {
        count: number;
        distribution_percentage: Record<string, string>;
        last_updated: string;
      } | null;
      mint_authority: string | null;
      freeze_authority: string | null;
      is_honeypot: string | boolean | null;
    };
  };
}

export interface CoinGeckoTopHolders {
  data: {
    id: string;
    type: string;
    attributes: {
      last_updated_at: string;
      holders: Array<{
        rank: number;
        address: string;
        label: string | null;
        amount: string;
        percentage: string;
        value: string | null;
      }>;
    };
  };
}

export interface CoinGeckoPool {
  id: string;
  type: string;
  attributes: {
    address: string;
    name: string;
    pool_created_at: string | null;
    base_token_price_usd: string | null;
    quote_token_price_usd: string | null;
    base_token_liquidity_usd?: string | null;
    quote_token_liquidity_usd?: string | null;
    base_token_price_quote_token: string | null;
    quote_token_price_base_token: string | null;
    reserve_in_usd: string | null;
    volume_usd: {
      m5?: string;
      m15?: string;
      m30?: string;
      h1?: string;
      h6?: string;
      h24?: string;
    };
    transactions?: Record<string, { buys: number; sells: number; buyers: number; sellers: number }>;
    price_change_percentage?: Record<string, string>;
  };
  relationships?: {
    base_token?: { data: { id: string } };
    quote_token?: { data: { id: string } };
    dex?: { data: { id: string } };
  };
}

export interface CoinGeckoPoolsResponse {
  data: CoinGeckoPool[];
}

export interface CoinGeckoOhlcvResponse {
  data: {
    id: string;
    type: string;
    attributes: {
      /** [timestampSec, open, high, low, close, volumeUsd] */
      ohlcv_list: Array<[number, number, number, number, number, number]>;
    };
  };
}

export interface CoinGeckoTrade {
  id: string;
  type: string;
  attributes: {
    block_number: number;
    block_timestamp: string;
    tx_hash: string;
    tx_from_address: string;
    kind: 'buy' | 'sell';
    from_token_address: string;
    to_token_address: string;
    from_token_amount: string;
    to_token_amount: string;
    price_from_in_usd: string | null;
    price_to_in_usd: string | null;
    volume_in_usd: string | null;
  };
}

export interface CoinGeckoTradesResponse {
  data: CoinGeckoTrade[];
}

export interface CoinGeckoOnchainSimplePrice {
  data: {
    id: string;
    type: string;
    attributes: {
      token_prices: Record<string, string | null>;
    };
  };
}

export interface CoinGeckoSimplePrice {
  [coinId: string]: {
    usd?: number;
    usd_24h_change?: number;
    usd_market_cap?: number;
    last_updated_at?: number;
  };
}

export interface CoinGeckoGlobal {
  data: {
    active_cryptocurrencies: number;
    markets: number;
    total_market_cap: Record<string, number>;
    total_volume: Record<string, number>;
    market_cap_percentage: Record<string, number>;
    market_cap_change_percentage_24h_usd: number;
    updated_at: number;
  };
}

/**
 * CoinGecko Pro + Onchain API client (backbone data layer for rebonka).
 * Uses https://pro-api.coingecko.com/api/v3 with x-cg-pro-api-key.
 */
export class CoinGeckoClient {
  constructor(
    private readonly apiKey: string,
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

    const res = await fetch(url, {
      headers: {
        'x-cg-pro-api-key': this.apiKey,
        accept: 'application/json',
      },
    });

    const text = await res.text();
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = { raw: text };
    }

    if (!res.ok) {
      throw new Error(
        `CoinGecko API ${res.status} on ${path}: ${typeof parsed === 'string' ? parsed : JSON.stringify(parsed).slice(0, 300)}`,
      );
    }

    return this.recorder.record<T>({
      source: 'coingecko',
      endpoint: `${this.baseUrl}${path}`,
      params,
      httpStatus: res.status,
      data: parsed as T,
    });
  }

  getTokenInfo(mint: string, network = 'solana') {
    return this.get<CoinGeckoTokenInfo>(`/onchain/networks/${network}/tokens/${mint}/info`);
  }

  getTopHolders(mint: string, network = 'solana') {
    return this.get<CoinGeckoTopHolders>(`/onchain/networks/${network}/tokens/${mint}/top_holders`);
  }

  getTokenPools(mint: string, network = 'solana', page = 1) {
    return this.get<CoinGeckoPoolsResponse>(`/onchain/networks/${network}/tokens/${mint}/pools`, {
      page,
    });
  }

  getPoolsMulti(poolAddresses: string[], network = 'solana', includeComposition = true) {
    return this.get<CoinGeckoPoolsResponse>(
      `/onchain/networks/${network}/pools/multi/${poolAddresses.join(',')}`,
      {
        include_composition: includeComposition ? true : undefined,
      },
    );
  }

  getPoolOhlcv(
    poolAddress: string,
    timeframe: 'day' | 'hour' | 'minute' = 'day',
    options?: { aggregate?: number; limit?: number; token?: 'base' | 'quote' | string; network?: string },
  ) {
    const network = options?.network ?? 'solana';
    return this.get<CoinGeckoOhlcvResponse>(
      `/onchain/networks/${network}/pools/${poolAddress}/ohlcv/${timeframe}`,
      {
        aggregate: options?.aggregate ?? 1,
        limit: options?.limit ?? 90,
        token: options?.token,
      },
    );
  }

  getPoolTrades(poolAddress: string, network = 'solana', tradeVolumeInUsdGreaterThan?: number) {
    return this.get<CoinGeckoTradesResponse>(
      `/onchain/networks/${network}/pools/${poolAddress}/trades`,
      {
        trade_volume_in_usd_greater_than: tradeVolumeInUsdGreaterThan,
      },
    );
  }

  getOnchainTokenPrices(mints: string[], network = 'solana') {
    return this.get<CoinGeckoOnchainSimplePrice>(
      `/onchain/simple/networks/${network}/token_price/${mints.join(',')}`,
    );
  }

  getSimplePrices(coinIds: string[]) {
    return this.get<CoinGeckoSimplePrice>('/simple/price', {
      ids: coinIds.join(','),
      vs_currencies: 'usd',
      precision: 'full',
      include_market_cap: true,
      include_24hr_change: true,
      include_last_updated_at: true,
    });
  }

  getGlobal() {
    return this.get<CoinGeckoGlobal>('/global');
  }

  getMegafilterPools(params?: { networks?: string; sort?: string; page?: number }) {
    return this.get<CoinGeckoPoolsResponse>('/onchain/pools/megafilter', {
      networks: params?.networks ?? 'solana',
      sort: params?.sort,
      page: params?.page ?? 1,
    });
  }
}
