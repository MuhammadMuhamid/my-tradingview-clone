# TradingView-Lite platform implementation notes

> Current repository ownership and cross-service architecture are authoritative
> in the root [README](../README.md) and [architecture document](../docs/ARCHITECTURE.md).
> This file retains implementation-stage history; where it disagrees, the
> current documents win.

Charting, canonical backtesting and live-alerting platform for the current SR
Trend, MA + R:R and MTF strategy families on Binance spot pairs, feeding the
separate execution bot without taking ownership of exchange credentials.

Trading Scene is Spot-only, including the native `/scanner` workspace. The
Scanner's Python service remains authoritative for its checklist, indicators,
confluence score and calibration; the browser reaches it only through the
authenticated, operation-specific `/api/scanner/*` Platform routes. Scanner
candles/metadata/calibrations use the `binance` exchange namespace, so legacy
`binanceusdm` state remains stored but cannot be read or validated as current
Spot state.

Scanner row actions reuse existing Spot workflows. Chart selects the exact
compact Spot symbol; Alert opens the existing level-alert review UI without
arming; Trade opens Manual Spot Trading V1 with symbol only and still requires
the normal review and explicit confirmation. Backtest stays unavailable because
the Platform has no exact Scanner-checklist strategy and calibration is not a
backtest.

## Architecture

```
platform/
├── docker-compose.yml     TimescaleDB (Postgres 16 + timescaledb extension)
├── backend/               Node.js + TypeScript + Fastify
│   └── src/
│       ├── config.ts          env config
│       ├── index.ts           bootstrap: migrate → serve
│       ├── db/
│       │   ├── pool.ts        pg pool (numeric → float parsing)
│       │   ├── migrate.ts     transactional migration runner
│       │   └── migrations/    001_init.sql — full schema + seeds
│       ├── types/             domain contracts shared by all stages
│       │   ├── market.ts      Candle, Interval, INTERVAL_MS
│       │   ├── strategy.ts    StrategyParams, StrategyModule contract
│       │   ├── backtest.ts    BacktestMetrics, TradeRecord, EquityPoint
│       │   └── alerts.ts      3Commas + custom-bot payloads (exact Pine formats)
│       ├── repositories/      SQL data access (candles, symbols, strategies, backtests)
│       └── api/               Fastify routes
├── screener/              Python Scanner calculation service + Spot cache
└── frontend/              Next.js native Chart/Scanner/Alerts workspaces
```

### Build stages
1. **Stage 1 ✅** — schema, types, repositories, REST API skeleton.
2. **Stage 2 ✅** — TypeScript port of `ma_riskreward_strategy.pine` + bar-by-bar
   backtest engine (`src/engine`). Pine-exact `ta` lib, MTF `request.security`
   merge, TV broker fill model. TV trade-diff harness in
   `platform/backend/scripts/diff_tv_trades.ts` (parity run deferred — see below).
3. **Stage 3 ✅** — Binance klines backfill + multi-pair kline WebSocket manager +
   live bar-close strategy runner + alert dispatcher (3Commas / custom-bot
   payloads, exact Pine formats) with retry + idempotent dedupe.
4. **Stage 4 ✅** — Next.js + lightweight-charts UI: live candle charts,
   grouped strategy-parameter forms, backtest results (metric tiles + equity
   curve + trade list + chart markers), deployment management + live alert
   telemetry. Proxies `/api` to the backend (no CORS). `frontend/`.
5. **Stage 5 ✅** — TradingView-style charting surface: drawing toolbar,
   symbol search, and a Pine Script editor with its own execution engine
   (see below).

### Stage 5 — charting surface

**Drawing tools** (`platform/frontend/lib/drawings.ts`, `platform/frontend/components/tv/Drawing*.tsx`).
A left icon rail with 22 tools grouped like TradingView's — trend line / ray /
extended line / arrow, horizontal + vertical lines, parallel channel,
pitchfork, fib retracement and trend-based extension, rectangle / ellipse /
triangle / path, freehand brush, text / callout / price label, and the
measurement set (measure, price range, date range, long & short position with
a live R:R readout) — plus magnet, lock, hide and delete-all toggles.

