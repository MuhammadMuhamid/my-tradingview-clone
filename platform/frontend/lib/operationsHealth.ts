import type { MarketDataReach, MarketProviderHealth, OpsStatus } from "./api";

export type HealthTone = "positive" | "neutral" | "warning" | "critical" | "halted";
export type HealthImpact = "normal" | "attention" | "degraded" | "neutral";

export interface HealthItem {
  id: "market-data" | "live-runner" | "alerts" | "scanner" | "database" | "delivery" | "trading-mode" | "research";
  name: string;
  status: string;
  tone: HealthTone;
  impact: HealthImpact;
  summary: string;
  facts: string[];
  source: string;
}

export interface ScannerHealthContract {
  ok: boolean;
  exchange?: string;
  symbols?: number;
  resolved?: number;
  unresolved?: number;
  timeframes?: string[];
  last_refresh_at?: number | null;
  last_refresh_error?: string | null;
  /**
   * Whether the service has market data to serve (`ok` means only that it
   * answers): `ready`, `partial` or `unavailable`, with a plain `reason` when
   * not ready. Absent from older Screener builds.
   */
  data?: "ready" | "partial" | "unavailable";
  reason?: string | null;
  /**
   * SCR-01: series whose latest read failed, counted from the same record
   * the Screener page's header reads. Absent from older Screener builds.
   */
  series_summary?: { total: number; failing: number; failing_by_reason: Record<string, number> };
}

/** "Failing series: 17 of 120 (rate-limited by the exchange ×17)", or null when none fail. */
export function scannerFailingSeriesFact(value: Partial<ScannerHealthContract>): string | null {
  const summary = value.series_summary;
  if (!summary || !(summary.failing > 0)) return null;
  const reasons = Object.entries(summary.failing_by_reason ?? {})
    .sort((a, b) => b[1] - a[1]).map(([reason, count]) => `${reason} ×${count}`).join(", ");
  return `Failing series: ${summary.failing} of ${summary.total}${reasons ? ` (${reasons})` : ""}`;
}

export interface ScannerEvidence {
  loading?: boolean;
  value?: unknown;
  error?: string;
}

/** The provider registry, as `GET /api/market/v1/providers` answered (JOURNEYS-C). */
export interface ProviderEvidence {
  loading?: boolean;
  value?: readonly MarketProviderHealth[];
  error?: string;
}

/**
 * Research's two dependencies (JOURNEYS-C): the Research service the
 * Platform relays search recipes to, and the price source the backtest
 * engine downloads from. Each is read from the route the Research page
 * itself uses, so this item and that page cannot disagree.
 */
export interface ResearchEvidence {
  loading?: boolean;
  /** `/api/research/optimize/runs`: a list when the service answers, its sentence when not. */
  service?: { runs: number } | { error: string };
  /** `/api/optimizer/runs/data-source`. */
  prices?: MarketDataReach | { error: string };
}

export interface OperationsOverview {
  status: "Healthy" | "Attention" | "Degraded" | "Halted";
  tone: HealthTone;
  summary: string;
  items: HealthItem[];
}

const ISSUE_LABELS: Record<string, string> = {
  duplicate_timestamp: "duplicate candle timestamps",
  out_of_order_timestamp: "out-of-order candles",
  missing_completed_interval: "missing completed intervals",
  malformed_ohlc: "malformed OHLC values",
  malformed_numeric: "malformed numeric values",
  stale_latest_completed_bar: "stale latest completed candle",
};

function issueText(code: string): string {
  return ISSUE_LABELS[code] ?? code.replaceAll("_", " ");
}

/** "Coinbase Exchange Spot, Kraken Spot and 4 more": a list that stays one line. */
function nameList(names: readonly string[], max = 4): string {
  if (names.length <= max) return names.join(", ");
  return `${names.slice(0, max).join(", ")} and ${names.length - max} more`;
}

/**
 * JOURNEYS-C: market data from the provider registry.
 *
 * The feed rows above exist only for markets a live deployment watches; with
 * the live runner off there are none, and this item said "No feed has been
 * assessed yet" while Coinbase and Kraken charts were live and Binance was
 * refused. The registry the charts read through already knows each source's
 * state, so with no feed rows the item reads it.
 *
 * A source whose last answer is older than its freshness window is "stale" to
 * the registry. That is idleness (nobody asked), not a fault, so it counts as
 * answering here; only failures and refusals are problems. A source whose
 * credentials are not set up is listed as such, never as working or failing;
 * one whose credentials are set up is judged by its answers like any other.
 */
/**
 * A source that needs credentials which are not set up. `access.mode` alone
 * cannot tell: Alpaca and OANDA keep "authentication_required" once their
 * keys are configured, and then declare candles and catalog supported. A
 * registry without capabilities (an older server) keeps the old reading.
 */
export function needsYourConnection(p: MarketProviderHealth): boolean {
  if (p.access?.mode !== "authentication_required") return false;
  const caps = p.capabilities;
  if (!caps) return true;
  return caps.candles?.support !== "supported" && caps.catalog?.support !== "supported";
}

