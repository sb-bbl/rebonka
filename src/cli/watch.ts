import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describeChange, diffVerdicts, WatchSnapshot } from '../engine/watch.js';

/**
 * Watcher: rescans on a schedule and records every reserve whose verdict changed.
 *
 *   pnpm watch                      rescan every 30 minutes
 *   pnpm watch -- --interval 10     rescan every 10 minutes
 *   pnpm watch -- --once            one rescan, then exit
 *   pnpm watch -- --no-jupiter      any other flag is passed to the scan
 *
 * Changes are appended to out/alerts.jsonl, one JSON object per line.
 */

const MIN_INTERVAL_MINUTES = 5;

function readSnapshot(file: string): WatchSnapshot | null {
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as WatchSnapshot;
  } catch {
    return null;
  }
}

function runScan(scanArgs: string[]): Promise<number> {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const ext = path.extname(fileURLToPath(import.meta.url)); // .ts under tsx, .js when compiled
  const scanPath = path.join(here, `scan${ext}`);
  return new Promise((resolve, reject) => {
    // Same runtime and loader flags as this process, so it works under tsx and compiled.
    const child = spawn(process.execPath, [...process.execArgv, scanPath, ...scanArgs], {
      stdio: ['ignore', 'ignore', 'inherit'],
    });
    child.on('error', reject);
    child.on('exit', (code) => resolve(code ?? 1));
  });
}

async function cycle(outDir: string, scanArgs: string[]): Promise<void> {
  const leaderboardPath = path.join(outDir, 'leaderboard.json');
  const alertsPath = path.join(outDir, 'alerts.jsonl');
  const previous = readSnapshot(leaderboardPath);

  const started = new Date().toISOString();
  console.log(`[${started}] scanning…`);
  const code = await runScan(scanArgs);
  if (code !== 0) {
    console.error(`[${new Date().toISOString()}] scan failed with exit code ${code}; keeping the previous scan`);
    return;
  }

  const next = readSnapshot(leaderboardPath);
  if (!next) {
    console.error('scan finished but out/leaderboard.json could not be read');
    return;
  }
  if (!previous) {
    console.log(`[${next.generatedAt}] first scan: ${next.leaderboard.length} reserves recorded as the baseline`);
    return;
  }

  const changes = diffVerdicts(previous, next);
  if (changes.length === 0) {
    console.log(`[${next.generatedAt}] ${next.leaderboard.length} reserves, no verdict changed`);
    return;
  }
  fs.appendFileSync(alertsPath, changes.map((c) => JSON.stringify(c)).join('\n') + '\n');
  console.log(`[${next.generatedAt}] ${changes.length} verdict change(s):`);
  for (const c of changes) console.log(`  ${describeChange(c)}`);
  console.log(`  appended to ${alertsPath}`);
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2).filter((a) => a !== '--');
  const once = argv.includes('--once');
  const intervalIdx = argv.indexOf('--interval');
  const intervalRaw = intervalIdx >= 0 ? Number(argv[intervalIdx + 1]) : 30;
  if (!Number.isFinite(intervalRaw) || intervalRaw <= 0) {
    throw new Error('--interval takes a number of minutes');
  }
  const intervalMinutes = Math.max(MIN_INTERVAL_MINUTES, intervalRaw);
  const scanArgs = argv.filter((a, i) => a !== '--once' && i !== intervalIdx && (intervalIdx < 0 || i !== intervalIdx + 1));

  const outDir = path.resolve(process.cwd(), 'out');
  await cycle(outDir, scanArgs);
  if (once) return;

  console.log(`watching: next scan every ${intervalMinutes} minutes. Ctrl+C to stop.`);
  // One scan at a time: the next one is scheduled only after the current one ends.
  const loop = async (): Promise<void> => {
    await new Promise((r) => setTimeout(r, intervalMinutes * 60_000));
    await cycle(outDir, scanArgs).catch((err) => console.error(err));
    return loop();
  };
  await loop();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