Drawings are stored as `{time, price}` anchors, never pixels, so they survive
pan, zoom, timeframe changes and history-depth changes; anchors may sit past
the last bar. Rendering is a canvas overlay synced to the chart's own scales
each frame. Pointer events are handled in the capture phase, so dragging a
drawing never pans the chart while clicks on empty space still do. Persistence
is per symbol in `localStorage`.

**Symbol search** — `GET /api/symbols/search` ranks every Binance spot pair
(exchangeInfo, cached 6 h) exact → prefix → substring, floating already-tracked
pairs and mainstream quotes. Picking an untracked pair registers it first, so
the chart can backfill it immediately. Opens from the symbol chip or `/`.

**Pine editor** (`platform/backend/src/pine/`, `platform/frontend/components/tv/PineEditor.tsx`).
Write a Pine v5 script, compile it, and add it to the chart: `overlay=true`
plots share the price pane, non-overlay scripts get stable independent panes,
supported line/step/area/histogram/column/circle styles retain gaps and dynamic
colours, and `plotshape` becomes markers. A `strategy()` script runs through
the same `Broker` and metrics as the built-in strategies. `input.*`
declarations become editable settings that replace the same indicator instance
on change. Scripts are saved in `pine_scripts`.

The engine is a real interpreter (lexer → parser → bar-by-bar evaluator), not
a translator. **`ta.*` calls are not reimplemented**: window functions slice a
node's history and call `platform/backend/src/engine/ta.ts` directly, and the recursive ones
(ema/rma/atr/rsi) use small state machines that `platform/backend/tests/pine.test.ts` asserts
equal to the array versions bar-for-bar. A script therefore agrees with the
platform's own strategies by construction.

Supported: `indicator`/`strategy`, `input.*`, `var`/`varip`, `:=`, history
`x[n]`, if/else (statement and expression), bounded `for`/`while`, user
functions (single-line and indented, including qualified parameters and
per-call-site series state), arrays, matrices, user-defined types and methods,
`switch`, the implemented `ta.*`/`math.*`/`str.*` surface, drawings and tables,
`plot`/`plotshape`/`plotchar`/`hline`, plot/hline `fill`, per-bar `bgcolor` and
`barcolor`, `plot.style_cross`, custom `plotcandle`/`plotbar`, colours, and
`strategy.entry`/`close`/`exit` with `position_size`/`position_avg_price`.
The TA subset includes `ta.mfi(series, length)`. `time()` supports chart-
timeframe session filtering with UTC/exchange and IANA timezones.

`request.security` is supported for a **constant** timeframe argument. A
capture pass runs the script once per referenced higher timeframe on that
timeframe's own bars, then aligns each result onto the chart's bars by
`feed.closeTime <= chart.closeTime` (binary search). This matches TradingView's
documented historical `barmerge.lookahead_off` boundary: a new HTF value appears
on the chart bar ending the HTF period, and `gaps_off` holds it until the next
HTF period ends. No feed value is visible before the bar that produced it has
closed.

Realtime developing HTF values are separate TradingView behavior and are not
synthesized by this historical interpreter path.

This is a documented subset, not full Pine compatibility. Maps, imports,
libraries, unsupported builtins, and `barmerge.lookahead_on` fail with a
line-numbered compatibility error. Gradient fills, visual `show_last`,
display-hidden fill endpoints, linefill/polyline, and session-filtered
`time()` on a timeframe other than the chart remain explicit unsupported
subsets; the runtime never substitutes a plausible-looking wrong series.

**Indicator library** (`platform/backend/src/pine/library.ts`). Ships built-in scripts —
Supertrend, Pivot Points (Traditional / Fibonacci / Woodie / Classic /
Camarilla), and the community set — addable per chart with editable inputs,
exactly like a user script. Sources are embedded in the module rather than read
from disk because `tsc` copies only TypeScript into `dist/`.