/** Why a source is not answering here, in words; null when nothing is wrong with it. */
function providerProblem(p: MarketProviderHealth): string | null {
  const h = p.health;
  if (h.state === "unavailable") {
    return h.unavailable?.reason
      ?? `no answer after ${h.consecutiveFailures} attempt${h.consecutiveFailures === 1 ? "" : "s"}`;
  }
  if (h.state === "rate_limited") return "rate limited for now";
  if (h.consecutiveFailures > 0) return `${h.consecutiveFailures} failed request${h.consecutiveFailures === 1 ? "" : "s"} in a row`;
  return null;
}

export function marketDataFromProviders(providers: readonly MarketProviderHealth[]): HealthItem {
  const source = "Market-data provider registry from /api/market/v1/providers";
  const needsConnection = providers.filter(needsYourConnection);
  const open = providers.filter((p) => !needsYourConnection(p));
  const problem = providerProblem;
  const failing = open.filter((p) => problem(p) !== null);
  const answering = open.filter((p) => problem(p) === null && p.health.lastSuccessAt !== null);
  const facts: string[] = [];
  if (answering.length > 0) facts.push(`Answering: ${nameList(answering.map((p) => p.label))}`);
  // One fact per failing source, so the reason stays beside its venue.
  for (const p of failing) facts.push(`${p.label}: ${problem(p)!.replace(/\.$/, "")}`);
  // Credentials are set up but nothing has asked this source since the server
  // started: said as such, neither "answering" nor "needs your connection".
  const setUpIdle = open.filter((p) => p.access?.mode === "authentication_required"
    && problem(p) === null && p.health.lastSuccessAt === null);
  if (setUpIdle.length > 0) facts.push(`Set up, not asked yet: ${nameList(setUpIdle.map((p) => p.label))}`);
  if (needsConnection.length > 0) facts.push(`Needs your connection: ${nameList(needsConnection.map((p) => p.label))}`);
  const lastAnswer = Math.max(0, ...answering.map((p) => p.health.lastSuccessAt ?? 0));
  if (lastAnswer > 0) facts.push(`Last answer: ${formatTimestamp(lastAnswer)}`);

  if (answering.length === 0 && failing.length === 0) {
    return {
      id: "market-data", name: "Market data", status: "No recent evidence", tone: "neutral", impact: "attention",
      summary: "No market-data source has been asked for prices since the server started.", facts, source,
    };
  }
  if (answering.length === 0) {
    return {
      id: "market-data", name: "Market data", status: "Unavailable", tone: "critical", impact: "degraded",
      summary: `No market-data source is answering. ${failing[0]!.label}: ${problem(failing[0]!)!.replace(/\.$/, "")}.`,
      facts, source,
    };
  }
  // "Answering" is what the registry proves (a catalog or a price request
  // succeeded), not that every venue is streaming prices right now.
  const working = `${answering.length} source${answering.length === 1 ? " is" : "s are"} answering, including ${nameList(answering.map((p) => p.label), 2)}.`;
  if (failing.length === 0) {
    return {
      id: "market-data", name: "Market data", status: "Healthy", tone: "positive", impact: "normal",
      summary: working, facts, source,
    };
  }
  return {
    id: "market-data", name: "Market data", status: "Partial", tone: "warning", impact: "attention",
    summary: `${working} ${failing.length} source${failing.length === 1 ? " is" : "s are"} not answering here, `
      + `including ${failing[0]!.label}: ${problem(failing[0]!)!.replace(/\.$/, "")}.`,
    facts, source,
  };
}

function marketData(status: OpsStatus, providers?: ProviderEvidence): HealthItem {
  const rows = status.feeds.rows;
  if (rows.length === 0 && providers?.value && providers.value.length > 0) {
    return marketDataFromProviders(providers.value);
  }
  if (rows.length === 0) {
    return {
      id: "market-data", name: "Market data", status: "Unknown", tone: "neutral",
      impact: "attention", summary: "No feed has been assessed yet.", facts: [],
      source: "Incremental feed_health evidence from /api/ops/status",
    };
  }
  const ranked = [...rows].sort((a, b) => {
    const rank = { invalid: 2, degraded: 1, healthy: 0, unknown: 1 } as const;
    return (rank[b.integrity.state ?? "unknown"] ?? 1) - (rank[a.integrity.state ?? "unknown"] ?? 1);
  });
  const feed = ranked[0]!;
  const state = feed.integrity.state;
  const issue = feed.integrity.issueCodes[0];
  const issueCount = issue ? feed.integrity.issueCounts[issue] : undefined;
  const issueSummary = issue
    ? `${issueText(issue)}${issueCount === undefined ? "" : ` (${issueCount})`}`
    : feed.detail || "The feed is not currently evaluable.";
  const facts = [
    `${feed.integrity.symbol} · ${feed.integrity.interval} · Spot`,
    feed.integrity.latestCompletedBarAgeMs === null
      ? "Latest completed candle: no evidence"
      : `Latest completed candle age: ${formatDuration(feed.integrity.latestCompletedBarAgeMs)}`,
    `Last checked: ${formatTimestamp(feed.integrity.lastCheckedAt)}`,
  ];
  if (state === "invalid") {
    return {
      id: "market-data", name: "Market data", status: "Invalid", tone: "critical",
      impact: "degraded", summary: issueSummary, facts,
      source: "Incremental candle-integrity evidence from /api/ops/status",
    };
  }
  if (state === "degraded") {
    return {
      id: "market-data", name: "Market data", status: "Degraded", tone: "warning",
      impact: "attention", summary: issueSummary, facts,
      source: "Incremental candle-integrity evidence from /api/ops/status",
    };
  }
  if (state !== "healthy" || rows.some((row) => row.integrity.state !== "healthy")) {
    return {
      id: "market-data", name: "Market data", status: "Unknown", tone: "neutral",
      impact: "attention", summary: "At least one assessed feed lacks conclusive integrity evidence.", facts,
      source: "Incremental candle-integrity evidence from /api/ops/status",
    };
  }
  return {
    id: "market-data", name: "Market data", status: "Healthy", tone: "positive",
    impact: "normal", summary: `${rows.length} feed${rows.length === 1 ? "" : "s"} current and structurally valid.`,
    facts, source: "Incremental candle-integrity evidence from /api/ops/status",
  };
}

