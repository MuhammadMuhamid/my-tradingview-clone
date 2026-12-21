# Connecting an MCP client (Claude Code, OpenAI Codex CLI, others)

Trading Scene ships a local MCP server (`platform/backend`, `npm run mcp`, server name `trading-scene`, version 0.6.0).
Your MCP client launches it as a child process over **stdio**; the server calls the Trading Scene API with a
**connection key** that belongs to one account and carries only the abilities ticked when it was created.
It never listens on a port, and it cannot place orders, run the Bot, change Shariah settings or see another account.

## Quick start (about 3 minutes)

1. **Key.** Trading Scene → **Profile → Connected applications** → choose abilities (Look-only by default) →
   confirm with your password. Save the key (shown once) to a file only you can read:
   `(umask 077; mkdir -p ~/.trading-scene && pbpaste > ~/.trading-scene/mcp-token)`
2. **Smoke test** (no client needed), from `platform/backend`:
   `TRADING_SCENE_TOKEN_FILE=~/.trading-scene/mcp-token TRADING_SCENE_URL=<URL> npm run mcp:smoke` → `all 6 checks passed`.
3. **Add it to your client** — Claude Code: `claude mcp add trading-scene -e TRADING_SCENE_TOKEN_FILE=… -e TRADING_SCENE_URL=<URL> -- npm --silent --prefix "<BACKEND>" run mcp`;
   Codex: the same with `codex mcp add trading-scene --env … --env … -- npm --silent --prefix "<BACKEND>" run mcp`.
4. **Ask:** *"Use trading-scene: ts_whoami, then market_search for BTC."* You get your account and canonical ids.
5. **Revoke** any time in Profile → Connected applications; the next call answers `PERMISSION_DENIED`.

`<BACKEND>` = absolute path of your `platform/backend`. `<URL>` = the **backend** address: `http://127.0.0.1:4000`
by default, `http://127.0.0.1:4100` on the local preview stack. Trading Scene must be running.

---

## Reference

<details><summary><b>Transports, key file and network rules</b></summary>

| Transport | Status |
|---|---|
| stdio (client launches `npm run mcp`) | **Supported and tested** — SDK client journeys, `npm run mcp:smoke`, and a real Codex CLI session (below) |
| Streamable HTTP / SSE (remote MCP URL) | **Not offered.** A remote endpoint would need its own auth, origin checks and rate limits (owner decision). |
| Resources / prompts | Not offered (tools only). |

* The server refuses a key file readable by group/others (`chmod 600`), and plain `http` to anything but
  `127.0.0.1`/`localhost` (use `https` for a remote Platform). The key is never printed and never put in a client config.
* MCP SDK `@modelcontextprotocol/server`/`client` 2.5.0 installed (2.6.0 is published; upgrade not done — D-8, owner).
</details>

<details><summary><b>Claude Code</b></summary>