**Execution limits.** A Pine script is untrusted input. Chart runs execute in a
bounded worker thread with a heap ceiling, hard wall-clock termination,
concurrency/queue limits, and the interpreter limits below; the API/live-alert
event loop remains free (`platform/backend/src/pine/runInWorker.ts` and
`platform/backend/src/pine/interpreter.ts`):

| Limit | Value | Why |
|---|---|---|
| wall clock per run | 10 s (`PINE_TIME_BUDGET_MS`) | backstop for anything slow |
| total loop iterations | 20 M | nested loops otherwise blocked for minutes |
| `ta.*` length | 100 000 | a length sizes an allocation |
| history offset `x[n]` | 100 000 | same |
| `plot()` call sites | 64 | bounds output size |
| expression / block nesting | 200 | recursive descent would hit the JS stack |
| source size | 200 KB, 200 k tokens | bounds parse cost |
| bars per run | 120 000 | bounds the Binance backfill a request can trigger |

The declaration pass used by the editor's compile-on-keystroke gets a tighter
budget still (2 s, 1 M iterations).

### Chart alerts and mobile notifications

Separate from the live *trading* pipeline below: these fire notifications to a
phone, never orders. Four condition families share one table (`ma_alerts`),
one evaluator and one push path:

| Family | Watches | Armed from |
|---|---|---|
| `ma` | one SMA/EMA line (200/100/50/21/15) | 🔔 on the line, in the MA rail |
| `price` | a fixed price level | **+ Price** in the MA rail |
| `sr_zone` | nearest swing support / resistance | **Levels → Support / resistance** |
| `pivot_level` | one pivot level of a chosen family | **Levels → Pivot points** |
| `rsi` | RSI against a level, or against its own SMA | **Oscillators → RSI** |
| `macd` | MACD line against its signal, or zero | **Oscillators → MACD** |

Every family takes a mode (`near_above`, `near_below`, `touch`, `cross_up`,
`cross_down`), a percentage band for the "near" modes (default 0.2–0.5 %), a
trigger frequency (once / once per bar / once per bar close) and a cooldown.
Level alerts can be armed across 5m/15m/1h/4h in one action, creating one alert
per timeframe. `/alerts` is the cross-coin inventory: what is armed, what
fired, and whether it reached a device.

**Support/resistance zones** (`platform/backend/src/engine/srZones.ts`) come from confirmed swing
pivots, so a pivot at bar `i` is only knowable at `i + length` — the detector
never sees a level before the chart could have. **Pivot levels**
(`platform/backend/src/engine/pivotLevels.ts`) are computed from the last *completed* anchor period,
not the forming one, and are shared with the Pine indicator so the alert and
the drawn line can never disagree.

**Oscillators cross a reading, not a price.** `rsi` and `macd` compare the
indicator against its reference, so they offer only `cross_up`/`cross_down` —
there is no percentage band to offer, and MACD's zero reference makes a
percentage undefined outright. Distance is therefore reported in indicator
units: an RSI of 55 against the midline is *5 points* away, and printing that
as "5%" would read as a move in the market. RSI defaults to length 50 against
the 50 line, with an RSI-based SMA 14 as the alternative reference; MACD
defaults to 12/26/9. `macdFast` must stay below `macdSlow` — inverting them
flips the oscillator's sign, so every "crosses above" would report what a
reader sees as a downturn. The API, the domain validator and a database CHECK
each refuse it.

**Trend gates on level alerts.** `sr_zone` and `pivot_level` accept two
optional preconditions: RSI(length) above/below a level, and the close
above/below a moving average. "Tell me when price approaches 1h support, but
only while 1h RSI 50 is above 50 and price holds the 1h EMA 200" is one alert,
not two to correlate by hand. Both are measured on the alert's **own** symbol
and timeframe, on the same bar as the level test.