function liveRunner(status: OpsStatus): HealthItem {
  if (!status.emitter.liveRunnerEnabled) {
    return {
      id: "live-runner", name: "Live runner", status: "Disabled", tone: "neutral",
      impact: "neutral", summary: "Live emission is intentionally disabled by configuration.",
      facts: [`${status.deployments.active} active deployment(s)`],
      source: "Live runner configuration and emitter lease from /api/ops/status",
    };
  }
  if (status.emitter.holdsLease) {
    return {
      id: "live-runner", name: "Live runner", status: "Healthy", tone: "positive",
      impact: "normal", summary: "This process holds the emitter lease.",
      facts: [
        `${status.deployments.active} active · ${status.deployments.paused} paused`,
        `Lease expires: ${formatTimestamp(status.emitter.lease?.expiresAt ?? null)}`,
      ], source: "Live runner configuration and emitter lease from /api/ops/status",
    };
  }
  if (status.emitter.lease) {
    return {
      id: "live-runner", name: "Live runner", status: "Standby", tone: "neutral",
      impact: "neutral", summary: "Another process holds the emitter lease; this process will not emit.",
      facts: [`Lease holder: ${status.emitter.lease.holder}`],
      source: "Live runner configuration and emitter lease from /api/ops/status",
    };
  }
  return {
    id: "live-runner", name: "Live runner", status: "Attention", tone: "warning",
    impact: "attention", summary: "The live runner is enabled, but no emitter lease is visible.",
    facts: [`${status.deployments.active} active deployment(s)`],
    source: "Live runner configuration and emitter lease from /api/ops/status",
  };
}

function alertRunner(status: OpsStatus): HealthItem {
  const runner = status.alertRunner;
  const map = {
    healthy: { label: "Healthy", tone: "positive", impact: "normal" },
    degraded: { label: "Degraded", tone: "warning", impact: "attention" },
    unknown: { label: "No recent evidence", tone: "neutral", impact: "attention" },
    disabled: { label: "Disabled", tone: "neutral", impact: "neutral" },
    not_configured: { label: "Not configured", tone: "neutral", impact: "neutral" },
  } as const;
  const presentation = map[runner.state];
  return {
    id: "alerts", name: "Alerts", status: presentation.label,
    tone: presentation.tone, impact: presentation.impact, summary: runner.reason,
    facts: [
      `${runner.active} active · ${runner.recent} recent · ${runner.stale} stale`,
      `Last evaluated: ${formatTimestamp(runner.lastEvaluatedAt)}`,
    ], source: "Active alert evaluation watermarks from /api/ops/status (not configuration alone)",
  };
}

