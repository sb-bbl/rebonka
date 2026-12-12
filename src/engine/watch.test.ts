import test from 'node:test';
import assert from 'node:assert/strict';
import { describeChange, diffVerdicts, WatchRow, WatchSnapshot } from './watch.js';

function row(cardId: string, routing: string, extra: Partial<WatchRow> = {}): WatchRow {
  return { cardId, symbol: cardId.split('_')[0], kaminoMarketName: 'Test Market', routing, access: 'PASS', entry: 'PASS', exit: 'WARN', ...extra };
}

function snap(generatedAt: string, rows: WatchRow[]): WatchSnapshot {
  return { generatedAt, leaderboard: rows };
}

test('rebonka watcher', async (t) => {
  await t.test('the first scan is a baseline and reports nothing', () => {
    assert.deepEqual(diffVerdicts(null, snap('2026-12-11T00:00:00Z', [row('ONyc_a', 'BLOCKED')])), []);
  });

  await t.test('an unchanged verdict is not reported, even when the figures move', () => {
    const before = snap('t1', [row('ONyc_a', 'BLOCKED', { exitCoveragePct: 1.3 })]);
    const after = snap('t2', [row('ONyc_a', 'BLOCKED', { exitCoveragePct: 1.4 })]);
    assert.deepEqual(diffVerdicts(before, after), []);
  });

  await t.test('a move to a stricter verdict is marked worse and listed first', () => {
    const before = snap('t1', [row('syrupUSDC_a', 'WATCH'), row('ONyc_a', 'BLOCKED'), row('PST_a', 'HUMAN_REVIEW')]);
    const after = snap('t2', [
      row('syrupUSDC_a', 'BLOCKED', { entry: 'BLOCKED', primaryReason: 'Borrow empty' }),
      row('ONyc_a', 'WATCH'),
      row('PST_a', 'HUMAN_REVIEW'),
    ]);
    const changes = diffVerdicts(before, after);
    assert.equal(changes.length, 2);
    assert.equal(changes[0].symbol, 'syrupUSDC');
    assert.equal(changes[0].worse, true);
    assert.equal(changes[0].from, 'WATCH');
    assert.equal(changes[0].to, 'BLOCKED');
    assert.equal(changes[0].gatesTo, 'PASS/BLOCKED/WARN');
    assert.equal(changes[0].previousScanAt, 't1');
    assert.equal(changes[1].symbol, 'ONyc');
    assert.equal(changes[1].worse, false);
    assert.match(describeChange(changes[0]), /WATCH -> BLOCKED \(stricter\)\. Borrow empty/);
  });

  await t.test('new and removed reserves are reported', () => {
    const before = snap('t1', [row('OLD_a', 'WATCH')]);
    const after = snap('t2', [row('NEW_a', 'BLOCKED')]);
    const changes = diffVerdicts(before, after);
    assert.deepEqual(changes.map((c) => `${c.kind}:${c.symbol}:${c.worse}`), ['NEW:NEW:true', 'REMOVED:OLD:false']);
  });
});