A gate can only ever subtract — it never fires anything itself, and it cannot
turn an untriggered level event on. It suppresses the notification only: the
cross state is still recorded, because a gate that withheld the side as well
would leave stale state that fires spuriously the moment the gate opens. And it
**fails closed** — an RSI still warming up is not "trend up", so an unresolved
gate blocks rather than passes.

Delivery is Web Push (VAPID, service worker, installable PWA). Notification
text names the timeframe, the level and the distance, e.g.
`Price is 0.26% below Fibonacci R2 at 106.6013 (1d pivots, last 106.32)`.

### Live pipeline (Stage 3)

```
active deployments ─▶ subscribe kline streams (wss://stream.binance.com:9443)
   bar close ("x":true) ─▶ upsert candle ─▶ evaluate strategy on the closed bar
   ─▶ persist runtime_state ─▶ build payload ─▶ POST to bot (retry) ─▶ log alert
```

- **Signals fire on confirmed bar close** — the mode the strategy header
  recommends for live (`useBarConfirm` + `ordersOnConfirmedBar`); deterministic,
  non-repainting. The bot does the real fills; the platform only decides.
- **Payloads are frozen contracts** — custom-bot
  `{secret, action, symbol, quote_order_qty, dedupe_key:"L-<bar>-<time>"}` /
  `{…, dedupe_key:"X-…"}`, and the 3Commas signal-bot JSON. Your bot is unchanged.
- **Crash-safe** — `runtime_state` (position, stops, streaks) is persisted per
  bar; a restart resumes active deployments and gap-fills missed bars via REST.
- **Idempotent** — a repeated `dedupe_key` is skipped, so a reconnect never
  double-fires an order.
- **Bounded candle integrity** — REST batches, requested bounded series, and
  each backfill/live close boundary report timestamp duplicates/order/gaps,
  OHLC and numeric validity, Spot symbol/timeframe identity, and deterministic
  timeframe-derived freshness. Forming bars are not mistaken for gaps. Invalid
  candles are rejected; missing candles are reported, never fabricated or
  interpolated. `/api/ops/status` reads incremental feed-health evidence rather
  than rescanning history.

Set `WORKER_ENABLED=false` / `LIVE_RUNNER_ENABLED=false` to run the API alone.

## Run it

```bash
# 1. Database — local Postgres 16 cluster (no Docker on this machine)
cd platform
scripts/db.sh init         # first time only (creates .pgdata, starts on :5433)
scripts/db.sh start        # subsequent starts
# (Docker alternative: `docker compose up -d` — same schema, port 5433)

# 2. Backend
cd backend
cp .env.example .env       # defaults match the local cluster
npm install
npm run dev                # http://localhost:4000 (migrates on boot; runs the
                           #   backtest worker + live runner)

# 3. Frontend
cd ../frontend
npm install
npm run dev                # http://localhost:3000 (proxies /api → :4000)
```

**Node.js.** Use Node 22 or 24 LTS (the hosted image runs Node 20). Node 26.0
miscompiles engine code with its V8 Maglev tier: a run's stored data
fingerprint could name the wrong bars (OWNER17:CMP-06 review H1). Every backend
script therefore starts node with `--no-maglev` (`npm run dev|start|test|compute-device`,
the launchd plist), and `platform/backend/src/index.ts` / `platform/backend/src/compute/deviceMain.ts` turn Maglev off
themselves on Node 26 when started another way; the start-up log names the Node
version and whether Maglev is off. The flag cannot go in `NODE_OPTIONS` (Node
refuses it there): pass it on the node command line, before `--import tsx`.