function scanner(evidence: ScannerEvidence): HealthItem {
  if (evidence.loading) {
    return {
      id: "scanner", name: "Screener", status: "Loading", tone: "neutral", impact: "neutral",
      summary: "Reading Screener health evidence…", facts: [], source: "/api/scanner/health",
    };
  }
  if (evidence.error) {
    const unconfigured = evidence.error.toLowerCase().includes("not configured");
    return {
      id: "scanner", name: "Screener", status: unconfigured ? "Not configured" : "Unavailable",
      // R20-06: a service this installation does not run is a setting, not a problem to attend to.
      tone: unconfigured ? "neutral" : "critical", impact: unconfigured ? "neutral" : "degraded",
      summary: evidence.error, facts: [], source: "/api/scanner/health",
    };
  }
  const value = evidence.value as Partial<ScannerHealthContract> | undefined;
  if (!value || value.ok !== true) {
    return {
      id: "scanner", name: "Screener", status: "Unknown", tone: "neutral", impact: "attention",
      summary: "Screener health returned no recognized evidence.", facts: [], source: "/api/scanner/health",
    };
  }
  const counts = `${value.resolved ?? 0} resolved · ${value.unresolved ?? 0} unresolved symbols`;
  if (value.data === "unavailable") {
    // Up and answering, but with no market data to serve (e.g. its exchange
    // is unreachable from that host): not "N symbols unresolved".
    return {
      id: "scanner", name: "Screener", status: "Unavailable", tone: "critical", impact: "degraded",
      summary: value.reason || "The Screener is running but has no market data.",
      facts: [counts], source: "Screener service /api/health via /api/scanner/health",
    };
  }
  const failing = scannerFailingSeriesFact(value);
  if (value.data === "partial" && value.reason) {
    return {
      id: "scanner", name: "Screener", status: "Attention", tone: "warning", impact: "attention",
      summary: value.reason,
      facts: [counts, ...(failing ? [failing] : []), `Last refresh: ${formatTimestamp(value.last_refresh_at ?? null)}`],
      source: "Screener service /api/health via /api/scanner/health",
    };
  }
  if (value.last_refresh_error) {
    return {
      id: "scanner", name: "Screener", status: "Degraded", tone: "warning", impact: "attention",
      summary: value.last_refresh_error,
      facts: [
        `${value.resolved ?? 0} resolved · ${value.unresolved ?? 0} unresolved symbols`,
        ...(failing ? [failing] : []),
        `Last refresh: ${formatTimestamp(value.last_refresh_at ?? null)}`,
      ], source: "Screener service /api/health via /api/scanner/health",
    };
  }
  if (value.last_refresh_at === null || value.last_refresh_at === undefined) {
    return {
      id: "scanner", name: "Screener", status: "No recent evidence", tone: "neutral", impact: "attention",
      summary: "The Screener service is reachable but has not recorded a refresh.", facts: [],
      source: "Screener service /api/health via /api/scanner/health",
    };
  }
  const unresolved = value.unresolved ?? 0;
  return {
    id: "scanner", name: "Screener", status: unresolved > 0 ? "Attention" : "Healthy",
    tone: unresolved > 0 ? "warning" : "positive", impact: unresolved > 0 ? "attention" : "normal",
    summary: unresolved > 0
      ? `${unresolved} configured symbol${unresolved === 1 ? " is" : "s are"} unresolved.`
      : "Service is reachable and its last refresh reported no error.",
    facts: [
      `${value.resolved ?? 0} resolved · ${unresolved} unresolved symbols`,
      `Last refresh: ${formatTimestamp(value.last_refresh_at)}`,
    ], source: "Screener service /api/health via /api/scanner/health",
  };
}

/**
 * JOURNEYS-C: Research (Backtest, Optimize, recipes) had no health item, so an
 * operator learned that it could not work here only by running something.
 */
/**
 * UX-04: what Research can price here, in words, from the registry the
 * charts read (the same rule as the backend's `venueSources`: candles
 * declared supported and not unavailable). Null when nothing is readable or
 * the registry was not read.
 */
export function researchMarketsWords(providers: readonly MarketProviderHealth[] | undefined): string | null {
  if (!providers) return null;
  const readable = providers.filter((p) => p.capabilities?.candles?.support === "supported"
    && p.health.state !== "unavailable");
  const crypto = readable.filter((p) => /-spot$/.test(p.id) && p.id !== "binance-spot")
    .map((p) => p.label.replace(/( Exchange)? Spot$/, ""));
  const parts: string[] = [];
  if (crypto.length > 0) parts.push(`crypto spot (${nameList(crypto, 2)})`);
  if (readable.some((p) => p.id.startsWith("alpaca-"))) parts.push("U.S. stocks and ETFs");
  if (readable.some((p) => p.id.startsWith("oanda-"))) parts.push("OANDA FX and metals");
  if (parts.length === 0) return null;
  const list = parts.length === 1 ? parts[0]! : `${parts.slice(0, -1).join(", ")}${parts.length > 2 ? "," : ""} and ${parts[parts.length - 1]}`;
  return `Backtest, Optimize and Stress run on ${list}.`;
}

export function research(evidence: ResearchEvidence, providers?: readonly MarketProviderHealth[]): HealthItem {
  const source = "Research service via /api/research/optimize/runs; backtest prices via /api/optimizer/runs/data-source";
  if (evidence.loading) {
    return { id: "research", name: "Research", status: "Loading", tone: "neutral", impact: "neutral",
      summary: "Reading Research health evidence…", facts: [], source };
  }
  const facts: string[] = [];
  const service = evidence.service;
  const serviceDown = !service || "error" in service;
  facts.push(!service ? "Research service: no answer"
    : "error" in service ? `Research service: ${service.error.replace(/\.$/, "")}`
      : `Research service: answering (${service.runs} recent recipe run${service.runs === 1 ? "" : "s"})`);
  const prices = evidence.prices;
  const pricesRefused = !!prices && !("error" in prices) && prices.state !== "reachable";
  const pricesUnknown = !prices || "error" in prices;
  if (prices && !("error" in prices)) {
    facts.push(`${prices.label} prices (${prices.host}): ${prices.state === "reachable" ? "reachable"
      : prices.state === "refused_here" ? "refuses this location" : "not answering"}`);
  } else {
    facts.push(`Binance prices: ${prices && "error" in prices ? prices.error : "not checked"}`);
  }
  // UX-04: Binance is one source among several. Once the registry shows
  // others Research can read, the refusal is the exception, not the headline.
  const works = researchMarketsWords(providers);
  if (pricesRefused && !works) {
    return { id: "research", name: "Research", status: "Limited", tone: "warning", impact: "attention",
      summary: (prices as MarketDataReach).sentence
        ?? `${(prices as MarketDataReach).label} cannot be downloaded here, so backtests over new dates fail.`,
      facts, source };
  }
  if (serviceDown) {
    return { id: "research", name: "Research", status: "Attention", tone: "warning", impact: "attention",
      summary: service && "error" in service ? service.error
        : "The Research service did not answer. Backtest and Stress work without it.",
      facts, source };
  }
  if (pricesRefused) {
    const binance = (prices as MarketDataReach).state === "refused_here"
      ? "Binance prices cannot be downloaded here." : "Binance prices could not be reached just now.";
    return { id: "research", name: "Research", status: "Partial", tone: "warning", impact: "attention",
      summary: `${works} ${binance}`, facts, source };
  }
  if (pricesUnknown) {
    return { id: "research", name: "Research", status: "Unknown", tone: "neutral", impact: "attention",
      summary: "The Research service answers, but whether Binance prices can be downloaded was not checked.",
      facts, source };
  }
  return { id: "research", name: "Research", status: "Healthy", tone: "positive", impact: "normal",
    summary: "The Research service answers and backtest prices can be downloaded.", facts, source };
}

