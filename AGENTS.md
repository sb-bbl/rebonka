# AGENTS.md — rebonka

Instructions for AI coding agents and contributors working in this repository.

## 1. Project Overview

**`rebonka`** is an exit-first feasibility agent for Solana long-tail and RWA (Real-World Asset) collateral markets on Kamino, built for the **Superteam / CoinGecko Hackathon ("Long Tail: AI Agents with CoinGecko Data")**.

- **Core thesis:** *"Yield tells you why to enter. rebonka tells you whether you can exit."*
- **Target user:** *"A treasury or vault curator about to loop an RWA on Kamino, deciding size."*
- **Language policy:** Code, UI, docs, and commit messages are in crisp **English** (for international hackathon judges).

---

## 2. Tech Stack & Repository Layout

- **Runtime:** Node.js `>=22` (ESM `"type": "module"`), TypeScript `5.8` (`strict: true`, `moduleResolution: "NodeNext"` — always use `.js` extensions on relative TS imports), `pnpm@10.22.0`.
- **Dependencies:** Minimal by design (`dotenv`, `zod`, Node built-in `http`, `crypto`, `node:test`). No frontend bundler — `web/index.html` is a standalone single-file app.

```text
.
├── config/
│   ├── thresholds.json         # Versioned gate thresholds (Access / Entry / Exit / Routing)
│   └── issuer-routes.json      # Known off-Solana / issuer redemption clocks (e.g. Nest/Plume)
├── src/
│   ├── config/                 # env.ts, thresholds.ts
│   ├── clients/                # Typed API clients: coingecko.ts, kamino.ts, jupiter.ts, solana-rpc.ts
│   ├── receipts/               # recorder.ts — immutable SHA-256 JSON provenance receipts
│   ├── engine/
│   │   ├── types.ts            # FeasibilityCard, GateResult, Leaderboard, Replay types
│   │   ├── math.ts             # Loop APY, liquidation math, break-even borrow, exit coverage
│   │   ├── gates.ts            # Deterministic 3-gate evaluator + routing + cardHash
│   │   ├── gates.test.ts       # Unit tests (node:test via tsx)
│   │   ├── scanner.ts          # Full 52-market Kamino scanner (77 collateral reserves >= $100K)
│   │   ├── replay.ts           # Multi-asset 90-day historical replay (Kamino + CG OHLCV)
│   │   └── chains.ts           # 2-hop cross-market "Matryoshka" engine (currently hidden in UI)
│   ├── cli/                    # scan.ts, replay.ts
│   ├── scripts/                # day1-probe.ts
│   └── server/
│       └── ui-server.ts        # Zero-dependency HTTP server + optional Basic Auth + REST API
├── web/
│   └── index.html              # Complete frontend (HTML + CSS + JS, Backyard Dark Botanical theme)
├── out/                        # Generated leaderboard, 77 cards, replays, logos.json (gitignored)
├── receipts/                   # Raw SHA-256 API response archive (gitignored, excluded from Docker)
├── Dockerfile                  # Production image (pins pnpm@10.22.0)
└── fly.toml                    # Fly.io private preview deployment config
```

---

## 3. Commands

Always verify changes with `typecheck`, `test`, and `build`.

```bash
pnpm install             # Install dependencies
pnpm typecheck           # tsc --noEmit
pnpm test                # Run unit tests (tsx --test src/**/*.test.ts)
pnpm build               # Compile TypeScript -> dist/

# Data pipelines (require COINGECKO_API_KEY in env)
pnpm probe               # Run Day-1 probe script
pnpm scan                # Full Kamino scan -> out/leaderboard.json + out/cards/*.json
pnpm card -- --symbol ONyc        # Deep card probe (Jupiter quotes + OHLCV) for one symbol
pnpm replay                       # 90-day replay for default asset (ONyc)
pnpm replay -- --symbol syrupUSDC # 90-day replay for a specific symbol

# Web server
pnpm ui                  # Dev server via tsx (defaults: HOST=0.0.0.0, PORT=3000)
pnpm start               # Production server from compiled dist/server/ui-server.js
```

### HTTP Endpoints (`src/server/ui-server.ts`)