**Engine identity (OWNER17:CMP-06 recheck R1).** A computer may run research
for a server only when both run the same engine code. The identity is a hash of
the engine's TypeScript source (`src/engine/**`); `npm run build` records it, with
a hash of the compiled files, in `engine-identity.json` under `dist/engine/`, so a built
server (`node dist/index.js`) and a computer running from source
(`npm run compute-device`) of the same commit agree. Built files changed after
the build are vouched for by nothing and are refused. The Pine engine
(`src/pine/**`, plus the native engine's identity) is identified the same way
(its own `engine-identity.json` under `dist/pine/`, OWNER17:CMP-10); a computer takes Pine search
settings only when its Pine identity is the server's.

**Upgrading a local install (OWNER17:CMP-06).** Research now runs on a server
only when `COMPUTE_EXECUTION=local` is set; a server started with
`NODE_ENV=production` and no setting is hosted control only and runs no research
(runs wait for an enrolled computer). A launchd plist rendered before this change
has no `COMPUTE_EXECUTION` and no `--no-maglev`: re-render it
(`platform/scripts/install-launchd.sh`), or add
`<key>COMPUTE_EXECUTION</key><string>local</string>` to its
`EnvironmentVariables` and `<string>--no-maglev</string>` right after the node
path in `ProgramArguments`, then `launchctl unload`/`load` it.

**Your computers run your research (OWNER17:CMP-08).** Full guide — versions, supported
systems, states, troubleshooting and the two-computer owner test: [`docs/COMPUTE_HELPER.md`](../docs/COMPUTE_HELPER.md).
Connect a computer in
Trading Scene → Research → Computers (a fresh confirmation; the key is shown
once). On that computer, save the key in a file only you can read
(`chmod 600`, e.g. `~/.trading-scene/device-token`), then from
`platform/backend`:

    TRADING_SCENE_URL=https://<your site> TRADING_SCENE_DEVICE_TOKEN_FILE=$HOME/.trading-scene/device-token npm run compute-device

To keep it working with no browser page or Terminal open, install it as a
service for your user (never system-wide, no sudo):

    platform/scripts/compute-device-service.sh install --url https://<your site> --token-file "$HOME/.trading-scene/device-token"
    platform/scripts/compute-device-service.sh status | stop | start | uninstall
    platform/scripts/compute-device-service.sh render --url …   # print the service file only; --dry-run on any command

macOS gets a launch agent (`~/Library/LaunchAgents`, log in
`~/Library/Logs/TradingScene/compute-device.log`); Linux and WSL with systemd
get a user unit (`~/.config/systemd/user`; `loginctl enable-linger` keeps it
running while logged out). Elsewhere run `npm run compute-device` under any
process manager. A Windows helper is not provided yet (deferred). Stopping is
graceful: no new work; a run in progress gets 10 s
(`COMPUTE_DEVICE_STOP_GRACE_MS`) to finish and upload, otherwise it goes
straight back to the queue. The service file holds the key file's path, never
the key. Research → Optimize shows, for each search, its stage in words, the
last update, which computers are online and actually working on it, with their
last CPU and memory reading (reported at most every 15 s).

**Less data over the wire, and memory pressure (OWNER17:CMP-11).** A computer
keeps the price-history columns it was already sent, in memory
(`COMPUTE_DEVICE_INPUT_CACHE_MB`, default 64; 0 keeps none; at most 1024), so
the next setting of the same search arrives without them (measured on a
synthetic 72-setting search: 846 MB → 12 MB). Each rebuilt input is checked
against the run's hash before it runs; one that does not match is handed back
and sent whole, and after two such failures the computer stops reusing for the
rest of its run. The memory reading includes available memory, swap and the
operating system's own memory-pressure level (macOS kernel level, Linux PSI;
"not reported" elsewhere); while it is critical the computer takes no new run.

