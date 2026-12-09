import { join } from 'node:path';
import { getEnv } from '../config/env.js';
import { loadThresholds } from '../config/thresholds.js';
import { ReceiptRecorder } from '../receipts/recorder.js';
import { CoinGeckoClient } from '../clients/coingecko.js';
import { KaminoClient } from '../clients/kamino.js';
import { loadAllCardsFromDir } from '../engine/chains.js';
import {
  ONYC_REPLAY_TARGET,
  replayTargetFromCard,
  runAssetReplay,
  ReplayTarget,
} from '../engine/replay.js';
import { GateStatus } from '../engine/types.js';

function badge(status: GateStatus): string {
  switch (status) {
    case 'PASS':
      return '✅';
    case 'WARN':
      return '⚠️ ';
    case 'BLOCKED':
      return '⛔';
    case 'UNKNOWN':
      return '❓';
  }
}

async function main() {
  const argv = process.argv.slice(2);
  const daysIdx = argv.indexOf('--days');
  const days = daysIdx >= 0 && argv[daysIdx + 1] ? Number(argv[daysIdx + 1]) : 90;
  const symIdx = argv.indexOf('--symbol');
  const symbolArg = symIdx >= 0 ? argv[symIdx + 1] : undefined;

  let target: ReplayTarget = ONYC_REPLAY_TARGET;
  let outFile = join(process.cwd(), 'out', 'replay-onyc-90d.json');

  if (symbolArg && symbolArg.toLowerCase() !== 'onyc') {
    const cards = loadAllCardsFromDir(join(process.cwd(), 'out', 'cards'));
    const match = cards.find((c) => c.asset.symbol.toLowerCase() === symbolArg.toLowerCase());
    if (!match) {
      console.error(`Card not found for symbol "${symbolArg}". Run \`pnpm scan\` first.`);
      process.exit(1);
    }
    const derived = replayTargetFromCard(match);
    if (!derived) {
      console.error(`No active borrow reserve found for ${match.asset.symbol} (${match.asset.kaminoMarketName}).`);
      process.exit(1);
    }
    target = derived;
    outFile = join(process.cwd(), 'out', 'replays', `${target.cardId.replace(/[^a-zA-Z0-9_-]/g, '_')}-90d.json`);
  }

  const env = getEnv();
  const thresholds = loadThresholds();
  const runId = `replay_${target.symbol}_${new Date().toISOString().replace(/[:.]/g, '-')}`;
  const receiptsDir = join(process.cwd(), 'receipts', runId);

  const recorder = new ReceiptRecorder({ persistDir: receiptsDir });
  const cg = new CoinGeckoClient(env.COINGECKO_API_KEY, env.COINGECKO_BASE_URL, recorder);
  const kamino = new KaminoClient(env.KAMINO_API_BASE_URL, recorder);

  const report = await runAssetReplay({
    target,
    cg,
    kamino,
    recorder,
    thresholds,
    days,
    persistFilePath: outFile,
  });

  const s = report.summary;
  console.log('\n╔══════════════════════════════════════════════════════════════════════════════╗');
  console.log(`║  rebonka · ${target.symbol} ${days}-Day Replay Backtest (CoinGecko API + Kamino)`.padEnd(79) + '║');
  console.log('╚══════════════════════════════════════════════════════════════════════════════╝');
  console.log(`Market   : ${target.kaminoMarketName} (Borrow: ${target.borrowSymbol})`);
  console.log(`Window   : ${report.windowStart} -> ${report.windowEnd} (${report.daysReplayed} days)`);
  console.log(`Carry    : Positive net loop carry on ${s.positiveCarryDays}/${report.daysReplayed} days (${s.positiveCarryPct}%)`);
  console.log(
    `Entry    : ⛔ BLOCKED=${s.entryBlockedDays}d (${s.entryBlockedPct}%) | ⚠️ WARN=${s.entryWarnDays}d | ✅ PASS=${s.entryPassDays}d`,
  );
  console.log(
    `Extremes : Min free ${target.borrowSymbol}=$${s.minFreeLiquidityUsd.toLocaleString('en-US')} | Peak util=${s.peakUtilizationPct}% | Peak borrow APY=${s.peakBorrowApyPct}%`,
  );
  console.log(
    `CG Wicks : ${s.wickAlertDays} days with pool wick <= ${thresholds.exit.warnWorst90dWickPct}% (worst=${s.worstWickPct ?? 'n/a'}%)`,
  );
  console.log(`Receipts : ${report.receiptsCount} saved -> ${receiptsDir}\n`);

  console.log(`Alert Timeline (${report.alerts.length} state flips):`);
  console.log('─'.repeat(78));
  for (const a of report.alerts) {
    console.log(
      `${a.date} │ ${a.gate.padEnd(9)} │ ${badge(a.from)} -> ${badge(a.to)} │ ${a.reason}`,
    );
  }

  console.log(`\nSaved replay JSON -> ${outFile}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
