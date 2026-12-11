import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { ReceiptRecorder } from '../receipts/recorder.js';
import { SolanaRpcClient } from '../clients/solana-rpc.js';
import { FeasibilityCard } from '../engine/types.js';
import { simulateKaminoPreflightTx } from '../engine/simulate.js';

function getArg(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 ? process.argv[idx + 1] : undefined;
}

function hasFlag(flag: string): boolean {
  return process.argv.includes(flag);
}

function findCardFile(cardsDir: string, cardIdArg?: string, symbolArg?: string): string {
  if (!fs.existsSync(cardsDir)) {
    throw new Error(`Cards directory not found: ${cardsDir}. Run "pnpm scan" first.`);
  }
  const files = fs.readdirSync(cardsDir).filter((f) => f.endsWith('.json'));
  if (cardIdArg) {
    const exact = files.find((f) => f === `${cardIdArg}.json` || f.toLowerCase() === `${cardIdArg.toLowerCase()}.json`);
    if (exact) return path.join(cardsDir, exact);
    throw new Error(`Card "${cardIdArg}" not found in ${cardsDir}`);
  }
  if (symbolArg) {
    const lower = symbolArg.toLowerCase();
    const matches = files
      .map((f) => {
        const full = path.join(cardsDir, f);
        const card = JSON.parse(fs.readFileSync(full, 'utf8')) as FeasibilityCard;
        return { full, card };
      })
      .filter((x) => x.card.asset.symbol.toLowerCase() === lower)
      .sort((a, b) => b.card.headline.kaminoCollateralUsd - a.card.headline.kaminoCollateralUsd);
    if (matches.length > 0) return matches[0]!.full;
    throw new Error(`No scanned Kamino market found for symbol "${symbolArg}"`);
  }
  const fallback = files.find((f) => f === 'PST_CyyFAp.json') ?? files[0];
  if (!fallback) throw new Error(`No card JSON files found in ${cardsDir}`);
  return path.join(cardsDir, fallback);
}

async function main(): Promise<void> {
  const rpcUrl = process.env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com';
  const cardIdArg = getArg('--card');
  const symbolArg = getArg('--symbol');
  const sizeArg = Number(getArg('--size') ?? '50000');
  const levRaw = getArg('--leverage');
  const leverageArg = levRaw !== undefined ? Number(levRaw) : undefined;
  const borrowArg = getArg('--borrow');
  const force = hasFlag('--force');
  const asJson = hasFlag('--json');

  const cardsDir = path.resolve(process.cwd(), 'out/cards');
  const cardPath = findCardFile(cardsDir, cardIdArg, symbolArg);
  const card = JSON.parse(fs.readFileSync(cardPath, 'utf8')) as FeasibilityCard;

  const recorder = new ReceiptRecorder({ persistDir: path.resolve(process.cwd(), 'receipts') });
  const rpc = new SolanaRpcClient(rpcUrl, recorder);

  const report = await simulateKaminoPreflightTx({
    card,
    depositUsd: sizeArg,
    leverage: leverageArg,
    borrowReserve: borrowArg,
    force,
    rpc,
  });

  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  console.log(`\n=== rebonka On-Chain Preflight Simulation (0 SOL spent) ===`);
  console.log(`Market:     ${report.symbol} — ${report.kaminoMarketName} (${report.cardId})`);
  console.log(`Verdict:    ${report.routing} | cardHash: ${report.cardHash.slice(0, 16)}...`);
  console.log(
    `Position:   $${report.params.depositUsd.toLocaleString('en-US')} deposit @ ${report.params.leverage}x` +
      ` -> $${report.params.positionUsd.toLocaleString('en-US')} total ($${report.params.debtUsd.toLocaleString('en-US')} ${report.borrowSymbol ?? 'borrow'} debt, ${report.params.ltvPct}% LTV)`,
  );
  console.log(
    `Safe Cap:   $${report.preflight.safeMaxDepositUsd.toLocaleString('en-US')}` +
      ` (${report.preflight.withinSafeCap ? 'WITHIN CAP' : 'EXCEEDS CAP'})`,
  );
  if (report.preflight.netLoopApyPct !== null) {
    console.log(
      `Economics:  Net APY ${report.preflight.netLoopApyPct}%` +
        ` | 30d gain $${report.preflight.expectedNetProfit30dUsd}` +
        ` vs exit cost ${report.preflight.estimatedExitCostUsd !== null ? `$${report.preflight.estimatedExitCostUsd}` : 'n/a'}` +
        ` (${report.preflight.gainExceedsFriction30d === true ? 'GAIN > FRICTION' : report.preflight.gainExceedsFriction30d === false ? 'FRICTION > 30D GAIN' : 'UNVERIFIED'})`,
    );
  }
  console.log(`Status:     ${report.status}${report.forced ? ' (FORCED DRY-RUN)' : ''}`);

  if (report.status === 'REFUSED_BLOCKED') {
    console.log(`Reason:     ${report.preflight.refusalReason}`);
    if (report.preflight.blockers.length > 0) {
      console.log(`Blockers:`);
      for (const b of report.preflight.blockers) console.log(`  - ${b}`);
    }
    console.log(`On-Chain:   Skipped (deterministic guardrail blocked tx before RPC).`);
    console.log(`            Pass --force to dry-run Kamino RefreshReserve anyway.\n`);
    return;
  }

  console.log(`Cluster:    Solana ${report.onChain.rpcCluster} | Slot: ${report.onChain.slot ?? 'n/a'}`);
  console.log(
    `Compute:    ${report.onChain.unitsConsumed?.toLocaleString('en-US') ?? 'n/a'} CU` +
      ` | Est. fee: ${report.onChain.estimatedFeeLamports ?? 5000} lamports (0 SOL spent, sigVerify: false)`,
  );
  console.log(`RPC Err:    ${report.onChain.err === null ? 'null (SUCCESS)' : JSON.stringify(report.onChain.err)}`);
  if (report.onChain.oraclePricesFromLogs.length > 0) {
    console.log(
      `Live Oracles: ${report.onChain.oraclePricesFromLogs.map((o) => `${o.token}=$${o.priceUsd}`).join(', ')}`,
    );
  }
  console.log(`Memo:       ${report.onChain.memoText}`);
  console.log(`Tx SHA-256: ${report.onChain.txSha256?.slice(0, 24)}... (${report.onChain.txSizeBytes} bytes, ${report.onChain.accountsTouched.length} accounts)`);
  console.log(`Receipts:   ${report.receipts.map((r) => r.id).join(', ')}`);
  console.log(`Program Logs:`);
  for (const line of report.onChain.logs) {
    console.log(`  ${line}`);
  }
  console.log(`Attribution: ${report.attribution}\n`);
}

main().catch((err) => {
  console.error('[rebonka simulate] Error:', err instanceof Error ? err.message : err);
  process.exit(1);
});
