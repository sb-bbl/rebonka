/**
 * Verdict changes between two scans. Pure: takes two leaderboards, returns what changed.
 */

export interface WatchRow {
  cardId: string;
  symbol: string;
  kaminoMarketName?: string;
  routing: string;
  access?: string;
  entry?: string;
  exit?: string;
  exitCoveragePct?: number | null;
  totalBorrowAvailableUsd?: number | null;
  primaryReason?: string | null;
}

export interface WatchSnapshot {
  generatedAt: string;
  leaderboard: WatchRow[];
}

export type VerdictChangeKind = 'CHANGED' | 'NEW' | 'REMOVED';

export interface VerdictChange {
  kind: VerdictChangeKind;
  /** True when the reserve moved to a stricter verdict, or appeared already blocked. */
  worse: boolean;
  cardId: string;
  symbol: string;
  market: string | null;
  from: string | null;
  to: string | null;
  gatesFrom: string | null;
  gatesTo: string | null;
  reason: string | null;
  previousScanAt: string | null;
  scanAt: string;
}

// Higher is stricter.
const SEVERITY: Record<string, number> = { HUMAN_REVIEW: 0, WATCH: 1, BLOCKED: 2 };

function gates(row: WatchRow): string | null {
  if (!row.access && !row.entry && !row.exit) return null;
  return `${row.access ?? '?'}/${row.entry ?? '?'}/${row.exit ?? '?'}`;
}

export function diffVerdicts(previous: WatchSnapshot | null, next: WatchSnapshot): VerdictChange[] {
  if (!previous) return [];
  const before = new Map(previous.leaderboard.map((r) => [r.cardId, r]));
  const after = new Map(next.leaderboard.map((r) => [r.cardId, r]));
  const changes: VerdictChange[] = [];

  for (const row of next.leaderboard) {
    const old = before.get(row.cardId);
    if (!old) {
      changes.push({
        kind: 'NEW',
        worse: row.routing === 'BLOCKED',
        cardId: row.cardId,
        symbol: row.symbol,
        market: row.kaminoMarketName ?? null,
        from: null,
        to: row.routing,
        gatesFrom: null,
        gatesTo: gates(row),
        reason: row.primaryReason ?? null,
        previousScanAt: previous.generatedAt,
        scanAt: next.generatedAt,
      });
      continue;
    }
    if (old.routing !== row.routing) {
      changes.push({
        kind: 'CHANGED',
        worse: (SEVERITY[row.routing] ?? 0) > (SEVERITY[old.routing] ?? 0),
        cardId: row.cardId,
        symbol: row.symbol,
        market: row.kaminoMarketName ?? null,
        from: old.routing,
        to: row.routing,
        gatesFrom: gates(old),
        gatesTo: gates(row),
        reason: row.primaryReason ?? null,
        previousScanAt: previous.generatedAt,
        scanAt: next.generatedAt,
      });
    }
  }

  for (const old of previous.leaderboard) {
    if (after.has(old.cardId)) continue;
    changes.push({
      kind: 'REMOVED',
      worse: false,
      cardId: old.cardId,
      symbol: old.symbol,
      market: old.kaminoMarketName ?? null,
      from: old.routing,
      to: null,
      gatesFrom: gates(old),
      gatesTo: null,
      reason: null,
      previousScanAt: previous.generatedAt,
      scanAt: next.generatedAt,
    });
  }

  // Stricter verdicts first, then by symbol, so the output is stable.
  return changes.sort((a, b) => Number(b.worse) - Number(a.worse) || a.symbol.localeCompare(b.symbol) || a.cardId.localeCompare(b.cardId));
}

export function describeChange(c: VerdictChange): string {
  const where = c.market ? ` (${c.market})` : '';
  if (c.kind === 'NEW') return `NEW      ${c.symbol}${where}: ${c.to}`;
  if (c.kind === 'REMOVED') return `REMOVED  ${c.symbol}${where}: was ${c.from}`;
  const arrow = c.worse ? 'stricter' : 'looser';
  return `CHANGED  ${c.symbol}${where}: ${c.from} -> ${c.to} (${arrow})${c.reason ? `. ${c.reason}` : ''}`;
}
