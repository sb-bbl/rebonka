import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { handleMcpHttpRequest } from './http.js';
import { handleMessage } from './server.js';
import { getCard, listMarkets, preflight, recentChanges, ToolContext, ToolInputError, TOOLS } from './tools.js';

function gate(status: string, findings: Array<Record<string, string>> = []) {
  return { status, metrics: {}, findings, receiptIds: ['001_coingecko_root'] };
}

function card(cardId: string, symbol: string, routing: string) {
  return {
    schemaVersion: 'rebonka-card-v1',
    cardId,
    cardHash: 'ab'.repeat(32),
    generatedAt: '2026-12-11T00:00:00.000Z',
    attribution: 'Powered by CoinGecko API',
    asset: {
      symbol,
      mint: 'So11111111111111111111111111111111111111112',
      kaminoMarketName: 'Test Market',
      assetYieldApyPct: 10,
      maxLtv: 0.75,
      maxLeverage: 4,
    },
    requestedSizeUsd: 100000,
    routing,
    headline: { exitCoveragePct: 1.3, kaminoCollateralUsd: 150_000_000, summedPoolsReserveUsd: 2_000_000, summary: 'summary' },
    gates: {
      access: gate('PASS'),
      entry: gate('BLOCKED', [
        { code: 'BORROW_LIQUIDITY_SHUT', severity: 'BLOCKED', message: 'No free borrow.', whatWouldResolve: 'Free borrow above $100,000.' },
      ]),
      exit: gate('WARN'),
    },
    receipts: [],
  };
}

function makeContext(): ToolContext {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rebonka-mcp-'));
  fs.mkdirSync(path.join(outDir, 'cards'));
  const cards = [
    card('ONyc_47tfyE', 'ONyc', 'BLOCKED'),
    card('PST_CyyFAp', 'PST', 'HUMAN_REVIEW'),
    card('PST_52FSGe', 'PST', 'BLOCKED'),
  ];
  for (const c of cards) fs.writeFileSync(path.join(outDir, 'cards', `${c.cardId}.json`), JSON.stringify(c));
  fs.writeFileSync(
    path.join(outDir, 'leaderboard.json'),
    JSON.stringify({
      generatedAt: '2026-12-11T00:00:00.000Z',
      counts: { BLOCKED: 2, HUMAN_REVIEW: 1 },
      leaderboard: cards.map((c) => ({
        cardId: c.cardId,
        symbol: c.asset.symbol,
        kaminoMarketName: c.asset.kaminoMarketName,
        routing: c.routing,
        kaminoCollateralUsd: 150_000_000,
        summedPoolsReserveUsd: 2_000_000,
        exitCoveragePct: 1.3,
        totalBorrowAvailableUsd: 17_180,
        access: 'PASS',
        entry: 'BLOCKED',
        exit: 'WARN',
      })),
    }),
  );
  return { outDir, receiptsDir: path.join(outDir, 'receipts'), rpcUrl: 'http://127.0.0.1:9' };
}