**What runs on your computers (OWNER17:CMP-10).** Backtests, built-in and Pine
settings searches, and Stress windows. The server still reads and packs the
history each run needs (a computer has no database or provider access), and
for a Pine setting runs the script's 2-second declaration check, as the editor
does on save; the simulation and the Pine strategy run happen on the computer.
Each run is sized against the computer that takes it: the runner reports the
heap one run may use there (`NATIVE_WORKER_HEAP_MB`, `PINE_WORKER_HEAP_MB` on
that computer); a run larger than that is handed back for a larger computer of
the account and the run's page says so; when every reporting computer is too
small, the run is refused when it is submitted. One run's history read is
bounded by the server's own `SEARCH_MAX_CANDLES_PER_BACKTEST`, as on a local
install. Research recipes (search, walk-forward, holdout, replay) still run
only on the Research service of the computer Trading Scene is installed on; a
hosted-control-only server refuses to start them (`hosted_control_only`).

**Optional local monitor (mission §7.5).** Nothing here is needed for ordinary
operation. For process-level detail on the Mac that runs the Research service
(worker slots, logs, Compute Helper leases, CPU/RAM pressure), the existing
Research controller views stay available at its loopback address (Research
repo, `python3 -m backtester`; linked as "Advanced research" on Research →
Backtest for the administrator). It is not a second place to submit work.

Open http://localhost:3000 — three pages: **Chart** (live Binance candles),
**Backtests** (configure/run, metrics + equity curve + trade list + markers),
**Live & Alerts** (deploy a strategy, watch alert telemetry).

**Running the execution bot on the same Mac.** The bot's own `.env.example`
also defaults to `PORT=4000`, so it collides with the backend started above.
The bot is the side that moves: give it `PORT=4001`,
`PUBLIC_URL=http://localhost:4001`, and repoint the bot frontend's dev proxy at
4001. This Platform keeps 4000 and keeps its
`MANUAL_TRADING_BOT_URL=http://localhost:4001` default, which already assumes
that layout. This is worth getting right rather than discovering later: the
endpoints behind that URL are the real-money manual Spot order path and the
Shariah installation-floor push, so a Platform pointed at the wrong port either
fails every manual order or reports the Shariah floor as unknown instead of
armed.

## API (Stage 1 surface)

| Method | Path | Purpose |
|---|---|---|
| GET | `/health` | cheap application-process liveness (no dependencies) |
| GET | `/readyz` | application readiness: DB connectivity + shipped migrations |
| GET | `/api/ops/status` | cheap operational feed state, including candle-integrity issues and completed-bar age |
| GET | `/api/symbols` | list tracked pairs (`?active=true`) |
| GET | `/api/symbols/search?q=zec&quote=USDT` | search every Binance spot pair |
| POST | `/api/symbols` | add a pair `{symbol, baseAsset, quoteAsset}` |
| PATCH | `/api/symbols/:symbol` | enable/disable `{isActive}` |
| GET | `/api/symbols/:symbol/candles?interval=5m&limit=1000` | stored OHLCV |
| GET | `/api/strategies` | list strategy modules (seeded: `ma_rr_v9`) |
| GET/POST | `/api/strategies/:key/configs` | parameter presets per coin |
| GET/PATCH/DELETE | `/api/configs/:id` | manage one preset |
| POST | `/api/backtests` | queue a run (async worker executes it) |
| GET | `/api/backtests` `/:id` `/:id/trades` | results + trade list |
| POST | `/api/data/backfill` | fetch+cache klines and return bounded integrity `{symbol, interval, start, end}` |
| POST | `/api/data/ensure` | ensure coverage without refetching |
| POST | `/api/data/sync-filters` | sync tick/step/minNotional `{symbols:[]}` |
| GET/POST | `/api/layouts` | server-persisted chart layouts (POST upserts by name) |
| GET/PATCH/DELETE | `/api/layouts/:id` | manage one layout |
| POST | `/api/layouts/sync-deployments` | ensure every coin with a saved alert has a layout named after it |
| POST | `/api/deployments` | create a live deployment (paused) |
| GET | `/api/deployments` `/:id` | list / inspect deployments |
| PATCH | `/api/deployments/:id` | edit an alert (buy amount, webhook, secret, delivery) |
| POST | `/api/deployments/:id/activate` `/pause` | start / stop live streaming |
| DELETE | `/api/deployments/:id` | remove a deployment |
| GET | `/api/deployments/:id/alerts`, `/api/alerts` | fired-signal + delivery log |
| GET/POST | `/api/pine` | saved Pine scripts (POST upserts by name) |
| GET/PATCH/DELETE | `/api/pine/:id` | manage one script |
| POST | `/api/pine/compile` | parse + declarations only → metadata, inputs, errors |
| POST | `/api/pine/run` | execute over real candles → plots, shapes, trades, metrics |

