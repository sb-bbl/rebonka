<h1 align="center">rebonka</h1>

<p align="center">
  <b>Yield tells you why to enter. rebonka tells you whether you can exit.</b><br/>
  <a href="https://youtu.be/9Z2HDkQhWv8">▶ Demo video (2:21)</a> ·
  <a href="https://rebonka-preview.fly.dev">Live app</a> ·
  <a href="https://rebonka-preview.fly.dev/app">Scanner</a> ·
  <a href="https://rebonka-preview.fly.dev/docs#mcp">Hosted MCP</a> ·
  <a href="https://rebonka-preview.fly.dev/docs">Technical docs</a> ·
  <a href="config/thresholds.json">Thresholds</a>
</p>

<p align="center">
  <a href="https://rebonka-preview.fly.dev"><img src="docs/media/landing.png" alt="rebonka: check the exit before you enter. Three deterministic gates on every Kamino collateral market, with the totals of the last scan." width="820" /></a>
</p>

**rebonka checks every collateral market on Kamino before you put money in it.** For each collateral reserve it runs three fixed gates (Access, Entry, Exit) on live data from CoinGecko API, Kamino, Jupiter and Solana RPC, and returns one verdict: `BLOCKED`, `WATCH` or `HUMAN_REVIEW`. The thresholds live in one versioned file, no number comes from a language model, and every API response behind a verdict is stored with its SHA-256 hash.

Built for **Long Tail**, the CoinGecko API hackathon on Solana. *Powered by CoinGecko API.*

| | |
|---|---|
| Repository | https://github.com/sb-bbl/rebonka |
| Demo video | https://youtu.be/9Z2HDkQhWv8 (2 min 21 s) |
| Network | Solana mainnet. Scans and preflight checks are read only; a loop or a close is sent only after the user signs it in their own wallet |
| Protocol covered | Kamino Lend: 53 markets, 75 collateral reserves of $100K or more (~$1.16B monitored) |
| Data sources | CoinGecko Pro and Onchain API · Kamino Finance API · Jupiter quote API · Solana RPC |
| Gate rules | [`src/engine/gates.ts`](src/engine/gates.ts), thresholds in [`config/thresholds.json`](config/thresholds.json) |
| Tests | [`src/engine/`](src/engine) & [`src/mcp/`](src/mcp): gates, preflight, loop builder, positions, watcher, stdio & Streamable HTTP MCP, **42 passing** |
| Live app | https://rebonka-preview.fly.dev (public, no login required) |
| Hosted MCP | `https://rebonka-preview.fly.dev/mcp` (Streamable HTTP JSON-RPC 2.0, read-only) |
| Technical docs | https://rebonka-preview.fly.dev/docs ([source](web/docs.html)) |

## At a glance