function database(status: OpsStatus): HealthItem {
  const db = status.database;
  if (db.ready) {
    return {
      id: "database", name: "Database", status: "Healthy", tone: "positive", impact: "normal",
      summary: "Database is reachable and the shipped schema is current.",
      facts: [`${db.schema.applied}/${db.schema.expected} migrations applied`, `Checked: ${formatTimestamp(db.time)}`],
      source: "Existing database readiness check, included in /api/ops/status",
    };
  }
  const databaseUnavailable = db.checks.database === "unavailable";
  return {
    id: "database", name: "Database", status: "Degraded", tone: "critical", impact: "degraded",
    summary: databaseUnavailable ? "Database readiness check failed." : `Database schema is ${db.checks.schema}.`,
    facts: db.schema?.missing.length ? [`Missing: ${db.schema.missing.join(", ")}`] : [],
    source: "Existing database readiness check, included in /api/ops/status",
  };
}

function delivery(status: OpsStatus): HealthItem {
  const state = status.delivery.state;
  const presentation = state === "healthy"
    ? { label: "Healthy", tone: "positive", impact: "normal" }
    : state === "idle"
      ? { label: "No recent evidence", tone: "neutral", impact: "neutral" }
      : state === "degraded"
        ? { label: "Degraded", tone: "warning", impact: "attention" }
        : { label: state === "stalled" ? "Stalled" : "Failing", tone: "critical", impact: "degraded" };
  return {
    id: "delivery", name: "Webhook delivery", status: presentation.label,
    tone: presentation.tone as HealthTone, impact: presentation.impact as HealthImpact,
    summary: status.delivery.summary,
    facts: [
      `${status.delivery.counts.sent} sent · ${status.delivery.counts.failed} failed · ${status.delivery.counts.blocked} blocked`,
      `Last delivered: ${formatTimestamp(status.delivery.lastSentAt)}`,
    ], source: `Persisted delivery outcomes, last ${status.delivery.windowHours}h`,
  };
}

function tradingMode(status: OpsStatus): HealthItem {
  const risk = status.risk;
  if (risk.tradingHalted) {
    const operator = risk.haltedBy === "operator";
    return {
      id: "trading-mode", name: "Trading Mode",
      status: operator ? "Operator halted" : "Risk blocked", tone: "halted", impact: "neutral",
      summary: operator
        ? "Trading was intentionally halted by an operator; this is not a system crash."
        : "Trading is blocked by an authoritative risk control.",
      facts: [risk.haltedReason ? `Reason: ${risk.haltedReason}` : "Reason: not recorded", `Since: ${formatTimestamp(risk.haltedAt)}`],
      source: "Latched risk state from /api/ops/status",
    };
  }
  if (status.bot.state === "UNAVAILABLE") {
    const reason = status.bot.reason.replaceAll("_", " ");
    return {
      id: "trading-mode", name: "Trading Mode", status: "Bot unavailable",
      tone: "critical", impact: "degraded",
      summary: "The configured execution bot did not provide authoritative operating state.",
      facts: [`Reason: ${reason}`, `${status.bot.configuredEndpoints} configured endpoint(s)`],
      source: "Credentialed execution-bot operations contract via /api/ops/status",
    };
  }
  if (status.bot.state === "CONNECTED" && status.bot.status.execution.halted) {
    return {
      id: "trading-mode", name: "Trading Mode", status: "Bot halted",
      tone: "halted", impact: "attention",
      summary: "The execution bot is intentionally refusing orders; Platform subsystem health is separate.",
      facts: [
        status.bot.status.execution.haltedReason
          ? `Reason: ${status.bot.status.execution.haltedReason}`
          : "Reason: not recorded",
        `Bot read: ${formatTimestamp(status.bot.status.time)}`,
      ], source: "Credentialed execution-bot operations contract via /api/ops/status",
    };
  }
  const botMode = status.bot.state === "CONNECTED"
    ? BOT_MODE_WORDS[status.bot.status.execution.mode] ?? status.bot.status.execution.mode
    : "unknown";
  /*
   * The Bot's dry run is not the Platform's Paper. This row used to show
   * "Paper" for a dry-run Bot, while the Bot page, the Journal (its own
   * DRY RUN card) and the Bot's guide all keep the two apart: Paper is the
   * Platform simulating an automation's fills; dry run is the Bot simulating
   * every order it receives. One name each, and this row now uses the Bot's.
   */
  const dryRun = status.bot.state === "CONNECTED" && status.bot.status.execution.dryRun;
  const visibleMode = dryRun
    ? "Dry run (simulated)"
    : status.mode === "LIVE" ? "Live" : PLATFORM_MODE_WORDS[status.mode] ?? status.mode;
  return {
    id: "trading-mode", name: "Trading Mode", status: visibleMode,
    tone: status.mode === "LIVE" ? "positive" : "neutral", impact: "neutral",
    summary: dryRun
      ? "The Bot simulates every order it receives, so nothing reaches an exchange. This is a setting, not a fault."
      : status.mode === "LIVE"
        ? "Platform emission is armed; execution remains subject to bot and risk controls."
        : "This is how the install is set to operate, not a fault.",
    facts: [
      `Bot execution: ${botMode}`,
      `${status.deployments.automated} automated · ${status.deployments.paper} paper · ${status.deployments.signalOnly} signal-only`,
    ], source: "Risk latch, emitter mode, deployment delivery modes and bot status",
  };
}

