import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import type { OpsStatus } from "../lib/api";
import { buildOperationsOverview, featureSupport, scannerFailingSeriesFact } from "../lib/operationsHealth";

const NOW = "2026-09-01T12:07:30.000Z";
const ROOT = path.resolve(import.meta.dirname, "..");

function status(): OpsStatus {
  return {
    mode: "LIVE",
    emitter: {
      thisProcess: "platform:1", liveRunnerEnabled: true, holdsLease: true,
      lease: {
        holder: "platform:1", hostname: "platform", pid: 1,
        acquiredAt: "2026-09-01T12:00:00.000Z", expiresAt: "2026-09-01T12:08:00.000Z",
        isThisProcess: true,
      },
    },
    risk: {
      tradingHalted: false, haltedReason: null, haltedBy: null, haltedAt: null,
      maxTotalExposureQuote: null, maxConcurrentPositions: null, maxDailyLossQuote: null,
      dailyLossWindowHours: 24,
      snapshot: { currentExposureQuote: 0, openPositions: 0, realisedPnlInWindow: null },
      summary: "ACTIVE", dailyLossControl: {
        state: "DISABLED_UNFED", authority: "BOT", note: "Bot owns realised fills.",
      },
    },
    bot: { state: "NOT_CONFIGURED", configuredEndpoints: 0, reason: "no_custom_bot_deployment" },
    database: {
      ready: true, checks: { database: "ok", schema: "current" },
      schema: { expected: 17, applied: 17, missing: [] }, time: NOW,
    },
    alertRunner: {
      state: "healthy", active: 2, recent: 2, stale: 0, withoutEvidence: 0,
      lastEvaluatedAt: "2026-09-01T11:45:00.000Z", reason: "2 active alerts have recent evaluation evidence.",
    },
    deployments: {
      total: 3, active: 2, long: 0, paused: 1, paper: 1, automated: 1, signalOnly: 1,
    },
    delivery: {
      state: "healthy", summary: "2 delivered, 0 refused by the bot, 0 skipped in the last 24h.",
      windowHours: 24, counts: { pending: 0, sent: 2, failed: 0, skipped: 0, blocked: 0 },
      total: 2, lastSentAt: "2026-09-01T12:00:00.000Z", lastFailureAt: null,
      stuckPending: 0, retried: 0,
    },
    exchange: { testnetConfigured: false, note: "Bot is authoritative." },
    feeds: {
      worst: "live",
      rows: [{
        symbol: "BTCUSDT", interval: "15m", state: "live", barsBehind: 0,
        missingBars: 0, detail: "contiguous and current",
        lastBarTime: "2026-09-01T11:45:00.000Z", lastCheckedAt: NOW,
        integrity: {
          state: "healthy", market: "spot", symbol: "BTCUSDT", interval: "15m",
          latestCompletedBarTime: "2026-09-01T11:45:00.000Z",
          latestCompletedBarAgeMs: 450_000, lastCheckedAt: NOW,
          issueCodes: [], issueCounts: {},
        },
      }],
    },
    time: NOW,
  };
}

const scannerHealthy = {
  value: {
    ok: true, resolved: 36, unresolved: 0, last_refresh_at: Date.parse(NOW),
    last_refresh_error: null,
  },
};

function item(result: ReturnType<typeof buildOperationsOverview>, id: string) {
  return result.items.find((entry) => entry.id === id)!;
}

test("all authoritative healthy evidence produces a compact Healthy overview", () => {
  const result = buildOperationsOverview(status(), scannerHealthy);
  assert.equal(result.status, "Healthy");
  assert.equal(item(result, "market-data").status, "Healthy");
  assert.equal(item(result, "database").status, "Healthy");
  assert.equal(item(result, "alerts").status, "Healthy");
});

test("degraded, invalid and stale market feeds retain the exact issue nearby", () => {
  for (const [state, code, expected, overall] of [
    ["degraded", "missing_completed_interval", "Degraded", "Attention"],
    ["invalid", "malformed_ohlc", "Invalid", "Degraded"],
    ["degraded", "stale_latest_completed_bar", "Degraded", "Attention"],
  ] as const) {
    const value = status();
    value.feeds.rows[0]!.integrity.state = state;
    value.feeds.rows[0]!.integrity.issueCodes = [code];
    value.feeds.rows[0]!.integrity.issueCounts = { [code]: code === "stale_latest_completed_bar" ? 2 : 1 };
    const result = buildOperationsOverview(value, scannerHealthy);
    assert.equal(result.status, overall);
    assert.equal(item(result, "market-data").status, expected);
    assert.match(item(result, "market-data").summary, code === "malformed_ohlc" ? /malformed OHLC/ : /missing|stale/);
  }
});

