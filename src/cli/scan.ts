import { join } from 'node:path';
import { getEnv } from '../config/env.js';
import { loadThresholds } from '../config/thresholds.js';
import { ReceiptRecorder } from '../receipts/recorder.js';
import { CoinGeckoClient } from '../clients/coingecko.js';
import { KaminoClient } from '../clients/kamino.js';
import { JupiterClient } from '../clients/jupiter.js';
import { SolanaRpcClient } from '../clients/solana-rpc.js';
import { runKaminoScan } from '../engine/scanner.js';
import { FeasibilityCard, GateStatus } from '../engine/types.js';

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

function fmtUsd(v: number | null | undefined): string {
  if (v === null || v === undefined) return 'n/a';
  if (v >= 1_000_000) return `$${(v / 1_000_000).toFixed(2)}M`;
  if (v >= 1_000) return `$${(v / 1_000).toFixed(1)}K`;
  return `$${Math.round(v)}`;
}

function parseArgs(argv: string[]) {
  const args: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
        args[key] = true;
      } else {
        args[key] = next;
        i += 1;
      }
    }
  }
  return args;
}

function printCard(card: FeasibilityCard) {
  console.log('\n' + '═'.repeat(78));
  console.log(
    `rebonka CARD │ ${card.asset.symbol} (${card.asset.kaminoMarketName}) │ ${badge(card.overallStatus)} ${card.routing}`,
  );
  console.log('═'.repeat(78));
  console.log(`Headline : ${card.headline.summary}`);
  console.log(
    `Asset    : mint=${card.asset.mint} | maxLTV=${(card.asset.maxLtv * 100).toFixed(0)}% (${card.asset.maxLeverage}x) | size=${fmtUsd(card.requestedSizeUsd)}`,
  );
  console.log(`CardHash : ${card.cardHash.slice(0, 16)}… | Receipts: ${card.receipts.length}`);

  const sections: Array<[string, GateStatus, typeof card.gates.access.findings]> = [
    ['🔑 ACCESS', card.gates.access.status, card.gates.access.findings],
    ['💱 ENTRY ', card.gates.entry.status, card.gates.entry.findings],
    ['🚪 EXIT  ', card.gates.exit.status, card.gates.exit.findings],
  ];

  for (const [label, status, findings] of sections) {
    console.log(`\n${label}: ${badge(status)} ${status}`);
    if (findings.length === 0) {
      console.log('  • All deterministic checks passed.');
    } else {
      for (const f of findings) {
        console.log(`  • [${f.code}] ${f.message}`);
        if (f.whatWouldResolve) {
          console.log(`    ↳ To resolve: ${f.whatWouldResolve}`);
        }
      }
    }
  }

  if (card.gates.exit.metrics.jupiterExitQuotes.length > 0) {
    console.log('\n  Jupiter Executable Exit Quotes (-> USDC):');
    for (const q of card.gates.exit.metrics.jupiterExitQuotes) {
      if (q.tradable) {
        console.log(
          `    ${fmtUsd(q.sizeUsd).padEnd(8)} -> ${fmtUsd(q.outUsdc).padEnd(9)} | eff $${q.effectivePriceUsd} (${q.vsRefNavPct}% vs NAV) | impact ${q.priceImpactPct}%`,
        );
      } else {
        console.log(`    ${fmtUsd(q.sizeUsd).padEnd(8)} -> ⛔ UNTRADABLE (${q.error})`);
      }
    }
  }

  console.log(
    `\n  Clocks   : DEX = ${card.gates.exit.metrics.dexExitClock} | Issuer = ${card.gates.exit.metrics.issuerRedemptionClock ?? 'unverified / none'}`,
  );
  console.log(`  Data     : ${card.attribution} + Kamino Finance + Jupiter + Solana RPC`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const env = getEnv();
  const thresholds = loadThresholds();

  const symbolFilter = typeof args.symbol === 'string' ? args.symbol : undefined;
  const mintFilter = typeof args.mint === 'string' ? args.mint : undefined;
  const marketFilter = typeof args.market === 'string' ? args.market : undefined;
  const isSingleCard = Boolean(symbolFilter || mintFilter);
  const deep = Boolean(args.deep) || isSingleCard;
  const minCollateralUsd =
    typeof args['min-tvl'] === 'string' ? Number(args['min-tvl']) : isSingleCard ? 0 : 100_000;
  const requestedSizeUsd =
    typeof args.size === 'string' ? Number(args.size) : 100_000;
  const topN = typeof args.top === 'string' ? Number(args.top) : 30;

  const runId = `${isSingleCard ? 'card' : 'scan'}_${new Date().toISOString().replace(/[:.]/g, '-')}`;
  const receiptsDir = join(process.cwd(), 'receipts', runId);
  const outDir = join(process.cwd(), 'out');

  const recorder = new ReceiptRecorder({ persistDir: receiptsDir });
  const cg = new CoinGeckoClient(env.COINGECKO_API_KEY, env.COINGECKO_BASE_URL, recorder);
  const kamino = new KaminoClient(env.KAMINO_API_BASE_URL, recorder);
  const jupiter = new JupiterClient(env.JUPITER_API_BASE_URL, recorder, env.JUPITER_API_KEY);
  const rpc = new SolanaRpcClient(env.SOLANA_RPC_URL, recorder);

  const report = await runKaminoScan({
    cg,
    kamino,
    jupiter,
    rpc,
    recorder,
    thresholds,
    options: {
      minCollateralUsd,
      requestedSizeUsd,
      symbolFilter,
      mintFilter,
      marketFilter,
      deep,
      // One sell quote per asset at the requested size is on by default: the Exit gate needs it.
      includeJupiter: !args['no-jupiter'],
      includeOhlcv: deep || Boolean(args.ohlcv),
      persistOutDir: outDir,
    },
  });

  if (isSingleCard) {
    if (report.cards.length === 0) {
      console.error(`No matching Kamino collateral reserve found for filter.`);
      process.exit(1);
    }
    for (const card of report.cards) {
      printCard(card);
    }
    return;
  }

  console.log('\n╔══════════════════════════════════════════════════════════════════════════════╗');
  console.log('║  rebonka · Kamino Exit Coverage Leaderboard (Powered by CoinGecko API)       ║');
  console.log('╚══════════════════════════════════════════════════════════════════════════════╝');
  console.log(
    `Markets: ${report.marketsScanned} | Collateral Reserves (>=${fmtUsd(minCollateralUsd)}): ${report.collateralReservesEvaluated} | Unique Mints: ${report.uniqueMintsEvaluated}`,
  );
  console.log(
    `Routing: ⛔ BLOCKED=${report.counts.blocked} | 👀 WATCH=${report.counts.watch} | 👤 HUMAN_REVIEW=${report.counts.humanReview} | 🕰️ STALE=${report.counts.staleQuotes} | ⚡ RPC/CG Auth Diff=${report.counts.authorityDiscrepancies} | 🔎 Auth read from RPC=${report.counts.authoritiesNotReported}`,
  );
  console.log(`Receipts saved: ${report.receiptsCount} -> ${receiptsDir}\n`);

  const header =
    '#  '.padEnd(4) +
    'Asset'.padEnd(16) +
    'Kamino Market'.padEnd(22) +
    'Collateral'.padStart(11) +
    'Sol Pools'.padStart(11) +
    'ExitCov%'.padStart(10) +
    '  A  E  X  ' +
    'Route';
  console.log(header);
  console.log('─'.repeat(header.length + 10));

  for (const row of report.leaderboard.slice(0, topN)) {
    const covStr =
      row.exitCoveragePct === null
        ? 'n/a'
        : row.exitCoveragePct >= 100
          ? `${row.exitCoveragePct.toFixed(0)}%`
          : `${row.exitCoveragePct.toFixed(2)}%`;
    const staleTag = row.isStale ? ' STALE' : '';
    console.log(
      String(row.rank).padEnd(4) +
        row.symbol.slice(0, 15).padEnd(16) +
        row.kaminoMarketName.slice(0, 21).padEnd(22) +
        fmtUsd(row.kaminoCollateralUsd).padStart(11) +
        fmtUsd(row.summedPoolsReserveUsd).padStart(11) +
        covStr.padStart(10) +
        `  ${badge(row.access)} ${badge(row.entry)} ${badge(row.exit)} ` +
        `${row.routing}${staleTag}`,
    );
  }

  console.log(`\nSaved leaderboard -> ${join(outDir, 'leaderboard.json')}`);
  console.log(`Saved ${report.cards.length} cards -> ${join(outDir, 'cards/')}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