test('rebonka MCP tools', async (t) => {
  const ctx = makeContext();

  await t.test('list_markets filters by verdict and by symbol and populates reason', () => {
    const blocked = listMarkets(ctx, { routing: 'blocked' });
    assert.equal(blocked.matched, 2);
    assert.deepEqual(blocked.markets.map((m) => m.cardId).sort(), ['ONyc_47tfyE', 'PST_52FSGe']);
    assert.ok(blocked.markets.every((m) => typeof m.reason === 'string' && m.reason.length > 0));
    assert.equal(listMarkets(ctx, { symbol: 'pst' }).matched, 2);
    assert.equal(listMarkets(ctx, { limit: 1 }).returned, 1);
    assert.throws(() => listMarkets(ctx, { routing: 'SAFE' }), ToolInputError);
  });

  await t.test('get_card returns the verdict and what would resolve each finding', () => {
    const c = getCard(ctx, { cardId: 'onyc_47tfye' });
    assert.equal(c.verdict, 'BLOCKED');
    assert.equal(c.gates.entry.findings[0].code, 'BORROW_LIQUIDITY_SHUT');
    assert.equal(c.gates.entry.findings[0].whatWouldResolve, 'Free borrow above $100,000.');
  });

  await t.test('get_card asks for a card id when a symbol has several reserves', () => {
    assert.throws(() => getCard(ctx, { symbol: 'PST' }), /PST_52FSGe.*PST_CyyFAp|PST_CyyFAp.*PST_52FSGe/);
    assert.throws(() => getCard(ctx, { symbol: 'NOPE' }), ToolInputError);
    assert.throws(() => getCard(ctx, {}), ToolInputError);
  });

  await t.test('a card id cannot reach outside the cards folder', () => {
    assert.throws(() => getCard(ctx, { cardId: '../leaderboard' }), ToolInputError);
  });

  await t.test('preflight rejects a bad size before touching the network', async () => {
    await assert.rejects(preflight(ctx, { cardId: 'ONyc_47tfyE', depositUsd: -5 }), ToolInputError);
    await assert.rejects(preflight(ctx, { cardId: 'ONyc_47tfyE', depositUsd: 1000, leverage: 0.5 }), ToolInputError);
  });

  await t.test('recent_changes reads the watcher log, newest first', () => {
    assert.equal(recentChanges(ctx, {}).watcherHasRun, false);
    const line = (symbol: string, worse: boolean) => JSON.stringify({ kind: 'CHANGED', worse, cardId: symbol + '_x', symbol, from: 'WATCH', to: worse ? 'BLOCKED' : 'HUMAN_REVIEW' });
    fs.writeFileSync(path.join(ctx.outDir, 'alerts.jsonl'), [line('AAA', true), line('BBB', false), 'not json', ''].join('\n'));
    const all = recentChanges(ctx, {});
    assert.equal(all.returned, 2);
    assert.equal(all.changes[0].symbol, 'BBB');
    assert.deepEqual(recentChanges(ctx, { onlyWorse: true }).changes.map((c) => c.symbol), ['AAA']);
  });

  await t.test('the tool list does not expose a way to force past a verdict', () => {
    assert.deepEqual(TOOLS.map((tool) => tool.name), ['list_markets', 'get_card', 'preflight', 'recent_changes']);
    assert.ok(!JSON.stringify(TOOLS).includes('force'));
  });

  await t.test('protocol: initialize, tools/list, tools/call and unknown methods', async () => {
    const init = await handleMessage(ctx, { id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } });
    assert.equal((init?.result as { protocolVersion: string }).protocolVersion, '2024-11-05');

    assert.equal(await handleMessage(ctx, { method: 'notifications/initialized' }), null);

    const list = await handleMessage(ctx, { id: 2, method: 'tools/list' });
    assert.equal((list?.result as { tools: unknown[] }).tools.length, 4);

    const call = await handleMessage(ctx, { id: 3, method: 'tools/call', params: { name: 'get_card', arguments: { cardId: 'ONyc_47tfyE' } } });
    const callResult = call?.result as { isError: boolean; content: Array<{ text: string }> };
    assert.equal(callResult.isError, false);
    assert.equal(JSON.parse(callResult.content[0].text).verdict, 'BLOCKED');

    const bad = await handleMessage(ctx, { id: 4, method: 'tools/call', params: { name: 'get_card', arguments: {} } });
    assert.equal((bad?.result as { isError: boolean }).isError, true);

    const unknown = await handleMessage(ctx, { id: 5, method: 'resources/list' });
    assert.equal((unknown?.error as { code: number }).code, -32601);
  });

  await t.test('HTTP Streamable transport: SSE 405, CORS, DELETE 405, batches and invalid requests', async () => {
    const srv = http.createServer((req, res) => {
      void handleMcpHttpRequest(req, res, { ctx });
    });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const addr = srv.address();
    assert.ok(addr && typeof addr === 'object');
    const url = `http://127.0.0.1:${addr.port}/mcp`;

    try {
      const opt = await fetch(url, { method: 'OPTIONS' });
      assert.equal(opt.status, 204);
      assert.match(opt.headers.get('access-control-allow-headers') ?? '', /mcp-protocol-version/i);

      const getJson = await fetch(url, { method: 'GET' });
      assert.equal(getJson.status, 200);
      assert.match(getJson.headers.get('content-type') ?? '', /application\/json/);

      const getSse = await fetch(url, { method: 'GET', headers: { accept: 'text/event-stream' } });
      assert.equal(getSse.status, 405);

      const del = await fetch(url, { method: 'DELETE' });
      assert.equal(del.status, 405);

      const batch = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify([
          { jsonrpc: '2.0', id: 1, method: 'ping' },
          { jsonrpc: '2.0', method: 'notifications/initialized' },
          { jsonrpc: '2.0', id: 2, method: 'ping' },
        ]),
      });
      assert.equal(batch.status, 200);
      const batchJson = (await batch.json()) as Array<{ id: number; result: Record<string, unknown> }>;
      assert.equal(batchJson.length, 2);
      assert.deepEqual(batchJson.map((r) => r.id), [1, 2]);

      const emptyBatch = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '[]',
      });
      assert.equal(emptyBatch.status, 400);
      assert.equal(((await emptyBatch.json()) as { error: { code: number } }).error.code, -32600);

      const missingMethod = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      assert.equal(missingMethod.status, 400);
      assert.equal(((await missingMethod.json()) as { error: { code: number } }).error.code, -32600);

      const badJson = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{bad',
      });
      assert.equal(badJson.status, 400);
      assert.equal(((await badJson.json()) as { error: { code: number } }).error.code, -32700);
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });
});
