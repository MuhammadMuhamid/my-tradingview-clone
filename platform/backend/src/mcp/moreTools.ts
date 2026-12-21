/**
 * MCP-03: the tools beyond V0 — run a script, change saved layouts, drawings,
 * watchlists and alerts, and read / start / cancel research.
 *
 * Same rules as `tools.ts`: every tool is a thin adapter over an EXISTING
 * Platform route (`security/aiTokens.ts` `AI_ROUTES`), called with the person's
 * token; the Platform decides ownership, scopes and limits on every call and
 * re-checks the connection at commit. No tool takes a user id.
 *
 * Each family needs an ability the person ticked when creating the connection
 * (Profile → Connected applications). A tool is listed only when the
 * connection has it, and the Platform refuses the call anyway if it does not.
 *
 * Every change names what it read (base_version / base_revision), so it can
 * never overwrite an edit made meanwhile in a browser or another app.
 * Nothing here can place orders, run the Bot, activate a strategy or change
 * an administrator setting: none of those routes is reachable by a token.
 */
import { randomBytes } from "node:crypto";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { ToolError, remedyForScope, type PlatformApi } from "./platformApi";
import { RELOAD_NOTE, run, uuidArg, type Journal, type LayoutRow } from "./tools";
import { INTERVALS, INTERVAL_MS } from "../types/market";
import type { DrawingState } from "../repositories/chartState";
import type { WatchlistRow } from "../repositories/watchlists";
import type { MaAlertRow } from "../types/maAlerts";
import { SECRET_KEY, withoutSecretInputs, withoutSecretKeys } from "../research/secretKeys";

interface Ctx {
  has: (...scopes: string[]) => boolean;
  canWrite: (...scopes: string[]) => boolean;
  journal: Journal;
}

const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } as const;
const DESTRUCTIVE = { ...WRITE, destructiveHint: true } as const;
const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

const REVISION = z.string().regex(/^[1-9][0-9]{0,18}$/, "a revision from a list tool");
const INSTRUMENT = z.string().min(1).max(200).regex(/^[A-Za-z0-9:._/-]+$/, "a ticker or an instrument id from market_search");
const LAYOUT_NOTE = "If that layout is open in a browser with autosave on, reload the page there first, or the browser's next autosave may replace this change.";

/** A 409 from a write: the item moved on since it was read. */
const staleError = (what: string, hint: string, details: Record<string, unknown> = {}) =>
  new ToolError("STALE_REVISION", `${what} changed since you read it, so nothing was changed.`, hint, details);

/** The Platform's own words for a refusal, when it gave some. */
const said = (body: unknown): string => {
  const text = typeof body === "object" && body !== null ? (body as { error?: unknown }).error : undefined;
  return typeof text === "string" ? text.slice(0, 300) : "";
};

// ── drawings ────────────────────────────────────────────────────────────────

/** The drawing tools an AI connection may place, with their anchor counts (frontend `TOOL_POINTS`). */
const DRAWING_POINTS = {
  trend: 2, ray: 2, extended: 2, arrow: 2, hline: 1, hray: 1, vline: 1, crossline: 1,
  rect: 2, ellipse: 2, fib: 2, text: 1, note: 1, pricelabel: 1,
} as const;
type DrawingToolName = keyof typeof DRAWING_POINTS;
const DRAWING_TOOLS = Object.keys(DRAWING_POINTS) as [DrawingToolName, ...DrawingToolName[]];

const ANCHOR = z.object({
  time: z.union([z.number().positive(), z.string().min(1).max(40)])
    .describe("bar time: ISO date-time, or epoch seconds/milliseconds"),
  price: z.number().finite(),
});

/** Chart time units are epoch SECONDS. */
function anchorSeconds(time: number | string): number {
  const ms = typeof time === "string" ? Date.parse(time) : time < 1e12 ? time * 1000 : time;
  if (!Number.isFinite(ms) || ms <= 0) throw new ToolError("INVALID_INPUT", `"${String(time).slice(0, 40)}" is not a time.`);
  return Math.floor(ms / 1000);
}

const STYLE = {
  color: z.string().regex(/^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/).optional().describe("#rrggbb"),
  width: z.number().int().min(1).max(4).optional(),
  text: z.string().max(200).optional(),
  name: z.string().max(60).optional(),
};

interface DrawingObj {
  id?: unknown; tool?: unknown; name?: unknown; points?: unknown; locked?: unknown; hidden?: unknown;
  style?: Record<string, unknown>;
}

// ── research ────────────────────────────────────────────────────────────────

interface RunView {
  id: string; strategyId: number | null; symbol: string; timeframe: string; startTime: string; endTime: string;
  varied: unknown; objectiveText: string; budget: number; total: number; status: string; error: string | null;
  createdAt: string; finishedAt: string | null;
  pine?: { scriptId?: string | null; revision?: string | null; name?: string | null } | null;
}
const runSummary = (r: RunView) => ({
  run_id: r.id, status: r.status, symbol: r.symbol, timeframe: r.timeframe, start: r.startTime, end: r.endTime,
  // R26-D6: which strategy ran — a built-in one, or the Pine script (and the revision frozen for the run).
  strategy: r.pine ? { kind: "pine", script_id: r.pine.scriptId ?? null, name: r.pine.name ?? null, revision: r.pine.revision ?? null }
    : { kind: "built-in", strategy_id: r.strategyId },
  settings_tested: r.total,
  // A varied setting named like a credential is left out, as in `settingsOf` (review LOW).
  varied: Array.isArray(r.varied) ? (r.varied as { key?: unknown }[]).filter((v) => !SECRET_KEY.test(String(v?.key ?? ""))) : r.varied, objective: r.objectiveText, error: r.error,
  created_at: r.createdAt, finished_at: r.finishedAt,
});

// ── script run ──────────────────────────────────────────────────────────────

interface PinePlotOut { title?: unknown; data?: unknown }
interface RunAnswer {
  ok: boolean; errors?: { line: number; col: number; message: string }[];
  meta?: { kind?: string; title?: string };
  times?: number[]; plots?: PinePlotOut[]; shapes?: unknown[];
  metrics?: Record<string, unknown>; trades?: Record<string, unknown>[];
}

