# rebonka

> **Yield tells you why to enter. `rebonka` tells you whether you can exit.**

An exit-first feasibility agent for Solana long-tail and RWA (Real-World Asset) collateral markets on **Kamino Finance** — built for the **Superteam / CoinGecko Hackathon ("Long Tail: AI Agents with CoinGecko Data")**.

**Target user:** *A treasury or vault curator about to loop an RWA on Kamino, deciding size.*

*Powered by CoinGecko API.*

---

## Why `rebonka` Exists

Long-tail RWA vaults on Solana can display `$15M–$150M+` of collateral on Kamino while their actual Solana DEX liquidity is a fraction of that size — sometimes `< 0.1%`. Headline APY calculators tell you what a loop earns on paper; they rarely tell you:

1. **Access:** Can you actually hold/transfer/redeem the asset, or does the mint have an active `freezeAuthority`, `permanentDelegate`, `pausableConfig`, `transferHook`, or off-Solana-only redemption queue?
2. **Entry:** Is there enough free borrow liquidity (`USDC` / `PYUSD` / `SOL`) right now, or has the market spent nearly half of the last 90 days above 98% utilization?
3. **Exit:** If you (or a Kamino liquidator) need to unwind `$100K` or `$1M` into `USDC`, what is the live Jupiter price impact — and does DEX slippage exceed Kamino's liquidation bonus?

`rebonka` answers those three questions deterministically across **all 52 Kamino markets (77 collateral reserves >= `$100K`, 64 unique Solana mints)** with SHA-256 provenance receipts for every external API call.

---

## Headline Live Findings

From a live scan of Kamino (`52` markets, `77` collateral reserves, `64` unique mints):
- **45 `BLOCKED`** · **2 `WATCH`** · **30 `HUMAN_REVIEW`**
- **24 stale DEX quotes** (`24h vol < $1,000` or last trade `> 12h` ago)
- **37 reserves where Solana RPC completes the picture:** CoinGecko `/info` returned no value for a mint or freeze authority that live Solana RPC `getMultipleAccounts` (`jsonParsed`) shows active (`FWDI`, `MSTRx`, `PAX Gold`). Where CoinGecko does report the field, it agreed with the chain in every case.

| Asset | Kamino Market | Kamino Collateral | Solana Pools | Exit Coverage | Routing | Key Finding |
| --- | --- | ---: | ---: | ---: | --- | --- |
| **`nOPAL`** | Plume Vaults Market | `$14.98M` | `$11.8K` | **0.079%** (`1,344×`) | `BLOCKED` | `$10K` Jupiter sell = `-21%`; `$100K` & `$1M` = `NO_ROUTES_FOUND`. DEX slippage exceeds Kamino's `5%` liquidation bonus; issuer redemption is off-Solana (Nest/Plume, 1–4d). |
| **`ONyc`** | OnRe Market | `$151.85M` | `$2.69M` | **1.771%** (`68×`) | `WATCH` | 90-day replay: **42/90 days (46.67%)** had `< $100K` free USDC borrow liquidity, `99.86%` peak utilization, `13.88%` peak borrow APY, 3 CG OHLCV wick days (`-2.47%` worst), 32 state-flip alerts. |
| **`syrupUSDC`** | Maple Market | `$39.58M` | `$5.41M` | **13.664%** (`7.9×`) | `WATCH` | Tight Solana DEX exit (`~0.025%` impact at `$1M`), but direct Maple redemption queue is documented on Ethereum; native Solana redeem unverified (`UNKNOWN` on Access). |
| **`PST`** | Sentora Huma PST Market | `$19.90M` | `$5.34M` | **26.860%** (`3.9×`) | `HUMAN_REVIEW` | Cleanest RWA contrast: passes Entry & Exit gates with `0` CG OHLCV wick alerts over 90 days. |

---

## Architecture & Deterministic Gate Engine

Every collateral reserve is evaluated across three deterministic gates configured in [`config/thresholds.json`](config/thresholds.json) and implemented in [`src/engine/gates.ts`](src/engine/gates.ts):