- **What it is.** A scanner that answers one question per Kamino collateral: if you enter at this size, can you get out? When the answer allows it, the same page builds the position for you to sign.
- **Who uses it.** A vault curator about to loop a real-world asset and deciding the size. A risk desk that needs to know which collateral could be sold today. An agent that needs a yes or no before it builds a transaction, and gets it over MCP.
- **What it decides.** One verdict per reserve from three gates, with the finding that caused it and what evidence would change it.
- **What keeps it honest.** Fixed thresholds, pure functions, unit tests, and missing evidence reported as `UNKNOWN` instead of passing.
- **How to try it.** Open the live app, or run `pnpm scan` and `pnpm ui` with a CoinGecko API key. Steps are in [Try it](#try-it).
- **What it does with the verdict.** It refuses to build a transaction for a blocked market, caps the size at what the exit can absorb, and checks the transaction on mainnet with `simulateTransaction` before anyone signs.
- **What it does not do.** It holds no funds and no keys. Every transaction is signed in the user's wallet. The position and price-shock simulators are arithmetic on live figures.

## The problem

A real-world-asset vault on Solana can show $15M to $150M of collateral on Kamino while the pools where that token trades hold a small fraction of it. Yield calculators show what a leveraged loop earns. They rarely show three things that decide whether the position can be closed:

1. **Access.** Can the token be held and moved, or can the issuer freeze, pause or claw it back?
2. **Entry.** Is there free liquidity to borrow against it right now?
3. **Exit.** If you, or a liquidator, must sell $100K of it today, what does the market pay?

Two readings from the scan of 12 Dec 2026 show the gap. `nOPAL` had $14.21M of collateral on Kamino and $15.3K on the buy side of its Solana pools: 0.108% coverage. `ONyc` had $148.95M of collateral against $2.03M of pool liquidity, and its borrow reserves had $1,738 free in total.

### Where this comes from

Nothing here is an estimate. Each figure is read from public sources on Solana mainnet and can be reproduced with `pnpm scan`: collateral from Kamino's reserve data, pool liquidity and prices from CoinGecko API, sell routes from Jupiter, and token permissions from the mint account itself.

## Words used here

| Word | Meaning |
|---|---|
| Collateral reserve | One asset accepted as collateral in one Kamino market. The unit rebonka scores |
| Gate | A fixed set of checks that returns `PASS`, `WARN`, `UNKNOWN` or `BLOCKED` |
| Verdict (`routing`) | The single result per reserve: `BLOCKED`, `WATCH` or `HUMAN_REVIEW` |
| Exit coverage | Seller-side pool liquidity divided by the collateral locked on Kamino |
| Seller-side liquidity | The other token in each pool, which is what a seller receives. The collateral token already in the pool is not counted |
| Stale quote | A pool with under $1,000 of 24-hour volume or no trade in 12 hours. Its price is not treated as a price |
| Reference price | CoinGecko's on-chain token price, compared with the pool price and Kamino's oracle |
| Receipt | A stored record of one API call: endpoint, time, HTTP status and SHA-256 of the response |
| Card (`FeasibilityCard`) | The full result for one reserve: three gates, metrics, findings, receipts and a hash |

## What it decides

Examples are from the scan of 12 Dec 2026, 16:11 UTC. The live app rescans on its own, so its figures move.

| Asset | Collateral on Kamino | Seller-side pools | Exit coverage | Access · Entry · Exit | Verdict | Deciding finding |
|---|---:|---:|---:|---|---|---|
| `nOPAL` | $14.21M | $15.3K | 0.108% | unknown · unknown · blocked | `BLOCKED` | Coverage under 1% |
| `ONyc` | $148.95M | $2.03M | 1.36% | unknown · blocked · warn | `BLOCKED` | $1,738 free to borrow across the market's reserves |
| `PST` | $21.08M | $3.85M | 18.24% | warn · pass · warn | `HUMAN_REVIEW` | Nothing blocks it: $2.23M free to borrow, and thin coverage is a warning |
| `syrupUSDC` | $40.07M | $3.14M | 7.85% | unknown · warn · warn | `WATCH` | Sells cleanly at $100K; redemption on Solana is unverified |

Across all 75 reserves: **31 `BLOCKED`, 2 `WATCH`, 42 `HUMAN_REVIEW`**. 34 reserves had a stale quote. For 35 reserves CoinGecko reported no mint or freeze authority and Solana RPC supplied it; where both reported, they agreed in every case.

The 90-day replay of `ONyc` (10 Sep to 8 Dec 2026) shows the same pattern over time: Entry was blocked on 42 of 90 days, utilization peaked at 99.86%, borrow APY peaked at 13.88%, and the pool price dropped more than 2% inside a day on 3 days.

## How a verdict is made

```mermaid
flowchart LR
  RPC[Solana RPC<br/>mint accounts] --> A
  CG[CoinGecko API<br/>pools · holders · prices] --> A
  CG --> E
  CG --> X
  K[Kamino API<br/>reserves] --> E
  K --> X
  J[Jupiter<br/>sell quote] --> X
  A[Access] --> V{Verdict}
  E[Entry] --> V
  X[Exit] --> V
  V --> C[Card + receipts<br/>SHA-256]
```

1. **Collect.** Read every Kamino market and keep collateral reserves of $100K or more.
2. **Access.** Read the mint account from Solana RPC: mint and freeze authority, and the live state of Token-2022 extensions. Add holder concentration and CoinGecko's pool score.
3. **Entry.** Read free liquidity and utilization of the market's borrow reserves, and compare the pool price with the reference price.
4. **Exit.** Sum seller-side liquidity over the token's Solana pools, divide by the collateral on Kamino, and request a Jupiter quote to sell $100,000.
5. **Route.** Combine the three gate results with one rule.

| Gate results | Verdict |
|---|---|
| Any gate `BLOCKED` | `BLOCKED` |
| `UNKNOWN` on Access or Exit, none blocked | `WATCH` |
| Everything else | `HUMAN_REVIEW` |

No reserve is ever marked safe. The best result is `HUMAN_REVIEW`: nothing blocks it, a person decides.

## Guardrails

| Layer | Limit | Value |
|---|---|---|
| Access | Token-2022 accounts frozen by default, or transfers paused now | Blocked |
| Access | Pause authority, permanent delegate, mint or freeze authority present | Warning |
| Access | Transfer hook with a program set | Unknown until inspected |
| Access | Top 10 holders above 90%, or CoinGecko pool score under 50 | Warning |
| Entry | Free borrow liquidity | Blocked under $100K, warning under $1M |
| Entry | Borrow utilization | Blocked at 98%, warning at 90% |
| Entry | Pool price against reference price | Blocked at 3%, warning at 0.5%. Unknown if the pool is stale |
| Exit | Exit coverage | Blocked under 1%, warning under 25% |
| Exit | Price impact of the sell quote | Blocked at 5%, warning at 1% |
| Exit | Sale price against reference price | Blocked at −5%, warning at −1% |
| Exit | No sell quote obtained | Unknown, never a pass |
| Code | Numbers and verdicts | Pure TypeScript functions. No language model produces or changes one |
| Code | Missing evidence | `UNKNOWN`, with a `whatWouldResolve` note |
| Server | Endpoints that trigger live API calls | 8 per IP every 10 minutes |

All values are read from [`config/thresholds.json`](config/thresholds.json). Fiat-backed stablecoins are exempt from the coverage check, since they redeem with the issuer.

## The record

Every scan writes one card per reserve to `out/cards/` and one receipt per API call to `receipts/`.

| Record | Fields | Where to read it |
|---|---|---|
| Card | `asset`, `routing`, `gates` (status, metrics, findings), `receipts`, `generatedAt`, `cardHash` | `GET /api/cards/:cardId`, or the market page in the scanner |
| Finding | `code`, `severity`, `message`, and `whatWouldResolve` when unknown | Inside each gate of a card |
| Receipt | `source`, `endpoint`, `method`, `fetchedAt`, `httpStatus`, `sha256` | `GET /api/receipts/:id`, or the receipt list on the market page |

The scan of 10 Dec 2026 stored 634 receipts. The `ONyc` card links to 20 of them.

## What the hackathon asks and where it is

| Criterion | Where it is met |
|---|---|
| Useful to a real user | A curator sizing a loop gets a verdict per collateral with the reason. See [What it decides](#what-it-decides) |
| CoinGecko API doing real work | Seven endpoints feed the three gates. See [How CoinGecko API is used](#how-coingecko-api-is-used), client in [`src/clients/coingecko.ts`](src/clients/coingecko.ts) |
| Runs from the README | [Run it locally](#run-it-locally): four commands and one key |
| Solana integration | Mint accounts over Solana RPC, Kamino Lend reserves, Jupiter routes, Solana pools, `simulateTransaction` on mainnet, and Kamino Multiply transactions signed in the wallet. See [How Solana is used](#how-solana-is-used) and [From verdict to transaction](#from-verdict-to-transaction) |
| Design and demo | Landing at `/`, scanner at `/app`, docs at `/docs`. See [Try it](#try-it) |
| Numbers traceable to data | Each card lists the receipts of the calls behind it, with SHA-256 |
| Attribution | "Powered by CoinGecko API" in the app, the API responses and this file |

## How CoinGecko API is used

CoinGecko is the source for everything the gates know about a token outside Kamino: who holds it, which pools trade it, how deep the seller side is, when it last traded and how far it has dropped in a day. Client: [`src/clients/coingecko.ts`](src/clients/coingecko.ts).

| Endpoint | Feeds |
|---|---|
| `/onchain/networks/solana/tokens/{mint}/info` | Access: holders, top-10 share, pool score, authority fields compared with Solana RPC |
| `/onchain/networks/solana/tokens/{mint}/pools` | Exit: every Solana pool of the token, up to 100. Entry: 24-hour volume |
| `/onchain/networks/solana/pools/multi/{pools}` with `include_composition=true` | Exit: the exact seller side of the 10 largest pools |
| `/onchain/networks/solana/pools/{pool}/trades` | Entry: time of the last trade, for the stale check |
| `/onchain/networks/solana/pools/{pool}/ohlcv/day` | Exit and replay: worst one-day drop over 90 days |
| `/onchain/simple/networks/solana/token_price/{mints}` | Entry: reference price at full precision |
| `/simple/price` and `/global` | Market context shown beside the scan |

## How Solana is used

| What | How |
|---|---|
| Token state | Mint and freeze authorities and Token-2022 extensions, read from the mint account over Solana RPC (`getMultipleAccounts`) |
| Lending markets | Kamino Lend reserves on mainnet: limits, free borrow liquidity, utilization, 90 days of history |
| Exit route | Jupiter quotes for selling the collateral into USDC at $10K, $100K and $1M |
| Preflight | `simulateTransaction` on mainnet of a Kamino `RefreshReserve` plus a memo carrying the card hash. No signature, no funds |
| Execution | Kamino Multiply loop, deposit and close transactions, built unsigned and signed in the user's wallet (Phantom, Solflare, Backpack) |
| Positions | Kamino obligations of a wallet, read live and shown beside the verdict of each market |

## Architecture

```mermaid
flowchart LR
  subgraph S[Sources]
    direction TB
    CG[CoinGecko API]
    K[Kamino API]
    J[Jupiter]
    R[Solana RPC]
  end
  S --> CL[Clients<br/>receipt per call]
  CL --> EN[Engine<br/>scanner + gates]
  EN --> OUT[Cards<br/>leaderboard]
  OUT --> SRV[Server]
  SRV --> WEB[Pages]
  SRV --> API[JSON API]
  OUT --> PF[Preflight<br/>simulateTransaction]
  PF --> TX[Loop builder<br/>unsigned transaction]
  TX --> W[User wallet<br/>signs]
```

| Path | Contents |
|---|---|
| [`config/thresholds.json`](config/thresholds.json) | Every threshold of the three gates |
| [`config/issuer-routes.json`](config/issuer-routes.json) | Issuer redemption notes per asset, maintained by hand |
| [`src/clients/`](src/clients) | Typed clients: `coingecko`, `kamino`, `jupiter`, `solana-rpc`, and `solana-tx` (instructions for the preflight transaction) |
| [`src/engine/`](src/engine) | `scanner`, `gates`, `math`, `replay`, `chains`, `simulate` (preflight), `loop` (Kamino Multiply builder), `positions`, `watch` (verdict changes between scans), and the tests |
| [`src/receipts/`](src/receipts) | Receipt recorder |
| [`src/cli/`](src/cli) | `scan`, `replay`, `simulate` and `watch` commands |
| [`src/mcp/`](src/mcp) | Zero-dependency MCP server over stdio (`pnpm -s mcp`) and Streamable HTTP (`POST /mcp`) with four read-only tools |
| [`src/server/ui-server.ts`](src/server/ui-server.ts) | Zero-dependency HTTP server: pages, JSON API, hosted `/mcp`, background watcher (`GET /api/alerts`), rate limit |
| [`web/`](web) | `landing.html`, `index.html` (scanner, positions, 90d history), `docs.html`, `favicon.svg`. Plain HTML, no build step |

## From verdict to transaction

The verdict decides what the app will build. Three steps, each one stricter than the last.

| Step | What happens | What stops it |
|---|---|---|
| 1. Preflight | The server builds a small transaction (Kamino `RefreshReserve` plus a memo with the card id, verdict and card hash) and runs it through `simulateTransaction` on mainnet. No signature, no funds. It returns the slot, the compute units, the programs invoked and the oracle prices read from the logs | A `BLOCKED` card is refused before the simulation runs |
| 2. Build | For a deposit, leverage and borrow asset, the server builds an unsigned Kamino Multiply transaction: flash loan, Jupiter swap, deposit and borrow in one atomic transaction. Leverage 1.0× builds a plain deposit | `REFUSED_BLOCKED` for a blocked card. `REFUSED_SIZE_CAP` when the deposit is above the safe maximum, unless the user confirms the warning |
| 3. Sign and send | The wallet (Phantom, Solflare or Backpack) signs in the browser. The server only relays the signed transaction to the RPC and reports its status | Nothing is sent without the wallet's signature |

The **Positions** page reads the Kamino obligations of a wallet, shows each one beside the verdict of its market, and builds the transaction that closes or unwinds it.

<p align="center">
  <img src="docs/media/loop.png" alt="The syrupUSDC market page showing 3-gate Exit findings, 90-day borrow rate history, Safe Cap ($279.9K), Kamino Multiply loop builder, and a live 0-SOL mainnet preflight simulation with slot number, compute units, and Kamino oracle prices." width="820" />
</p>

Code: [`src/engine/simulate.ts`](src/engine/simulate.ts), [`src/engine/loop.ts`](src/engine/loop.ts), [`src/engine/positions.ts`](src/engine/positions.ts).

## Use it from an agent

rebonka runs as an MCP server, so an agent can ask for the verdict before it builds anything. The tools are read only: none of them builds, signs or sends a transaction, and none can force past a `BLOCKED` verdict.

| Tool | Input | Returns |
|---|---|---|
| `list_markets` | optional `routing`, `symbol`, `limit` | Reserves of the last scan with verdict, collateral, exit liquidity, coverage and free borrow |
| `get_card` | `cardId` or `symbol` | The verdict, the three gates with their findings, and what evidence would change each one |
| `preflight` | `depositUsd`, plus `cardId` or `symbol`; optional `leverage`, `borrowReserve` | Safe maximum deposit, expected net APY and exit cost, and the result of `simulateTransaction` on mainnet. A blocked reserve is refused with the reason |
| `recent_changes` | optional `limit`, `onlyWorse` | Reserves whose verdict changed between scans, newest first, from the watcher log |

**Option 1 — Hosted HTTP MCP (zero setup):** point any Streamable HTTP MCP client directly at `https://rebonka-preview.fly.dev/mcp`:

```json
{
  "mcpServers": {
    "rebonka": {
      "url": "https://rebonka-preview.fly.dev/mcp"
    }
  }
}
```

Quick smoke test from any terminal:

```bash
curl -s -X POST https://rebonka-preview.fly.dev/mcp \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"preflight","arguments":{"symbol":"ONyc","depositUsd":100000}}}'
```

**Option 2 — Local stdio MCP (Claude Desktop / Cursor):** run a scan first, then register the stdio server:

```json
{
  "mcpServers": {
    "rebonka": {
      "command": "pnpm",
      "args": ["-s", "mcp"],
      "cwd": "/path/to/rebonka"
    }
  }
}
```

Code: [`src/mcp/server.ts`](src/mcp/server.ts), [`src/mcp/http.ts`](src/mcp/http.ts), [`src/mcp/tools.ts`](src/mcp/tools.ts).

### It keeps watching

`pnpm watch` rescans on a schedule with no one at the keyboard (and runs automatically in the background on `rebonka-preview.fly.dev` every 45 minutes via `WATCH_INTERVAL_MIN`), compares each verdict with the previous scan, and appends every change to `out/alerts.jsonl`: the reserve, the verdict before and after, the three gates, and whether the move is stricter. Stricter moves are listed first. Agents read the same log via MCP `recent_changes` or `GET /api/alerts`.

```text
CHANGED  sUSDai (sUSDai Market): HUMAN_REVIEW -> BLOCKED (stricter)
CHANGED  PRIME (Figure Market): BLOCKED -> HUMAN_REVIEW (looser)
```

Code: [`src/engine/watch.ts`](src/engine/watch.ts), [`src/cli/watch.ts`](src/cli/watch.ts).

## Try it

1. Open the [live app](https://rebonka-preview.fly.dev). The ribbon under the headline shows the totals of the last scan.
2. Scroll through **How it works** to see which source feeds which gate.
3. Click **Open the scanner**. Find `nOPAL`: coverage near 0.1%, blocked on Exit.
4. Open `ONyc`. Its page shows the verdict, every borrow reserve of the market, the three gates with the finding that blocks Entry, and the sell quote for $100K.
5. On the same page, open **Technical details & SHA-256 receipts** and pick a receipt. It shows the endpoint, the time and the hash of the response.
6. Open the 90-day replay for `ONyc` to see the days on which Entry was blocked.
7. Open `syrupUSDC` and press **Simulate on Solana**: the preflight runs on mainnet and returns the slot and the oracle prices. On `ONyc` the preflight is refused, because the market is blocked.
8. Press **Build & Preview** on a market that is not blocked, for example `PST`: without a wallet it builds the Kamino Multiply transactions and shows their size and steps. With a wallet connected, review the transaction before signing. **Positions** then lists it with a close button.

<p align="center">
  <img src="docs/media/scanner.png" alt="The scanner: macro protocol risk strip ($1.16B monitored), Top 4 Loops for Review ranked by net loop APY, full Kamino markets table with inline exit coverage bars, and bottom-pinned MCP dock." width="820" />
</p>

<p align="center">
  <img src="docs/media/market.png" alt="The ONyc market page: blocked ($148.92M collateral, $0 free to borrow, 1.4% exit coverage, $1M Jupiter sell untradable, and looping blocked in the position simulator)." width="820" />
</p>

| Screen | Address | What it is for |
|---|---|---|
| Landing | `/` | What rebonka checks, with the totals of the last scan |
| Scanner | `/app` | Macro risk strip, Top 4 Loops for Review, all reserves, filters, market pages, simulators and 90-day History |
| Technical docs | `/docs`, `/docs#mcp` | Verdict rule, thresholds, definitions, endpoints, MCP setup, commands |
| Hosted MCP | `POST /mcp`, `GET /mcp` | Streamable HTTP JSON-RPC 2.0 MCP endpoint (`list_markets`, `get_card`, `preflight`, `recent_changes`) |
| Watcher alerts | `GET /api/alerts` | Live autonomous watcher status and newest-first verdict-flip timeline |
| Leaderboard JSON | `/api/leaderboard` | The scan as data |
| Card JSON | `/api/cards/:cardId` | One card with gates, metrics and receipts |
| Positions | `/app?tab=positions` | Kamino positions of a wallet beside the verdict of each market |
| Live refresh | `POST /api/cards/:cardId/deep` | Sell quotes at $10K, $100K and $1M plus 90-day candles for one card |
| Preflight | `POST /api/cards/:cardId/simulate` | The verdict plus a `simulateTransaction` run on mainnet |
| Loop transaction | `POST /api/cards/:cardId/loop-tx` | Unsigned Kamino Multiply transaction for a wallet, or a refusal with the reason |
| Positions JSON | `/api/positions?wallet=...` | Kamino obligations of a wallet |
| Close transaction | `POST /api/positions/close-tx` | Unsigned transaction that closes or unwinds one position |
| Send and status | `POST /api/rpc/send-tx`, `/api/tx-status?sig=...` | Relays a transaction the wallet already signed, and reports its status |
| Replay JSON | `/api/replay?cardId=...` | 90 days of Entry and Exit states for one reserve |
| Chains JSON | `/api/chains` | Two-step loops that chain two Kamino markets |
| Receipt JSON | `/api/receipts/:id` | One stored API call |
| Health | `/healthz` | `{"ok":true,"service":"rebonka"}` |

## Walkthrough

Demo video, 2 minutes 21 seconds: [https://youtu.be/9Z2HDkQhWv8](https://youtu.be/9Z2HDkQhWv8). The table below is a route to follow by hand in the live app.

| # | Time | On screen | What to say |
|---|---|---|---|
| 1 | 0:00 | Landing headline | Yield tells you why to enter. This tells you whether you can exit |
| 2 | 0:15 | Ribbon with totals | 75 collateral reserves on Kamino, 31 blocked today |
| 3 | 0:30 | How it works, five steps | Four sources, three gates, one verdict. No model writes a number |
| 4 | 0:50 | Scanner, `nOPAL` row | $14M of collateral, $15K to sell into |
| 5 | 1:10 | `ONyc` market page | $149M of collateral, almost nothing free to borrow. Entry is blocked, and so is execution |
| 6 | 1:30 | `ONyc` 90-day replay | Blocked on 42 of the last 90 days |
| 7 | 1:50 | `syrupUSDC`, Simulate on Solana | The preflight runs on mainnet: slot, oracle prices, no funds spent |
| 8 | 2:10 | `syrupUSDC`, build the loop, then Positions | The size is capped by the exit. The wallet signs, and the position appears beside its verdict |
| 9 | 2:35 | A receipt | Every figure points to a stored API response and its hash |
| 10 | 2:45 | Docs, thresholds table | The rules are one file. Change a threshold and the scan changes |

## Run it locally

Needs Node.js 22 or later, pnpm 10 and a CoinGecko API key.

```bash
pnpm install                 # install dependencies
cp .env.example .env         # then set COINGECKO_API_KEY in .env
pnpm scan                    # scan every Kamino market; writes out/ and receipts/
pnpm ui                      # serve the app at http://localhost:3000
```

```bash
pnpm typecheck                       # TypeScript, strict
pnpm test                            # gates, preflight, loop builder, positions, watcher and MCP tools
pnpm scan --no-jupiter               # faster scan; Exit reports UNKNOWN without a quote
pnpm card -- --symbol ONyc           # one asset with quotes at $10K, $100K and $1M
pnpm replay -- --symbol syrupUSDC    # 90-day replay for one asset
pnpm simulate -- --symbol syrupUSDC --size 50000 --leverage 3   # preflight on mainnet, no funds
pnpm -s mcp                          # MCP server on stdio
pnpm watch                           # rescan every 30 minutes (45 on the live app) and log verdict changes
pnpm watch -- --once                 # one rescan, then exit
pnpm build && pnpm start             # compiled server
```

| Variable | Use |
|---|---|
| `COINGECKO_API_KEY` | Required for scans, live refreshes and replays |
| `COINGECKO_BASE_URL` | Defaults to the Pro API |
| `SOLANA_RPC_URL` | Defaults to the public mainnet endpoint |
| `KAMINO_API_BASE_URL`, `JUPITER_API_BASE_URL`, `JUPITER_API_KEY` | Optional overrides |
| `REBONKA_FEE_WALLET`, `REBONKA_FEE_BPS`, `REBONKA_KAMINO_REFERRER` | Optional integrator fee on loops. Off by default (`0`) |
| `WATCH_INTERVAL_MIN` | Optional background watcher interval in minutes (set to `45` on Fly.io) |
| `UI_AUTH_USER`, `UI_AUTH_PASS` | Optional Basic Auth for a private deployment. `/healthz` stays open |

`.env`, `out/` and `receipts/` are ignored by git.

## What is real and what is simulated

| Real | Simulated or estimated |
|---|---|
| Every market, reserve, price, pool, holder figure and quote is read live from mainnet sources | Position simulator: profit, safe deposit and break-even borrow rate are formulas on live figures |
| Mint and freeze authorities and Token-2022 state come from the chain | Price-shock simulator: applies a chosen drop to live loan-to-value figures |
| Sell quotes are Jupiter's executable routes at the stated size | The preflight is a `simulateTransaction` run: it executes on a mainnet node, changes nothing and spends nothing |
| Loops and closes are real Kamino transactions on mainnet, signed in the user's wallet | Nothing is sent until the wallet signs. rebonka holds no keys and no funds |
| Seller-side liquidity of the 10 largest pools per asset is exact | Pools beyond the 10 largest are counted at half their total value |
| The 90-day replay uses Kamino's daily history and CoinGecko daily candles | Issuer redemption notes come from a hand-maintained file and mark Solana redemption as unverified |

## Formulas

Implemented in [`src/engine/math.ts`](src/engine/math.ts); the shock formula runs in the scanner page.

| Figure | Formula |
|---|---|
| Exit coverage | seller-side pool liquidity ÷ collateral on Kamino × 100 |
| Maximum leverage | 1 ÷ (1 − max LTV) |
| Net loop APY | L × collateral yield − (L − 1) × borrow APY |
| Break-even borrow rate | L × collateral yield ÷ (L − 1) |
| Largest starting equity | free borrow liquidity ÷ (L − 1) |
| LTV after a shock | starting LTV × (1 + borrow shock) ÷ (1 + collateral shock) |

## What comes next

- Alerts from the watcher pushed to a channel (webhook), on top of the log it writes today.
- The loop builder as an MCP tool that returns the unsigned transaction, so an agent can go from verdict to a transaction its owner signs.
- Simulation of the full loop transaction for the connected wallet, beyond today's reserve refresh.
- Exact seller-side liquidity for every pool, and reading of transfer-hook programs.

## Stack

Node.js · TypeScript (strict, ESM) · pnpm · tsx · `node:test` · zod · `@kamino-finance/klend-sdk` · `@solana/kit` · plain HTML, CSS and canvas for the pages · Fly.io.

## Attribution and disclaimer

Market, pool, holder, trade and candle data: **Powered by CoinGecko API**. Lending data: Kamino Finance API. Sell routes: Jupiter. Token accounts: Solana RPC.

rebonka is an information tool. Nothing in it is financial advice. Released under the [MIT license](LICENSE).