const iso = (sec: number | undefined) => (sec === undefined ? null : new Date(sec * 1000).toISOString());

/** A bounded picture of a run: per plot the last values and the range, never the full series. */
export function runSummaryOf(r: RunAnswer, last: number) {
  const times = Array.isArray(r.times) ? r.times : [];
  const plots = (r.plots ?? []).slice(0, 20).map((p) => {
    const data = Array.isArray(p.data) ? (p.data as (number | null)[]) : [];
    const values = data.filter((v): v is number => typeof v === "number" && Number.isFinite(v));
    const tail: { time: string | null; value: number | null }[] = [];
    for (let i = Math.max(0, data.length - last); i < data.length; i++) {
      tail.push({ time: iso(times[i]), value: typeof data[i] === "number" ? data[i] as number : null });
    }
    return {
      title: typeof p.title === "string" ? p.title.slice(0, 80) : "",
      points: data.length, values: values.length,
      min: values.length ? Math.min(...values) : null, max: values.length ? Math.max(...values) : null,
      last: tail,
    };
  });
  const trades = Array.isArray(r.trades) ? r.trades : null;
  return {
    kind: r.meta?.kind ?? null, title: r.meta?.title ?? null,
    bars: times.length, from: iso(times[0]), to: iso(times[times.length - 1]),
    plots, plots_total: (r.plots ?? []).length, markers: Array.isArray(r.shapes) ? r.shapes.length : 0,
    ...(r.metrics ? { metrics: r.metrics } : {}),
    ...(trades ? { trades_total: trades.length, last_trades: trades.slice(-5) } : {}),
    untrusted: ["title", "plots[].title"],
  };
}

/**
 * What research_start passes on as a market: a plain ticker or a canonical id.
 * The server (RESBT-01's validate) decides whether it can be simulated.
 */
const RESEARCH_SYMBOL_RE = /^(?:[A-Za-z0-9]{2,30}|instrument:v1:[A-Za-z0-9_:.-]{10,180})$/;

/** The provenance a search records (`optimizer/nativeInputs` InputManifest), the fields shown to an agent. */
interface RunInputs {
  engine?: { version?: string; fingerprint?: string };
  dataset?: { provider?: string; symbol?: string; timeframe?: string; startMs?: number; endMs?: number;
    requested?: { startMs?: number; endMs?: number } };
}
const isoMs = (ms: unknown) => (typeof ms === "number" && Number.isFinite(ms) ? new Date(ms).toISOString() : null);

/** What a search ran on: the engine and prices recorded at creation, and whether every setting saw the same. */
export function provenanceOf(b: { inputs?: RunInputs | null; dataset: { fingerprint?: string | null; consistent?: boolean };
  engine: { recorded?: string | null; consistent?: boolean }; applied?: { covered?: unknown } | null }) {
  const ds = b.inputs?.dataset;
  return {
    engine: { version: b.inputs?.engine?.version ?? null, fingerprint: b.engine.recorded ?? b.inputs?.engine?.fingerprint ?? null,
      consistent: b.engine.consistent ?? null },
    prices: ds ? { provider: ds.provider ?? null, symbol: ds.symbol ?? null, timeframe: ds.timeframe ?? null,
      start: isoMs(ds.startMs), end: isoMs(ds.endMs), requested_end: isoMs(ds.requested?.endMs),
      fingerprint: b.dataset.fingerprint ?? null, consistent: b.dataset.consistent ?? null } : null,
    covered: b.applied?.covered ?? null,
  };
}

/**
 * Settings as an agent may see them: a setting named like a credential, or
 * holding one, is left out by the same rule as a research-file export
 * (`research/secretKeys`), and named in `params_left_out`.
 */
function settingsOf(params: unknown): { params: Record<string, unknown>; params_left_out?: string[] } {
  const { value, dropped } = withoutSecretKeys(params);
  return { params: value, ...(dropped.length ? { params_left_out: dropped } : {}) };
}
function withoutSecretParams(row: unknown): unknown {
  if (!row || typeof row !== "object" || !("params" in row)) return row;
  return { ...(row as Record<string, unknown>), ...settingsOf((row as { params: unknown }).params) };
}

// ── stress (research:read) ─────────────────────────────────────────────────

interface StressView {
  id: string; strategyId: number; symbol: string; timeframe: string; status: string; error: string | null;
  createdAt: string; finishedAt: string | null; benchmarkSymbol: string; benchmarkInterval: string;
  params?: unknown; initialCapital?: number; commissionPct?: number; slippageTicks?: number; sourceBacktestId?: string | null;
  windows?: unknown[];
  discovery?: { benchmark?: unknown; searched?: { startMs: number; endMs: number; bars: number }; config?: unknown;
    dataCompleteness?: unknown; epistemicNote?: string };
}
interface StressResult {
  window?: { rank?: number; startMs?: number; endMs?: number; backtestId?: string };
  backtest?: { status?: string; endReason?: string | null; error?: string | null; metrics?: Record<string, unknown> | null } | null;
  target?: unknown;
}
const stressSummary = (r: StressView) => ({
  stress_id: r.id, status: r.status, strategy_id: r.strategyId, symbol: r.symbol, timeframe: r.timeframe,
  benchmark: { symbol: r.benchmarkSymbol, interval: r.benchmarkInterval }, windows_total: Array.isArray(r.windows) ? r.windows.length : null,
  error: r.error, created_at: r.createdAt, finished_at: r.finishedAt,
});
const METRIC_KEYS = ["netProfitPct", "maxDrawdownPct", "totalTrades", "winRatePct", "profitFactor", "entries", "avgTradePct"] as const;
function pickMetrics(m: Record<string, unknown> | null | undefined) {
  if (!m) return null;
  return Object.fromEntries(METRIC_KEYS.filter((k) => k in m).map((k) => [k, m[k]]));
}

// ── Shariah (shariah:read) ──────────────────────────────────────────────────