/** The Bot's execution modes in words; the enum is never page copy. */
const BOT_MODE_WORDS: Readonly<Record<string, string>> = {
  DRY_RUN: "dry run (simulated)",
  LIVE: "live orders",
  HALTED: "halted",
};

/** The Platform's emitter modes in words. */
const PLATFORM_MODE_WORDS: Readonly<Record<string, string>> = {
  STANDBY: "Standby",
  DISABLED: "Signals off",
  HALTED: "Halted",
};

export function buildOperationsOverview(status: OpsStatus, scannerEvidence: ScannerEvidence,
  more: { providers?: ProviderEvidence; research?: ResearchEvidence } = {}): OperationsOverview {
  const items = [
    marketData(status, more.providers), liveRunner(status), alertRunner(status), scanner(scannerEvidence),
    ...(more.research ? [research(more.research, more.providers?.value)] : []),
    database(status), delivery(status), tradingMode(status),
  ];
  return overviewFromItems(status, items);
}

/**
 * The one-word answer the header carries on every page.
 *
 * Same rules as the Operations page, over the subsystems a trader depends on
 * from anywhere: the Scanner is left out, because "Degraded" on every page
 * because the Screener service is not configured is alarm about a feature
 * the trader may not use. The full page still names it.
 */
export function compactHealth(status: OpsStatus): OperationsOverview {
  const items = [
    marketData(status), liveRunner(status), alertRunner(status),
    database(status), delivery(status), tradingMode(status),
  ];
  return overviewFromItems(status, items);
}

function overviewFromItems(status: OpsStatus, items: HealthItem[]): OperationsOverview {
  const botHalted = status.bot.state === "CONNECTED" && status.bot.status.execution.halted;
  if (status.risk.tradingHalted || botHalted) {
    const degraded = items.filter((item) => item.impact === "degraded").length;
    const attention = items.filter((item) => item.impact === "attention").length;
    return {
      status: "Halted", tone: "halted",
      // Name the switch: the Platform halt and the Bot halt are separate, and
      // only the Bot halt stops the Bot's TP/SL checks.
      summary: `${status.risk.tradingHalted && botHalted ? "The Platform and the Bot are halted"
        : status.risk.tradingHalted ? "The Platform is halted (the Bot is not)"
          : "The Bot is halted (the Platform is not)"}: trading is intentionally blocked${degraded + attention > (botHalted ? 1 : 0) ? `; ${degraded + attention - (botHalted ? 1 : 0)} other subsystem${degraded + attention - (botHalted ? 1 : 0) === 1 ? " also needs" : "s also need"} attention` : "; available evidence is otherwise healthy"}.`,
      items,
    };
  }
  const degraded = items.filter((item) => item.impact === "degraded");
  if (degraded.length > 0) {
    return {
      status: "Degraded", tone: "critical",
      summary: `${degraded.map((item) => item.name).join(", ")} ${degraded.length === 1 ? "is" : "are"} not operational.`, items,
    };
  }
  const attention = items.filter((item) => item.impact === "attention");
  if (attention.length > 0) {
    return {
      status: "Attention", tone: "warning",
      summary: `${attention.map((item) => item.name).join(", ")} ${attention.length === 1 ? "needs" : "need"} attention or stronger evidence.`, items,
    };
  }
  return { status: "Healthy", tone: "positive", summary: "All configured subsystems with authoritative evidence are operational.", items };
}

/**
 * OWNER17 NAV-02: "16 sources answering" is not "16 markets work here".
 *
 * A source ANSWERING is the registry's fact: it replied to a request from this
 * server. Whether a FEATURE can use a market is each feature's own contract:
 * the chart reads price history from any source that declares candles; the
 * Screener's shared starter list scores one exchange's Spot pairs (each account's
 * own lists reach any venue the chart reads); Alerts and
 * Backtest/Optimize/Stress take crypto spot, U.S. stocks and ETFs, and OANDA
 * FX and metals (backend `ALERT_MARKETS_WORDS` / `BACKTEST_MARKETS_WORDS`);
 * Shariah researches exact spot listings on Binance (USDT pairs) and on every
 * spot source whose catalogue is public (backend `spotResearchVenues`). Each
 * row says what the feature supports, then which of ITS sources answer now —
 * read from the registry and the Screener's health, no new health service.
 */
