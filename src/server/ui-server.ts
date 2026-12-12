import 'dotenv/config';
import { spawn } from 'node:child_process';
import { timingSafeEqual } from 'node:crypto';
import { createServer, IncomingMessage, ServerResponse } from 'node:http';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadThresholds } from '../config/thresholds.js';
import { ReceiptRecorder } from '../receipts/recorder.js';
import { CoinGeckoClient } from '../clients/coingecko.js';
import { KaminoClient } from '../clients/kamino.js';
import { JupiterClient } from '../clients/jupiter.js';
import { SolanaRpcClient } from '../clients/solana-rpc.js';
import { runKaminoScan } from '../engine/scanner.js';
import { buildMatryoshkaChains, loadAllCardsFromDir } from '../engine/chains.js';
import { replayTargetFromCard, runAssetReplay } from '../engine/replay.js';
import { simulateKaminoPreflightTx } from '../engine/simulate.js';
import { buildKaminoClosePositionTransaction, buildKaminoLoopTransaction } from '../engine/loop.js';
import { fetchWalletKaminoPositions } from '../engine/positions.js';
import { FeasibilityCard } from '../engine/types.js';
import { handleMessage } from '../mcp/server.js';
import { TOOLS } from '../mcp/tools.js';

const ROOT = process.cwd();
const OUT_DIR = join(ROOT, 'out');
const CARDS_DIR = join(OUT_DIR, 'cards');
const REPLAYS_DIR = join(OUT_DIR, 'replays');
const RECEIPTS_DIR = join(ROOT, 'receipts');
const WEB_DIR = join(ROOT, 'web');
const HOST = process.env.HOST ?? '0.0.0.0';
const PORT = Number(process.env.PORT ?? 3000);

// In-memory sliding-window per-IP rate limiter to protect CoinGecko quota on live endpoints
const RATE_WINDOW_MS = 10 * 60 * 1000;
const RATE_MAX_LIVE_CALLS = 8;
const RATE_MAX_SIM_CALLS = 24;
const liveCallBuckets = new Map<string, number[]>();
const simCallBuckets = new Map<string, number[]>();

function getClientIp(req: IncomingMessage): string {
  const fwd = req.headers['fly-client-ip'] ?? req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.trim()) return fwd.split(',')[0].trim();
  return req.socket.remoteAddress ?? 'unknown';
}

function checkRateLimit(
  req: IncomingMessage,
  res: ServerResponse,
  buckets: Map<string, number[]>,
  maxCalls: number,
  label: string,
): boolean {
  const ip = getClientIp(req);
  const now = Date.now();
  const prev = (buckets.get(ip) ?? []).filter((ts) => now - ts < RATE_WINDOW_MS);
  if (prev.length >= maxCalls) {
    const retryAfterSec = Math.max(1, Math.ceil((RATE_WINDOW_MS - (now - prev[0])) / 1000));
    res.writeHead(429, {
      'content-type': 'application/json; charset=utf-8',
      'retry-after': String(retryAfterSec),
      'cache-control': 'no-store',
    });
    res.end(
      JSON.stringify({
        error: `Rate limit reached (${maxCalls} ${label} per 10 minutes). Try again in ${retryAfterSec}s.`,
        retryAfterSec,
      }),
    );
    return false;
  }
  prev.push(now);
  buckets.set(ip, prev);
  return true;
}

function checkLiveRateLimit(req: IncomingMessage, res: ServerResponse): boolean {
  return checkRateLimit(req, res, liveCallBuckets, RATE_MAX_LIVE_CALLS, 'live probes');
}

function checkSimRateLimit(req: IncomingMessage, res: ServerResponse): boolean {
  return checkRateLimit(req, res, simCallBuckets, RATE_MAX_SIM_CALLS, 'on-chain simulations');
}

async function readJsonBody(req: IncomingMessage, maxBytes = 16_384): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) throw new Error('Request body too large');
    chunks.push(buf);
  }
  if (chunks.length === 0) return {};
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  const parsed = JSON.parse(raw);
  return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
}

function checkBasicAuth(req: IncomingMessage, res: ServerResponse): boolean {
  const user = process.env.UI_AUTH_USER;
  const pass = process.env.UI_AUTH_PASS;
  if (!user || !pass) return true;

  const header = req.headers.authorization;
  if (header && header.startsWith('Basic ')) {
    try {
      const decoded = Buffer.from(header.slice(6), 'base64').toString('utf8');
      const colonIdx = decoded.indexOf(':');
      if (colonIdx >= 0) {
        const u = decoded.slice(0, colonIdx);
        const p = decoded.slice(colonIdx + 1);
        const expectedUser = Buffer.from(user, 'utf8');
        const expectedPass = Buffer.from(pass, 'utf8');
        const gotUser = Buffer.from(u, 'utf8');
        const gotPass = Buffer.from(p, 'utf8');
        if (
          gotUser.length === expectedUser.length &&
          gotPass.length === expectedPass.length &&
          timingSafeEqual(gotUser, expectedUser) &&
          timingSafeEqual(gotPass, expectedPass)
        ) {
          return true;
        }
      }
    } catch {
      // fall through to 401
    }
  }

  res.writeHead(401, {
    'www-authenticate': 'Basic realm="rebonka private preview", charset="UTF-8"',
    'content-type': 'text/plain; charset=utf-8',
  });
  res.end('Authentication required');
  return false;
}

let cachedLogoMap: Map<string, string> | null = null;