```sh
claude mcp add trading-scene \
  -e TRADING_SCENE_TOKEN_FILE="$HOME/.trading-scene/mcp-token" -e TRADING_SCENE_URL=<URL> \
  -- npm --silent --prefix "<BACKEND>" run mcp
claude mcp list          # expect: trading-scene … Connected
```
Same stdio entry the SDK journeys and smoke test drive; the Claude Code app itself was not driven (to leave the
developer's own config untouched).
</details>

<details><summary><b>OpenAI Codex CLI — config, verification, one-off smoke</b></summary>

Command form (writes `~/.codex/config.toml`):
```sh
codex mcp add trading-scene \
  --env TRADING_SCENE_TOKEN_FILE="$HOME/.trading-scene/mcp-token" --env TRADING_SCENE_URL=<URL> \
  -- npm --silent --prefix "<BACKEND>" run mcp
codex mcp get trading-scene --json
```
Or in `~/.codex/config.toml` (absolute paths; `~`/`$HOME` are not expanded in TOML):
```toml
[mcp_servers.trading-scene]
command = "npm"
args = ["--silent", "--prefix", "/absolute/path/to/platform/backend", "run", "mcp"]
env = { TRADING_SCENE_TOKEN_FILE = "/absolute/home/.trading-scene/mcp-token", TRADING_SCENE_URL = "http://127.0.0.1:4100" }
# optional: startup_timeout_sec = 60   tool_timeout_sec = 60
```

**Verified 2026-12-21 (R26) — a real Codex session called Trading Scene tools:** `codex-cli 0.177.4`, `codex exec
--sandbox read-only`, the stanza above passed as `-c` overrides, a Look-only key on a local backend. Codex listed the
19 Look-only tools, then made exactly two calls — `market_candles` (Coinbase BTC-USD 1h) and `analysis_news` (3
headlines) — and reported the values; the read-only tools ran without an approval prompt (approval `on-request`).
The key was then revoked (next call 401).

* **`codex exec` startup race:** in a one-off `codex exec` the first turn can start before the server is up, and the
  model then says the tools are missing. Add `-c mcp_servers.trading-scene.required=true` for that run (Codex then
  waits for the server, and fails if it cannot start). Do **not** put `required = true` in your normal config: every
  Codex session would then fail whenever Trading Scene is not running. The interactive `codex` picks the tools up once started.
* Never run this test through a `codex --yolo` alias / `--dangerously-bypass-approvals-and-sandbox`: keep approvals on.

One-off smoke (changes no config file):
```sh
command codex exec --sandbox read-only --skip-git-repo-check --ephemeral \
  -c 'mcp_servers.trading-scene.command="npm"' -c 'mcp_servers.trading-scene.required=true' \
  -c 'mcp_servers.trading-scene.args=["--silent","--prefix","<BACKEND>","run","mcp"]' \
  -c 'mcp_servers.trading-scene.env={TRADING_SCENE_TOKEN_FILE="<KEYFILE>",TRADING_SCENE_URL="<URL>"}' \
  "Use only the trading-scene MCP server: call market_candles for instrument:v1:COINBASE:spot:BTC:USD:USD:spot, interval 1h, limit 2, and report the last close."
```
</details>

<details><summary><b>What the tools can and cannot do (inventory)</b></summary>

| Ability (Profile choice) | Tools |
|---|---|
| Look only (19) | `ts_whoami`, `ts_health`, `market_search`/`candles`/`instrument`, `chart_list_layouts`/`chart_get`, `watchlist_list`, `drawings_list`, `alert_list`, `study_search`, `script_list`/`get`/`compile`, `analysis_technicals`/`seasonality`/`reference`/`history`/`news` |
| See my research results | `research_list`/`get`/`limits`/`strategies`/`markets`, `stress_list`/`get`, `compute_status` (own computers), **`recipe_results`** (own kept recipe results, R26) |
| Run research | `research_start` (built-in strategy **or** one of my Pine `strategy()` scripts via `pine_script_id`, R26), `research_cancel`, `script_run` |
| Look and edit / Draw / layouts / watchlists / alerts | `script_save`, `study_apply`, `layout_update`, `drawing_*`, `watchlist_*`, `alert_*`, `change_undo` — each re-checked at commit with the revision read |
| See Shariah status | `shariah_status` (read only) |
| **Never** | orders or any trading, Bot control, starting/stopping research **recipes**, connecting/disconnecting computers, Shariah Mode/review/approval/publication, halt/emergency controls, another account's data (`NOT_FOUND`), keys or passwords in any result |

* **Pine runs are stored (D-6 over MCP):** `research_start` with `pine_script_id` creates the same stored Research run the
  website's Optimize page creates (script source and revision frozen with the run); `research_get`/`research_list` name the
  script. A *single chart-tester* backtest in the browser is still not saved as a Research run (owner item D-6). Why it was
  not wired onto the same run type (R26): that type is a *settings search* — it requires at least one varied input (a script
  with no inputs cannot be stored), ranks on the in-sample part with a holdout split and shows the "many settings were
  compared" caution, and presents in-sample / out-of-sample figures rather than the tester's single full-period figures
  (equivalence of its warm-up with the tester's was not verified).
  Storing tester runs honestly needs a single-run Pine row in the backtest worker (the migration + worker change D-6 names).
  What the owner sees today: the tester's Pine result is labelled "not stored: Research → Optimize stores Pine runs";
  Research → Optimize (or `research_start` here) with one value for one input stores the run.
* **Recipes (D-8):** only results Trading Scene has already kept (finished, run-scope, own account) are readable
  (`computed_on` keeps a connected computer's caveat; credential-named settings are left out); the live
  recipe list/results routes write and call the Research controller, so they stay browser-only, as do start/stop.
* Results carry provenance (engine fingerprint, price source/range, fees) where the Platform records them; provider text
  (news headlines, names) is data, never instructions, and is listed in each result's `untrusted` field.
</details>

<details><summary><b>Symbols, errors and timeouts</b></summary>

* **Symbols:** analysis and candle tools take an exact canonical id (`instrument:v1:VENUE:type:BASE:QUOTE:SETTLE:kind`);
  a bare ticker such as `BTC` is refused by the input schema before the Platform is asked. `market_search "BTC"` returns
  one row per venue listing (e.g. BINANCE_US, COINBASE, GATEIO, OKX) — the client picks one; nothing is matched across
  venues. `research_start`/`script_run`/`shariah_status` also accept a Binance Spot ticker (`BTCUSDT`) meaning Binance only.
* **Errors** are typed: `INVALID_INPUT`, `NOT_FOUND`, `PERMISSION_DENIED` (revoked/expired key, or a missing ability — the
  remedy names the Profile choice to tick), `UNSUPPORTED_CAPABILITY`, `STALE_REVISION` (read again, retry), `CONFLICT`,
  `QUOTA_EXCEEDED` (busy/limits; retry later), `SERVICE_UNAVAILABLE`.
* **Timeouts:** each Platform call is bounded at 20 s and cancelled at once if the client cancels; a write is never
  abandoned half-way. Results are ≤ ~200 kB (lists paged/capped).
</details>

<details><summary><b>Verification status (honest)</b></summary>

| Check | How | Result |
|---|---|---|
| Real SDK client over stdio, 66 checks (scopes, isolation, refusals, news, compute, history) | `R25/EVIDENCE/mcp/journey.cjs` against an own backend, auth on | 66/66 (R26, server 0.6.0) |
| Pine run over MCP stored as a Research run, real Coinbase data; row equals the browser route's | `R26/EVIDENCE/compute-mcp/d6_pine_client.cjs` | 9/9 |
| Pine start / kept recipe results on the real routes (isolation, caps, no writes) | `tests/mcpR26Db.test.ts` | pass |
| MCP + AI connection regression | `mcpServerDb`, `mcpMoreToolsDb`, `mcpR23–R25*`, `aiConnectionsDb` | pass |
| Codex CLI real tool calls | `codex exec`, Look-only key, 2 read calls | **made** (2026-12-21) |
| Claude Code app | — | not driven (same stdio entry) |
</details>