interface ShariahAnswer {
  symbol: string; buyAllowed: boolean; sellAllowed: boolean; buyBlockedReason: string | null;
  shariah?: { effectiveStatus?: string; publicationId?: string | null; policyVersion?: string | null };
  instrumentRule?: unknown;
  equity?: { methodology: string; label: string; implementationVersion: string; sourceUrl: string; factSetId: string | null;
    evaluation: unknown } | null;
}

export function registerMoreTools(server: McpServer, api: PlatformApi, { has, canWrite, journal }: Ctx): void {
  // ── run a script (research:run) ──────────────────────────────────────────
  if (has("research:run", "scripts:read")) {
    server.registerTool("script_run", {
      title: "Run a script on a market",
      description: "Run one of my (or a library) Pine scripts, or Pine source, on an instrument and timeframe, and get a short summary: each plot's last values and range, markers, and for strategy() scripts the test metrics. Nothing is saved. Uses the Platform's computing limits (it may answer busy). Pine indicators run on any instrument the chart can show; strategy() scripts run on crypto spot markets, U.S. stocks and ETFs, and OANDA FX and metals, at each venue's own fee (OANDA: the bid/ask spread), with no margin or leverage. request.security reads the chart's own symbol at its timeframe or higher, and up to 5 other symbols where the platform has their bars (named VENUE:TICKER, else on the chart's venue; never substituted with another market), using only bars closed by each chart bar.",
      inputSchema: z.object({
        script_id: uuidArg("the script").optional(),
        source: z.string().min(1).max(200_000).optional(),
        instrument: INSTRUMENT.describe("a Binance Spot ticker such as BTCUSDT, or an instrument id from market_search"),
        timeframe: z.string().min(2).max(6).describe("e.g. 15m, 1h, 4h, 1d"),
        bars: z.number().int().min(10).max(2000).default(300),
        inputs: z.record(z.string().max(64), z.union([z.number(), z.string().max(200), z.boolean()])).optional(),
        last: z.number().int().min(1).max(50).default(5).describe("how many final values per plot"),
      }),
      annotations: { ...READ, idempotentHint: false, openWorldHint: true },
    }, ({ script_id, source, instrument, timeframe, bars, inputs, last }) => run(async () => {
      if ((script_id === undefined) === (source === undefined)) {
        throw new ToolError("INVALID_INPUT", "Give either script_id or source.");
      }
      const step = (INTERVAL_MS as Record<string, number>)[timeframe];
      const endMs = Date.now();
      const body = {
        ...(script_id ? { scriptId: script_id } : { source }), symbol: instrument, timeframe,
        ...(step ? { startTime: new Date(endMs - bars * step).toISOString(), endTime: new Date(endMs).toISOString() } : {}),
        ...(inputs ? { params: inputs } : {}),
      };
      const res = await api<RunAnswer & { error?: string }>("POST", "/api/pine/run", body, { allow: [503] });
      if (res.status === 503) {
        throw new ToolError("QUOTA_EXCEEDED", "Trading Scene is busy running other scripts.", "Wait a few seconds, then retry.");
      }
      if (!res.body.ok) {
        throw new ToolError("INVALID_INPUT", "The script did not run.", "Fix the lines listed (script_compile), then retry.",
          { diagnostics: (res.body.errors ?? []).slice(0, 20) });
      }
      return { instrument, timeframe, ...runSummaryOf(res.body, last),
        note: step ? undefined : "This timeframe uses the chart's default range (about 2000 bars)." };
    }));
  }

  // ── saved layouts (layouts:write) ────────────────────────────────────────
  if (canWrite("layouts:write", "workspace:read")) {
    server.registerTool("layout_update", {
      title: "Change a saved layout",
      description: `Rename one of my saved layouts, or switch the symbol or timeframe it opens with. Needs the layout's revision from chart_list_layouts or chart_get (STALE_REVISION if it changed). The chart's open tab is the browser's: the change shows when the layout is next opened. ${LAYOUT_NOTE}`,
      inputSchema: z.object({
        layout_id: uuidArg("the layout"),
        base_revision: REVISION,
        name: z.string().min(1).max(100).optional(),
        symbol: INSTRUMENT.optional(),
        timeframe: z.enum(INTERVALS).optional(),
      }),
      annotations: WRITE,
    }, ({ layout_id, base_revision, name, symbol, timeframe }) => run(async () => {
      if (name === undefined && symbol === undefined && timeframe === undefined) {
        throw new ToolError("INVALID_INPUT", "Say what to change: name, symbol or timeframe.");
      }
      const res = await api<LayoutRow & { error?: string }>("PATCH", `/api/layouts/${layout_id}`,
        { baseRevision: base_revision, ...(name !== undefined ? { name } : {}), ...(symbol !== undefined ? { symbol } : {}),
          ...(timeframe !== undefined ? { timeframe } : {}) }, { allow: [409] });
      if (res.status === 409) {
        if (/name/.test(said(res.body))) throw new ToolError("CONFLICT", "You already have a layout with this name.");
        throw staleError("The layout", "Read it again with chart_list_layouts, then retry.");
      }
      const l = res.body;
      return { layout_id: l.id, name: l.name, symbol: l.symbol, timeframe: l.timeframe, revision: l.revision ?? null,
        note: LAYOUT_NOTE, untrusted: ["name"] };
    }));
  }

  // ── drawings (drawings:write) ────────────────────────────────────────────
  if (canWrite("drawings:write", "workspace:read")) {
    const path = (instrument: string) => `/api/chart-state/drawings/${encodeURIComponent(instrument)}`;
    /** Write the instrument's whole list at the version read; journal it for change_undo. */
    const save = async (instrument: string, current: DrawingState, next: unknown[], base: number) => {
      const res = await api<DrawingState>("PUT", path(instrument), { drawings: next, baseVersion: base }, { allow: [409] });
      if (res.status === 409) {
        throw staleError("The drawings", `Call drawings_list, then retry with base_version ${res.body.version}.`,
          { current_version: res.body.version });
      }
      const changeSetId = journal.add({ kind: "drawings", instrument, before: current.drawings, afterVersion: res.body.version });
      return { version: res.body.version, change_set_id: changeSetId };
    };
    const read = async (instrument: string, base: number) => {
      const current = (await api<DrawingState>("GET", path(instrument))).body;
      if (current.version !== base) {
        throw staleError("The drawings", `Call drawings_list, then retry with base_version ${current.version}.`,
          { current_version: current.version });
      }
      return current;
    };
    const find = (list: unknown[], id: string): DrawingObj => {
      const found = (list as DrawingObj[]).find((d) => d?.id === id);
      if (!found) throw new ToolError("NOT_FOUND", `No drawing ${id} on this chart.`, "Read them with drawings_list.");
      if (found.locked === true) {
        throw new ToolError("UNSUPPORTED_CAPABILITY", "This drawing is locked on the chart, so it was left alone.",
          "Unlock it in the chart first if you want it changed.");
      }
      return found;
    };
    const BASE = z.number().int().min(0).describe("the version from drawings_list (0 when the chart has none)");

    server.registerTool("drawing_create", {
      title: "Draw on my chart",
      description: `Add drawings (trend lines, rays, horizontal or vertical lines, rectangles, Fibonacci, text, price labels) to one instrument's chart. Anchors are a bar time and a price. Needs base_version from drawings_list. Undo with change_undo. ${RELOAD_NOTE}`,
      inputSchema: z.object({
        instrument_id: INSTRUMENT,
        base_version: BASE,
        drawings: z.array(z.object({ tool: z.enum(DRAWING_TOOLS), points: z.array(ANCHOR).min(1).max(2), ...STYLE }))
          .min(1).max(20),
      }),
      annotations: WRITE,
    }, ({ instrument_id, base_version, drawings }) => run(async () => {
      const current = await read(instrument_id, base_version);
      const made = drawings.map((d) => {
        const need = DRAWING_POINTS[d.tool];
        if (d.points.length !== need) {
          throw new ToolError("INVALID_INPUT", `A ${d.tool} needs exactly ${need} point${need === 1 ? "" : "s"}.`);
        }
        return {
          id: `mcp_${Date.now().toString(36)}_${randomBytes(4).toString("hex")}`, tool: d.tool,
          ...(d.name ? { name: d.name } : {}),
          points: d.points.map((p) => ({ time: anchorSeconds(p.time), price: p.price })),
          style: { color: d.color ?? "#4f8cff", width: d.width ?? 2, ...(d.text ? { text: d.text } : {}) },
        };
      });
      const saved = await save(instrument_id, current, [...current.drawings, ...made], base_version);
      return { instrument_id, ...saved, created: made.map((d) => ({ drawing_id: d.id, tool: d.tool })), visible_in_browser: RELOAD_NOTE };
    }));

    server.registerTool("drawing_update", {
      title: "Change a drawing",
      description: `Move a drawing (new anchor points) or change its colour, width, text, name or visibility. Locked drawings are left alone. Needs base_version from drawings_list. Undo with change_undo. ${RELOAD_NOTE}`,
      inputSchema: z.object({
        instrument_id: INSTRUMENT,
        base_version: BASE,
        drawing_id: z.string().min(1).max(80),
        points: z.array(ANCHOR).min(1).max(9).optional(),
        hidden: z.boolean().optional(),
        ...STYLE,
      }),
      annotations: WRITE,
    }, ({ instrument_id, base_version, drawing_id, points, hidden, color, width, text, name }) => run(async () => {
      const current = await read(instrument_id, base_version);
      const found = find(current.drawings, drawing_id);
      if (points && Array.isArray(found.points) && points.length !== found.points.length) {
        throw new ToolError("INVALID_INPUT", `This drawing has ${found.points.length} points; give exactly that many.`);
      }
      const style = { ...(found.style ?? {}), ...(color ? { color } : {}), ...(width ? { width } : {}),
        ...(text !== undefined ? { text } : {}) };
      const changed = { ...found, style, ...(name !== undefined ? { name } : {}), ...(hidden !== undefined ? { hidden } : {}),
        ...(points ? { points: points.map((p) => ({ time: anchorSeconds(p.time), price: p.price })) } : {}) };
      const next = (current.drawings as DrawingObj[]).map((d) => (d === found ? changed : d));
      const saved = await save(instrument_id, current, next, base_version);
      return { instrument_id, drawing_id, ...saved, visible_in_browser: RELOAD_NOTE };
    }));

    server.registerTool("drawing_delete", {
      title: "Delete drawings",
      description: `Delete drawings from one instrument's chart by id. Locked drawings are left alone. Needs base_version from drawings_list. Undo with change_undo. ${RELOAD_NOTE}`,
      inputSchema: z.object({
        instrument_id: INSTRUMENT,
        base_version: BASE,
        drawing_ids: z.array(z.string().min(1).max(80)).min(1).max(50),
      }),
      annotations: DESTRUCTIVE,
    }, ({ instrument_id, base_version, drawing_ids }) => run(async () => {
      const current = await read(instrument_id, base_version);
      const gone = new Set(drawing_ids.map((id) => find(current.drawings, id)));
      const saved = await save(instrument_id, current, (current.drawings as DrawingObj[]).filter((d) => !gone.has(d)), base_version);
      return { instrument_id, deleted: drawing_ids, ...saved, visible_in_browser: RELOAD_NOTE };
    }));
  }

  // ── watchlists (watchlists:write) ────────────────────────────────────────
  if (canWrite("watchlists:write", "workspace:read")) {
    const view = (w: WatchlistRow) => ({ watchlist_id: w.id, name: w.name, instruments: w.symbols, revision: w.revision,
      untrusted: ["name", "instruments"] });

    server.registerTool("watchlist_create", {
      title: "Create a watchlist",
      description: "Create a new watchlist, optionally with instruments. An existing watchlist is never replaced: the same name is a CONFLICT.",
      inputSchema: z.object({ name: z.string().min(1).max(60), instruments: z.array(INSTRUMENT).max(200).default([]) }),
      annotations: WRITE,
    }, ({ name, instruments }) => run(async () => {
      const res = await api<WatchlistRow>("POST", "/api/watchlists", { name, symbols: instruments }, { allow: [409] });
      if (res.status === 409) throw new ToolError("CONFLICT", "You already have a watchlist with this name.", "Use watchlist_update to change it.");
      return view(res.body);
    }));

    server.registerTool("watchlist_update", {
      title: "Change a watchlist",
      description: "Rename a watchlist, and add or remove instruments (remove by the exact text watchlist_list shows). Needs the revision from watchlist_list (STALE_REVISION if it changed).",
      inputSchema: z.object({
        watchlist_id: uuidArg("the watchlist"),
        base_revision: REVISION,
        name: z.string().min(1).max(60).optional(),
        add: z.array(INSTRUMENT).max(100).default([]),
        remove: z.array(z.string().min(1).max(200)).max(100).default([]),
      }),
      annotations: WRITE,
    }, ({ watchlist_id, base_revision, name, add, remove }) => run(async () => {
      const list = (await api<WatchlistRow[]>("GET", "/api/watchlists")).body;
      const current = list.find((w) => w.id === watchlist_id);
      if (!current) throw new ToolError("NOT_FOUND", "No such watchlist.");
      if (current.revision !== base_revision) {
        throw staleError("The watchlist", "Read it again with watchlist_list.", { current_revision: current.revision });
      }
      const drop = new Set(remove.map((s) => s.toUpperCase()));
      const missing = remove.filter((s) => !current.symbols.some((x) => x.toUpperCase() === s.toUpperCase()));
      if (missing.length) throw new ToolError("NOT_FOUND", `Not in this watchlist: ${missing.slice(0, 10).join(", ")}.`, "Use the exact text watchlist_list shows.");
      const symbols = [...current.symbols.filter((s) => !drop.has(s.toUpperCase())), ...add];
      const changesSymbols = add.length > 0 || remove.length > 0;
      if (!changesSymbols && name === undefined) throw new ToolError("INVALID_INPUT", "Say what to change: name, add or remove.");
      const res = await api<WatchlistRow>("PATCH", `/api/watchlists/${watchlist_id}`, {
        baseRevision: base_revision, ...(name !== undefined ? { name } : {}), ...(changesSymbols ? { symbols } : {}),
      }, { allow: [409] });
      if (res.status === 409) {
        if (/name/.test(said(res.body))) throw new ToolError("CONFLICT", "You already have a watchlist with this name.");
        throw staleError("The watchlist", "Read it again with watchlist_list.");
      }
      return view(res.body);
    }));
  }

  // ── alerts (alerts:write) ────────────────────────────────────────────────
  if (canWrite("alerts:write", "workspace:read")) {
    const FIELD = z.union([z.number().finite(), z.string().max(200), z.boolean(), z.null()]);
    const view = (a: MaAlertRow & { warning?: string | null }) => ({
      alert_id: a.id, symbol: a.symbol, timeframe: a.timeframe, condition: a.conditionKind, enabled: a.enabled,
      frequency: a.frequency, note: a.note, revision: a.revision ?? null, warning: a.warning ?? null, untrusted: ["note"],
    });
    const refused = (status: number, body: unknown) =>
      new ToolError(status === 422 ? "UNSUPPORTED_CAPABILITY" : "INVALID_INPUT", said(body) || "The alert was refused.");

    server.registerTool("alert_create", {
      title: "Create an alert",
      description: "Create a chart alert on a Binance Spot pair, another crypto spot market, a U.S. stock or ETF, or an OANDA FX pair or metal (off Binance evaluated at each bar close), checked by the same rules as the alert dialog. condition holds the alert's fields, e.g. a price alert {\"conditionKind\":\"price\",\"priceDirection\":\"cross_up\",\"targetPrice\":70000} or a moving-average alert {\"conditionKind\":\"ma\",\"maType\":\"ema\",\"maLength\":200,\"mode\":\"cross_up\"}. An identical existing alert is a CONFLICT (never re-armed). Alerts that fire notify me.",
      inputSchema: z.object({
        symbol: INSTRUMENT.describe("Binance Spot ticker (BTCUSDT) or an instrument id from market_search"),
        timeframe: z.string().min(2).max(4),
        condition: z.record(z.string().regex(/^[a-zA-Z][a-zA-Z0-9]{0,40}$/), FIELD)
          .refine((c) => Object.keys(c).length <= 30, "at most 30 fields"),
        frequency: z.string().max(40).optional(),
        note: z.string().max(280).optional(),
        enabled: z.boolean().optional(),
      }),
      annotations: WRITE,
    }, ({ symbol, timeframe, condition, frequency, note, enabled }) => run(async () => {
      const res = await api<MaAlertRow>("POST", "/api/ma-alerts", {
        ...condition, symbol, timeframe, ...(frequency ? { frequency } : {}), ...(note !== undefined ? { note } : {}),
        ...(enabled !== undefined ? { enabled } : {}),
      }, { allow: [400, 409, 422] });
      if (res.status === 409) throw new ToolError("CONFLICT", "An alert on exactly this condition already exists.", "Find it with alert_list.");
      if (res.status !== 201) throw refused(res.status, res.body);
      return view(res.body);
    }));

    server.registerTool("alert_update", {
      title: "Change an alert",
      description: "Change an alert's settings, e.g. {\"enabled\":false} to pause it or {\"targetPrice\":71000}. Its type cannot change. Needs the revision from alert_list (STALE_REVISION if it changed).",
      inputSchema: z.object({
        alert_id: uuidArg("the alert"),
        base_revision: REVISION,
        changes: z.record(z.string().regex(/^[a-zA-Z][a-zA-Z0-9]{0,40}$/), FIELD)
          .refine((c) => Object.keys(c).length >= 1 && Object.keys(c).length <= 30, "1 to 30 fields"),
      }),
      annotations: WRITE,
    }, ({ alert_id, base_revision, changes }) => run(async () => {
      const res = await api<MaAlertRow>("PATCH", `/api/ma-alerts/${alert_id}`, { ...changes, baseRevision: base_revision },
        { allow: [400, 409, 422] });
      if (res.status === 409) {
        if (/changed since/.test(said(res.body))) throw staleError("The alert", "Read it again with alert_list.");
        throw new ToolError("CONFLICT", said(res.body) || "Another alert already watches exactly this condition.");
      }
      if (res.status !== 200) throw refused(res.status, res.body);
      return view(res.body);
    }));

    server.registerTool("alert_delete", {
      title: "Delete an alert",
      description: "Delete one of my alerts. Needs the revision from alert_list (STALE_REVISION if it changed). Cannot be undone.",
      inputSchema: z.object({ alert_id: uuidArg("the alert"), base_revision: REVISION }),
      annotations: DESTRUCTIVE,
    }, ({ alert_id, base_revision }) => run(async () => {
      const res = await api("DELETE", `/api/ma-alerts/${alert_id}?baseRevision=${base_revision}`, undefined, { allow: [409] });
      if (res.status === 409) throw staleError("The alert", "Read it again with alert_list.");
      return { deleted: true, alert_id };
    }));
  }

  // ── research (research:read / research:run) ──────────────────────────────
  if (has("research:read")) {
    server.registerTool("research_list", {
      title: "List my research",
      description: "My recent optimization searches and backtests (a backtest is a search that tests one setting), newest first, with progress.",
      inputSchema: z.object({ limit: z.number().int().min(1).max(20).default(10),
        offset: z.number().int().min(0).max(1000).default(0) }),
      annotations: READ,
    }, ({ limit, offset }) => run(async () => {
      const { runs } = (await api<{ runs: (RunView & { progress: unknown })[] }>("GET", "/api/optimizer/runs")).body;
      return { total: runs.length, runs: runs.slice(offset, offset + limit).map((r) => ({ ...runSummary(r), progress: r.progress })) };
    }));

    server.registerTool("research_get", {
      title: "Read research results",
      description: "One search or backtest: status and progress (use it to poll a job), what it ran on (provenance: engine version, price source and range, whether every setting saw the same prices), and the ranked results. Results are simulations, not promises.",
      inputSchema: z.object({ run_id: uuidArg("the run"), limit: z.number().int().min(1).max(50).default(10) }),
      annotations: READ,
    }, ({ run_id, limit }) => run(async () => {
      const b = (await api<{
        run: RunView; progress: unknown; caution: string; holdout: unknown;
        dataset: { warning: string | null; fingerprint?: string | null; consistent?: boolean };
        engine: { warning: string | null; recorded?: string | null; consistent?: boolean };
        inputs?: RunInputs | null; applied?: { covered?: unknown } | null; rows: unknown[];
      }>("GET", `/api/optimizer/runs/${run_id}`)).body;
      return { ...runSummary(b.run), progress: b.progress, caution: b.caution, holdout: b.holdout,
        provenance: provenanceOf(b), warnings: [b.dataset.warning, b.engine.warning].filter(Boolean),
        rows_total: b.rows.length, rows: b.rows.slice(0, limit).map(withoutSecretParams) };
    }));

    // R26-D6: kept recipe results (Research app recipes: searches, walk-forwards, holdout/replay re-tests). Read only.
    server.registerTool("recipe_results", {
      title: "My kept research-recipe results",
      description: "Results of my own FINISHED research-recipe runs (searches, walk-forward folds, holdout/replay re-tests) that Trading Scene has kept. Without run_id: a list, newest first. With run_id: that run's kept results — the search rows, folds and re-tests lists are each capped at `max_items` (`truncated` names any that were cut); the rules inside a fold and the rows inside a re-test are not cut by this tool (they are already bounded when the results are kept). `computed_on` says when a connected computer computed them, and what this site did and did not check. Only results already kept are shown — a run still going, or one never opened on the website, is not here yet. Read only: recipes are started and stopped on the website. Results are simulations, not promises.",
      inputSchema: z.object({
        run_id: z.string().regex(/^bt-[0-9]{8}T[0-9]{6}Z-[0-9a-f]{12}$/, "a recipe run id (bt-…) from this tool's list").optional(),
        limit: z.number().int().min(1).max(50).default(20),
        max_items: z.number().int().min(1).max(100).default(25).describe("with run_id: at most this many search rows, folds and re-tests each"),
      }),
      annotations: READ,
    }, ({ run_id, limit, max_items }) => run(async () => {
      if (run_id === undefined) {
        const b = (await api<{ runs: Record<string, unknown>[] }>("GET", `/api/research/optimize/kept?limit=${limit}`)).body;
        return { total: b.runs.length, runs: b.runs.map((r) => ({ run_id: r.id, kind: r.kind, name: r.name, tree: r.treeId, symbols: r.symbols,
          state: r.state, kept_at: r.keptAt, partial: r.partial, incomplete: r.incomplete, computed_on_device: r.computedOnDevice, counts: r.counts })),
          next: "Pass a run_id to read its results." };
      }
      const b = (await api<{ id: string; kind: string; name: string | null; treeId: string; fromRun: string | null; symbols: unknown;
        state: string; results: { readAt?: string; incomplete?: string | null; partial?: string | null; search?: unknown[]; folds?: unknown[];
          retests?: unknown[]; computedOn?: unknown } }>(
        "GET", `/api/research/optimize/kept/${encodeURIComponent(run_id)}`)).body;
      const r = b.results ?? {};
      const cap = <T>(v: T[] | undefined) => (Array.isArray(v) ? v.slice(0, max_items).map(withoutSecretInputs) : []);
      const truncated = ["search", "folds", "retests"].filter((k) => ((r as Record<string, unknown[] | undefined>)[k]?.length ?? 0) > max_items);
      return { run_id: b.id, kind: b.kind, name: b.name, tree: b.treeId, from_run: b.fromRun, symbols: b.symbols, state: b.state,
        kept_at: r.readAt ?? null, partial: r.partial ?? null, incomplete: r.incomplete ?? null,
        search: cap(r.search), folds: cap(r.folds), retests: cap(r.retests), truncated,
        // R26 review F2: a connected computer's results keep their caveat (engine self-reported, data not read by this site).
        computed_on: r.computedOn ?? null,
        note: "Ranked by each recipe's own in-sample score; out-of-sample/full/test figures are shown beside it where the recipe wrote them." };
    }));

    server.registerTool("research_limits", {
      title: "My research limits",
      description: "The limits this account's backtests and searches run under (the same numbers the website's forms state and enforce): settings per search, waiting backtests, history and similar.",
      inputSchema: z.object({}),
      annotations: READ,
    }, () => run(async () => ({ limits: (await api<{ limits: unknown }>("GET", "/api/optimizer/runs/limits")).body.limits })));

    server.registerTool("stress_list", {
      title: "List my stress analyses",
      description: "My Stress analyses (a strategy replayed through the market's worst periods), newest first, with status. Read only: start them on the website.",
      inputSchema: z.object({ limit: z.number().int().min(1).max(20).default(10), offset: z.number().int().min(0).max(1000).default(0) }),
      annotations: READ,
    }, ({ limit, offset }) => run(async () => {
      const rows = (await api<StressView[]>("GET", "/api/stress/runs")).body;
      return { total: rows.length, analyses: rows.slice(offset, offset + limit).map(stressSummary) };
    }));

    server.registerTool("stress_get", {
      title: "Read a stress analysis",
      description: "One Stress analysis: status (poll while running), how its windows were chosen (benchmark, searched range, method, data completeness), and per window the strategy's result against buy-and-hold. Simulations, not promises.",
      inputSchema: z.object({ stress_id: uuidArg("the stress analysis") }),
      annotations: READ,
    }, ({ stress_id }) => run(async () => {
      const b = (await api<StressView & { results: StressResult[]; epistemicNote?: string }>(
        "GET", `/api/stress/runs/${stress_id}`)).body;
      const d = b.discovery;
      return {
        ...stressSummary(b), ...settingsOf(b.params), initial_capital: b.initialCapital, commission_pct: b.commissionPct,
        slippage_ticks: b.slippageTicks, source_backtest_id: b.sourceBacktestId ?? null,
        provenance: d ? { benchmark: d.benchmark, searched: d.searched ? { start: isoMs(d.searched.startMs),
          end: isoMs(d.searched.endMs), bars: d.searched.bars } : null, config: d.config, data_completeness: d.dataCompleteness ?? null } : null,
        windows: (b.results ?? []).slice(0, 50).map((r) => ({
          rank: r.window?.rank ?? null, start: isoMs(r.window?.startMs), end: isoMs(r.window?.endMs),
          backtest_id: r.window?.backtestId ?? null, status: r.backtest?.status ?? null, end_reason: r.backtest?.endReason ?? null,
          error: r.backtest?.error ?? null, metrics: pickMetrics(r.backtest?.metrics), buy_and_hold: r.target ?? null,
        })),
        note: b.epistemicNote ?? d?.epistemicNote ?? null,
      };
    }));

    server.registerTool("research_strategies", {
      title: "Strategies I can test",
      description: "The built-in strategies a backtest or search can run, and whether Binance prices reach this server right now (other markets: research_markets). My own Pine strategy() scripts can run too: script_list, then research_start with pine_script_id.",
      inputSchema: z.object({}),
      annotations: READ,
    }, () => run(async () => {
      const { strategies } = (await api<{ strategies: { id: number; key: string; name: string }[] }>(
        "GET", "/api/optimizer/runs/strategies")).body;
      const source = (await api<{ state?: unknown; sentence?: unknown }>("GET", "/api/optimizer/runs/data-source")).body;
      return { strategies: strategies.slice(0, 100), prices: { state: source.state ?? null, message: source.sentence ?? null } };
    }));

    server.registerTool("research_markets", {
      title: "Markets I can test on",
      description: "The markets a backtest or search can use: whether Binance prices reach this server, suggested Coinbase and Kraken spot markets and, when connected, U.S. stocks/ETFs and OANDA FX pairs (canonical ids to pass to research_start as symbol), the market the website would pick by default, and each venue's default fee. Any other crypto spot market, U.S. stock/ETF or OANDA FX pair found with market_search also works.",
      inputSchema: z.object({}),
      annotations: READ,
    }, () => run(async () => {
      const b = (await api<{
        binance: { state?: unknown; sentence?: unknown }; suggestions: { symbol: string; label: string; venueId: string }[];
        defaultMarket: { symbol: string; label: string; reason: string } | null; fees: Record<string, unknown>;
      }>("GET", "/api/optimizer/runs/markets")).body;
      return {
        binance: { state: b.binance?.state ?? null, message: b.binance?.sentence ?? null },
        suggestions: (b.suggestions ?? []).slice(0, 20).map((m) => ({ symbol: m.symbol, label: m.label, venue: m.venueId })),
        default_market: b.defaultMarket ? { symbol: b.defaultMarket.symbol, label: b.defaultMarket.label, reason: b.defaultMarket.reason } : null,
        fees: b.fees ?? {},
      };
    }));
  }

  // ── Shariah status (shariah:read) — read only ───────────────────────────
  if (has("shariah:read")) {
    server.registerTool("shariah_status", {
      title: "Shariah status of markets",
      description: "The Shariah status my account applies to each market, from its CURRENT published screening (or the instrument's type, or my stock methodology), exactly as the chart and order ticket show it: status, whether a buy would be allowed under my Shariah Mode right now, why not, and the source. Read only: it cannot change my Mode or settings, or review, approve or publish anything.",
      inputSchema: z.object({
        instruments: z.array(INSTRUMENT).min(1).max(20)
          .describe("Binance Spot tickers (BTCUSDT) or canonical ids from market_search; never matched across venues"),
      }),
      annotations: READ,
    }, ({ instruments }) => run(async () => {
      const qs = new URLSearchParams({ symbols: [...new Set(instruments)].join(",") });
      const b = (await api<{ mode: unknown; policyVersion: unknown; statuses: ShariahAnswer[] }>(
        "GET", `/api/shariah/status?${qs}`)).body;
      return {
        mode: b.mode, policy: b.policyVersion,
        statuses: b.statuses.map((a) => ({
          instrument: a.symbol, status: a.shariah?.effectiveStatus ?? null, buy_allowed: a.buyAllowed, sell_allowed: a.sellAllowed,
          reason: a.buyBlockedReason, decided_by: a.instrumentRule ? "instrument type" : a.equity ? "stock methodology"
            : a.shariah?.publicationId ? "published screening" : "no published screening",
          publication_id: a.shariah?.publicationId ?? null, policy_version: a.shariah?.policyVersion ?? null,
          instrument_rule: a.instrumentRule ?? null,
          methodology: a.equity ? { id: a.equity.methodology, label: a.equity.label, version: a.equity.implementationVersion,
            source_url: a.equity.sourceUrl, fact_set_id: a.equity.factSetId, evaluation: a.equity.evaluation } : null,
        })),
        note: "Sells are never blocked. With Shariah Mode off, buys are not blocked, but the status is still what the screening says.",
      };
    }));
  }

  if (canWrite("research:run", "research:read")) {
    server.registerTool("research_start", {
      title: "Start a backtest or search",
      description: "Queue a simulation on a crypto spot market, a U.S. stock or ETF (Alpaca, regular hours, split-adjusted, no commission) or an OANDA FX pair or metal such as XAU/USD gold (mid prices, each fill pays half the bid/ask spread) — a Binance ticker such as BTCUSDT, or a canonical id from research_markets / market_search: a backtest (vary one setting with a single value) or a bounded search over settings (at most 50 here). The strategy is a built-in one (strategy_key) or one of my Pine strategy() scripts (pine_script_id from script_list; vary its inputs by name, see script_compile) — either way the run is stored with my research runs, exactly like one started on the website. The website's limits apply: one running search per account, and the server's queue cap (QUOTA_EXCEEDED). Poll with research_get; stop with research_cancel. Simulation only: nothing trades; no margin or leverage is simulated. Futures, perpetuals and indices are refused (Pine: crypto spot only).",
      inputSchema: z.object({
        strategy_key: z.string().min(1).max(60).optional().describe("a built-in strategy from research_strategies (or give pine_script_id)"),
        pine_script_id: uuidArg("my Pine strategy script").optional().describe("one of my Pine strategy() scripts from script_list (or give strategy_key)"),
        symbol: z.string().max(200).regex(RESEARCH_SYMBOL_RE)
          .describe("a Binance Spot ticker (BTCUSDT) or a canonical id (instrument:v1:COINBASE:spot:BTC:USD:USD:spot, instrument:v1:NASDAQ:stock:AAPL:USD:USD:cash, instrument:v1:OANDA:fx_pair:EUR:USD:USD:cash); research_markets lists some"),
        timeframe: z.enum(INTERVALS),
        start: z.string().min(8).max(40).describe("ISO date"),
        end: z.string().min(8).max(40).describe("ISO date"),
        varied: z.array(z.object({ key: z.string().min(1).max(60),
          values: z.array(z.union([z.number().finite(), z.boolean(), z.string().max(60)])).min(1).max(10) })).min(1).max(3),
        base_params: z.record(z.string().max(60), z.union([z.number().finite(), z.boolean(), z.string().max(60)])).optional(),
        budget: z.number().int().min(1).max(50).default(10).describe("most settings to test"),
      }),
      annotations: WRITE,
    }, ({ strategy_key, pine_script_id, symbol, timeframe, start, end, varied, base_params, budget }) => run(async () => {
      if ((strategy_key === undefined) === (pine_script_id === undefined)) {
        throw new ToolError("INVALID_INPUT", "Give either strategy_key (a built-in strategy) or pine_script_id (one of my Pine scripts).");
      }
      if (pine_script_id !== undefined && !has("scripts:read")) {
        throw new ToolError("PERMISSION_DENIED", "This connection may not read my scripts, so it cannot run one.",
          remedyForScope("scripts:read"));
      }
      const res = await api<{ run: RunView; progress: unknown; error?: string; warnings?: string[] }>("POST", "/api/optimizer/runs", {
        ...(pine_script_id !== undefined ? { pineScriptId: pine_script_id } : { strategyKey: strategy_key }),
        symbol, timeframe, startTime: start, endTime: end, varied, budget,
        ...(base_params ? { baseParams: base_params } : {}),
      }, { allow: [400, 404, 409, 422, 429] });
      if (res.status === 409 || res.status === 429) {
        throw new ToolError("QUOTA_EXCEEDED", said(res.body) || "Not now.", "Wait for (or cancel) the running search, then retry.");
      }
      // The server's own market check (RESBT-01) decides; 422 is a market it cannot simulate.
      if (res.status === 422) throw new ToolError("UNSUPPORTED_CAPABILITY", said(res.body) || "This market cannot be simulated.",
        "Use a crypto spot market, U.S. stock/ETF, OANDA FX pair or OANDA metal: see research_markets.");
      if (res.status !== 201) throw new ToolError(res.status === 404 ? "NOT_FOUND" : "INVALID_INPUT", said(res.body) || "Refused.");
      return { ...runSummary(res.body.run), progress: res.body.progress,
        // R26 verify: base_params the strategy does not have are ignored by the engine, and said here.
        ...(res.body.warnings?.length ? { warnings: res.body.warnings } : {}),
        next: "Poll with research_get; results appear as settings finish." };
    }));

    server.registerTool("research_cancel", {
      title: "Cancel a backtest or search",
      description: "Stop one of my running searches or backtests. Settings already finished keep their results.",
      inputSchema: z.object({ run_id: uuidArg("the run") }),
      annotations: { ...WRITE, idempotentHint: true },
    }, ({ run_id }) => run(async () => {
      const res = await api<{ run: RunView; progress: unknown; stopping: number; error?: string }>(
        "POST", `/api/optimizer/runs/${run_id}/cancel`, {}, { allow: [409] });
      if (res.status === 409) throw new ToolError("CONFLICT", said(res.body) || "It has already ended.");
      return { ...runSummary(res.body.run), progress: res.body.progress, stopping: res.body.stopping };
    }));
  }
}