function getTokenLogoMap(): Map<string, string> {
  if (cachedLogoMap) return cachedLogoMap;
  const map = new Map<string, string>();
  const logosJsonPath = join(OUT_DIR, 'logos.json');
  if (existsSync(logosJsonPath)) {
    try {
      const pre = JSON.parse(readFileSync(logosJsonPath, 'utf8')) as Record<string, string>;
      for (const [mint, url] of Object.entries(pre)) {
        if (mint && url) map.set(mint, url);
      }
    } catch {
      // ignore
    }
  }
  if (existsSync(CARDS_DIR)) {
    for (const f of readdirSync(CARDS_DIR)) {
      if (!f.endsWith('.json')) continue;
      try {
        const c = JSON.parse(readFileSync(join(CARDS_DIR, f), 'utf8')) as FeasibilityCard;
        if (c.asset?.mint && c.asset?.imageUrl) map.set(c.asset.mint, c.asset.imageUrl);
      } catch {
        // ignore
      }
    }
  }
  if (existsSync(RECEIPTS_DIR)) {
    const dirs = readdirSync(RECEIPTS_DIR)
      .map((d) => join(RECEIPTS_DIR, d))
      .filter((p) => {
        try {
          return statSync(p).isDirectory();
        } catch {
          return false;
        }
      })
      .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
    for (const dir of dirs) {
      for (const f of readdirSync(dir)) {
        if (!f.includes('coingecko')) continue;
        try {
          const j = JSON.parse(readFileSync(join(dir, f), 'utf8')) as {
            endpoint?: string;
            response?: { data?: { attributes?: { address?: string; image_url?: string | null } } };
          };
          if (!j.endpoint?.endsWith('/info')) continue;
          const attr = j.response?.data?.attributes;
          if (attr?.address && attr.image_url && !attr.image_url.includes('missing.png')) {
            if (!map.has(attr.address)) map.set(attr.address, attr.image_url);
          }
        } catch {
          // ignore
        }
      }
    }
  }
  cachedLogoMap = map;
  return map;
}

function sendJson(res: ServerResponse, status: number, payload: unknown) {
  // Never expose local server disk paths (receipts[].filePath) over HTTP.
  const body = JSON.stringify(payload, (key, value) => (key === 'filePath' ? undefined : value));
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(body);
}

const STATIC_PAGES: Record<string, string> = {
  '/': 'landing.html',
  '/index.html': 'landing.html',
  '/app': 'index.html',
  '/docs': 'docs.html',
};