export interface FeatureSupportRow {
  id: "chart-history" | "screener" | "alerts" | "shariah" | "research";
  feature: string;
  /** Which markets the feature can use at all: its own contract. */
  supports: string;
  /** What of that works from here right now. */
  now: string;
  tone: HealthTone;
  status: string;
}

export const FEATURE_SUPPORT_NOTE = "A source answering means it replied to this server. It does not mean every "
  + "feature can use it: each feature below works only on the markets it supports, and only while their source answers.";

const isCryptoSpot = (p: MarketProviderHealth): boolean => /-spot$/.test(p.id);
const isEquities = (p: MarketProviderHealth): boolean => p.id.startsWith("alpaca-");
const isFx = (p: MarketProviderHealth): boolean => p.id.startsWith("oanda-");
const hasHistory = (p: MarketProviderHealth): boolean => p.capabilities?.candles?.support === "supported";
const answersNow = (p: MarketProviderHealth): boolean =>
  !needsYourConnection(p) && providerProblem(p) === null && p.health.lastSuccessAt !== null;
const shortName = (p: MarketProviderHealth): string => p.label.replace(/( Exchange)? Spot$/, "");

/** "Answering now: …. Not answering here: Binance Spot (…)." over the sources one feature reads. */
function sourcesNow(sources: readonly MarketProviderHealth[]): { now: string; tone: HealthTone; status: string } {
  const ok = sources.filter(answersNow);
  const down = sources.filter((p) => !needsYourConnection(p) && providerProblem(p) !== null);
  const idle = sources.filter((p) => !needsYourConnection(p) && providerProblem(p) === null && p.health.lastSuccessAt === null);
  const connect = sources.filter(needsYourConnection);
  const parts: string[] = [];
  if (ok.length > 0) parts.push(`Answering now: ${nameList(ok.map((p) => p.label))}.`);
  if (down.length > 0) {
    parts.push(`Not answering here: ${down.slice(0, 2).map((p) => `${p.label} (${providerProblem(p)!.replace(/\.$/, "")})`).join(", ")}`
      + `${down.length > 2 ? ` and ${down.length - 2} more` : ""}.`);
  }
  if (idle.length > 0) parts.push(`Not asked yet: ${nameList(idle.map((p) => p.label))}.`);
  if (connect.length > 0) parts.push(`Needs a connection first: ${nameList(connect.map((p) => p.label))}.`);
  if (parts.length === 0) return { now: "No source for this feature is known to this server.", tone: "neutral", status: "Unknown" };
  if (ok.length > 0 && down.length === 0) return { now: parts.join(" "), tone: "positive", status: "Works here" };
  if (ok.length > 0) return { now: parts.join(" "), tone: "warning", status: "Partial" };
  if (down.length > 0) return { now: parts.join(" "), tone: "critical", status: "Not here" };
  return { now: parts.join(" "), tone: "neutral", status: "No recent evidence" };
}

