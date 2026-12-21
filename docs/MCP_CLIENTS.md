# Connecting an MCP client (Claude Code, OpenAI Codex CLI, others)

Trading Scene ships a local MCP server (`platform/backend`, `npm run mcp`, server name `trading-scene`).
An MCP client on **your own computer** launches it as a child process and talks to it over **stdio**
(newline-delimited JSON-RPC, MCP SDK 2.5.0). The server then calls the Trading Scene Platform API with a
**connection key** that belongs to one account and carries only the abilities ticked when it was created.

| Transport | Status |
|---|---|
| stdio (client launches `npm run mcp`) | **Supported and tested** (SDK client journey, `npm run mcp:smoke`; Codex CLI config parsed by the real `codex` binary) |
| Streamable HTTP / SSE (remote MCP URL) | **Not offered.** The server never listens on a port; a remote MCP endpoint would need its own auth, origin checks and rate limits (owner decision). |
| Resources / prompts | Not offered (tools only); clients that list them get an empty list. |

## 1. Create a connection key

Trading Scene → **Profile → Connected applications** → choose what the app may do (Look-only by default;
extras such as *See my research results* or *See Shariah status* are opt-in) → confirm with your password.
The key (`tsk_…`) is shown once. Save it in a file only you can read — never in a client's config:

```sh
(umask 077; mkdir -p "$HOME/.trading-scene" && pbpaste > "$HOME/.trading-scene/mcp-token")   # macOS
chmod 600 "$HOME/.trading-scene/mcp-token"                                                   # any OS
```

The server refuses a key file readable by group/others, and refuses plain `http` to anything except
`127.0.0.1`/`localhost` (use `https` for a remote Platform).

Below, `<BACKEND>` is the absolute path of your `platform/backend` folder and `<URL>` is the Platform address
(default `http://127.0.0.1:4000`). Trading Scene must be running.

## 2. Smoke test (no client needed)

```sh
cd <BACKEND>
TRADING_SCENE_TOKEN_FILE="$HOME/.trading-scene/mcp-token" TRADING_SCENE_URL=<URL> npm run mcp:smoke
```

It starts the server exactly as a client would (official SDK client over stdio), lists the tools, checks each
input schema is < 5 kB, and calls only read tools (`ts_whoami`, `ts_health`, `market_search`). It changes
nothing and never prints the key. Expected tail: `all 6 checks passed`.

## 3. Claude Code

```sh
claude mcp add trading-scene \
  -e TRADING_SCENE_TOKEN_FILE="$HOME/.trading-scene/mcp-token" -e TRADING_SCENE_URL=<URL> \
  -- npm --silent --prefix "<BACKEND>" run mcp
claude mcp list          # expect: trading-scene … Connected
```

Then ask: *"Use trading-scene ts_whoami"*. (Same stdio entry the SDK journey and smoke test drive; the
Claude Code app itself was not driven in the 2026-12-21 run, to avoid changing the developer's own config.)

## 4. OpenAI Codex CLI

Command form (writes `~/.codex/config.toml`):

```sh
codex mcp add trading-scene \
  --env TRADING_SCENE_TOKEN_FILE="$HOME/.trading-scene/mcp-token" --env TRADING_SCENE_URL=<URL> \
  -- npm --silent --prefix "<BACKEND>" run mcp
codex mcp get trading-scene --json
```

Or edit `~/.codex/config.toml` directly (use absolute paths; `~`/`$HOME` are not expanded inside TOML):

```toml
[mcp_servers.trading-scene]
command = "npm"
args = ["--silent", "--prefix", "/absolute/path/to/platform/backend", "run", "mcp"]
# optional: startup_timeout_sec = 30   tool_timeout_sec = 60

[mcp_servers.trading-scene.env]
TRADING_SCENE_TOKEN_FILE = "/absolute/home/.trading-scene/mcp-token"
TRADING_SCENE_URL = "http://127.0.0.1:4000"
```

(`env = { … }` inline on the `[mcp_servers.trading-scene]` table is equivalent TOML.)

**Verification state (2026-12-21):** the stanza above is exactly what `codex mcp add` wrote with the
locally installed `codex-cli 0.177.4` (run against a throw-away `CODEX_HOME`), and `codex mcp get --json`
parsed it as a `stdio` transport with these args/env. The server itself passes the SDK stdio client and the
smoke test. **A Codex session actually calling a Trading Scene tool has NOT been run** (it needs a model turn
on the owner's Codex account). Owner procedure, ~3 minutes:

1. Start Trading Scene; create a *Look-only* connection; save the key file as above.
2. Run the `codex mcp add …` command above (or paste the TOML); `codex mcp list` shows `trading-scene enabled`.
3. `codex` → type `/mcp` → `trading-scene` should list its tools (≈19 for Look-only).
4. Ask: *"Call the trading-scene tool ts_whoami and then market_search for BTC."* Expect your account name
   and canonical ids (`instrument:v1:…`). Approve the tool calls when asked.
5. Optional deny check: ask it to *"save a script"* — with a Look-only key the tool is not offered.
6. Profile → Connected applications → **Revoke** the key; the next call answers `PERMISSION_DENIED`.

Note: a shell alias/function such as `codex --yolo` auto-approves tool calls; leave approvals on for this test.

## 5. What the tools can and cannot do

* Reads (Look-only): market search/candles/instrument, session calendar, charts/layouts/drawings/watchlists/
  alerts, scripts and compile, technicals/seasonality/reference/history, **news** (`analysis_news`: GDELT
  headlines for a verified crypto asset, SEC filings for a U.S. stock — third-party text marked `untrusted`).
* Opt-in reads: research results/backtests/optimizer searches (`research_list`/`research_get` — rows ranked,
  rank 1 first), Stress analyses, research limits, **connected computers' status** (`compute_status`) —
  all under *See my research results*; Shariah status under *See Shariah status*.
* Opt-in writes: drawings, layouts, watchlists, alerts, scripts, chart panes (each re-checked at commit with
  the revision read; `change_undo` reverses them); start/cancel a bounded backtest/search under *Run research*.
* Never: orders or any trading, recipe runs, connecting/disconnecting computers, Shariah Mode/review/approval,
  another account's data (answers `NOT_FOUND`), keys or passwords in any result.

Every result carries provenance/freshness where the Platform has it (`fetched_at`, `stale`, attribution,
engine/price-source for research); provider text is data, never instructions.
