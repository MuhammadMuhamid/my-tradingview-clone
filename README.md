# Trading Scene Platform — canonical workstation and decision authority

This is the current Trading Scene workstation: charting, watchlists, screener,
alerts, research integration and the canonical multi-asset backtesting engine.
**Platform decides; it does not place exchange orders.** The Bot repository is
the separate execution boundary.

## V3 market and capability status

The canonical V3 engine covers crypto spot, crypto derivatives, U.S.
stocks/ETFs, FX, dated futures and continuous futures rolls. Read-only provider
adapters and fixture contracts are present for the providers listed in the
V3 owner handoff, which is kept with the release evidence outside this
repository. Alpaca, OANDA,
IBKR and other external authenticated/data-entitlement boundaries are
`UNVERIFIED_DISABLED` in this local workspace; no credentials, subscriptions,
paper/demo/testnet handshakes or production execution are claimed.

The current live deployment and Scanner workflows remain Binance Spot-scoped.
The canonical engine and provider capability model must not be read as an
assertion that non-Binance markets can place orders.

Orders are placed by a separate service, the execution bot
([`2ms-muzammil/trading-scene-bot`](https://github.com/2ms-muzammil/trading-scene-bot)), which is the only component that holds
exchange credentials. Keeping the two apart is deliberate and is not to be
merged — see [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

> **This is a live-trading system.** Any change to live evaluation, alerting,
> deployments, secrets, position state or the webhook contract is
> production-sensitive. Read [docs/WEBHOOK-CONTRACT.md](docs/WEBHOOK-CONTRACT.md)
> before touching either side of it.

## Repository architecture

| | |
|---|---|
| Live platform + canonical backtest engine | [`2ms-muzammil/trading-scene-platform`](https://github.com/2ms-muzammil/trading-scene-platform) — **this repository** |
| Separate research + optimizers | [`2ms-muzammil/trading-scene-research`](https://github.com/2ms-muzammil/trading-scene-research) — consumes this repository's canonical engine through `PLATFORM_BACKEND` |
| Exchange execution + Binance credential owner | [`2ms-muzammil/trading-scene-bot`](https://github.com/2ms-muzammil/trading-scene-bot) — receives webhooks and places orders |

These are the owner's private canonical repositories. Mahamid's original
repositories are retained as the `mahamid-upstream` remote for collaboration
and handoff. Production is deployed from Mahamid's copies,
`MuhammadMuhamid/my-tradingview-clone` and `MuhammadMuhamid/3commabotclone`
([OPERATIONS §10](docs/OPERATIONS.md)).

## Layout

| Path | What it is |
|---|---|
| `platform/frontend` | Next.js chart application: candles, 25 drawing tools, indicators, a Pine editor, layouts, alerts. |
| `platform/backend` | Fastify API, strategy engines, backtester, Binance data pipeline, live runner, alert dispatch, Postgres access. |
| `platform/deployment` | AWS deployment scripts. Run by the owner only; nothing here is executed by CI. |
| `docs` | Source-of-truth documentation. Start at `docs/README.md`; machine-checked by `scripts/ci/check-docs.sh`. |
| `scripts` | Repository tooling, including the CI hygiene checks. |
| the optimizer trees | Live in the [research repository](https://github.com/2ms-muzammil/trading-scene-research) under `research:trees/`. Each owns a `tree.json` the application routes through. Point `OPTIMIZER_ROOT` at that checkout to serve them; with no trees present the optimizer API reports an empty registry rather than failing. |
| the retired research archive | Also in the research repository, under `research:legacy/`. Nothing there runs, and no live code path may depend on it. |

## Local development

**Setting up a machine (Windows/WSL2, Linux or macOS)?** Follow
[docs/DEVELOPING.md](docs/DEVELOPING.md): prerequisites and versions, clone
layout for all three repositories, configuration, test-database isolation,
worktrees, and what not to touch.

Requires Node 22+ and a PostgreSQL/TimescaleDB instance for anything that
touches the database, including the backend's database-backed tests.

```bash
# backend
cd platform/backend
npm ci
npm run lint        # eslint over src, tests and scripts, zero warnings tolerated
npm run typecheck   # tsc --noEmit for src, scripts and tests
npm test            # node:test with tests/test.env; no network; *Db tests need PostgreSQL (below)
npm run build       # tsc
npm run verify      # all four, in order

# frontend
cd platform/frontend
npm ci
npm run lint
npm run typecheck
npm test            # test:unit, then test:dom (the DOM harness)
npm run build       # next build
npm run verify
```

`npm test` loads `platform/backend/tests/test.env`, which holds non-secret
fixture values only. Never point it at a real database or a real key.

**Database-backed tests** need a PostgreSQL 16 server at `DATABASE_URL`.
`tests/test.env` points at
`postgres://platform:platform@127.0.0.1:5433/platform_test`, which is the
`docker compose` database below.

- Most of them, such as `tenUserIsolationDb`, `sessionGatePathDb`,
  `botControlDb` and `journalManualDisabled`, drop and create their **own**
  database: that URL's database name plus a suffix, for example
  `platform_test_bot_control`.
- Without a reachable server they skip locally and name the reason. With `CI`
  set they fail instead. CI provides PostgreSQL 16 on 5433.
- `shariahUniverseDb` drops and recreates the configured database itself, and
  fails when no server answers.

**One database prefix per checkout.** Two checkouts or worktrees that run the
suite against the same server at the same time would drop each other's
databases. Give each its own prefix through `DATABASE_URL`, which takes
precedence over the value in `--env-file`:

```bash
DATABASE_URL=postgres://platform:platform@127.0.0.1:5433/platform_test_<checkout> npm test
```

**The cross-repository test** (`platform/backend/tests/crossRepositoryRealization.test.ts`) compares
the vendored webhook contract with a Bot checkout byte for byte, and runs the
real Bot outbox against this receiver. It finds a sibling `bot/` checkout by
itself, or uses `TRADING_SCENE_BOT_ROOT`. The loopback half also needs
`npm ci` in that Bot's `backend`. Otherwise each half skips with its reason.

```bash
TRADING_SCENE_BOT_ROOT=/path/to/bot \
  node --no-maglev --env-file=tests/test.env --import tsx --test tests/crossRepositoryRealization.test.ts
```

`platform/scripts/release.sh gate --peer-bot-root /path/to/bot` runs it as part
of the release gate ([OPERATIONS §7](docs/OPERATIONS.md)).

Bringing up the database and running migrations:

```bash
cd platform
docker compose up -d          # Postgres/TimescaleDB on :5433
cd backend && npm run migrate
```

## Configuration

Copy `platform/backend/.env.example` and fill it in. Every variable is described
there. Authentication fails closed: with `AUTH_ENABLED` unset or `true`, the
backend refuses to start unless `ADMIN_PASSWORD_HASH` and a 32-character
`SESSION_SECRET` are present. Generate the hash with `npm run hash-password`.

No credential value belongs in this repository. `scripts/ci/scan-secrets.sh`
runs in CI and fails the build on credential-shaped literals in tracked source;
it reports file and line only, never the value.

## Documentation

| Document | Subject |
|---|---|
| [docs/README.md](docs/README.md) | **Start here.** Current architecture, operations, security and release guides. |
| [docs/DEVELOPING.md](docs/DEVELOPING.md) | Setup, run/test/build commands, worktrees, taking over development. |
| [docs/SAFETY_POLICY.md](docs/SAFETY_POLICY.md) | The one page of current trading-safety behaviour: dry run, halts, daily-loss exits, Shariah gate, MCP limits. |
| [docs/CLAUDE_CHAT_BRIEF.md](docs/CLAUDE_CHAT_BRIEF.md) | One file to give Claude chat when writing change prompts. |
| [platform/deployment/aws/BOT-DEPLOY.md](platform/deployment/aws/BOT-DEPLOY.md) | Deploying the execution Bot and connecting production to it. |
| [docs/FINAL_SYSTEM_GUIDES_INDEX_2026-10-11.md](docs/FINAL_SYSTEM_GUIDES_INDEX_2026-10-11.md) | *Historical.* Accepted release documents of 2026-10-11: Backtester, Shariah and Compute Helper system guides, and the release acceptance report. |
| [docs/TRADING_SCENE_UI_UX_CONTRACT.md](docs/TRADING_SCENE_UI_UX_CONTRACT.md) | The authority on how the product looks and behaves. |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | What each system owns, and how a signal reaches an order. |
| [docs/WEBHOOK-CONTRACT.md](docs/WEBHOOK-CONTRACT.md) | The cross-repository payload contract, versioned. |
| [research/docs/COST-MODELS.md](https://github.com/2ms-muzammil/trading-scene-research/blob/main/docs/COST-MODELS.md) | The cost model each research tree actually ran (research repository). |
| [docs/ALERTS.md](docs/ALERTS.md) | Notification alerts: all sixteen condition families, the trend gates, and the four frequency modes. |
| [docs/CANDLE-PERFORMANCE.md](docs/CANDLE-PERFORMANCE.md) | Candle and chart loading: what was measured, and what was not. |
| [docs/WEB-QA.md](docs/WEB-QA.md) | Desktop and mobile browser QA: what was exercised, and what was not. |
| [docs/OPERATIONS.md](docs/OPERATIONS.md) | The operator console, the halt control, paper mode, testnet, and what has never been verified here. |
| [research/docs/RESEARCH-METHODOLOGY.md](https://github.com/2ms-muzammil/trading-scene-research/blob/main/docs/RESEARCH-METHODOLOGY.md) | How a research result may and may not be selected (research repository). |
| [docs/REMEDIATION-LEDGER.md](docs/REMEDIATION-LEDGER.md) | Every finding of the 2026-08-23 audit and its disposition. Generated — do not hand-edit. |
| [docs/SECURITY-AUDIT-2026-08-31.md](docs/SECURITY-AUDIT-2026-08-31.md) | A later, separate audit: an SSRF fix, two corrections to earlier claims, and the AWS cost answer. |
| `BACKTESTING_SYSTEMS.md` (backtesting repository) | Metric definitions and per-tree research notes. |
| `OPTIMIZATION_SYSTEM_BLUEPRINT.md` (backtesting repository) | Optimizer design. Contains figures superseded by the backtesting repository's `backtesting:docs/COST-MODELS.md`. |
| `CLAUDE_HANDOFF.md` | *Historical* handover (2026-07). Parts of it describe directories and deployments that no longer match this checkout; treat `docs/` as authoritative where they disagree. |
| `docs/archive/` | Superseded campaign handoffs (2026-09-18), kept for history. The final documents above replace them. `docs/README.md` states every document's status. |

## What CI does, and what it must never do

CI installs dependencies, lints, typechecks, tests and builds. It does not
deploy, does not hold AWS credentials, does not reach an exchange or a webhook,
does not read a production database, and does not run optimizers or backtests.

Three repository-hygiene checks run beside them, each one guarding a fix so it
cannot quietly come back:

| Check | Refuses |
|---|---|
| `scripts/ci/scan-secrets.sh` | Credential-shaped literals in tracked source. Reports file and line, never the value. |
| `scripts/ci/check-docs.sh` | Broken internal Markdown links and missing repository file citations in current docs. Research cost/registry/search-space checks run in the research repository. |
| `scripts/ci/check-repo-hygiene.sh` | An absolute home directory in tracked source, TradingView login automation, a browser remote-debugging port, a live code path depending on the research archive, and a tree re-declaring its own GA driver or objective. |

`python3 scripts/ledger/render.py --check` fails when the rendered ledger and
its JSON source disagree.
