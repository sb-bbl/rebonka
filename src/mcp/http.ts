import { IncomingMessage, ServerResponse } from 'node:http';
import { handleMessage } from './server.js';
import { ToolContext, TOOLS } from './tools.js';

const MAX_MCP_BODY_BYTES = 32_768;
const MAX_MCP_BATCH_SIZE = 20;

export const MCP_CORS_HEADERS: Record<string, string> = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-allow-headers': 'content-type, accept, mcp-session-id, mcp-protocol-version',
  'cache-control': 'no-store',
};

function sanitizeJson(payload: unknown): string {
  return JSON.stringify(payload, (k, v) => (k === 'filePath' ? undefined : v));
}

function sendRpcError(
  res: ServerResponse,
  status: number,
  code: number,
  message: string,
  extraHeaders: Record<string, string> = {},
): void {
  res.writeHead(status, {
    ...MCP_CORS_HEADERS,
    ...extraHeaders,
    'content-type': 'application/json; charset=utf-8',
  });
  res.end(
    JSON.stringify({
      jsonrpc: '2.0',
      id: null,
      error: { code, message },
    }),
  );
}

async function readRawBody(req: IncomingMessage, maxBytes: number): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new Error('Request body too large');
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8').trim();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

async function dispatchSingleMessage(
  ctx: ToolContext,
  item: unknown,
): Promise<Record<string, unknown> | null> {
  if (!isRecord(item) || typeof item.method !== 'string' || !item.method) {
    const id =
      isRecord(item) && (typeof item.id === 'string' || typeof item.id === 'number' || item.id === null)
        ? item.id
        : null;
    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32600, message: 'Invalid JSON-RPC request' },
    };
  }
  const params = isRecord(item.params) ? item.params : undefined;
  const reply = await handleMessage(ctx, {
    jsonrpc: typeof item.jsonrpc === 'string' ? item.jsonrpc : '2.0',
    id:
      typeof item.id === 'string' || typeof item.id === 'number' || item.id === null
        ? item.id
        : undefined,
    method: item.method,
    params,
  });
  return reply ? { jsonrpc: '2.0', ...reply } : null;
}

export interface McpHttpOptions {
  ctx: ToolContext;
  checkPreflightRateLimit?: (req: IncomingMessage, res: ServerResponse) => boolean;
}

export async function handleMcpHttpRequest(
  req: IncomingMessage,
  res: ServerResponse,
  options: McpHttpOptions,
): Promise<void> {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, MCP_CORS_HEADERS);
    res.end();
    return;
  }

  if (req.method === 'GET') {
    const accept = typeof req.headers.accept === 'string' ? req.headers.accept.toLowerCase() : '';
    if (accept.includes('text/event-stream')) {
      sendRpcError(
        res,
        405,
        -32000,
        'Server does not offer an SSE stream on GET /mcp. Send JSON-RPC requests via POST /mcp.',
        { allow: 'POST, OPTIONS' },
      );
      return;
    }
    res.writeHead(200, { ...MCP_CORS_HEADERS, 'content-type': 'application/json; charset=utf-8' });
    res.end(
      JSON.stringify({
        name: 'rebonka',
        version: '0.1.0',
        transport: 'streamable-http',
        protocol: 'JSON-RPC 2.0 (Model Context Protocol)',
        docs: '/docs#mcp',
        attribution: 'Powered by CoinGecko API',
        tools: TOOLS.map((t) => ({ name: t.name, description: t.description })),
      }),
    );
    return;
  }

  if (req.method === 'POST') {
    let raw: string;
    try {
      raw = await readRawBody(req, MAX_MCP_BODY_BYTES);
    } catch (err) {
      sendRpcError(res, 413, -32700, err instanceof Error ? err.message : 'Request body too large');
      return;
    }

    if (!raw) {
      sendRpcError(res, 400, -32600, 'Invalid JSON-RPC request: empty body');
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      sendRpcError(res, 400, -32700, err instanceof Error ? err.message : 'Parse error');
      return;
    }

    if (Array.isArray(parsed)) {
      if (parsed.length === 0) {
        sendRpcError(res, 400, -32600, 'Invalid JSON-RPC batch: empty array');
        return;
      }
      if (parsed.length > MAX_MCP_BATCH_SIZE) {
        sendRpcError(res, 400, -32600, `JSON-RPC batch exceeds maximum size of ${MAX_MCP_BATCH_SIZE}`);
        return;
      }
      const replies: Record<string, unknown>[] = [];
      for (const item of parsed) {
        if (
          isRecord(item) &&
          item.method === 'tools/call' &&
          isRecord(item.params) &&
          item.params.name === 'preflight' &&
          options.checkPreflightRateLimit
        ) {
          if (!options.checkPreflightRateLimit(req, res)) return;
        }
        const reply = await dispatchSingleMessage(options.ctx, item);
        if (reply) replies.push(reply);
      }
      if (replies.length === 0) {
        res.writeHead(202, MCP_CORS_HEADERS);
        res.end();
        return;
      }
      res.writeHead(200, { ...MCP_CORS_HEADERS, 'content-type': 'application/json; charset=utf-8' });
      res.end(sanitizeJson(replies));
      return;
    }

    if (!isRecord(parsed) || typeof parsed.method !== 'string' || !parsed.method) {
      sendRpcError(res, 400, -32600, 'Invalid JSON-RPC request: missing method');
      return;
    }

    if (
      parsed.method === 'tools/call' &&
      isRecord(parsed.params) &&
      parsed.params.name === 'preflight' &&
      options.checkPreflightRateLimit
    ) {
      if (!options.checkPreflightRateLimit(req, res)) return;
    }

    const reply = await dispatchSingleMessage(options.ctx, parsed);
    if (!reply) {
      res.writeHead(202, MCP_CORS_HEADERS);
      res.end();
      return;
    }
    res.writeHead(200, { ...MCP_CORS_HEADERS, 'content-type': 'application/json; charset=utf-8' });
    res.end(sanitizeJson(reply));
    return;
  }

  sendRpcError(res, 405, -32000, `Method ${req.method ?? 'UNKNOWN'} not allowed on /mcp.`, {
    allow: 'GET, POST, OPTIONS',
  });
}