1. **Gate 1 — Access:** Solana RPC `mintAuthority`, `freezeAuthority` and the live state of Token-2022 extensions. Blocked only by what stops a holder today: `defaultAccountState` frozen, or `pausable` currently paused. Issuer powers that exist but are idle (`permanentDelegate`, pause authority) are warnings; a `transferHook` with a program set is `UNKNOWN` until inspected, and one with no program is noted as inactive. Also holder concentration (`top 10 > 90%`), GeckoTerminal score, and off-Solana issuer redemption clock ([`config/issuer-routes.json`](config/issuer-routes.json)).
2. **Gate 2 — Entry:** Kamino free borrow liquidity (`< $100K` blocked, `< $1M` warn), borrow utilization (`>= 98%` blocked, `>= 90%` warn), pool vs NAV spread, and stale pool detection (`24h vol < $1,000` or last trade `> 12h`).
3. **Gate 3 — Exit:** Exit coverage (`< 1%` blocked, `< 25%` warn), live Jupiter sell quotes at `$10K`, `$100K`, and `$1M` (`>= 5%` impact blocked, `>= 1%` warn), effective discount vs NAV, and 90-day CoinGecko OHLCV worst intraday wick (`<= -2%` warn).

### Strict Routing Rule

| Gate States | Resulting `routing` |
| --- | --- |
| Any gate is `BLOCKED` | `BLOCKED` |
| `UNKNOWN` on **Access** or **Exit** (none blocked) | `WATCH` |
| `UNKNOWN` on **Entry** (Access & Exit passing/warning) | `HUMAN_REVIEW` |
| Only `PASS` / `WARN` across all 3 gates | `HUMAN_REVIEW` |

Every card produces a deterministic SHA-256 `cardHash` and links to SHA-256 hashed provenance receipts for every external API call ([`src/receipts/recorder.ts`](src/receipts/recorder.ts)).

---

## Published Formulas

All numeric outputs are computed by pure deterministic functions in [`src/engine/math.ts`](src/engine/math.ts) and the UI shock simulator:

- **Max Leverage from LTV:**
  $$L_{\max} = \frac{1}{1 - \text{maxLTV}}$$
- **Net Leveraged Loop APY:**
  $$\text{NetLoopAPY} = L \cdot y - (L - 1) \cdot b$$
  where $L$ is leverage, $y$ is collateral yield APY (%), and $b$ is borrow APY (%).
- **Break-Even Borrow Rate** (borrow APY at which net loop APY reaches `0%`):
  $$b_{\text{be}} = \frac{L \cdot y}{L - 1}$$
- **Loop Capacity (Max Initial Equity USD):**
  $$\text{Equity}_{\max} = \frac{\text{AvailableBorrowUSD}}{L - 1}$$
- **Exit Coverage (%):**
  $$\text{ExitCoverage} = \frac{\text{SolanaPoolReservesUSD}}{\text{KaminoCollateralUSD}} \times 100$$
- **Price Shock LTV** (accounts for **both** collateral shock and borrowed-asset shock via `primaryBorrowSymbol`, so same-asset SOL-on-SOL LST markets are not falsely liquidated during a SOL drop; fiat stables anchor at `0%`):
  $$\text{ShockedLTV} = \text{StartLTV} \times \frac{1 + \text{BorrowShock}/100}{1 + \text{CollateralShock}/100}$$

---

## Guardrails & Honest Uncertainty

- **Zero LLM-invented numbers:** All metrics, gate verdicts, routing outcomes, and replay alerts come strictly from deterministic TypeScript code and logged API receipts. An LLM may only ever generate optional narrative memos — never numbers or gate overrides.
- **Honest `UNKNOWN` states:** Missing or unverified data (such as unverified native Solana issuer redemption or unfetched deep Jupiter quotes) never defaults to `PASS`; it emits `UNKNOWN` with an explicit `whatWouldResolve` explanation.
- **Solana RPC is the authority source of truth:** CoinGecko `/info` does not always carry mint/freeze authorities. `rebonka` always reads them from Solana RPC `getMultipleAccounts` (`jsonParsed`), notes when CoinGecko has no value, and raises a discrepancy only when the two sources contradict each other.
- **Stale / Dead pool awareness:** Pools with `< $1,000` 24h volume or trades older than `12h` are explicitly flagged as stale rather than treated as healthy spot prices.
- **No-lookahead 90-day replay:** Daily state evaluations (`PASS` / `WARN` / `BLOCKED`) and state-flip alerts in [`src/engine/replay.ts`](src/engine/replay.ts) use only information available on or before day $t$.

---

## How CoinGecko API Is Used

`rebonka` uses the **CoinGecko Pro + Onchain API** (`https://pro-api.coingecko.com/api/v3`, `x-cg-pro-api-key`) via [`src/clients/coingecko.ts`](src/clients/coingecko.ts) as its cross-venue Solana liquidity, holder, and historical market data backbone:

| Endpoint | Role in `rebonka` |
| --- | --- |
| `GET /onchain/networks/solana/tokens/{mint}/info` | Token metadata, logos, GeckoTerminal score, holder counts, authority fields (cross-checked against Solana RPC) |
| `GET /onchain/networks/solana/tokens/{mint}/top_holders` | Top-10 holder concentration checks for Access gate |
| `GET /onchain/networks/solana/tokens/{mint}/pools` | Full Solana DEX pool discovery, reserves (`Exit Coverage`), 24h volume & tx activity |
| `GET /onchain/networks/solana/pools/{pool}/ohlcv/day` | 90-day OHLCV candles for worst intraday wick detection & 90-day historical replay overlay |
| `GET /onchain/networks/solana/pools/{pool}/trades` | Last-trade timestamp & recency check for stale-quote detection |
| `GET /onchain/simple/networks/solana/token_price/{mints}` | Live on-chain spot prices for pool vs Kamino oracle/NAV comparison |
| `GET /simple/price` & `GET /global` | Market regime context (`SOL`, `BTC`, global crypto market cap & 24h change) |
| `GET /onchain/pools/megafilter` | Discovery of emerging Solana long-tail pools (used by upcoming autonomous watcher) |

Every response is recorded with a SHA-256 hash and attributed with `"Powered by CoinGecko API"` in the UI and API responses.

---

## How Solana Is Used

- **Kamino Finance API (`https://api.kamino.finance`):** Scans all `52` lending markets, reserve parameters (`maxLtv`, `liquidationThreshold`, `maxLiquidationBonus`, collateral supply, borrow liquidity/utilization), and pulls latest + 90-day `metrics/history` for live collateral yields and historical liquidity replay.
- **Solana RPC (`getMultipleAccounts`, `jsonParsed`):** Direct on-chain verification of SPL Token & Token-2022 mint accounts (`mintAuthority`, `freezeAuthority`, `defaultAccountState`, `permanentDelegate`, `pausableConfig`, `transferHook`).
- **Jupiter Quote API (`https://lite-api.jup.ag/swap/v1/quote`):** Executable exit slippage probes selling collateral into `USDC` at `$10K`, `$100K`, and `$1M` sizes.

---

## Interactive Web UI

Built as a zero-bundler single-file app ([`web/index.html`](web/index.html)) served by a zero-dependency Node.js HTTP server ([`src/server/ui-server.ts`](src/server/ui-server.ts)):

- **Markets Explorer:** 4 featured RWA case-study cards (`nOPAL`, `syrupUSDC`, `ONyc`, `PST`) + full 77-market Kamino leaderboard with 100% real token logos, multi-select filters (`Status`, `Categories`, `Token Type`, `Hide stale`), and a **Global Market Shock Simulator** (`SOL & LSTs`, `BTC`, `RWA & Credit`, `JLP, Equities & Alts`) showing liquidation impact across all 77 markets while preserving same-asset SOL-on-SOL positions.
- **Inspector Drawer:** Click any market to inspect exact-dollar **Position & Risk Simulator** (monthly/yearly profit, safe max deposit, break-even borrow, liquidation buffer), per-asset **Impact Simulator (Price Shock)** with `90d Wick` preset and DEX self-exit feasibility, all 3 deterministic gates, live Jupiter exit quote chips (auto-enriched on demand via `POST /api/cards/:cardId/deep`), and clickable JSON provenance receipts.
- **Multi-Asset 90-Day Replay:** Preset pills (`ONyc`, `syrupUSDC`, `nOPAL`, `PST`, `JLP`) plus an `Any Kamino Market` selector for all 77 markets, combining Kamino 90-day borrow liquidity & utilization history with CoinGecko OHLCV intraday wick markers and a chronological state-flip alert timeline.

---

## Quickstart

### Prerequisites

- **Node.js `>= 22`**
- **`pnpm@10.22.0`** (`corepack enable && corepack prepare pnpm@10.22.0 --activate`)
- A **CoinGecko Pro API key** (for live scans, deep probes, and fresh replays)

### Installation & Setup

```bash
pnpm install
cp .env.example .env
# Edit .env and set COINGECKO_API_KEY=...
```

> **Security note:** Never commit `.env` or any API keys. `.env`, `receipts/`, and `out/` are gitignored.

### Commands