/** "crypto spot (Coinbase, Kraken and 6 more), U.S. stocks and ETFs and OANDA FX and metals" */
function kindsWords(sources: readonly MarketProviderHealth[]): string {
  const crypto = sources.filter(isCryptoSpot);
  const derivatives = sources.filter((p) => !isCryptoSpot(p) && !isEquities(p) && !isFx(p));
  const parts: string[] = [];
  if (crypto.length > 0) parts.push(`crypto spot (${nameList(crypto.map(shortName), 3)})`);
  if (derivatives.length > 0) parts.push(`other crypto markets (${nameList(derivatives.map((p) => p.label), 2)})`);
  if (sources.some(isEquities)) parts.push("U.S. stocks and ETFs");
  if (sources.some(isFx)) parts.push("OANDA FX and metals");
  if (parts.length <= 1) return parts[0] ?? "no market";
  return `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
}

const SPOT_STOCKS_FX = "Crypto spot, U.S. stocks and ETFs, and OANDA FX and metals; not perpetuals, futures or indices.";

function screenerSupport(evidence: ScannerEvidence): FeatureSupportRow {
  const value = evidence.value as Partial<ScannerHealthContract> | undefined;
  // The service's exchange id (SCREENER_EXCHANGE), in the venue's own name.
  const names: Record<string, string> = { binance: "Binance", coinbaseexchange: "Coinbase", coinbase: "Coinbase", kraken: "Kraken" };
  const exchange = value?.exchange
    ? names[value.exchange.toLowerCase()] ?? `${value.exchange.charAt(0).toUpperCase()}${value.exchange.slice(1)}` : "One exchange";
  // R22-05: the shared starter list is the service's own (its health counts it); since R20-02 each account's own
  // lists (watchlists) are scored from the Platform's market path, on any venue the chart reads.
  const supports = `Shared starter list: ${exchange} Spot${value?.symbols ? `, ${value.symbols} pairs` : ""}. `
    + "Your own lists can also hold stocks, ETFs, FX, metals and crypto on any venue the chart reads.";
  const row = (now: string, tone: HealthTone, status: string): FeatureSupportRow =>
    ({ id: "screener", feature: "Screener", supports, now, tone, status });
  if (evidence.loading) return row("Reading the Screener's health…", "neutral", "Loading");
  if (evidence.error) {
    return evidence.error.toLowerCase().includes("not configured")
      ? row("The Screener is not configured on this server.", "neutral", "Not configured")
      : row(evidence.error, "critical", "Not here");
  }
  if (!value || value.ok !== true) return row("The Screener's health returned no recognized evidence.", "neutral", "Unknown");
  if (value.data === "unavailable") return row(value.reason || "The Screener is running but has no market data.", "critical", "Not here");
  const failing = scannerFailingSeriesFact(value);
  if (value.data === "partial") {
    return row(`${value.reason ?? "Some pairs have no data."}${failing ? ` ${failing}.` : ""}`, "warning", "Partial");
  }
  return row(`Scoring ${value.resolved ?? 0} pair${value.resolved === 1 ? "" : "s"}${value.unresolved ? `; ${value.unresolved} unresolved` : ""}.`,
    value.unresolved ? "warning" : "positive", value.unresolved ? "Partial" : "Works here");
}

export function featureSupport(providers: readonly MarketProviderHealth[] | undefined,
  scannerEvidence: ScannerEvidence): FeatureSupportRow[] {
  const list = providers ?? [];
  const known = providers !== undefined;
  const pending = { now: "Reading the market-data registry…", tone: "neutral" as HealthTone, status: "Loading" };

  // Chart history: every source that declares candles, plus the ones that answer without serving any.
  const history = list.filter((p) => hasHistory(p) || needsYourConnection(p));
  const chart = known ? sourcesNow(history) : pending;
  const noHistory = list.filter((p) => !hasHistory(p) && !needsYourConnection(p) && answersNow(p));
  const chartRow: FeatureSupportRow = {
    id: "chart-history", feature: "Chart history",
    supports: known ? `Price history from ${list.filter(hasHistory).length} source${list.filter(hasHistory).length === 1 ? "" : "s"}: `
      + `${kindsWords(list.filter(hasHistory))}.` : "Every source that declares price history.",
    now: noHistory.length > 0 ? `${chart.now} Answers, but serves no price history: ${nameList(noHistory.map((p) => p.label))}.` : chart.now,
    tone: chart.tone, status: chart.status,
  };

  // Alerts and Research read the same kinds of market through the same market layer.
  const spotStocksFx = list.filter((p) => (isCryptoSpot(p) || isEquities(p) || isFx(p)) && (hasHistory(p) || needsYourConnection(p)));
  const markets = known ? sourcesNow(spotStocksFx) : pending;
  const binance = list.find((p) => p.id === "binance-spot");
  const binanceDown = binance !== undefined && providerProblem(binance) !== null;
  const alertsRow: FeatureSupportRow = {
    id: "alerts", feature: "Alerts",
    // R25 (pages review F14): the static line follows the live state — never "checked live" beside "cannot be checked".
    supports: binanceDown
      ? `${SPOT_STOCKS_FX} Other markets are checked when each bar closes; Binance Spot cannot be read from this server.`
      : `${SPOT_STOCKS_FX} Binance Spot alerts are checked live; other markets when each bar closes.`,
    now: `${markets.now}${binanceDown ? " Binance Spot alerts cannot be checked from here." : ""}`,
    tone: markets.tone, status: markets.status,
  };
  const researchRow: FeatureSupportRow = {
    id: "research", feature: "Backtest, Optimize, Stress",
    supports: SPOT_STOCKS_FX, now: markets.now, tone: markets.tone, status: markets.status,
  };

  // Shariah: Binance Spot USDT (its own list) and every spot source with a public catalogue.
  const shariahSources = list.filter((p) => p.id === "binance-spot"
    || (isCryptoSpot(p) && p.access?.mode === "public"));
  const shariah = known ? sourcesNow(shariahSources) : pending;
  const listings = shariahSources.filter((p) => p.id !== "binance-spot").map(shortName);
  const shariahRow: FeatureSupportRow = {
    id: "shariah", feature: "Shariah research",
    // R23 D3: the crypto research batches and the separate stock facts workflow are two different methods;
    // neither is a claim that anything is Eligible. FX and derivatives have no screening method here.
    supports: `Crypto research batches: exact spot listings on Binance (USDT pairs)${listings.length > 0 ? ` and on ${nameList(listings, 3)}` : ""}. `
      + "U.S. stocks: a separate facts workflow (sourced facts you import and adopt, and a stock screening method you choose). "
      + "FX and derivatives: no screening method yet.",
    now: known ? `${shariah.now} Refreshing a market's list needs its source to answer; a stored list stays usable.` : shariah.now,
    tone: shariah.tone, status: shariah.status,
  };

  return [chartRow, screenerSupport(scannerEvidence), alertsRow, shariahRow, researchRow];
}

export function formatTimestamp(value: string | number | null): string {
  if (value === null) return "No evidence";
  const date = typeof value === "number" ? new Date(value) : new Date(value);
  return Number.isNaN(date.getTime()) ? "Invalid timestamp" : date.toLocaleString();
}

export function formatDuration(milliseconds: number): string {
  const minutes = Math.max(0, Math.round(milliseconds / 60_000));
  if (minutes < 1) return "under 1m";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const remainder = minutes % 60;
  return remainder === 0 ? `${hours}h` : `${hours}h ${remainder}m`;
}
