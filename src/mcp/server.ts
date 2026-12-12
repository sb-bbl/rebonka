import 'dotenv/config';
import path from 'node:path';
import readline from 'node:readline';
import { callTool, ToolContext, ToolInputError, TOOLS } from './tools.js';

/**
 * rebonka over the Model Context Protocol, stdio transport.
 *
 * One JSON-RPC 2.0 message per line on stdin and stdout. No dependencies: the protocol surface
 * used here is small (initialize, ping, tools/list, tools/call).
 *
 * The tools are read only. They never build, sign or send a transaction that moves funds.
 */

const SERVER_INFO = { name: 'rebonka', version: '0.1.0' };
const SUPPORTED_PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

function send(message: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
}

function sendError(id: string | number | null, code: number, message: string): void {
  send({ id, error: { code, message } });
}

export async function handleMessage(ctx: ToolContext, msg: JsonRpcRequest): Promise<Record<string, unknown> | null> {
  const isNotification = msg.id === undefined;
  const id = msg.id ?? null;

  switch (msg.method) {
    case 'initialize': {
      const requested = typeof msg.params?.protocolVersion === 'string' ? msg.params.protocolVersion : '';
      const protocolVersion = SUPPORTED_PROTOCOLS.includes(requested) ? requested : SUPPORTED_PROTOCOLS[0];
      return {
        id,
        result: {
          protocolVersion,
          capabilities: { tools: {} },
          serverInfo: SERVER_INFO,
          instructions:
            'rebonka checks whether a position in a Kamino collateral can be exited before it is entered. ' +
            'Call list_markets to find a reserve, get_card for the reasons behind its verdict, and preflight ' +
            'before building any transaction. Do not act on a BLOCKED verdict.',
        },
      };
    }
    case 'ping':
      return { id, result: {} };
    case 'tools/list':
      return { id, result: { tools: TOOLS } };
    case 'tools/call': {
      const name = typeof msg.params?.name === 'string' ? msg.params.name : '';
      const args = (msg.params?.arguments ?? {}) as Record<string, unknown>;
      try {
        const result = await callTool(ctx, name, args);
        return { id, result: { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }], isError: false } };
      } catch (err) {
        const text =
          err instanceof ToolInputError
            ? err.message
            : `rebonka could not complete ${name}: ${err instanceof Error ? err.message : 'unknown error'}`;
        return { id, result: { content: [{ type: 'text', text }], isError: true } };
      }
    }
    default:
      if (isNotification) return null; // notifications/initialized and others need no answer
      return { id, error: { code: -32601, message: `Method not found: ${msg.method ?? ''}` } };
  }
}

function main(): void {
  // stdout carries the protocol. Anything a dependency logs goes to stderr.
  console.log = (...args: unknown[]) => console.error(...args);

  const root = process.cwd();
  const ctx: ToolContext = {
    outDir: path.resolve(root, 'out'),
    receiptsDir: path.resolve(root, 'receipts'),
    rpcUrl: process.env.SOLANA_RPC_URL ?? 'https://api.mainnet-beta.solana.com',
  };

  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg: JsonRpcRequest;
    try {
      msg = JSON.parse(trimmed) as JsonRpcRequest;
    } catch {
      sendError(null, -32700, 'Parse error');
      return;
    }
    handleMessage(ctx, msg)
      .then((reply) => {
        if (reply) send(reply);
      })
      .catch((err) => {
        sendError(msg.id ?? null, -32603, err instanceof Error ? err.message : 'Internal error');
      });
  });
  console.error('rebonka MCP server ready on stdio');
}

// Run only when started directly, so the handler can be imported by the tests.
const entry = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (entry.endsWith(path.join('mcp', 'server.ts')) || entry.endsWith(path.join('mcp', 'server.js'))) {
  main();
}