| Method & Path | Description |
| --- | --- |
| `GET /healthz` | Healthcheck (always unauthenticated) |
| `GET /` | Serves `web/index.html` |
| `GET /api/leaderboard` | Full 77-market leaderboard with token `imageUrl`s |
| `GET /api/cards/:cardId` | Full `FeasibilityCard` JSON |
| `POST /api/cards/:cardId/deep` | Live deep refresh (Jupiter quotes + CG OHLCV); persists to `out/` |
| `GET /api/replay?cardId=...` | 90-day replay for preset or any Kamino market (cached in `out/replays/`) |
| `GET /api/chains` | Matryoshka 2-hop cross-market chains (API active; tab hidden in UI) |
| `GET /api/receipts/:id` | Raw receipt JSON (falls back to sanitized card metadata when `receipts/` absent) |

---

## 4. Core Architecture & Non-Negotiable Invariants

1. **Deterministic Gate Engine (`src/engine/gates.ts`):**
   - Every market is evaluated across three gates: **Access**, **Entry**, and **Exit**.
   - **Strict routing rule** (from `config/thresholds.json`):
     - Any `BLOCKED` gate → `routing = "BLOCKED"`
     - `UNKNOWN` on **Access** or **Exit** → `routing = "WATCH"`
     - `UNKNOWN` on **Entry** (with Access & Exit passing/warning) → `routing = "HUMAN_REVIEW"`
     - Only `PASS`/`WARN` across all gates → `routing = "HUMAN_REVIEW"`
   - Every card produces a deterministic SHA-256 `cardHash`.
   - **Never invent numbers or override verdicts with an LLM.** An LLM may only produce optional narrative memos; all numbers, math, and verdicts come strictly from deterministic code and logged receipts.

2. **Honest Uncertainty:**
   - When data is missing or unverified, emit `UNKNOWN` and populate `whatWouldResolve` explaining what data would resolve it. Never silently default missing data to `PASS`.

3. **Solana RPC Is the Authority Source of Truth (`src/clients/solana-rpc.ts` & `src/engine/scanner.ts`):**
   - CoinGecko `/info` frequently returns `mint_authority: null` / `freeze_authority: null` (or string `"no"` — always parse via `cgAuthEnabled()`, never `Boolean(str)`) even when authorities are active on-chain.
   - Always cross-check against Solana RPC `getMultipleAccounts` (`jsonParsed`) to detect live `mintAuthority`, `freezeAuthority`, and **Token-2022 extensions** (`defaultAccountState`, `permanentDelegate`, `pausableConfig`, `transferHook`).

4. **Immutable Provenance Receipts (`src/receipts/recorder.ts`):**
   - Every external API call goes through a typed client wired to `ReceiptRecorder`, generating SHA-256 hashed receipt entries referenced on every card.

5. **Kamino Live Metrics:**
   - Kamino's `/reserves/metrics` summary can omit or lag `assetYieldApyPct` and `liquidationThreshold`. The scanner pulls the latest point from Kamino `metrics/history` to ensure accurate live yield and liquidation thresholds across all 77 reserves.

6. **External APIs & Attribution:**
   - **CoinGecko Pro Onchain API:** Base URL `https://pro-api.coingecko.com/api/v3`, auth header `x-cg-pro-api-key`.
   - **Mandatory attribution:** Keep `"Powered by CoinGecko API"` visible in the UI, API payloads (`attribution` field), and documentation wherever CoinGecko data is displayed.
   - **Jupiter Quote API:** `https://lite-api.jup.ag/swap/v1/quote` (standard exit probes at `$10K`, `$100K`, `$1M`).
   - **Kamino Finance API:** `https://api.kamino.finance`.

---

## 5. Web UI Conventions (`web/index.html`)

- **Design system:** Backyard Finance **Dark Botanical Theme** (`#0c0e0d` background, `#151916` cards, `#67b377` sage accent; fonts: `Newsreader` serif, `Inter`, `JetBrains Mono`).
- **Layout:**
  - Floating header with `Markets` and `90d Replay` (`Matryoshka` nav button stays `hidden` until explicitly re-enabled).
  - 4 featured hero cards (`nOPAL`, `syrupUSDC`, `ONyc`, `PST`).
  - Full-width 77-market table shown immediately (no mutually exclusive filter tabs; use Backyard-style multi-select dropdowns: `Status`, `Categories`, `Token Type`, plus `Hide stale` toggle).
  - **100% real token logos:** Loaded from `out/logos.json` + derivative fallback (`PT-*`, `sr*`, `aSOL`).
  - **Tooltips & exact dollar math:** Financial terms and formulas must have clear hover tooltips; simulators must show exact `$` amounts alongside `%`.