function sendHtml(res: ServerResponse, html: string) {
  res.writeHead(200, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(html);
}

function fmtCompactUsd(v: number | null | undefined): string {
  if (v === null || v === undefined) return 'n/a';
  if (v >= 1_000_000) return `$${(v / 1_000_000).toFixed(2)}M`;
  if (v >= 1_000) return `$${(v / 1_000).toFixed(1)}K`;
  return `$${Math.round(v)}`;
}

function summarizeCardReason(c: FeasibilityCard): { primaryReason: string; shortTags: string[] } {
  const allFindings = [
    ...c.gates.exit.findings.map((f) => ({ gate: 'Exit', ...f })),
    ...c.gates.entry.findings.map((f) => ({ gate: 'Entry', ...f })),
    ...c.gates.access.findings.map((f) => ({ gate: 'Access', ...f })),
  ];

  const shortTags: string[] = [];
  const ex = c.gates.exit.metrics;
  const en = c.gates.entry.metrics;
  const ac = c.gates.access.metrics;

  if (c.routing === 'BLOCKED') {
    if (ex.summedPoolsReserveUsd === 0) {
      shortTags.push('No Solana DEX pools ($0)');
    } else if (ex.exitCoverageAllPoolsPct !== null && ex.exitCoverageAllPoolsPct < 1) {
      shortTags.push(
        `Tiny exit pool (${ex.exitCoverageAllPoolsPct}% cov: ${fmtCompactUsd(ex.summedPoolsReserveUsd)} vs ${fmtCompactUsd(ex.kaminoCollateralUsd)})`,
      );
    }
    if (c.gates.exit.findings.some((f) => f.code === 'NO_EXECUTABLE_EXIT_ROUTE')) {
      shortTags.push(`No ${fmtCompactUsd(c.requestedSizeUsd)} swap route`);
    } else if (c.gates.exit.findings.some((f) => f.code === 'EXIT_PRICE_IMPACT_CRITICAL')) {
      shortTags.push('Exit slippage >5%');
    }
    if (c.gates.entry.findings.some((f) => f.code === 'BORROW_LIQUIDITY_SHUT')) {
      shortTags.push(
        `Borrow empty (${fmtCompactUsd(en.primaryBorrowAvailableUsd)} free ${en.primaryBorrowSymbol ?? ''})`.trim(),
      );
    } else if (c.gates.entry.findings.some((f) => f.code === 'NO_ACTIVE_BORROW_RESERVE')) {
      shortTags.push('No active borrow reserve');
    } else if (c.gates.entry.findings.some((f) => f.code === 'BORROW_UTILIZATION_CRITICAL')) {
      shortTags.push(`Borrow util ${en.primaryBorrowUtilizationPct}%`);
    }
    if (c.gates.entry.findings.some((f) => f.code === 'POOL_NAV_DISLOCATION_SEVERE')) {
      shortTags.push(`Pool price ${en.poolVsNavPct}% vs NAV`);
    }
    if (c.gates.access.status === 'BLOCKED') {
      const exts: string[] = [];
      if (ac.hasDefaultFrozenState) exts.push('accounts frozen by default');
      if (ac.isPaused) exts.push('transfers paused');
      if (exts.length > 0) shortTags.push(`Token-2022 restricted (${exts.join(', ')})`);
    }
    const primaryReason =
      shortTags.slice(0, 2).join(' · ') ||
      allFindings.find((f) => f.severity === 'BLOCKED')?.message ||
      'Blocked by hard gate threshold';
    return { primaryReason, shortTags };
  }

  if (c.routing === 'WATCH') {
    if (c.gates.access.findings.some((f) => f.code === 'SOLANA_MINT_REDEEM_UNVERIFIED')) {
      shortTags.push('Solana mint/redeem unverified');
    }
    if (ex.exitCoverageAllPoolsPct !== null && ex.exitCoverageAllPoolsPct < 25) {
      shortTags.push(`Thin exit (${ex.exitCoverageAllPoolsPct}% cov)`);
    }
    if (en.primaryBorrowUtilizationPct !== null && en.primaryBorrowUtilizationPct >= 90) {
      shortTags.push(`High borrow util (${en.primaryBorrowUtilizationPct}%)`);
    }
    const primaryReason =
      shortTags.slice(0, 2).join(' · ') ||
      allFindings.find((f) => f.severity === 'UNKNOWN')?.message ||
      'Waiting on unverified Access/Exit route';
    return { primaryReason, shortTags };
  }

  // HUMAN_REVIEW
  if (ex.exitCoverageAllPoolsPct !== null && ex.exitCoverageAllPoolsPct >= 25) {
    shortTags.push(`Healthy exit (${ex.exitCoverageAllPoolsPct.toFixed(1)}% cov)`);
  } else if (ex.exitCoverageAllPoolsPct !== null) {
    shortTags.push(`Moderate exit (${ex.exitCoverageAllPoolsPct.toFixed(1)}% cov)`);
  }
  if (en.primaryBorrowAvailableUsd !== null) {
    shortTags.push(`${fmtCompactUsd(en.primaryBorrowAvailableUsd)} free ${en.primaryBorrowSymbol ?? ''}`.trim());
  }
  if (en.isStale) shortTags.push('Stale DEX volume');
  const primaryReason = shortTags.slice(0, 2).join(' · ') || 'Passes hard gates; ready for review';
  return { primaryReason, shortTags };
}

function findReceiptFile(receiptId: string): string | null {
  if (!existsSync(RECEIPTS_DIR)) return null;
  const safeId = receiptId.replace(/[^a-zA-Z0-9_.-]/g, '');
  if (!safeId) return null;

  const dirs = readdirSync(RECEIPTS_DIR)
    .map((d) => join(RECEIPTS_DIR, d))
    .filter((p) => {
      try {
        return statSync(p).isDirectory();
      } catch {
        return false;
      }
    })
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);

  for (const dir of dirs) {
    const candidate = join(dir, `${safeId}.json`);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

let cachedSolanaWeb3Path: string | null | undefined = undefined;
function findSolanaWeb3IifePath(): string | null {
  if (cachedSolanaWeb3Path !== undefined) return cachedSolanaWeb3Path;
  const direct = join(ROOT, 'node_modules', '@solana', 'web3.js', 'lib', 'index.iife.min.js');
  if (existsSync(direct)) {
    cachedSolanaWeb3Path = direct;
    return direct;
  }
  const pnpmDir = join(ROOT, 'node_modules', '.pnpm');
  if (existsSync(pnpmDir)) {
    for (const entry of readdirSync(pnpmDir)) {
      if (!entry.startsWith('@solana+web3.js@')) continue;
      const cand = join(pnpmDir, entry, 'node_modules', '@solana', 'web3.js', 'lib', 'index.iife.min.js');
      if (existsSync(cand)) {
        cachedSolanaWeb3Path = cand;
        return cand;
      }
    }
  }
  cachedSolanaWeb3Path = null;
  return null;
}

function safeCardPath(cardId: string): string | null {
  const safeName = cardId.replace(/[^a-zA-Z0-9_-]/g, '_');
  const target = resolve(CARDS_DIR, `${safeName}.json`);
  if (!target.startsWith(resolve(CARDS_DIR))) return null;
  return existsSync(target) ? target : null;
}

async function handleRequest(req: IncomingMessage, res: ServerResponse) {
  const url = new URL(req.url ?? '/', `http://localhost:${PORT}`);
  const pathname = url.pathname;

  if (req.method === 'GET' && pathname === '/healthz') {
    sendJson(res, 200, { ok: true, service: 'rebonka' });
    return;
  }

  if (!checkBasicAuth(req, res)) return;

  if (req.method === 'GET' && pathname === '/landing') {
    res.writeHead(302, { location: '/' });
    res.end();
    return;
  }

  if (req.method === 'GET' && pathname === '/vendor/solana-web3.min.js') {
    const bundlePath = findSolanaWeb3IifePath();
    if (!bundlePath) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('solana-web3 browser bundle not found');
      return;
    }
    res.writeHead(200, {
      'content-type': 'application/javascript; charset=utf-8',
      'cache-control': 'public, max-age=86400',
    });
    res.end(readFileSync(bundlePath));
    return;
  }

  // Static pages: landing at /, scanner at /app, documentation at /docs.
  const staticPage = STATIC_PAGES[pathname];
  if (req.method === 'GET' && staticPage) {
    const pagePath = join(WEB_DIR, staticPage);
    if (!existsSync(pagePath)) {
      res.writeHead(404);
      res.end(`web/${staticPage} not found`);
      return;
    }
    sendHtml(res, readFileSync(pagePath, 'utf8'));
    return;
  }

  if (pathname === '/mcp') {
    const corsHeaders = {
      'access-control-allow-origin': '*',
      'access-control-allow-methods': 'GET, POST, OPTIONS',
      'access-control-allow-headers': 'content-type, accept, mcp-session-id',
      'cache-control': 'no-store',
    };
    if (req.method === 'OPTIONS') {
      res.writeHead(204, corsHeaders);
      res.end();
      return;
    }
    if (req.method === 'GET') {
      res.writeHead(200, { ...corsHeaders, 'content-type': 'application/json; charset=utf-8' });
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
      try {
        const body = await readJsonBody(req, 32_768);
        const method = typeof body.method === 'string' ? body.method : '';
        const params =
          body.params && typeof body.params === 'object' ? (body.params as Record<string, unknown>) : undefined;
        // Apply simulation rate limit only when calling preflight (which hits Solana mainnet RPC)
        if (method === 'tools/call' && params?.name === 'preflight') {
          if (!checkSimRateLimit(req, res)) return;
        }
        const ctx = {
          outDir: OUT_DIR,
          receiptsDir: RECEIPTS_DIR,
          rpcUrl: process.env.SOLANA_RPC_URL ?? 'https://api.mainnet-beta.solana.com',
        };
        const reply = await handleMessage(ctx, {
          jsonrpc: typeof body.jsonrpc === 'string' ? body.jsonrpc : '2.0',
          id:
            typeof body.id === 'string' || typeof body.id === 'number' || body.id === null
              ? body.id
              : undefined,
          method,
          params,
        });
        if (!reply) {
          res.writeHead(202, corsHeaders);
          res.end();
          return;
        }
        res.writeHead(200, { ...corsHeaders, 'content-type': 'application/json; charset=utf-8' });
        res.end(
          JSON.stringify({ jsonrpc: '2.0', ...reply }, (k, v) => (k === 'filePath' ? undefined : v)),
        );
      } catch (err) {
        res.writeHead(400, { ...corsHeaders, 'content-type': 'application/json; charset=utf-8' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: null,
            error: { code: -32700, message: err instanceof Error ? err.message : 'Invalid JSON-RPC request' },
          }),
        );
      }
      return;
    }
  }

  if (req.method === 'GET' && pathname === '/api/leaderboard') {
    const lbPath = join(OUT_DIR, 'leaderboard.json');
    if (!existsSync(lbPath)) {
      sendJson(res, 404, { error: 'Run `pnpm scan` first to generate out/leaderboard.json' });
      return;
    }
    const lb = JSON.parse(readFileSync(lbPath, 'utf8'));
    const logoMap = getTokenLogoMap();
    // Build symbol -> logo fallback map for derivative tokens (PT-ONyc -> ONyc, srONyc -> ONyc, PT-reUSD -> reUSD, PT-rkuSOL -> rkuSOL, aSOL -> SOL)
    const symbolLogoMap = new Map<string, string>();
    if (Array.isArray(lb.leaderboard)) {
      for (const row of lb.leaderboard) {
        const direct = logoMap.get(row.mint);
        if (direct && row.symbol) symbolLogoMap.set(String(row.symbol).toUpperCase(), direct);
      }
      for (const row of lb.leaderboard) {
        let img = logoMap.get(row.mint) ?? null;
        if (!img && row.symbol) {
          const sym = String(row.symbol);
          const ptMatch = sym.match(/^PT-([^-]+)/i);
          if (ptMatch) {
            img = symbolLogoMap.get(ptMatch[1].toUpperCase()) ?? null;
          } else if (/^sr/i.test(sym)) {
            img = symbolLogoMap.get(sym.slice(2).toUpperCase()) ?? null;
          } else if (/^aSOL$/i.test(sym)) {
            img = symbolLogoMap.get('SOL') ?? null;
          }
        }
        row.imageUrl = img;
        const cp = safeCardPath(row.cardId);
        if (cp) {
          try {
            const c = JSON.parse(readFileSync(cp, 'utf8')) as FeasibilityCard;
            row.hasDeepData = (c.gates.exit.metrics.jupiterExitQuotes?.length ?? 0) > 0;
            row.tokenStandard = c.gates.access.metrics.tokenStandard;
            row.rpcExtensions = c.gates.access.metrics.rpcExtensions ?? [];
            row.overallStatus = c.overallStatus;
            row.routing = c.routing;
            row.access = c.gates.access.status;
            row.entry = c.gates.entry.status;
            row.exit = c.gates.exit.status;
            row.kaminoCollateralUsd = c.headline.kaminoCollateralUsd;
            row.summedPoolsReserveUsd = c.headline.summedPoolsReserveUsd;
            row.exitCoveragePct = c.headline.exitCoveragePct;
            row.assetYieldApyPct = c.asset.assetYieldApyPct;
            row.maxLtv = c.asset.maxLtv;
            row.maxLeverage = c.asset.maxLeverage;
            row.liquidationThreshold = c.gates.exit.metrics.liquidationThreshold;
            row.netLoopApyAtMaxLtvPct = c.gates.entry.metrics.netLoopApyAtMaxLtvPct;
            row.bestBorrowApyPct =
              c.gates.entry.metrics.bestBorrowApyPct ?? c.gates.entry.metrics.primaryBorrowApyPct;
            const summary = summarizeCardReason(c);
            row.primaryReason = summary.primaryReason;
            row.reasonTags = summary.shortTags;
            row.blockersCount = [
              ...c.gates.access.findings,
              ...c.gates.entry.findings,
              ...c.gates.exit.findings,
            ].filter((f) => f.severity === 'BLOCKED').length;
          } catch {
            // ignore
          }
        }
      }
    }
    sendJson(res, 200, lb);
    return;
  }

  if (req.method === 'GET' && pathname === '/api/replay') {
    const cardIdParam = url.searchParams.get('cardId');
    const forceRefresh = url.searchParams.get('refresh') === '1';

    if (!cardIdParam || cardIdParam === 'ONyc_47tfyE') {
      const replayPath = join(OUT_DIR, 'replay-onyc-90d.json');
      if (!existsSync(replayPath)) {
        sendJson(res, 404, { error: 'Run `pnpm replay` first to generate out/replay-onyc-90d.json' });
        return;
      }
      sendJson(res, 200, JSON.parse(readFileSync(replayPath, 'utf8')));
      return;
    }

    const safeName = cardIdParam.replace(/[^a-zA-Z0-9_-]/g, '_');
    const cachePath = join(REPLAYS_DIR, `${safeName}-90d.json`);
    if (!forceRefresh && existsSync(cachePath)) {
      sendJson(res, 200, JSON.parse(readFileSync(cachePath, 'utf8')));
      return;
    }

    const cardPath = safeCardPath(cardIdParam);
    if (!cardPath) {
      sendJson(res, 404, { error: `Card not found: ${cardIdParam}` });
      return;
    }
    const card = JSON.parse(readFileSync(cardPath, 'utf8')) as FeasibilityCard;
    const target = replayTargetFromCard(card);
    if (!target) {
      sendJson(res, 400, {
        error: `${card.asset.symbol} (${card.asset.kaminoMarketName}) has no active borrow reserve to replay.`,
      });
      return;
    }

    const apiKey = process.env.COINGECKO_API_KEY;
    if (!apiKey) {
      sendJson(res, 400, { error: 'COINGECKO_API_KEY is not set in server environment.' });
      return;
    }
    if (!checkLiveRateLimit(req, res)) return;

    try {
      const runId = `replay_${target.symbol}_${new Date().toISOString().replace(/[:.]/g, '-')}`;
      const recorder = new ReceiptRecorder({ persistDir: join(RECEIPTS_DIR, runId) });
      const cg = new CoinGeckoClient(
        apiKey,
        process.env.COINGECKO_BASE_URL ?? 'https://pro-api.coingecko.com/api/v3',
        recorder,
      );
      const kamino = new KaminoClient(
        process.env.KAMINO_API_BASE_URL ?? 'https://api.kamino.finance',
        recorder,
      );
      const report = await runAssetReplay({
        target,
        cg,
        kamino,
        recorder,
        thresholds: loadThresholds(),
        days: 90,
        persistFilePath: cachePath,
      });
      sendJson(res, 200, report);
    } catch (err) {
      sendJson(res, 500, {
        error: err instanceof Error ? err.message : 'Replay failed',
      });
    }
    return;
  }

  if (req.method === 'GET' && pathname === '/api/chains') {
    const safetyParam = Number(url.searchParams.get('safety') ?? 0.75);
    const ltvSafetyFactor = Number.isFinite(safetyParam) ? safetyParam : 0.75;
    const cards = loadAllCardsFromDir(CARDS_DIR);
    if (cards.length === 0) {
      sendJson(res, 404, { error: 'Run `pnpm scan` first to populate out/cards/' });
      return;
    }
    const report = buildMatryoshkaChains(cards, { ltvSafetyFactor, maxPerBucket: 30 });
    const logoMap = getTokenLogoMap();
    const cardMintMap = new Map(cards.map((c) => [c.cardId, c.asset.mint]));
    const attachLogos = (arr: typeof report.safeChains) => {
      for (const ch of arr) {
        const m1 = cardMintMap.get(ch.leg1.cardId);
        const m2 = cardMintMap.get(ch.leg2.cardId);
        (ch.leg1 as unknown as Record<string, unknown>).imageUrl = m1 ? logoMap.get(m1) ?? null : null;
        (ch.leg2 as unknown as Record<string, unknown>).imageUrl = m2 ? logoMap.get(m2) ?? null : null;
      }
    };
    attachLogos(report.safeChains);
    attachLogos(report.lowFxSafeChains);
    attachLogos(report.watchChains);
    attachLogos(report.trapChains);
    sendJson(res, 200, report);
    return;
  }

  if (req.method === 'GET' && pathname.startsWith('/api/cards/')) {
    const cardId = decodeURIComponent(pathname.slice('/api/cards/'.length));
    const cardPath = safeCardPath(cardId);
    if (!cardPath) {
      sendJson(res, 404, { error: `Card not found: ${cardId}` });
      return;
    }
    const card = JSON.parse(readFileSync(cardPath, 'utf8')) as FeasibilityCard;
    if (!card.asset.imageUrl) {
      const logoMap = getTokenLogoMap();
      let img = logoMap.get(card.asset.mint) ?? null;
      if (!img) {
        const lbPath = join(OUT_DIR, 'leaderboard.json');
        if (existsSync(lbPath)) {
          const lb = JSON.parse(readFileSync(lbPath, 'utf8'));
          const symMap = new Map<string, string>();
          for (const r of lb.leaderboard ?? []) {
            const direct = logoMap.get(r.mint);
            if (direct && r.symbol) symMap.set(String(r.symbol).toUpperCase(), direct);
          }
          const sym = card.asset.symbol;
          const pt = sym.match(/^PT-([^-]+)/i);
          if (pt) img = symMap.get(pt[1].toUpperCase()) ?? null;
          else if (/^sr/i.test(sym)) img = symMap.get(sym.slice(2).toUpperCase()) ?? null;
          else if (/^aSOL$/i.test(sym)) img = symMap.get('SOL') ?? null;
        }
      }
      card.asset.imageUrl = img;
    }
    sendJson(res, 200, card);
    return;
  }

  if (req.method === 'POST' && pathname.startsWith('/api/cards/') && pathname.endsWith('/deep')) {
    const cardId = decodeURIComponent(
      pathname.slice('/api/cards/'.length, -'/deep'.length),
    );
    const cardPath = safeCardPath(cardId);
    if (!cardPath) {
      sendJson(res, 404, { error: `Card not found: ${cardId}` });
      return;
    }
    const apiKey = process.env.COINGECKO_API_KEY;
    if (!apiKey) {
      sendJson(res, 400, {
        error: 'COINGECKO_API_KEY is not set in server environment. Add it to .env to run live deep probes.',
      });
      return;
    }
    if (!checkLiveRateLimit(req, res)) return;

    try {
      const existing = JSON.parse(readFileSync(cardPath, 'utf8')) as FeasibilityCard;
      const runId = `deep_${existing.asset.symbol}_${new Date().toISOString().replace(/[:.]/g, '-')}`;
      const recorder = new ReceiptRecorder({ persistDir: join(RECEIPTS_DIR, runId) });
      const cg = new CoinGeckoClient(
        apiKey,
        process.env.COINGECKO_BASE_URL ?? 'https://pro-api.coingecko.com/api/v3',
        recorder,
      );
      const kamino = new KaminoClient(
        process.env.KAMINO_API_BASE_URL ?? 'https://api.kamino.finance',
        recorder,
      );
      const jupiter = new JupiterClient(
        process.env.JUPITER_API_BASE_URL ?? 'https://lite-api.jup.ag',
        recorder,
        process.env.JUPITER_API_KEY,
      );
      const rpc = new SolanaRpcClient(
        process.env.SOLANA_RPC_URL ?? 'https://api.mainnet-beta.solana.com',
        recorder,
      );

      const report = await runKaminoScan({
        cg,
        kamino,
        jupiter,
        rpc,
        recorder,
        thresholds: loadThresholds(),
        options: {
          minCollateralUsd: 0,
          requestedSizeUsd: Number(url.searchParams.get('size') ?? 100_000),
          mintFilter: existing.asset.mint,
          marketFilter: existing.asset.kaminoMarket,
          deep: true,
          includeJupiter: true,
          includeOhlcv: true,
          persistOutDir: OUT_DIR,
        },
      });

      const updated = report.cards[0];
      if (!updated) {
        sendJson(res, 404, { error: 'Reserve not found during live refresh' });
        return;
      }
      sendJson(res, 200, updated);
    } catch (err) {
      sendJson(res, 500, {
        error: err instanceof Error ? err.message : 'Deep refresh failed',
      });
    }
    return;
  }

  if (req.method === 'POST' && pathname.startsWith('/api/cards/') && pathname.endsWith('/simulate')) {
    const cardId = decodeURIComponent(
      pathname.slice('/api/cards/'.length, -'/simulate'.length),
    );
    const cardPath = safeCardPath(cardId);
    if (!cardPath) {
      sendJson(res, 404, { error: `Card not found: ${cardId}` });
      return;
    }
    if (!checkSimRateLimit(req, res)) return;

    try {
      const body = await readJsonBody(req);
      const card = JSON.parse(readFileSync(cardPath, 'utf8')) as FeasibilityCard;
      const depositRaw = body.depositUsd ?? url.searchParams.get('size') ?? 50_000;
      const depositUsd = Number(depositRaw);
      if (!Number.isFinite(depositUsd) || depositUsd <= 0 || depositUsd > 1_000_000_000) {
        sendJson(res, 400, { error: 'depositUsd must be a positive number' });
        return;
      }
      const levRaw = body.leverage ?? url.searchParams.get('leverage');
      const leverage = levRaw !== undefined && levRaw !== null && levRaw !== '' ? Number(levRaw) : undefined;
      const borrowReserve =
        typeof body.borrowReserve === 'string' && body.borrowReserve.trim()
          ? body.borrowReserve.trim()
          : url.searchParams.get('borrow') ?? undefined;
      const force = body.force === true || url.searchParams.get('force') === '1';

      const runId = `sim_${card.asset.symbol}_${new Date().toISOString().replace(/[:.]/g, '-')}`;
      const recorder = new ReceiptRecorder({ persistDir: join(RECEIPTS_DIR, runId) });
      const rpc = new SolanaRpcClient(
        process.env.SOLANA_RPC_URL ?? 'https://api.mainnet-beta.solana.com',
        recorder,
      );

      const report = await simulateKaminoPreflightTx({
        card,
        depositUsd,
        leverage,
        borrowReserve,
        force,
        rpc,
      });
      sendJson(res, 200, report);
    } catch (err) {
      sendJson(res, 500, {
        error: err instanceof Error ? err.message : 'On-chain simulation failed',
      });
    }
    return;
  }

  if (req.method === 'POST' && pathname.startsWith('/api/cards/') && pathname.endsWith('/loop-tx')) {
    const cardId = decodeURIComponent(
      pathname.slice('/api/cards/'.length, -'/loop-tx'.length),
    );
    const cardPath = safeCardPath(cardId);
    if (!cardPath) {
      sendJson(res, 404, { error: `Card not found: ${cardId}` });
      return;
    }
    if (!checkSimRateLimit(req, res)) return;

    try {
      const body = await readJsonBody(req);
      const card = JSON.parse(readFileSync(cardPath, 'utf8')) as FeasibilityCard;
      const walletAddress = typeof body.walletAddress === 'string' ? body.walletAddress.trim() : '';
      if (!walletAddress || walletAddress.length < 32 || walletAddress.length > 48) {
        sendJson(res, 400, { error: 'Valid Solana walletAddress is required to build loop transaction' });
        return;
      }
      const depositUsd = Number(body.depositUsd ?? 0);
      if (!Number.isFinite(depositUsd) || depositUsd <= 0 || depositUsd > 100_000_000) {
        sendJson(res, 400, { error: 'depositUsd must be a positive number' });
        return;
      }
      const leverage = Number(body.leverage ?? 1.0);
      if (!Number.isFinite(leverage) || leverage < 1.0) {
        sendJson(res, 400, { error: 'leverage must be at least 1.0x' });
        return;
      }
      const borrowReserve =
        typeof body.borrowReserve === 'string' && body.borrowReserve.trim()
          ? body.borrowReserve.trim()
          : undefined;
      const depositAsset =
        body.depositAsset === 'collateral'
          ? 'collateral'
          : body.depositAsset === 'sol'
            ? 'sol'
            : 'borrow';
      const depositSolRaw = Number(body.depositSolAmount);
      const depositSolAmount =
        Number.isFinite(depositSolRaw) && depositSolRaw > 0 ? depositSolRaw : undefined;
      const slippageBps = Math.min(500, Math.max(10, Number(body.slippageBps ?? 50) || 50));
      const acknowledgeCapWarning = body.acknowledgeCapWarning === true;

      const runId = `loop_${card.asset.symbol}_${new Date().toISOString().replace(/[:.]/g, '-')}`;
      const recorder = new ReceiptRecorder({ persistDir: join(RECEIPTS_DIR, runId) });
      const feeBpsRaw = Number(process.env.REBONKA_FEE_BPS ?? 0);

      const report = await buildKaminoLoopTransaction({
        card,
        walletAddress,
        depositUsd,
        leverage,
        borrowReserve,
        depositAsset,
        depositSolAmount,
        slippageBps,
        acknowledgeCapWarning,
        rpcUrl: process.env.SOLANA_RPC_URL ?? 'https://api.mainnet-beta.solana.com',
        jupiterBaseUrl: process.env.JUPITER_API_BASE_URL ?? 'https://lite-api.jup.ag',
        jupiterApiKey: process.env.JUPITER_API_KEY,
        kaminoApiBaseUrl: process.env.KAMINO_API_BASE_URL ?? 'https://api.kamino.finance',
        feeWallet: process.env.REBONKA_FEE_WALLET || undefined,
        feeBps: Number.isFinite(feeBpsRaw) ? feeBpsRaw : 0,
        kaminoReferrer: process.env.REBONKA_KAMINO_REFERRER || undefined,
        recorder,
      });

      sendJson(res, 200, report);
    } catch (err) {
      sendJson(res, 500, {
        error: err instanceof Error ? err.message : 'Failed to build Kamino loop transaction',
      });
    }
    return;
  }

  if (req.method === 'POST' && pathname === '/api/positions/close-tx') {
    if (!checkSimRateLimit(req, res)) return;
    try {
      const body = await readJsonBody(req);
      const walletAddress = typeof body.walletAddress === 'string' ? body.walletAddress.trim() : '';
      const kaminoMarket = typeof body.kaminoMarket === 'string' ? body.kaminoMarket.trim() : '';
      const obligationAddress = typeof body.obligationAddress === 'string' ? body.obligationAddress.trim() : '';
      if (!walletAddress || !kaminoMarket || !obligationAddress) {
        sendJson(res, 400, { error: 'walletAddress, kaminoMarket, and obligationAddress are required' });
        return;
      }
      const receiveAsset = body.receiveAsset === 'collateral' ? 'collateral' : 'borrow';
      const slippageBps = Math.min(500, Math.max(10, Number(body.slippageBps ?? 75) || 75));
      const runId = `close_${obligationAddress.slice(0, 8)}_${new Date().toISOString().replace(/[:.]/g, '-')}`;
      const recorder = new ReceiptRecorder({ persistDir: join(RECEIPTS_DIR, runId) });
      const feeBpsRaw = Number(process.env.REBONKA_FEE_BPS ?? 0);

      const report = await buildKaminoClosePositionTransaction({
        walletAddress,
        kaminoMarket,
        obligationAddress,
        receiveAsset,
        slippageBps,
        rpcUrl: process.env.SOLANA_RPC_URL ?? 'https://api.mainnet-beta.solana.com',
        jupiterBaseUrl: process.env.JUPITER_API_BASE_URL ?? 'https://lite-api.jup.ag',
        jupiterApiKey: process.env.JUPITER_API_KEY,
        kaminoApiBaseUrl: process.env.KAMINO_API_BASE_URL ?? 'https://api.kamino.finance',
        feeWallet: process.env.REBONKA_FEE_WALLET || undefined,
        feeBps: Number.isFinite(feeBpsRaw) ? feeBpsRaw : 0,
        recorder,
      });
      sendJson(res, 200, report);
    } catch (err) {
      sendJson(res, 500, {
        error: err instanceof Error ? err.message : 'Failed to build close position transaction',
      });
    }
    return;
  }

  if (req.method === 'GET' && pathname === '/api/positions') {
    const wallet = (url.searchParams.get('wallet') ?? '').trim();
    if (!wallet || wallet.length < 32 || wallet.length > 48) {
      sendJson(res, 400, { error: 'Valid Solana wallet address is required (?wallet=...)' });
      return;
    }
    try {
      const cards = loadAllCardsFromDir(CARDS_DIR);
      const report = await fetchWalletKaminoPositions({
        walletAddress: wallet,
        cards,
        mintLogoMap: getTokenLogoMap(),
        kaminoApiBaseUrl: process.env.KAMINO_API_BASE_URL ?? 'https://api.kamino.finance',
      });
      sendJson(res, 200, report);
    } catch (err) {
      sendJson(res, 500, {
        error: err instanceof Error ? err.message : 'Failed to load Kamino positions',
      });
    }
    return;
  }

  if (req.method === 'GET' && pathname === '/api/wallet-balance') {
    const addr = (url.searchParams.get('address') ?? '').trim();
    if (!addr || addr.length < 32 || addr.length > 48) {
      sendJson(res, 400, { error: 'Invalid Solana wallet address' });
      return;
    }
    try {
      const rpcUrl = process.env.SOLANA_RPC_URL ?? 'https://api.mainnet-beta.solana.com';
      const rpcRes = await fetch(rpcUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'getBalance',
          params: [addr, { commitment: 'confirmed' }],
        }),
      });
      const json = (await rpcRes.json()) as {
        result?: { value?: number };
        error?: { message?: string };
      };
      if (!rpcRes.ok || json.error) {
        sendJson(res, 502, { error: json.error?.message ?? 'RPC getBalance failed' });
        return;
      }
      const lamports = Number(json.result?.value ?? 0);
      sendJson(res, 200, {
        address: addr,
        lamports,
        sol: Number((lamports / 1e9).toFixed(5)),
      });
    } catch (err) {
      sendJson(res, 500, { error: err instanceof Error ? err.message : 'Balance fetch failed' });
    }
    return;
  }

  if (req.method === 'POST' && pathname === '/api/rpc/send-tx') {
    if (!checkSimRateLimit(req, res)) return;
    try {
      const body = await readJsonBody(req, 16_384);
      const signedTxBase64 = typeof body.signedTxBase64 === 'string' ? body.signedTxBase64.trim() : '';
      if (!signedTxBase64 || signedTxBase64.length > 4096) {
        sendJson(res, 400, { error: 'Valid signedTxBase64 is required' });
        return;
      }
      const rpcUrl = process.env.SOLANA_RPC_URL ?? 'https://api.mainnet-beta.solana.com';
      const rpcRes = await fetch(rpcUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'sendTransaction',
          params: [
            signedTxBase64,
            {
              encoding: 'base64',
              skipPreflight: false,
              preflightCommitment: 'processed',
              maxRetries: 3,
            },
          ],
        }),
      });
      const json = (await rpcRes.json()) as {
        result?: string;
        error?: { code?: number; message?: string; data?: { logs?: string[] } };
      };
      if (!rpcRes.ok || json.error || !json.result) {
        const msg = json.error?.message ?? 'RPC sendTransaction failed';
        sendJson(res, 400, { error: msg, logs: json.error?.data?.logs ?? [] });
        return;
      }
      sendJson(res, 200, { signature: json.result });
    } catch (err) {
      sendJson(res, 500, { error: err instanceof Error ? err.message : 'Broadcast failed' });
    }
    return;
  }

  if (req.method === 'GET' && pathname === '/api/tx-status') {
    const sig = (url.searchParams.get('sig') ?? '').trim();
    if (!sig || sig.length < 40 || sig.length > 120) {
      sendJson(res, 400, { error: 'Invalid transaction signature' });
      return;
    }
    try {
      const rpcUrl = process.env.SOLANA_RPC_URL ?? 'https://api.mainnet-beta.solana.com';
      const rpcRes = await fetch(rpcUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'getSignatureStatuses',
          params: [[sig], { searchTransactionHistory: false }],
        }),
      });
      const json = (await rpcRes.json()) as {
        result?: {
          value?: Array<{ confirmationStatus?: string | null; err?: unknown } | null>;
        };
      };
      const st = json.result?.value?.[0] ?? null;
      sendJson(res, 200, {
        signature: sig,
        found: Boolean(st),
        confirmationStatus: st?.confirmationStatus ?? null,
        confirmed: st?.confirmationStatus === 'confirmed' || st?.confirmationStatus === 'finalized',
        err: st?.err ?? null,
      });
    } catch (err) {
      sendJson(res, 500, { error: err instanceof Error ? err.message : 'Status check failed' });
    }
    return;
  }

  if (req.method === 'GET' && pathname === '/api/alerts') {
    const limit = Math.max(1, Math.min(200, Number(url.searchParams.get('limit') ?? 30) || 30));
    const onlyWorse = url.searchParams.get('onlyWorse') === 'true' || url.searchParams.get('onlyWorse') === '1';
    const alertsPath = join(OUT_DIR, 'alerts.jsonl');
    const items: Array<Record<string, unknown>> = [];
    if (existsSync(alertsPath)) {
      const lines = readFileSync(alertsPath, 'utf8').split('\n');
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const parsed = JSON.parse(trimmed) as Record<string, unknown>;
          if (!onlyWorse || parsed.worse === true) items.push(parsed);
        } catch {
          // ignore malformed line
        }
      }
    }
    items.reverse();
    sendJson(res, 200, {
      attribution: 'Powered by CoinGecko API',
      watcher: {
        enabled: WATCH_INTERVAL_MIN > 0 && Boolean(process.env.COINGECKO_API_KEY),
        intervalMinutes: WATCH_INTERVAL_MIN,
        running: watchInFlight,
        lastTriggeredAt: watchLastTriggeredAt,
        lastFinishedAt: watchLastFinishedAt,
        lastExitCode: watchLastExitCode,
      },
      total: items.length,
      changes: items.slice(0, limit),
    });
    return;
  }

  if (req.method === 'GET' && pathname.startsWith('/api/receipts/')) {
    const receiptId = decodeURIComponent(pathname.slice('/api/receipts/'.length));
    const file = findReceiptFile(receiptId);
    if (file) {
      sendJson(res, 200, JSON.parse(readFileSync(file, 'utf8')));
      return;
    }
    // Fallback when deployed without local receipts/ archive: return verified metadata from card
    if (existsSync(CARDS_DIR)) {
      for (const f of readdirSync(CARDS_DIR)) {
        if (!f.endsWith('.json')) continue;
        try {
          const c = JSON.parse(readFileSync(join(CARDS_DIR, f), 'utf8')) as FeasibilityCard;
          const match = c.receipts?.find((r) => r.id === receiptId);
          if (match) {
            sendJson(res, 200, {
              ...match,
              note: 'Sanitized provenance receipt metadata (full raw archive stored in local scan run).',
            });
            return;
          }
        } catch {
          // ignore
        }
      }
    }
    sendJson(res, 404, { error: `Receipt not found: ${receiptId}` });
    return;
  }

  sendJson(res, 404, { error: 'Not found' });
}