```bash
# Verify types, unit tests, and production build
pnpm typecheck
pnpm test
pnpm build

# Data pipelines (requires COINGECKO_API_KEY)
pnpm scan                          # Scan all 52 Kamino markets with one Jupiter sell quote per asset -> out/leaderboard.json + out/cards/
pnpm scan --no-jupiter             # Faster scan without quotes; Exit reports UNKNOWN where depth is unverified
pnpm card -- --symbol ONyc         # Deep probe (Jupiter $10K/$100K/$1M + 90d CG OHLCV) for one asset
pnpm replay                        # Run 90-day replay for ONyc
pnpm replay -- --symbol syrupUSDC  # Run 90-day replay for any Kamino symbol
pnpm probe                         # Run Day-1 multi-source verification probe

# Launch Web UI
pnpm ui                            # Dev server (http://0.0.0.0:3000)
pnpm start                         # Production server from compiled dist/
```

Optional HTTP Basic Auth for private previews: set `UI_AUTH_USER` and `UI_AUTH_PASS` in the environment (uses constant-time `timingSafeEqual`; automatically disabled when unset for local development; `/healthz` always remains open).

### HTTP API Endpoints

| Method & Path | Description |
| --- | --- |
| `GET /healthz` | Healthcheck (`{"ok":true,"service":"rebonka"}`) |
| `GET /` | Interactive Web UI |
| `GET /api/leaderboard` | 77-market leaderboard JSON with token `imageUrl`s |
| `GET /api/cards/:cardId` | Detailed `FeasibilityCard` with gates, math, Jupiter quotes, receipts |
| `POST /api/cards/:cardId/deep` | Live deep refresh (Jupiter quotes + CoinGecko OHLCV); persists to `out/` |
| `GET /api/replay?cardId=...` | 90-day historical replay (served from cache or computed live) |
| `GET /api/chains` | 2-hop cross-market chain engine (`Matryoshka` API) |
| `GET /api/receipts/:id` | Provenance receipt JSON (SHA-256 hash, timestamp, source endpoint) |

---

## Repository Structure

```text
.
├── config/
│   ├── thresholds.json         # Versioned Access / Entry / Exit / Routing thresholds
│   └── issuer-routes.json      # Off-Solana issuer redemption clocks (Maple, Nest/Plume, OnRe)
├── src/
│   ├── clients/                # Typed API clients: coingecko, kamino, jupiter, solana-rpc
│   ├── config/                 # Environment and threshold loaders
│   ├── receipts/               # Immutable SHA-256 receipt recorder
│   ├── engine/                 # math.ts, gates.ts, gates.test.ts, scanner.ts, replay.ts, chains.ts
│   ├── cli/                    # scan.ts, replay.ts
│   └── server/                 # ui-server.ts (zero-dependency HTTP server + optional Basic Auth)
├── web/
│   └── index.html              # Single-file frontend (Dark Botanical Theme)
├── Dockerfile                  # Production container (pins pnpm@10.22.0)
├── fly.toml                    # Fly.io deployment config
└── AGENTS.md                   # Contributor & AI coding agent instructions
```

---

## Roadmap

- **Stage 1 — Data & Provenance Backbone:** CoinGecko Pro Onchain, Kamino, Jupiter, Solana RPC clients + SHA-256 receipt recorder. *(Complete)*
- **Stage 2 — Deterministic Engine, 90d Replay & Interactive UI:** 3-gate evaluator, 52-market/77-reserve scanner, multi-asset 90-day replay, Backyard Dark Botanical UI, global & per-asset Price Shock Simulators, Fly.io deployment. *(Complete)*
- **Stage 3 — Autonomous Agent & Solana Action Layer:**
  - MCP server exposing `preflight(asset, size)` with `Expected Gain > Friction` check + official CoinGecko MCP setup.
  - Autonomous watcher (`pnpm watch`) polling Kamino + CoinGecko Megafilter for state-flip alerts.
  - Real Kamino Lend `deposit + borrow` transaction simulation via `@kamino-finance/klend-sdk` + Solana RPC `simulateTransaction` (zero funds spent).
- **Stage 4 — Hackathon Packaging:** Public demo deployment, screenshots/GIFs, and 3-minute walkthrough video.

---

## Attribution & Disclaimer

- Market, DEX pool, holder, trade, and OHLCV data: **Powered by CoinGecko API** (CoinGecko Pro + Onchain API).
- Lending market data & history: **Kamino Finance API**; exit routing quotes: **Jupiter Quote API**; on-chain authority verification: **Solana RPC**.
- `rebonka` is a feasibility and risk-engineering tool for informational purposes only and does not constitute financial advice.