test("operator halt is an intentional top-level state, not a subsystem crash", () => {
  const value = status();
  value.mode = "HALTED";
  value.risk.tradingHalted = true;
  value.risk.haltedBy = "operator";
  value.risk.haltedReason = "exchange maintenance";
  value.risk.haltedAt = NOW;
  const result = buildOperationsOverview(value, scannerHealthy);
  assert.equal(result.status, "Halted");
  assert.match(result.summary, /^The Platform is halted \(the Bot is not\)/);
  assert.equal(item(result, "trading-mode").status, "Operator halted");
  assert.match(item(result, "trading-mode").summary, /not a system crash/);
  assert.equal(item(result, "live-runner").status, "Healthy");
});

test("unknown and unconfigured evidence never becomes healthy", () => {
  const value = status();
  value.feeds.rows = [];
  value.alertRunner = {
    state: "not_configured", active: 0, recent: 0, stale: 0, withoutEvidence: 0,
    lastEvaluatedAt: null, reason: "No active notification alerts are configured.",
  };
  const result = buildOperationsOverview(value, { error: "Scanner service is not configured" });
  assert.equal(result.status, "Attention");
  assert.equal(item(result, "market-data").status, "Unknown");
  assert.equal(item(result, "alerts").status, "Not configured");
  assert.equal(item(result, "scanner").status, "Not configured");
});

test("R20-06: a deliberately disabled runner, no alerts and no Screener service are not 'Attention'", () => {
  const value = status();
  value.emitter.liveRunnerEnabled = false;
  value.alertRunner = {
    state: "not_configured", active: 0, recent: 0, stale: 0, withoutEvidence: 0,
    lastEvaluatedAt: null, reason: "No active notification alerts are configured.",
  };
  value.delivery.state = "idle";
  const result = buildOperationsOverview(value, { error: "Scanner service is not configured" });
  for (const id of ["live-runner", "alerts", "scanner", "delivery"] as const) {
    assert.equal(item(result, id).impact, "neutral", id);
  }
  assert.notEqual(result.status, "Attention");
  assert.notEqual(result.tone, "warning");
});

test("mixed subsystem evidence elevates the worst proven state", () => {
  const value = status();
  value.delivery.state = "failing";
  value.delivery.summary = "3 of 4 deliveries failed.";
  value.alertRunner.state = "degraded";
  const result = buildOperationsOverview(value, scannerHealthy);
  assert.equal(result.status, "Degraded");
  assert.equal(item(result, "delivery").status, "Failing");
  assert.equal(item(result, "alerts").status, "Degraded");
});

test("execution-bot unavailability is not hidden inside an otherwise healthy mode", () => {
  const value = status();
  value.bot = { state: "UNAVAILABLE", configuredEndpoints: 1, reason: "request_failed" };
  const result = buildOperationsOverview(value, scannerHealthy);
  assert.equal(result.status, "Degraded");
  assert.equal(item(result, "trading-mode").status, "Bot unavailable");
});

test("a Screener that answers but has no market data shows Unavailable with its plain reason (S2)", () => {
  const reason = "binance spot market is unreachable from this host; 0 of 36 symbols resolved";
  // What the screener reports when its exchange is unreachable: no refresh error, a refresh time.
  const unreachable = buildOperationsOverview(status(), { value: {
    ok: true, data: "unavailable", reason, resolved: 0, unresolved: 36,
    last_refresh_at: Date.parse(NOW), last_refresh_error: null,
  } });
  const scanner = item(unreachable, "scanner");
  assert.equal(scanner.status, "Unavailable");
  assert.equal(scanner.tone, "critical");
  assert.equal(scanner.summary, reason);
  // JOURNEYS-A: the page calls it the Screener everywhere; "Scanner is not operational" named nothing on screen.
  assert.equal(scanner.name, "Screener");
  assert.equal(unreachable.status, "Degraded");

  const partial = item(buildOperationsOverview(status(), { value: {
    ok: true, data: "partial", reason: "2 of 36 symbols unresolved on binance spot", resolved: 34, unresolved: 2,
    last_refresh_at: Date.parse(NOW), last_refresh_error: null,
  } }), "scanner");
  assert.equal(partial.status, "Attention");
  assert.equal(partial.name, "Screener");
  assert.equal(partial.summary, "2 of 36 symbols unresolved on binance spot");

  const ready = item(buildOperationsOverview(status(), { value: { ...scannerHealthy.value, data: "ready", reason: null } }), "scanner");
  assert.equal(ready.status, "Healthy");
});

