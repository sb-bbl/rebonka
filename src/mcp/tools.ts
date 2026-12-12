import fs from 'node:fs';
import path from 'node:path';
import { SolanaRpcClient } from '../clients/solana-rpc.js';
import { summarizeCardReason } from '../engine/reason.js';
import { simulateKaminoPreflightTx } from '../engine/simulate.js';
import { FeasibilityCard, GateFinding } from '../engine/types.js';
import { VerdictChange } from '../engine/watch.js';
import { ReceiptRecorder } from '../receipts/recorder.js';

/** Where the scan output lives and how to reach Solana. Injected so the tools can be tested. */
export interface ToolContext {
  outDir: string;
  receiptsDir: string;
  rpcUrl: string;
}

export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export class ToolInputError extends Error {}

const ROUTINGS = ['BLOCKED', 'WATCH', 'HUMAN_REVIEW'] as const;

export const TOOLS: ToolDefinition[] = [
  {
    name: 'list_markets',
    description:
      'List the Kamino collateral reserves of the last rebonka scan with their verdict (BLOCKED, WATCH or HUMAN_REVIEW), ' +
      'collateral, seller-side exit liquidity, exit coverage and free borrow liquidity. Read only. Powered by CoinGecko API.',
    inputSchema: {
      type: 'object',
      properties: {
        routing: { type: 'string', enum: [...ROUTINGS], description: 'Keep only reserves with this verdict.' },
        symbol: { type: 'string', description: 'Keep only reserves of this asset symbol, for example ONyc.' },
        limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Maximum rows to return. Default 25.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'get_card',
    description:
      'Return the feasibility card of one reserve: the verdict, the three gates (Access, Entry, Exit) with status and findings, ' +
      'what evidence would change each finding, and the card hash. Give cardId, or symbol when it is unique. Read only.',
    inputSchema: {
      type: 'object',
      properties: {
        cardId: { type: 'string', description: 'Card id from list_markets, for example ONyc_47tfyE.' },
        symbol: { type: 'string', description: 'Asset symbol. If several reserves share it, the answer lists their card ids.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'preflight',
    description:
      'Check a position before building it. Returns the verdict, the safe maximum deposit, the expected net APY and exit cost, ' +
      'and runs a Kamino RefreshReserve plus memo through simulateTransaction on Solana mainnet (no signature, no funds spent). ' +
      'A BLOCKED reserve is refused before the simulation and the answer says why.',
    inputSchema: {
      type: 'object',
      properties: {
        cardId: { type: 'string', description: 'Card id from list_markets.' },
        symbol: { type: 'string', description: 'Asset symbol, when it is unique.' },
        depositUsd: { type: 'number', exclusiveMinimum: 0, description: 'Deposit size in US dollars.' },
        leverage: { type: 'number', minimum: 1, description: 'Loop leverage. Default: the maximum the reserve allows.' },
        borrowReserve: { type: 'string', description: 'Address of the reserve to borrow from. Default: the one with most free liquidity.' },
      },
      required: ['depositUsd'],
      additionalProperties: false,
    },
  },
  {
    name: 'recent_changes',
    description:
      'List the reserves whose verdict changed between scans, newest first, as recorded by the rebonka watcher. ' +
      'Use it to learn that a market became BLOCKED, or stopped being blocked, since the last time you looked. Read only.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Maximum changes to return. Default 20.' },
        onlyWorse: { type: 'boolean', description: 'Keep only moves to a stricter verdict.' },
      },
      additionalProperties: false,
    },
  },
];

function readJson<T>(file: string): T {
  return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
}

interface LeaderboardRow {
  cardId: string;
  symbol: string;
  kaminoMarketName: string;
  routing: string;
  kaminoCollateralUsd: number;
  summedPoolsReserveUsd: number;
  exitCoveragePct: number | null;
  totalBorrowAvailableUsd?: number | null;
  access: string;
  entry: string;
  exit: string;
  isStale?: boolean;
  primaryReason?: string | null;
}

interface Leaderboard {
  generatedAt: string;
  counts?: Record<string, number>;
  leaderboard: LeaderboardRow[];
}

function loadLeaderboard(ctx: ToolContext): Leaderboard {
  const file = path.join(ctx.outDir, 'leaderboard.json');
  if (!fs.existsSync(file)) {
    throw new ToolInputError('No scan found. Run "pnpm scan" first to write out/leaderboard.json.');
  }
  return readJson<Leaderboard>(file);
}

function loadCard(ctx: ToolContext, args: Record<string, unknown>): FeasibilityCard {
  const cardsDir = path.join(ctx.outDir, 'cards');
  if (!fs.existsSync(cardsDir)) {
    throw new ToolInputError('No scan found. Run "pnpm scan" first to write out/cards.');
  }
  const files = fs.readdirSync(cardsDir).filter((f) => f.endsWith('.json'));
  const cardId = typeof args.cardId === 'string' ? args.cardId.trim() : '';
  const symbol = typeof args.symbol === 'string' ? args.symbol.trim() : '';

  if (cardId) {
    // Match against the directory listing, never build a path from the input.
    const hit = files.find((f) => f.toLowerCase() === `${cardId.toLowerCase()}.json`);
    if (!hit) throw new ToolInputError(`Card "${cardId}" not found. Use list_markets to see the card ids.`);
    return readJson<FeasibilityCard>(path.join(cardsDir, hit));
  }
  if (symbol) {
    const prefix = `${symbol.toLowerCase()}_`;
    const hits = files.filter((f) => f.toLowerCase().startsWith(prefix));
    if (hits.length === 0) throw new ToolInputError(`No card for symbol "${symbol}". Use list_markets to see what was scanned.`);
    if (hits.length > 1) {
      const ids = hits.map((f) => f.slice(0, -'.json'.length)).join(', ');
      throw new ToolInputError(`Symbol "${symbol}" has ${hits.length} reserves. Pass one cardId: ${ids}.`);
    }
    return readJson<FeasibilityCard>(path.join(cardsDir, hits[0]));
  }
  throw new ToolInputError('Give cardId or symbol.');
}

function findingView(f: GateFinding) {
  return { code: f.code, severity: f.severity, message: f.message, whatWouldResolve: f.whatWouldResolve ?? null };
}

function resolveRowReason(ctx: ToolContext, row: LeaderboardRow): string | null {
  if (row.primaryReason) return row.primaryReason;
  const cardsDir = path.join(ctx.outDir, 'cards');
  if (!fs.existsSync(cardsDir)) return null;
  const safeName = row.cardId.replace(/[^a-zA-Z0-9_-]/g, '_');
  const candidate = path.resolve(cardsDir, `${safeName}.json`);
  if (!candidate.startsWith(path.resolve(cardsDir)) || !fs.existsSync(candidate)) return null;
  try {
    const card = readJson<FeasibilityCard>(candidate);
    return summarizeCardReason(card).primaryReason;
  } catch {
    return null;
  }
}

export function listMarkets(ctx: ToolContext, args: Record<string, unknown>) {
  const lb = loadLeaderboard(ctx);
  const routing = typeof args.routing === 'string' ? args.routing.toUpperCase() : '';
  if (routing && !(ROUTINGS as readonly string[]).includes(routing)) {
    throw new ToolInputError(`routing must be one of ${ROUTINGS.join(', ')}.`);
  }
  const symbol = typeof args.symbol === 'string' ? args.symbol.trim().toLowerCase() : '';
  const limitRaw = Number(args.limit ?? 25);
  const limit = Number.isFinite(limitRaw) ? Math.min(200, Math.max(1, Math.floor(limitRaw))) : 25;

  const rows = lb.leaderboard
    .filter((r) => (!routing || r.routing === routing) && (!symbol || r.symbol.toLowerCase() === symbol));
  return {
    attribution: 'Powered by CoinGecko API',
    scanGeneratedAt: lb.generatedAt,
    counts: lb.counts ?? null,
    matched: rows.length,
    returned: Math.min(rows.length, limit),
    markets: rows.slice(0, limit).map((r) => ({
      cardId: r.cardId,
      symbol: r.symbol,
      market: r.kaminoMarketName,
      verdict: r.routing,
      gates: { access: r.access, entry: r.entry, exit: r.exit },
      collateralUsd: r.kaminoCollateralUsd,
      exitPoolsSellerSideUsd: r.summedPoolsReserveUsd,
      exitCoveragePct: r.exitCoveragePct,
      freeBorrowUsd: r.totalBorrowAvailableUsd ?? null,
      stale: r.isStale ?? false,
      reason: resolveRowReason(ctx, r),
    })),
  };
}

export function getCard(ctx: ToolContext, args: Record<string, unknown>) {
  const card = loadCard(ctx, args);
  const gate = (g: FeasibilityCard['gates']['access' | 'entry' | 'exit']) => ({
    status: g.status,
    findings: g.findings.map(findingView),
    receiptIds: g.receiptIds,
  });
  return {
    attribution: card.attribution,
    cardId: card.cardId,
    cardHash: card.cardHash,
    generatedAt: card.generatedAt,
    symbol: card.asset.symbol,
    mint: card.asset.mint,
    market: card.asset.kaminoMarketName,
    verdict: card.routing,
    summary: card.headline.summary,
    requestedSizeUsd: card.requestedSizeUsd,
    collateralUsd: card.headline.kaminoCollateralUsd,
    exitPoolsSellerSideUsd: card.headline.summedPoolsReserveUsd,
    exitCoveragePct: card.headline.exitCoveragePct,
    maxLtv: card.asset.maxLtv,
    maxLeverage: card.asset.maxLeverage,
    collateralYieldApyPct: card.asset.assetYieldApyPct,
    gates: { access: gate(card.gates.access), entry: gate(card.gates.entry), exit: gate(card.gates.exit) },
  };
}

export async function preflight(ctx: ToolContext, args: Record<string, unknown>) {
  const depositUsd = Number(args.depositUsd);
  if (!Number.isFinite(depositUsd) || depositUsd <= 0 || depositUsd > 1_000_000_000) {
    throw new ToolInputError('depositUsd must be a positive number.');
  }
  let leverage: number | undefined;
  if (args.leverage !== undefined && args.leverage !== null) {
    leverage = Number(args.leverage);
    if (!Number.isFinite(leverage) || leverage < 1) throw new ToolInputError('leverage must be 1 or more.');
  }
  const borrowReserve =
    typeof args.borrowReserve === 'string' && args.borrowReserve.trim() ? args.borrowReserve.trim() : undefined;

  const card = loadCard(ctx, args);
  const runId = `mcp_${card.asset.symbol}_${new Date().toISOString().replace(/[:.]/g, '-')}`;
  const recorder = new ReceiptRecorder({ persistDir: path.join(ctx.receiptsDir, runId) });
  const rpc = new SolanaRpcClient(ctx.rpcUrl, recorder);

  // force is never exposed: an agent cannot dry-run past a BLOCKED verdict.
  const report = await simulateKaminoPreflightTx({ card, depositUsd, leverage, borrowReserve, force: false, rpc });

  return {
    attribution: report.attribution,
    status: report.status,
    cardId: report.cardId,
    symbol: report.symbol,
    market: report.kaminoMarketName,
    verdict: report.routing,
    cardHash: report.cardHash,
    borrowSymbol: report.borrowSymbol,
    params: report.params,
    preflight: report.preflight,
    onChain: {
      simulated: report.onChain.simulated,
      zeroFundsSpent: report.onChain.zeroFundsSpent,
      rpcCluster: report.onChain.rpcCluster,
      slot: report.onChain.slot,
      err: report.onChain.err,
      unitsConsumed: report.onChain.unitsConsumed,
      oraclePricesFromLogs: report.onChain.oraclePricesFromLogs,
      memoText: report.onChain.memoText,
      txSha256: report.onChain.txSha256,
    },
    receipts: report.receipts.map((r) => ({ id: r.id, endpoint: r.endpoint, fetchedAt: r.fetchedAt, sha256: r.sha256 })),
  };
}

export function recentChanges(ctx: ToolContext, args: Record<string, unknown>) {
  const file = path.join(ctx.outDir, 'alerts.jsonl');
  const limitRaw = Number(args.limit ?? 20);
  const limit = Number.isFinite(limitRaw) ? Math.min(200, Math.max(1, Math.floor(limitRaw))) : 20;
  const onlyWorse = args.onlyWorse === true;
  if (!fs.existsSync(file)) {
    return { watcherHasRun: false, returned: 0, changes: [], note: 'No change recorded yet. Start the watcher with "pnpm watch".' };
  }
  const all: VerdictChange[] = [];
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      all.push(JSON.parse(line) as VerdictChange);
    } catch {
      // a partly written line is skipped
    }
  }
  const kept = all.filter((c) => !onlyWorse || c.worse).reverse().slice(0, limit);
  return { watcherHasRun: true, recorded: all.length, returned: kept.length, changes: kept };
}

export async function callTool(ctx: ToolContext, name: string, args: Record<string, unknown>): Promise<unknown> {
  switch (name) {
    case 'list_markets':
      return listMarkets(ctx, args);
    case 'get_card':
      return getCard(ctx, args);
    case 'preflight':
      return preflight(ctx, args);
    case 'recent_changes':
      return recentChanges(ctx, args);
    default:
      throw new ToolInputError(`Unknown tool "${name}".`);
  }
}