const WATCH_INTERVAL_MIN = Math.max(0, Number(process.env.WATCH_INTERVAL_MIN ?? 0) || 0);
let watchInFlight = false;
let watchLastTriggeredAt: string | null = null;
let watchLastFinishedAt: string | null = null;
let watchLastExitCode: number | null = null;

function getLastScanAgeMs(): number {
  const lbPath = join(OUT_DIR, 'leaderboard.json');
  if (!existsSync(lbPath)) return Number.POSITIVE_INFINITY;
  try {
    const lb = JSON.parse(readFileSync(lbPath, 'utf8')) as { generatedAt?: string };
    if (!lb.generatedAt) return Number.POSITIVE_INFINITY;
    const ms = Date.now() - new Date(lb.generatedAt).getTime();
    return Number.isFinite(ms) ? Math.max(0, ms) : Number.POSITIVE_INFINITY;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

function triggerBackgroundWatchScan(reason: string): void {
  if (watchInFlight || !process.env.COINGECKO_API_KEY) return;
  const selfPath = fileURLToPath(import.meta.url);
  const ext = extname(selfPath); // .ts under tsx, .js when compiled
  const watchScript = resolve(dirname(selfPath), '..', 'cli', `watch${ext}`);
  if (!existsSync(watchScript)) {
    console.error(`[watcher] script not found: ${watchScript}`);
    return;
  }
  watchInFlight = true;
  watchLastTriggeredAt = new Date().toISOString();
  console.log(`[watcher] starting background rescan (${reason})`);
  const child = spawn(process.execPath, [...process.execArgv, watchScript, '--once'], {
    stdio: ['ignore', 'inherit', 'inherit'],
    env: process.env,
  });
  child.on('error', (err) => {
    watchInFlight = false;
    watchLastFinishedAt = new Date().toISOString();
    watchLastExitCode = -1;
    console.error(`[watcher] spawn error: ${err.message}`);
  });
  child.on('exit', (code) => {
    watchInFlight = false;
    watchLastFinishedAt = new Date().toISOString();
    watchLastExitCode = code ?? 1;
    console.log(`[watcher] finished background rescan (exit=${watchLastExitCode})`);
  });
}

function startBackgroundWatcher(): void {
  if (WATCH_INTERVAL_MIN <= 0) return;
  if (!process.env.COINGECKO_API_KEY) {
    console.log('[watcher] disabled (COINGECKO_API_KEY not set)');
    return;
  }
  const intervalMs = Math.max(10, WATCH_INTERVAL_MIN) * 60_000;
  const ageMs = getLastScanAgeMs();
  console.log(`[watcher] enabled (interval=${Math.max(10, WATCH_INTERVAL_MIN)}m, current scan age=${Math.round(ageMs / 60_000)}m)`);
  if (ageMs >= intervalMs) {
    setTimeout(() => triggerBackgroundWatchScan('startup-stale'), 5_000).unref();
  }
  setInterval(() => triggerBackgroundWatchScan('scheduled'), intervalMs).unref();
}

const server = createServer((req, res) => {
  handleRequest(req, res).catch((err) => {
    sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
  });
});

server.listen(PORT, HOST, () => {
  const authNote =
    process.env.UI_AUTH_USER && process.env.UI_AUTH_PASS ? ' [Basic Auth ENABLED]' : ' [no auth]';
  console.log(`rebonka UI running at http://${HOST}:${PORT}${authNote}`);
  startBackgroundWatcher();
});