test("SCR-01: Operations quotes the failing-series count from the same record the Screener header reads", () => {
  const summary = { total: 120, failing: 17, failing_by_reason: { "rate-limited by the exchange": 15, "network error reaching the exchange": 2 } };
  const lastError = "17 of 120 series failing on their latest read (rate-limited by the exchange ×15, network error reaching the exchange ×2); their rows show last valid data, marked stale";
  const scanner = item(buildOperationsOverview(status(), { value: {
    ok: true, data: "partial", reason: `last refresh: ${lastError}`, resolved: 30, unresolved: 0,
    last_refresh_at: Date.parse(NOW), last_refresh_error: lastError, series_summary: summary,
  } }), "scanner");
  assert.equal(scanner.status, "Attention");
  assert.ok(scanner.facts.includes(
    "Failing series: 17 of 120 (rate-limited by the exchange ×15, network error reaching the exchange ×2)"));
  assert.equal(scannerFailingSeriesFact({ series_summary: { total: 120, failing: 0, failing_by_reason: {} } }), null);
  assert.equal(scannerFailingSeriesFact({}), null, "older Screener builds send no summary");
});

test("loading and API error states are explicit and halt/resume confirmations stay exact", () => {
  assert.equal(item(buildOperationsOverview(status(), { loading: true }), "scanner").status, "Loading");
  assert.equal(item(buildOperationsOverview(status(), { error: "Scanner service is unavailable" }), "scanner").status, "Unavailable");

  const page = fs.readFileSync(path.join(ROOT, "app", "operations", "page.tsx"), "utf8");
  const api = fs.readFileSync(path.join(ROOT, "lib", "api.ts"), "utf8");
  /*
   * TVP8: this used to be one `<Empty>` doing three jobs — the failure, the
   * failure's RAW cause, and the loading state, with `role` switched between
   * them. `Empty` means "there is nothing here", which is neither of the other
   * two, and the raw cause was the most prominent text on the page.
   *
   * The roles now come from the shared primitives, so this asserts those and
   * that the raw message is not the headline.
   */
  assert.match(page, /<ErrorNotice error=\{error\} what="operator status" \/>/);
  assert.match(page, /<Loading>Reading operator status…<\/Loading>/);
  assert.doesNotMatch(page, /<Empty>\{error/,
    "a backend's own words are never this page's headline");
  assert.match(page, /setConfirmResume\(true\)/);
  assert.match(page, /Yes, resume trading/);
  assert.match(api, /confirmation: "HALT_TRADING"/);
  assert.match(api, /confirmation: "RESUME_TRADING"/);
});

test("AN UNKNOWN OPERATING MODE IS SHOWN, NOT CRASHED ON", () => {
  /*
   * TVP8. `MODE_STYLE[status.mode]` was an unguarded lookup over the four
   * modes this build knows. A value outside them made it `undefined`, then
   * `mode.note` threw, and the entire Operations route became "This page
   * stopped working — Cannot read properties of undefined (reading 'note')".
   *
   * That is what a backend shipping a new mode ahead of the frontend looks
   * like, on the one page an operator opens when they suspect something is
   * wrong. Every other read in that file is total by design; this one was not.
   */
  const page = fs.readFileSync(path.join(ROOT, "app", "operations", "page.tsx"), "utf8");
  assert.match(page, /MODE_STYLE\[status\.mode\] \?\?/,
    "an unrecognised mode must fall back rather than return undefined");
  assert.match(page, /does not recognise the mode/,
    "and it must say so, because a silent neutral badge hides a real mismatch");

  // The feed-state lookup beside it already had the guard; keep it.
  assert.match(page, /FEED_STYLE\[status\.feeds\.worst\] \?\? ""/);
});

test("a Bot-only halt names the Bot, not the Platform, in the overall summary", () => {
  const value = status();
  value.bot = { state: "CONNECTED", configuredEndpoints: 1, status: {
    service: { reachable: true, name: "bot", version: null },
    execution: { mode: "HALTED", dryRun: true, halted: true, haltedBy: "operator", haltedReason: "maintenance" },
    exchange: { mode: "TESTNET", processDefault: "TESTNET", configuredAccounts: { total: 1, testnet: 1, mainnet: 0 } },
    realisedPnl: { currency: "USDT", today: 0, dayStart: NOW, timezone: "UTC", rollingWindowHours: 24, rolling: 0 },
    openTrades: { count: 0, exposureQuote: 0, currency: "USDT" },
    dailyLossProtection: { authority: "BOT", limitQuote: null, windowHours: 24, realisedPnlInWindow: 0, enabled: false },
    time: NOW,
  } };
  const result = buildOperationsOverview(value, scannerHealthy);
  assert.equal(result.status, "Halted");
  assert.match(result.summary, /^The Bot is halted \(the Platform is not\)/);
});


test("UXFIX-01 a dry-run Bot reads as dry run, not Paper, and no enum reaches the page", () => {
  const value = status();
  value.bot = { state: "CONNECTED", configuredEndpoints: 1, status: {
    service: { reachable: true, name: "bot", version: null },
    execution: { mode: "DRY_RUN", dryRun: true, halted: false, haltedBy: null, haltedReason: null },
    exchange: { mode: "TESTNET", processDefault: "TESTNET", configuredAccounts: { total: 0, testnet: 0, mainnet: 0 } },
    realisedPnl: { currency: "USDT", today: 0, dayStart: NOW, timezone: "UTC", rollingWindowHours: 24, rolling: 0 },
    openTrades: { count: 0, exposureQuote: 0, currency: "USDT" },
    dailyLossProtection: { authority: "BOT", limitQuote: null, windowHours: 24, realisedPnlInWindow: 0, enabled: false },
    time: NOW,
  } };
  const row = item(buildOperationsOverview(value, scannerHealthy), "trading-mode");
  assert.equal(row.status, "Dry run (simulated)");
  assert.match(row.summary, /nothing reaches an exchange/);
  assert.equal(row.facts.some((f) => f.includes("DRY_RUN")), false, row.facts.join(" | "));
  assert.ok(row.facts.includes("Bot execution: dry run (simulated)"));
});

// ── JOURNEYS-C: market data from the provider registry; a Research item ─────

const T = Date.parse(NOW);
function provider(id: string, label: string, state: string, over: Record<string, unknown> = {}) {
  return {
    id, label, access: { mode: "public" },
    health: { state, consecutiveFailures: 0, lastSuccessAt: T - 120_000, lastFailureAt: null, stale: true },
    ...over,
  } as never;
}
const REGISTRY = [
  provider("binance-spot", "Binance Spot", "unavailable", { health: { state: "unavailable", consecutiveFailures: 70,
    lastSuccessAt: null, lastFailureAt: T, stale: false,
    unavailable: { kind: "location", reason: "Binance is not available from this location" } } }),
  // Stale = nobody asked for a minute: idle, not failing.
  provider("coinbase-spot", "Coinbase Exchange Spot", "degraded"),
  provider("kraken-spot", "Kraken Spot", "healthy"),
  provider("alpaca-us-equities", "Alpaca U.S. Equities", "unknown", { access: { mode: "authentication_required" },
    health: { state: "unknown", consecutiveFailures: 0, lastSuccessAt: null, lastFailureAt: null, stale: false } }),
];

test("JOURNEYS-C: with no feed rows, Market data reads the registry: working venues named, Binance's refusal said", () => {
  const value = status();
  value.feeds.rows = [];
  const market = item(buildOperationsOverview(value, scannerHealthy, { providers: { value: REGISTRY } }), "market-data");
  assert.equal(market.status, "Partial");
  assert.doesNotMatch(market.summary, /No feed has been assessed/);
  assert.match(market.summary, /^2 sources are answering, including Coinbase Exchange Spot, Kraken Spot\./);
  assert.match(market.summary, /Binance Spot: Binance is not available from this location\.$/);
  assert.ok(market.facts.includes("Needs your connection: Alpaca U.S. Equities"), market.facts.join(" | "));
  assert.equal(market.facts.some((f) => /Alpaca/.test(f) && /Answering/.test(f)), false, "a source needing credentials is never 'answering'");
});

test("UX-04: a source whose credentials are set up is never 'Needs your connection'; idle is said, health is not claimed", () => {
  const value = status();
  value.feeds.rows = [];
  const configured = { mode: "authentication_required" };
  const supported = { catalog: { support: "supported" }, candles: { support: "supported" } };
  const missing = { catalog: { support: "unsupported" }, candles: { support: "unsupported" } };
  const registry = [
    provider("kraken-spot", "Kraken Spot", "healthy"),
    // Keys set up and serving charts: answering.
    provider("alpaca-us-equities", "Alpaca U.S. Equities", "healthy", { access: configured, capabilities: supported }),
    // Keys set up, nobody asked yet: neither answering nor needing a connection.
    provider("oanda-v20-fx-practice", "OANDA FX · practice", "unknown", { access: configured, capabilities: supported,
      health: { state: "unknown", consecutiveFailures: 0, lastSuccessAt: null, lastFailureAt: null, stale: false } }),
    // No credentials: still needs the person's connection.
    provider("robinhood-crypto", "Robinhood Crypto", "unknown", { access: configured, capabilities: missing,
      health: { state: "unknown", consecutiveFailures: 0, lastSuccessAt: null, lastFailureAt: null, stale: false } }),
  ];
  const market = item(buildOperationsOverview(value, scannerHealthy, { providers: { value: registry } }), "market-data");
  assert.equal(market.status, "Healthy");
  assert.ok(market.facts.includes("Answering: Kraken Spot, Alpaca U.S. Equities"), market.facts.join(" | "));
  assert.ok(market.facts.includes("Set up, not asked yet: OANDA FX · practice"), market.facts.join(" | "));
  assert.ok(market.facts.includes("Needs your connection: Robinhood Crypto"), market.facts.join(" | "));
  assert.equal(market.facts.some((f) => /Needs your connection/.test(f) && /Alpaca|OANDA/.test(f)), false);

  // Keys set up but the provider refuses them: a failure, named, not a connection request.
  const refused = [registry[0]!, provider("oanda-v20-fx-practice", "OANDA FX · practice", "unavailable", {
    access: configured, capabilities: supported,
    health: { state: "unavailable", consecutiveFailures: 3, lastSuccessAt: null, lastFailureAt: T, stale: false } })];
  const partial = item(buildOperationsOverview(value, scannerHealthy, { providers: { value: refused } }), "market-data");
  assert.equal(partial.status, "Partial");
  assert.ok(partial.facts.includes("OANDA FX · practice: no answer after 3 attempts"), partial.facts.join(" | "));
});

test("JOURNEYS-C: registry evidence never invents health", () => {
  const value = status();
  value.feeds.rows = [];
  const idle = REGISTRY.map((p) => ({ ...(p as object), health: { state: "unknown", consecutiveFailures: 0,
    lastSuccessAt: null, lastFailureAt: null, stale: false } })) as never[];
  assert.equal(item(buildOperationsOverview(value, scannerHealthy, { providers: { value: idle } }), "market-data").status,
    "No recent evidence");
  const down = [REGISTRY[0]!] as never[];
  const failed = item(buildOperationsOverview(value, scannerHealthy, { providers: { value: down } }), "market-data");
  assert.equal(failed.status, "Unavailable");
  assert.equal(failed.impact, "degraded");
  // Feed rows, when a deployment has them, stay the authority.
  assert.equal(item(buildOperationsOverview(status(), scannerHealthy, { providers: { value: down } }), "market-data").status,
    "Healthy");
});

const REACHABLE = { provider: "binance-spot" as const, label: "Binance Spot", host: "api.binance.com",
  state: "reachable" as const, sentence: null, detail: null, checkedAt: NOW };

test("JOURNEYS-C: Operations has a Research item that says what stops Research here", () => {
  const refused = { ...REACHABLE, state: "refused_here" as const,
    sentence: "Binance refuses market-data requests from this server's location, so Binance prices cannot be downloaded here." };
  const limited = item(buildOperationsOverview(status(), scannerHealthy,
    { research: { service: { runs: 2 }, prices: refused } }), "research");
  assert.equal(limited.name, "Research");
  assert.equal(limited.status, "Limited");
  assert.match(limited.summary, /^Binance refuses market-data requests/);
  // CMP-01 supersedes "recent search recipe runs": the list now holds walk-forward, holdout and replay runs too.
  assert.ok(limited.facts.includes("Research service: answering (2 recent recipe runs)"), limited.facts.join(" | "));

  const down = item(buildOperationsOverview(status(), scannerHealthy, { research: {
    service: { error: "Optimization needs the Research service, which is not running. Backtest and Stress work without it." },
    prices: REACHABLE } }), "research");
  assert.equal(down.status, "Attention");
  assert.match(down.facts[0]!, /^Research service: Optimization needs the Research service, which is not running/);

  const ok = item(buildOperationsOverview(status(), scannerHealthy, { research: { service: { runs: 0 }, prices: REACHABLE } }), "research");
  assert.equal(ok.status, "Healthy");
  assert.equal(item(buildOperationsOverview(status(), scannerHealthy, { research: { service: { runs: 0 } } }), "research").status,
    "Unknown");
  // Without Research evidence (the header's compact health) there is no item.
  assert.equal(buildOperationsOverview(status(), scannerHealthy).items.some((i) => i.id === "research"), false);
});

test("UX-04: Research says what runs here and that Binance does not, when the registry shows other sources", () => {
  const refused = { ...REACHABLE, state: "refused_here" as const,
    sentence: "Binance refuses market-data requests from this server's location, so Binance prices cannot be downloaded here." };
  const configured = { mode: "authentication_required" };
  const candles = { candles: { support: "supported" }, catalog: { support: "supported" } };
  const providers = [
    provider("binance-spot", "Binance Spot", "unavailable", { capabilities: candles,
      health: { state: "unavailable", consecutiveFailures: 9, lastSuccessAt: null, lastFailureAt: T, stale: false } }),
    provider("coinbase-spot", "Coinbase Exchange Spot", "healthy", { capabilities: candles }),
    provider("kraken-spot", "Kraken Spot", "healthy", { capabilities: candles }),
    provider("binance-derivatives", "Binance Futures", "healthy", { capabilities: candles }),
    provider("alpaca-us-equities", "Alpaca U.S. Equities", "unknown", { access: configured, capabilities: candles }),
    provider("oanda-v20-fx-practice", "OANDA FX · practice", "unknown", { access: configured, capabilities: candles }),
  ];
  const row = item(buildOperationsOverview(status(), scannerHealthy,
    { providers: { value: providers }, research: { service: { runs: 0 }, prices: refused } }), "research");
  assert.equal(row.status, "Partial");
  assert.equal(row.summary, "Backtest, Optimize and Stress run on crypto spot (Coinbase, Kraken), U.S. stocks and ETFs, "
    + "and OANDA FX and metals. Binance prices cannot be downloaded here.");
  assert.ok(row.facts.includes("Binance Spot prices (api.binance.com): refuses this location"), row.facts.join(" | "));

  // Without Alpaca/OANDA credentials those markets are not claimed.
  const cryptoOnly = providers.slice(0, 4);
  assert.equal(item(buildOperationsOverview(status(), scannerHealthy,
    { providers: { value: cryptoOnly }, research: { service: { runs: 0 }, prices: refused } }), "research").summary,
  "Backtest, Optimize and Stress run on crypto spot (Coinbase, Kraken). Binance prices cannot be downloaded here.");
  // With nothing else readable, the Binance refusal stays the headline.
  const alone = item(buildOperationsOverview(status(), scannerHealthy,
    { providers: { value: providers.slice(0, 1) }, research: { service: { runs: 0 }, prices: refused } }), "research");
  assert.equal(alone.status, "Limited");
  assert.match(alone.summary, /^Binance refuses market-data requests/);
});

// ── OWNER17 NAV-02: a source answering is not a feature supporting its market ─

test("NAV-02: each feature says what it supports, apart from which of its sources answer", () => {
  const candles = { candles: { support: "supported" }, catalog: { support: "supported" } };
  const providers = [
    provider("binance-spot", "Binance Spot", "unavailable", { capabilities: candles, health: { state: "unavailable",
      consecutiveFailures: 9, lastSuccessAt: null, lastFailureAt: T, stale: false,
      unavailable: { kind: "location", reason: "Binance is not available from this location" } } }),
    provider("coinbase-spot", "Coinbase Exchange Spot", "healthy", { capabilities: candles }),
    provider("kraken-spot", "Kraken Spot", "healthy", { capabilities: candles }),
    provider("hyperliquid-derivatives", "Hyperliquid Perpetuals", "healthy", { capabilities: candles }),
    // Answers (its catalogue) but serves no price history.
    provider("deribit-metadata", "Deribit Metadata", "healthy", { capabilities: { catalog: { support: "supported" },
      candles: { support: "unsupported" } } }),
    provider("alpaca-us-equities", "Alpaca U.S. Equities", "unknown", { access: { mode: "authentication_required" },
      health: { state: "unknown", consecutiveFailures: 0, lastSuccessAt: null, lastFailureAt: null, stale: false } }),
  ];
  const scanner = { value: { ok: true, exchange: "binance", symbols: 36, resolved: 0, unresolved: 36,
    data: "unavailable", reason: "Binance refuses this server's location, so no pair can be scored.",
    last_refresh_at: T, last_refresh_error: null } };
  const rows = featureSupport(providers, scanner);
  const row = (id: string) => rows.find((r) => r.id === id)!;
  assert.deepEqual(rows.map((r) => r.id), ["chart-history", "screener", "alerts", "shariah", "research"]);

  const chart = row("chart-history");
  assert.equal(chart.supports, "Price history from 4 sources: crypto spot (Binance, Coinbase, Kraken) and other crypto "
    + "markets (Hyperliquid Perpetuals).");
  assert.match(chart.now, /^Answering now: Coinbase Exchange Spot, Kraken Spot, Hyperliquid Perpetuals\./);
  assert.match(chart.now, /Not answering here: Binance Spot \(Binance is not available from this location\)\./);
  assert.match(chart.now, /Needs a connection first: Alpaca U\.S\. Equities\./);
  assert.match(chart.now, /Answers, but serves no price history: Deribit Metadata\.$/);
  assert.equal(chart.status, "Partial");

  // The shared starter list scores one exchange; each account's own lists reach any venue the chart reads (R22-05).
  const screener = row("screener");
  assert.equal(screener.supports, "Shared starter list: Binance Spot, 36 pairs. "
    + "Your own lists can also hold stocks, ETFs, FX, metals and crypto on any venue the chart reads.");
  assert.equal(screener.now, "Binance refuses this server's location, so no pair can be scored.");
  assert.equal(screener.status, "Not here");

  const alerts = row("alerts");
  assert.match(alerts.supports, /^Crypto spot, U\.S\. stocks and ETFs, and OANDA FX and metals; not perpetuals, futures or indices\./);
  assert.doesNotMatch(alerts.now, /Hyperliquid/, "a perpetuals source is not an alert market");
  assert.match(alerts.now, /Answering now: Coinbase Exchange Spot, Kraken Spot\./);
  assert.match(alerts.now, /Binance Spot alerts cannot be checked from here\.$/);

  const shariah = row("shariah");
  // R23 D3: crypto research batches and the separate stock facts workflow are named as two methods (was
  // "Stocks, FX and derivatives cannot be researched yet", which hid the existing stock facts workflow).
  assert.equal(shariah.supports, "Crypto research batches: exact spot listings on Binance (USDT pairs) and on Coinbase, Kraken. "
    + "U.S. stocks: a separate facts workflow (sourced facts you import and adopt, and a stock screening method you choose). "
    + "FX and derivatives: no screening method yet.");
  assert.doesNotMatch(shariah.supports, /Eligible|ELIGIBLE/, "no eligibility is announced");
  assert.doesNotMatch(shariah.now, /Alpaca|Hyperliquid|Deribit/);

  const research = row("research");
  assert.equal(research.feature, "Backtest, Optimize, Stress");
  assert.match(research.now, /Needs a connection first: Alpaca U\.S\. Equities\./);
  assert.equal(research.status, "Partial");
});

test("NAV-02: unread or unconfigured evidence is said as such, never as support", () => {
  const rows = featureSupport(undefined, { error: "Screener service not configured" });
  assert.equal(rows.find((r) => r.id === "chart-history")!.status, "Loading");
  const screener = rows.find((r) => r.id === "screener")!;
  assert.equal(screener.status, "Not configured");
  assert.equal(screener.now, "The Screener is not configured on this server.");
  assert.equal(featureSupport([], { loading: true }).find((r) => r.id === "alerts")!.status, "Unknown");
});