- **Flexbox gotcha:** In the right inspector drawer, keep `.drawer-body > * { flex-shrink: 0; }` so the 3-gate section never collapses or overlaps vertically.
- **Price Shock Simulators (Global & Per-Asset):**
  - Classify `FIAT_STABLE` (`USDC`, `USDT`, `PYUSD`, `USDS`, `USDe`, etc.) separately from `RWA_STABLE` and equities/alts so fiat stables anchor at `0%` shock.
  - Always account for **both** collateral shock and borrowed-asset shock using `primaryBorrowSymbol`:
    $$\text{shockedLtv} = \text{startLtv} \times \frac{1 + \text{borrowShock}/100}{1 + \text{collatShock}/100}$$
    Same-asset SOL-on-SOL markets (e.g., `rkuSOL`, `BSOL`, `INF`, `JITOSOL` in Jito, `MSOL` in Marinade) survive a SOL price drop and must not be falsely flagged as liquidated.
- **SVG Replay Charts:** Compute Y-axis ticks dynamically (`[0, Math.round(maxFree / 2), maxFree]`) rather than hardcoding `$1M`, which overlaps `$0` on `$40M+` markets.

---

## 6. Security & Deployment Rules

- **NEVER commit or hardcode secrets** (`COINGECKO_API_KEY`, `UI_AUTH_PASS`, `TELEGRAM_BOT_TOKEN`, `OPENAI_API_KEY`) in git, `out/`, `web/`, `config/`, or `fly.toml`.
- `.env` is gitignored and excluded via `.dockerignore`. Use `.env.example` for documentation and pass keys via environment variables or `fly secrets set`.
- Before committing or deploying, verify zero occurrences of `CG-` exist in tracked files or `out/`.
- **Basic Auth (`src/server/ui-server.ts`):** Controlled by `UI_AUTH_USER` + `UI_AUTH_PASS` using constant-time `timingSafeEqual`. Bypassed automatically for local dev when unset.
- **Fly.io (`rebonka-preview`):**
  - `Dockerfile` must pin `corepack prepare pnpm@10.22.0 --activate` (`pnpm@12` breaks `esbuild` build scripts).
  - Deploy updates with `fly deploy`. Scale/secrets managed via `fly secrets` and `fly scale`.

---

## 7. Verification Checklist

Before concluding any non-trivial change:
1. Run `pnpm typecheck && pnpm test && pnpm build` — all must exit `0`.
2. If `web/index.html` or `src/server/ui-server.ts` changed, verify rendered UI visually in a browser (check table logos, drawer layout, shock simulator math, replay chart, console errors = 0).
3. If `src/engine/` changed, add or update unit tests in `src/engine/*.test.ts`.
4. Confirm no API keys or secrets leaked into `src/`, `web/`, `config/`, or `out/`.

---

## 8. Roadmap Status

- **Stage 1 (Data clients, CoinGecko Pro Onchain, Kamino, Jupiter, Solana RPC, SHA-256 receipts):** Complete.
- **Stage 2 (Deterministic 3-gate engine, 77-market scanner, multi-asset 90d Replay, Interactive UI, Fly.io preview):** Complete.
- **Stage 3 (Next):**
  - MCP server (`preflight(asset, size)`) with `Expected Gain > Friction` check + official CoinGecko MCP setup.
  - Autonomous watcher (`pnpm watch`) using Kamino + CoinGecko Megafilter for state-flip alerts.
  - Real Kamino `simulateTransaction` (`@kamino-finance/klend-sdk` + Solana RPC, zero funds spent).
- **Stage 4 (Submission):** Public `README.md` with formulas & guardrails, clean public GitHub repo (zero keys in history), public demo URL, 3-minute demo video.
