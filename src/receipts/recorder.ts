import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export type ReceiptSource = 'coingecko' | 'kamino' | 'jupiter' | 'solana-rpc';

export interface ReceiptMeta {
  id: string;
  source: ReceiptSource;
  endpoint: string;
  method: 'GET' | 'POST';
  params?: Record<string, string | number | boolean | undefined>;
  fetchedAt: string;
  httpStatus: number;
  sha256: string;
  filePath?: string;
}

export interface ReceiptEnvelope<T> {
  data: T;
  receipt: ReceiptMeta;
}

/**
 * Records every external API/RPC response as an immutable JSON receipt so
 * every number on a rebonka card traces back to endpoint + params + timestamp + raw body.
 * API keys are NEVER written to receipts.
 */
export class ReceiptRecorder {
  private counter = 0;
  private readonly records: ReceiptMeta[] = [];
  private readonly dirPath?: string;

  constructor(options?: { persistDir?: string }) {
    if (options?.persistDir) {
      this.dirPath = options.persistDir;
      mkdirSync(this.dirPath, { recursive: true });
    }
  }

  record<T>(input: {
    source: ReceiptSource;
    endpoint: string;
    method?: 'GET' | 'POST';
    params?: Record<string, string | number | boolean | undefined>;
    httpStatus: number;
    data: T;
  }): ReceiptEnvelope<T> {
    this.counter += 1;
    const fetchedAt = new Date().toISOString();
    const id = `${String(this.counter).padStart(3, '0')}_${input.source}_${sanitizeSlug(input.endpoint)}`;
    const payload = {
      id,
      source: input.source,
      endpoint: input.endpoint,
      method: input.method ?? 'GET',
      params: input.params,
      fetchedAt,
      httpStatus: input.httpStatus,
      response: input.data,
    };
    const serialized = JSON.stringify(payload, null, 2);
    const sha256 = createHash('sha256').update(serialized).digest('hex');

    let filePath: string | undefined;
    if (this.dirPath) {
      filePath = join(this.dirPath, `${id}.json`);
      writeFileSync(filePath, serialized, 'utf8');
    }

    const receipt: ReceiptMeta = {
      id,
      source: input.source,
      endpoint: input.endpoint,
      method: input.method ?? 'GET',
      params: input.params,
      fetchedAt,
      httpStatus: input.httpStatus,
      sha256,
      filePath,
    };

    this.records.push(receipt);
    return { data: input.data, receipt };
  }

  list(): ReceiptMeta[] {
    return [...this.records];
  }
}

function sanitizeSlug(endpoint: string): string {
  return endpoint
    .replace(/^https?:\/\/[^/]+/, '')
    .replace(/\?.*$/, '')
    .replace(/[^a-zA-Z0-9]+/g, '_')
    .replace(/^_|_$/g, '')
    .slice(0, 64) || 'root';
}