## Notes

- **Timestamps** are UTC everywhere; candles use Binance epoch-ms natively.
- **Params as JSONB**: the v9 strategy has ~150 Pine inputs — presets store
  only overrides; the engine fills defaults.
- **Backtests snapshot params** at queue time, so editing a preset never
  rewrites old results.
- **TimescaleDB optional**: `001_init.sql` converts `candles` to a hypertable
  only when the extension exists; plain Postgres works identically.
- **Alert formats are frozen contracts** copied from the Pine source
  (`f_bot_json_buy` / `f_bot_json_sell_exit`) and
  `3commas_alert_message_template.json` — see `platform/backend/src/types/alerts.ts`.

## Security

The controls this codebase relies on, and where they live. Each is asserted by
a test, so a regression fails the suite rather than being noticed in
production.

| Control | Where | Note |
|---|---|---|
| Session auth | `platform/backend/src/security/session.ts` | HMAC-signed HttpOnly cookie, 90-day sliding. A token is only valid for the *currently configured* username — these are stateless, so there is no revocation list. |
| Default-deny gate | `api/server.ts` | One `onRequest` hook guards every route; a new endpoint is protected by omission, not by remembering. `PUBLIC_PATHS` is the whole exception list. |
| Fail-closed config | `config.ts` | Refuses to boot on a missing password hash, a short or placeholder session secret, a weak encryption key, or an empty webhook allowlist. An app that only *looks* protected is worse than one that will not start. |
| Sign-in rate limit | `platform/backend/src/security/rateLimit.ts` | Only `POST /api/auth/login` is throttled: each attempt costs ~100 ms of scrypt on the live runner's event loop. |
| Secrets at rest | `platform/backend/src/security/secrets.ts` | AES-256-GCM for webhook secrets and bot uuids; payloads and receiver response bodies redacted before storage. |
| Outbound allowlists | `platform/backend/src/alerts/dispatcher.ts`, `platform/backend/src/alerts/webPush.ts` | Both webhook URLs and push endpoints are HTTPS-only, port 443, no embedded credentials, host on an allowlist. Push endpoints are re-checked at send time, not only at subscribe time — stored rows predate the rule. |
| Untrusted Pine | `platform/backend/src/pine/runInWorker.ts` | A real interpreter (no `eval`, no `new Function`), run in a worker thread under a wall-clock budget and a heap cap, terminated when either is exceeded. |
| No XSS sinks | `platform/frontend/tests/noUnsafeSinks.test.ts` | The frontend CSP needs `'unsafe-inline'` for Next's bootstrap, so the *actual* control is having no `dangerouslySetInnerHTML` / `innerHTML` / `eval`. That is asserted, not assumed. |
| Open-redirect guard | `platform/frontend/lib/safeRedirect.ts` | `?next=` is decoded before judgement and must be a same-origin absolute path. |
| Live-order test | `api/routes/deployments.ts` | `LIVE_TEST_ENABLED` (default off) + confirmation phrase + paused deployment + custom delivery + $20 ceiling. |

**Known and accepted.** Sessions cannot be revoked before expiry (single-admin
app, no session store); only sign-in is rate-limited, so an authenticated
operator can still make expensive requests; the CSP cannot forbid inline script
without giving up static prerendering.

**Operational.** `platform/deployment/aws/update-app.sh` keeps only the five most recent
`.env.bak-*` files — each is a full copy of the live database URL, encryption
key, session secret and admin hash, so an unbounded pile of them is just more
copies of the credentials to steal.
