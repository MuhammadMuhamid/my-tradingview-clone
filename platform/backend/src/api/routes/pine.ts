/**
 * Pine editor API — save/compile/run user-authored Pine scripts.
 *
 * Running is interactive rather than queued through the backtest worker: the
 * editor needs plot data and compile diagnostics back immediately.
 *
 * `BE-23`: it used to run on THIS event loop with a 45-second budget, so one
 * heavy user script stalled every other request on the process — live alert
 * evaluation and webhook dispatch included. Execution now happens on a bounded
 * worker thread (`../../pine/runInWorker`): its own heap, a hard wall clock
 * enforced by terminating the thread, and a fixed number of concurrent runs.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import * as scripts from "../../repositories/pineScripts";
import * as candleRepo from "../../repositories/candles";
import * as symbolRepo from "../../repositories/symbols";
import { assertSymbol, ensureCandles, syncExchangeFilters } from "../../data/binanceRest";
import { toBars, type Bars } from "../../engine/mtf";
import {
  PineBusyError, compilePineInWorker, runPineInWorker, type PineCompileResult, envInt
} from "../../pine/runInWorker";
import type { BrokerOptions } from "../../engine/broker";
import {
  DEFAULT_COMMISSION_PCT, DEFAULT_INITIAL_CAPITAL, DEFAULT_SLIPPAGE_TICKS,
} from "./backtests";
import { INTERVAL_MS, isInterval, type Candle, type Interval } from "../../types/market";
import { calendarRefusal, parseResolution, type ResolutionPlan } from "../../data/resolution";
import { ensureResolvedCoverage, readResolvedCandles, sourceInterval } from "../../data/resolvedCandles";
import { admitHistoryRequest, USER_MAX_HISTORY_BARS } from "../historyAdmission";
import { completedAtOrBefore } from "../../pine/horizon";
import { paramsProblem, runSettingsProblem } from "../backtestRequest";
import { isAdmin, userIdOf } from "../../security/requestUser";
import { authorizeMutation } from "../../security/aiTokens";
import type { CanonicalInstrument } from "../../market/model";
import { EQUITY_ADJUSTMENT_MODES, type EquityAdjustmentMode } from "../../market/provider";
import { chartAdjustmentAnchor, EquitySemanticError } from "../../market/usEquities";
import { providerRegistry } from "../../market/providers";
import type { ProviderRegistry } from "../../market/registry";
import { ProviderUnavailableError } from "../../market/retry";
import type { PineError, PineMeta, SecurityFeed } from "../../pine/interpreter";
import { loadSecurityFeeds, SecuritySymbolError } from "../../pine/securitySymbols";
import {
  canonicalCandleSource, providerResolutionPlan, readCanonicalBars, resolveCanonical,
  type ProviderResolutionPlan, type ResolvedCanonical,
} from "./marketCatalog";
import {
  BacktestMarketError, resolveSpotMarket, venueDefaultFee,
  type ResolvedSpotMarket,
} from "../../engine/marketSource";
import {
  DEFAULT_PINE_QTY_CASH, WARMUP_BARS, loadPineStrategyMarket, normaliseTimeframe, pineChartSymbol, pineFeeBasis,
  pineStrategyOverrides,
  type PineStrategyMarket, type PineStrategySettings,
} from "../../pine/strategyRun";
import type { StrategySettings as PineStrategyProperties } from "../../pine/strategy";

const MAX_SOURCE_BYTES = 200_000;
/**
 * Upper bound on bars a single run may load. Caps both the interpreter's work
 * and, more importantly, the size of the Binance backfill a request can
 * trigger — a 10-year 1m range would otherwise be several million klines.
 */
const MAX_RUN_BARS = 120_000;
/**
 * Execution budget for an editor/chart run. Larger than the engine default,
 * which is sized for the live alert runner: a heavy multi-indicator script
 * over tens of thousands of bars legitimately takes tens of seconds, and
 * nothing time-critical is queued behind this request.
 */
const EDITOR_TIME_BUDGET_MS = Number(process.env.PINE_EDITOR_TIME_BUDGET_MS ?? 45_000);

/** UUID check so a malformed id 404s instead of erroring inside Postgres. */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function scriptBase(value: unknown): scripts.ScriptBase | undefined {
  if (value === null) return null;
  if (!value || typeof value !== "object") return undefined;
  const { scriptId, revision } = value as Record<string, unknown>;
  if (typeof scriptId !== "string" || !UUID_RE.test(scriptId)
      || typeof revision !== "string" || !/^[1-9][0-9]{0,18}$/.test(revision)
      || (revision.length === 19 && revision > "9223372036854775807")) return undefined;
  return { scriptId, revision };
}

const TOO_LARGE = `script is too large (at most ${MAX_SOURCE_BYTES.toLocaleString("en-US")} characters)`;

/**
 * The declaration pass, on the compile worker pool rather than this thread.
 * It executes the script's first bar, so it is untrusted work like a run: a
 * script that allocated hard here used to hold the API thread for seconds and
 * could take the whole process down with it (MCP review F1). The pool is its
 * own, never the run pool (R1). A caller that disconnects frees its place.
 * Null when the reply has already been sent: 503 (queue full) or 499 (gone).
 */
async function compileOffThread(
  reply: FastifyReply, source: string, params?: Record<string, number | string | boolean>,
): Promise<PineCompileResult | null> {
  const gone = new AbortController();
  const onClose = (): void => { if (!reply.raw.writableFinished) gone.abort(); };
  reply.raw.once("close", onClose);
  try {
    const compiled = await compilePineInWorker(source, params, gone.signal);
    if (!compiled) reply.code(499).send({ error: "the check was cancelled by the client" });
    return compiled;
  } catch (err) {
    if (err instanceof PineBusyError) {
      reply.header("retry-after", "1").code(503).send({ code: "pine_busy", error: err.message });
      return null;
    }
    throw err;
  } finally {
    reply.raw.off("close", onClose);
  }
}

/**
 * Editor checks in flight per account (R1). The editor cancels the check it
 * superseded, so it holds one, rarely two; a caller that does not (a token
 * spamming `/compile`) cannot take more than this share of the compile lane.
 */
const MAX_COMPILES_PER_ACCOUNT = 2;
const compilesInFlight = new Map<string, number>();

/**
 * OWNER17:CMP-06 review M2: interactive Pine runs (chart, editor, an AI
 * connection with research:run) still compute on this server, hosted or not —
 * an owner decision. Their pool is shared (`PINE_MAX_CONCURRENT_RUNS` running,
 * `PINE_MAX_QUEUED_RUNS` waiting), so one account may hold at most this many
 * of its places at once (default 4 of 2 + 8). Over it is a 429 with
 * retry-after, which the chart already waits on (`fetchWaitingForHistorySlot`),
 * so a chart with many studies still draws them all, a few at a time.
 */
export const MAX_RUNS_PER_ACCOUNT = envInt("PINE_MAX_RUNS_PER_ACCOUNT", 4, 1);
const runsInFlight = new Map<string, number>();

export async function withRunSlot(req: FastifyRequest, reply: FastifyReply, run: () => Promise<unknown>): Promise<unknown> {
  const account = userIdOf(req);
  const held = runsInFlight.get(account) ?? 0;
  if (held >= MAX_RUNS_PER_ACCOUNT) {
    return reply.header("retry-after", "1").code(429).send({ code: "pine_busy",
      error: `This account already has ${held} script runs in progress; the next starts when one finishes.` });
  }
  runsInFlight.set(account, held + 1);
  try {
    return await run();
  } finally {
    const left = (runsInFlight.get(account) ?? 1) - 1;
    if (left > 0) runsInFlight.set(account, left); else runsInFlight.delete(account);
  }
}

/**
 * PINE-MKT: what a `strategy()` script on a non-Binance chart is told.
 *
 * Strategy tests fill against Binance Spot's tick size and fee model (the
 * broker reads `symbolRepo` filters), and no other market has those here, so
 * the run is refused in plain words rather than given invented semantics.
 * Indicators need no broker and run on every chart.
 */
export const STRATEGY_BINANCE_SPOT_ONLY = "Strategy tests run on Binance Spot pairs; indicators work on this chart.";
/*
 * RESBT-02: that refusal is gone. A strategy on a crypto spot, U.S. stock/ETF
 * or OANDA FX chart runs through `runStrategyOnCanonical` with the native
 * engine's market rules (`engine/marketSource.ts`): the venue's tick, fee and
 * sizing, OANDA's spread, and a missing bar while the market traded refused.
 * The constant stays exported for older clients' sentence matching.
 */

/** `instrument:v1:BINANCE:spot:BTC:USDT:…` → `BTCUSDT`, the Binance Spot store's own ticker. */
export function binanceSpotTicker(canonicalId: string): string | null {
  const match = /^instrument:v1:BINANCE:spot:([A-Z0-9]+):([A-Z0-9]+):/i.exec(canonicalId);
  return match ? `${match[1]}${match[2]}`.toUpperCase() : null;
}

// Moved to `pine/strategyRun.ts` (shared with the settings-search worker); re-exported for existing callers.
export { normaliseTimeframe, pineChartSymbol };

export async function pineRoutes(app: FastifyInstance): Promise<void> {
  return registerPineRoutes(app, providerRegistry);
}

/** The routes over a given market registry: tests hand it fixture providers. */
export function pineRoutesFor(registry: ProviderRegistry): (app: FastifyInstance) => Promise<void> {
  return (app) => registerPineRoutes(app, registry);
}

/** OWNER17:ACCT-B: a built-in is read-only for every account; copy it to change it. */
export const BUILTIN_READ_ONLY =
  "Built-in scripts are read-only. Save a copy to your scripts to change it.";

/** A refused edit/delete: a built-in says so; anything else (another account's, missing) is "not found". */
async function refuseUnowned(reply: FastifyReply, userId: string, id: string) {
  const visible = await scripts.getScript(userId, id);
  if (visible && !visible.owned) return reply.code(403).send({ error: BUILTIN_READ_ONLY });
  return reply.code(404).send({ error: "script not found" });
}

async function registerPineRoutes(app: FastifyInstance, registry: ProviderRegistry): Promise<void> {
  app.get("/api/pine", async (req) => scripts.listScripts(userIdOf(req)));

  app.get("/api/pine/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!UUID_RE.test(id)) return reply.code(404).send({ error: "script not found" });
    const row = await scripts.getScript(userIdOf(req), id);
    if (!row) return reply.code(404).send({ error: "script not found" });
    return row;
  });

  app.post("/api/pine", async (req, reply) => {
    const body = req.body as { name?: string; source?: string; base?: unknown };
    const name = typeof body?.name === "string" ? body.name.trim() : "";
    if (!name || typeof body.source !== "string") {
      return reply.code(400).send({ error: "name and source are required" });
    }
    if (body.source.length > MAX_SOURCE_BYTES) {
      return reply.code(400).send({ error: TOO_LARGE });
    }
    // Browser saves retain their upsert contract. Bearer saves must opt into
    // an explicit precondition before compilation or entering a transaction.
    const base = req.aiToken ? scriptBase(body.base) : null;
    if (base === undefined) {
      return reply.code(400).send({ error: "A script save needs base: null for a new script, or its script ID and revision." });
    }
    const compiled = await compileOffThread(reply, body.source);
    if (!compiled) return reply;
    const { meta } = compiled;
    const input = { name, source: body.source, kind: meta.kind };
    const userId = userIdOf(req);
    if (!req.aiToken) return reply.code(201).send(await scripts.upsertScript(userId, input));
    const result = await authorizeMutation(req, reply, (sql) => scripts.saveScriptAtRevision(sql, userId, input, base));
    if ("denied" in result) return result.denied;
    if (!result.value) return reply.code(409).send({ error: "The script changed or the private name is no longer available." });
    return reply.code(201).send(result.value);
  });

  app.patch("/api/pine/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!UUID_RE.test(id)) return reply.code(404).send({ error: "script not found" });
    const body = req.body as { name?: string; source?: string };
    if (body.source !== undefined && (typeof body.source !== "string" || body.source.length > MAX_SOURCE_BYTES)) {
      return reply.code(400).send({ error: TOO_LARGE });
    }
    let kind: "indicator" | "strategy" | undefined;
    if (body.source !== undefined) {
      const compiled = await compileOffThread(reply, body.source);
      if (!compiled) return reply;
      kind = compiled.meta.kind;
    }
    const userId = userIdOf(req);
    const row = await scripts.updateScript(userId, id, {
      name: body.name?.trim(),
      source: body.source,
      kind,
    });
    if (!row) return refuseUnowned(reply, userId, id);
    return row;
  });

  app.delete("/api/pine/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!UUID_RE.test(id)) return reply.code(404).send({ error: "script not found" });
    const userId = userIdOf(req);
    const ok = await scripts.deleteScript(userId, id);
    if (!ok) return refuseUnowned(reply, userId, id);
    return reply.code(204).send();
  });

  /** Parse + declaration pass only: metadata, inputs and diagnostics. */
  app.post("/api/pine/compile", async (req, reply) => {
    const { source, params } = req.body as {
      source?: string;
      params?: Record<string, number | string | boolean>;
    };
    if (typeof source !== "string") {
      return reply.code(400).send({ error: "source is required" });
    }
    if (source.length > MAX_SOURCE_BYTES) return reply.code(400).send({ error: TOO_LARGE });
    // Params matter to the declaration pass: `meta.securityTimeframes` can
    // depend on an input, so the editor should report the feeds for the
    // settings actually in force.
    const account = userIdOf(req);
    const held = compilesInFlight.get(account) ?? 0;
    if (held >= MAX_COMPILES_PER_ACCOUNT) {
      return reply.header("retry-after", "1").code(429).send({ code: "pine_busy",
        error: "This account is already checking scripts; try again in a moment." });
    }
    compilesInFlight.set(account, held + 1);
    let compiled: PineCompileResult | null;
    try {
      compiled = await compileOffThread(reply, source, params);
    } finally {
      const left = (compilesInFlight.get(account) ?? 1) - 1;
      if (left > 0) compilesInFlight.set(account, left); else compilesInFlight.delete(account);
    }
    if (!compiled) return reply;
    const { meta, errors } = compiled;
    return { ok: errors.length === 0, meta, errors };
  });

  /**
   * Execute a script over real candles and return everything the chart needs:
   * plot series, shape markers, and (for strategies) trades, metrics and the
   * equity curve.
   */
  app.post("/api/pine/run", async (req, reply) => withRunSlot(req, reply, async () => {
    const body = req.body as {
      source?: string;
      scriptId?: string;
      symbol?: string;
      timeframe?: string;
      startTime?: string;
      endTime?: string;
      params?: Record<string, number | string | boolean>;
      initialCapital?: number;
      commissionPct?: number;
      slippageTicks?: number;
      qtyCash?: number;
      qtyPctEquity?: number;
      fillOnBarClose?: boolean;
      /**
       * OWNER17 CH-01: a stock/ETF chart's price adjustment, so an indicator
       * is computed on the bars the chart draws. Absent: raw, as before. A
       * strategy ignores it and reads split-adjusted bars (`runStrategyOnCanonical`).
       */
      adjustment?: string;
    };

    let source = body.source;
    if (source === undefined && body.scriptId) {
      if (!UUID_RE.test(body.scriptId)) return reply.code(404).send({ error: "script not found" });
      const row = await scripts.getScript(userIdOf(req), body.scriptId);
      if (!row) return reply.code(404).send({ error: "script not found" });
      source = row.source;
    }
    if (typeof source !== "string") {
      return reply.code(400).send({ error: "source or scriptId is required" });
    }
    if (source.length > MAX_SOURCE_BYTES) return reply.code(400).send({ error: TOO_LARGE });
    const timeframe = body.timeframe ?? "";
    /*
     * PINE-MKT: the chart sends the instrument it shows. A Binance Spot pair
     * (its ticker, or its canonical id reduced to that ticker) runs on the
     * Binance Spot candle store exactly as before; any other canonical id runs
     * on the bars the chart itself draws (`runOnCanonical`).
     */
    const requested = typeof body.symbol === "string" ? body.symbol.trim() : "";
    const canonicalId = /^instrument:v1:/i.test(requested) && binanceSpotTicker(requested) === null
      ? requested : null;
    let symbol = "";
    if (canonicalId === null) {
      try {
        symbol = assertSymbol(binanceSpotTicker(requested) ?? body.symbol ?? "");
      } catch {
        return reply.code(400).send({ error: "invalid symbol" });
      }
    }
    /*
     * A script runs on the resolution the CHART is on, derived or not.
     *
     * Anything else would put a study under bars it was not computed from: a
     * user who applies an RSI to a 45-minute chart and gets a 15-minute RSI
     * drawn across it has been told something false, and quietly, which is the
     * one outcome the resolution work exists to prevent.
     */
    const plan = parseResolution(timeframe);
    if (plan === null) return reply.code(400).send({ error: "invalid timeframe" });
    const stepMs = plan.ms;

    const endMs = body.endTime ? Date.parse(body.endTime) : Date.now();
    const startMs = body.startTime
      ? Date.parse(body.startTime)
      : endMs - 2000 * stepMs;
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || startMs >= endMs) {
      return reply.code(400).send({ error: "invalid start/end time" });
    }
    const requestedBars = (endMs - startMs) / stepMs;
    if (requestedBars > MAX_RUN_BARS) {
      return reply.code(400).send({
        error: `range is too large: ${Math.round(requestedBars).toLocaleString()} bars ` +
          `exceeds the ${MAX_RUN_BARS.toLocaleString()} limit for one run`,
      });
    }
    if (body.adjustment !== undefined && !(EQUITY_ADJUSTMENT_MODES as readonly unknown[]).includes(body.adjustment)) {
      return reply.code(400).send({ error: "adjustment must be raw, split, dividend or all" });
    }
    if (canonicalId !== null) {
      return runOnCanonical(req, reply, registry, { source, canonicalId, plan, startMs, endMs, params: body.params,
        broker: strategySettingsOf(body),
        ...(body.adjustment !== undefined ? { equityAdjustment: body.adjustment as EquityAdjustmentMode } : {}) });
    }

    /*
     * The same ceiling an ordinary account has on /api/data: a run on a derived
     * resolution fetches factor× more SOURCE bars than chart bars (30s is
     * thirty one-second klines per bar), and `ensureCandles` holds the span in
     * memory before one upsert. The admin is not bounded here either.
     */
    const stored = sourceInterval(plan);
    const sourceBars = Math.floor((endMs - (startMs - WARMUP_BARS * stepMs)) / INTERVAL_MS[stored]) + 1;
    if (!isAdmin(req) && sourceBars > USER_MAX_HISTORY_BARS) {
      return reply.code(400).send({
        error: `this run would read about ${sourceBars.toLocaleString("en-US")} ${stored} bars ` +
          `(warm-up included); an account may run a script over at most ` +
          `${USER_MAX_HISTORY_BARS.toLocaleString("en-US")} ${stored} bars at a time. ` +
          "Shorten the range or choose a coarser resolution.",
      });
    }

    // Compile first so syntax errors never trigger a data fetch.
    const compiled = await compileOffThread(reply, source, body.params);
    if (!compiled) return reply;
    if (compiled.errors.length > 0) {
      return { ok: false, errors: compiled.errors, meta: compiled.meta };
    }
    if (compiled.meta.kind === "strategy") {
      // Review F5: a strategy on calendar bars is refused here as on every
      // other market — its fills would sit on bars no backtest can reproduce.
      const calendar = calendarRefusal(plan.id, "strategy tests");
      if (calendar) return reply.code(422).send({ code: "pine_strategy_timeframe", error: calendar });
      const problem = runSettingsProblem({ ...body, startTime: startMs, endTime: endMs }, Date.now())
        ?? paramsProblem({
          ...(body.qtyCash === undefined ? {} : { qty_cash: body.qtyCash }),
          ...(body.qtyPctEquity === undefined ? {} : { qty_pct_equity: body.qtyPctEquity }),
        });
      if (problem) return reply.code(400).send({ error: problem });
    }

    // A deep run holds its bars for the whole run; every return below releases this.
    const admitted = admitHistoryRequest(req, reply, sourceBars);
    if (!admitted.ok) return reply;
    try {
      const interval = plan.id;
      const warmupFrom = startMs - WARMUP_BARS * stepMs;
      try {
        await ensureResolvedCoverage(symbol, plan, warmupFrom, endMs, () => {});
      } catch (err) {
        return reply.code(502).send({ error: `market data unavailable: ${(err as Error).message}` });
      }
      const candles = completedAtOrBefore(
        await readResolvedCandles(symbol, plan, {
          from: warmupFrom, to: endMs, asOfMs: endMs + 1,
        }), endMs
      );
      if (candles.length === 0) {
        return reply.code(404).send({ error: `no ${interval} data for ${symbol}` });
      }
      const bars = toBars(candles);
      const startIdx = Math.max(0, bars.time.findIndex((t) => t >= startMs));

      /**
       * Extra feeds for `request.security`. The declaration pass reports which
       * timeframes the script asks for, so they are fetched HERE — the run is
       * synchronous and cannot go and get data itself.
       *
       * Each feed is loaded from the same start as the chart, so a coarse
       * timeframe still has the warmup its own indicators need. A timeframe the
       * platform does not support is skipped; the run then fails naming it,
       * which is a better error than a silent wrong number.
       */
      const htf: Record<string, Bars> = {};
      for (const raw of compiled.meta.securityTimeframes) {
        const tf = normaliseTimeframe(raw);
        if (!tf || tf === interval) continue;
        if (INTERVAL_MS[tf] <= stepMs) {
          // Lower timeframes would need intrabar data this engine does not keep.
          continue;
        }
        try {
          await ensureCandles(symbol, tf, warmupFrom, endMs, () => {});
        } catch {
          continue;
        }
        const rows = completedAtOrBefore(
          await candleRepo.getCandles(symbol, tf, { from: warmupFrom, to: endMs }), endMs
        );
        if (rows.length > 0) htf[raw] = toBars(rows);
      }

      // PINEXS-01: other symbols, Binance pairs from this same store, other venues through the catalog.
      let symbolFeeds: Record<string, SecurityFeed>;
      try {
        symbolFeeds = await loadSecurityFeeds(registry, compiled.meta.securitySymbols, {
          chartSymbol: bars.symbol, chartVenue: "BINANCE", chartInterval: interval, fromMs: warmupFrom, startMs, endMs,
          mode: compiled.meta.kind === "strategy" ? "strategy" : "indicator",
          store: {
            has: async (ticker) => Boolean(await symbolRepo.getSymbol(ticker)),
            read: async (ticker, tf, fromMs, toMs) => {
              await ensureCandles(ticker, tf, fromMs, toMs, () => {});
              return candleRepo.getCandles(ticker, tf, { from: fromMs, to: toMs });
            },
          },
          ...(isAdmin(req) ? {} : { maxBarsPerFeed: USER_MAX_HISTORY_BARS }),
        });
      } catch (err) {
        const refusal = securityRefusal(compiled.meta, err);
        if (refusal) return refusal;
        throw err;
      }

      const isStrategy = compiled.meta.kind === "strategy";
      let brokerOptions: BrokerOptions | null = null;
      // PINE-03: the symbol's tick for format.mintick / syminfo.mintick in an
      // indicator too (a strategy's broker carries its own). Read from the
      // stored exchange filters only — an indicator run never triggers a
      // filter sync; unknown stays unknown and the documented fallback applies.
      let tickSize: number | undefined;
      if (!isStrategy) {
        try {
          const tick = (await symbolRepo.getSymbol(symbol))?.priceTick;
          if (tick !== undefined && tick !== null && tick > 0) tickSize = tick;
        } catch { /* no stored filters: format.mintick uses its documented fallback */ }
      }
      if (isStrategy) {
        let info = await symbolRepo.getSymbol(symbol);
        if (!info?.priceTick) {
          await syncExchangeFilters([symbol]);
          info = await symbolRepo.getSymbol(symbol);
        }
        const tickSize = info?.priceTick;
        if (!tickSize || tickSize <= 0) {
          return reply.code(400).send({ error: `no tick size available for ${symbol}` });
        }
        brokerOptions = {
          initialCapital: body.initialCapital ?? DEFAULT_INITIAL_CAPITAL,
          commissionPct: body.commissionPct ?? DEFAULT_COMMISSION_PCT,
          slippageTicks: body.slippageTicks ?? DEFAULT_SLIPPAGE_TICKS,
          tickSize,
          qtyCash: body.qtyCash ?? DEFAULT_PINE_QTY_CASH,
          qtyPctEquity: body.qtyPctEquity ?? 0,
        };
      }

      return await executeRun(reply, compiled.meta, {
        source, bars, startIdx, params: body.params, broker: brokerOptions, htf, symbolFeeds, tickSize, timezone: "Etc/UTC",
        // PINEOPT-01: what the user sent wins over the script's strategy() declaration.
        ...(isStrategy ? { strategyOverrides: pineStrategyOverrides(strategySettingsOf(body)) } : {}),
      });
    } finally {
      admitted.release();
    }
  }));
}

/**
 * Run a compiled script on loaded bars in the worker pool and answer the chart.
 * Shared by the Binance Spot path and the canonical path, so a run reads the
 * same whichever store its bars came from.
 */
async function executeRun(reply: FastifyReply, meta: PineMeta, run: {
  source: string; bars: Bars; startIdx: number; params?: Record<string, number | string | boolean>;
  broker: BrokerOptions | null; htf: Record<string, Bars>;
  /** PINEXS-01: other symbols' feeds for `request.security`. */
  symbolFeeds?: Record<string, SecurityFeed>;
  /** The symbol's price tick and exchange timezone (PINE-03: format.mintick, timestamp, …). */
  tickSize?: number; timezone?: string;
  /** Strategy properties the user set; they win over the script's declaration. */
  strategyOverrides?: Partial<PineStrategyProperties>;
}): Promise<unknown> {
  const { source, bars, startIdx, htf } = run;
  /*
   * W2D-01: a caller that has gone does not keep its place in the pool.
   *
   * The chart cancels the run it superseded whenever it switches symbol or
   * interval. The response's `close` before it has finished writing is the
   * connection going away — the browser's abort, carried through the Next
   * proxy — and the worker pool then drops the run (queued) or terminates
   * its thread (running), so the run the chart is waiting for is not queued
   * behind work nobody will read.
   */
  const gone = new AbortController();
  const onClose = (): void => { if (!reply.raw.writableFinished) gone.abort(); };
  reply.raw.once("close", onClose);

  let outcome;
  try {
    outcome = await runPineInWorker({
      source,
      bars,
      startIdx,
      endIdx: bars.length - 1,
      params: run.params,
      broker: run.broker,
      htf,
      ...(run.symbolFeeds && Object.keys(run.symbolFeeds).length > 0 ? { symbolFeeds: run.symbolFeeds } : {}),
      tickSize: run.tickSize,
      timezone: run.timezone,
      ...(run.strategyOverrides ? { strategyOverrides: run.strategyOverrides } : {}),
      // A chart request has a user waiting on it. It no longer blocks
      // anything else either, because it runs off this thread — but it is
      // still bounded, and the thread is terminated if it overruns.
      timeBudgetMs: EDITOR_TIME_BUDGET_MS,
    }, gone.signal);
  } catch (err) {
    if (err instanceof PineBusyError) {
      return reply.code(503).send({ error: err.message });
    }
    throw err;
  } finally {
    reply.raw.off("close", onClose);
  }

  if (outcome.kind === "aborted") {
    // Nobody is reading this. 499 is the conventional "client closed" code
    // for the access log; the socket is already gone.
    return reply.code(499).send({ error: "the run was cancelled by the client" });
  }
  if (outcome.kind === "ok") return { ok: true, errors: [], ...outcome.run };
  if (outcome.kind === "script-error") {
    return { ok: false, errors: outcome.errors, meta };
  }
  if (outcome.kind === "timeout") {
    return {
      ok: false,
      meta,
      errors: [{
        line: 1, col: 1,
        message: `the script did not finish within ${Math.round(outcome.budgetMs / 1000)}s and was stopped`,
      }],
    };
  }
  return {
    ok: false,
    meta,
    errors: [{ line: 1, col: 1, message: outcome.message }],
  };
}

/**
 * PINEXS-01: another symbol the script asks for that cannot be read, said as a
 * script error at the request's line (the editor lists it like any other).
 */
function securityRefusal(meta: PineMeta, err: unknown): { ok: false; meta: PineMeta; errors: PineError[] } | null {
  if (!(err instanceof SecuritySymbolError)) return null;
  return { ok: false, meta, errors: [{ line: err.line, col: 1, message: err.message }] };
}

/** A market that cannot be read here, said as the registry says it (X-08), never as a 5xx fault. */
function marketDataFailure(reply: FastifyReply, err: unknown): FastifyReply {
  // A stock read that cannot be built as asked (an incomplete split, review M1's dividend) says why.
  if (err instanceof EquitySemanticError) return reply.code(err.status).send({ code: "market_semantics", error: err.message });
  if (err instanceof ProviderUnavailableError) {
    return reply.code(422).send({ code: "market_unavailable", error: err.reason,
      unavailable: { kind: err.kind, reason: err.reason } });
  }
  const message = err instanceof Error && err.message ? err.message.slice(0, 200) : "provider unavailable";
  return reply.code(502).send({ error: `market data unavailable: ${message}` });
}

/**
 * PINE-MKT: an INDICATOR on any chart the platform can draw.
 *
 * Bars come from `readCanonicalBars` — the function behind
 * `GET /api/market/v1/candles/:canonicalId` — at the chart's resolution, with
 * the chart's semantics (regular session and, for stocks, the chart's own
 * adjustment — raw unless the request names one; OWNER17 CH-01), so the study
 * is computed from the bars under it. The Binance path's rules hold here too:
 * warm-up before the start, completed bars only up to the end (no lookahead),
 * the account's source-bar ceiling and the shared history admission.
 * `request.security` reads the same instrument at a higher timeframe through
 * the same function; another symbol is refused by the interpreter as before.
 */
async function runOnCanonical(
  req: FastifyRequest, reply: FastifyReply, registry: ProviderRegistry,
  run: { source: string; canonicalId: string; plan: ResolutionPlan; startMs: number; endMs: number;
    params?: Record<string, number | string | boolean>;
    /** The request's strategy settings (capital, costs, order size). */
    broker?: StrategySettings;
    /** OWNER17 CH-01: the chart's stock/ETF adjustment (an indicator only); raw when absent. */
    equityAdjustment?: EquityAdjustmentMode },
): Promise<unknown> {
  const { source, canonicalId, plan, startMs, endMs } = run;
  const stepMs = plan.ms;
  // Compile first so syntax errors never trigger a data fetch.
  const compiled = await compileOffThread(reply, source, run.params);
  if (!compiled) return reply;
  if (compiled.errors.length > 0) {
    return { ok: false, errors: compiled.errors, meta: compiled.meta };
  }
  if (compiled.meta.kind === "strategy") {
    return runStrategyOnCanonical(req, reply, registry, compiled.meta, run);
  }

  let mapping: ResolvedCanonical | null;
  try {
    mapping = await resolveCanonical(registry, canonicalId);
  } catch (err) {
    return marketDataFailure(reply, err);
  }
  if (!mapping) return reply.code(404).send({ error: "this instrument is not available" });
  const found = mapping;
  const provider = registry.get(found.providerId)!;
  const chartPlan = providerResolutionPlan(plan.id, provider.candles.resolutions);
  if (!chartPlan) {
    return reply.code(422).send({ error: `${provider.label} cannot serve ${plan.id} bars exactly` });
  }
  /*
   * The chart's own equity semantics: the regular session, IEX, and the
   * adjustment the chart is drawing (OWNER17 CH-01; raw when the request does
   * not say), anchored at today exactly as the chart's candle read is.
   */
  const adjustment = run.equityAdjustment ?? "raw";
  if (found.instrument.equity && !provider.equities?.adjustmentModes.includes(adjustment)) {
    return reply.code(400).send({ error: `${provider.label} does not serve ${adjustment} prices` });
  }
  const equity = found.instrument.equity
    ? { adjustment, session: "regular" as const, feed: "iex", adjustThrough: chartAdjustmentAnchor() } : undefined;
  const warmupFrom = startMs - WARMUP_BARS * stepMs;
  const maximumBars = provider.candles.pagination.maximumBars;
  /** One feed's read: its source bars, from the warm-up or the provider's own oldest bar. */
  const feedOf = (feedPlan: ProviderResolutionPlan) => {
    const { sessionFold, source: native } = canonicalCandleSource(provider, found.instrument, feedPlan, equity?.session);
    const sourceMs = INTERVAL_MS[native];
    const from = maximumBars === undefined ? warmupFrom : Math.max(warmupFrom, endMs - (maximumBars - 1) * sourceMs);
    return { plan: feedPlan, sessionFold, native, from, sourceBars: Math.floor((endMs - from) / sourceMs) + 1 };
  };
  const read = async (feed: ReturnType<typeof feedOf>) => completedAtOrBefore((await readCanonicalBars(registry, {
    canonicalId, mapping: found, plan: feed.plan, sessionFold: feed.sessionFold, source: feed.native,
    startMs: feed.from, requestedStartMs: warmupFrom, endMs, equity,
  })).rows, endMs);

  const chart = feedOf(chartPlan);
  if (!isAdmin(req) && chart.sourceBars > USER_MAX_HISTORY_BARS) {
    return reply.code(400).send({
      error: `this run would read about ${chart.sourceBars.toLocaleString("en-US")} ${chart.native} bars ` +
        `(warm-up included); an account may run a script over at most ` +
        `${USER_MAX_HISTORY_BARS.toLocaleString("en-US")} ${chart.native} bars at a time. ` +
        "Shorten the range or choose a coarser resolution.",
    });
  }
  const admitted = admitHistoryRequest(req, reply, chart.sourceBars);
  if (!admitted.ok) return reply;
  try {
    let candles: Candle[];
    try {
      candles = await read(chart);
    } catch (err) {
      return marketDataFailure(reply, err);
    }
    if (candles.length === 0) {
      return reply.code(404).send({ error: `no ${plan.id} data for this instrument` });
    }
    const symbol = pineChartSymbol(found.instrument);
    const bars: Bars = { ...toBars(candles), symbol };
    const startIdx = Math.max(0, bars.time.findIndex((t) => t >= startMs));

    const htf: Record<string, Bars> = {};
    for (const raw of compiled.meta.securityTimeframes) {
      const tf = normaliseTimeframe(raw);
      if (!tf || tf === plan.id || INTERVAL_MS[tf] <= stepMs) continue;
      const htfPlan = providerResolutionPlan(tf, provider.candles.resolutions);
      if (!htfPlan) continue;
      const feed = feedOf(htfPlan);
      if (!isAdmin(req) && feed.sourceBars > USER_MAX_HISTORY_BARS) continue;
      let rows: Candle[];
      try {
        rows = await read(feed);
      } catch {
        continue;
      }
      if (rows.length > 0) htf[raw] = { ...toBars(rows), symbol };
    }

    let symbolFeeds: Record<string, SecurityFeed>;
    try {
      symbolFeeds = await loadSecurityFeeds(registry, compiled.meta.securitySymbols, {
        chartSymbol: symbol, chartVenue: found.instrument.identity.venueId, chartInterval: plan.id,
        fromMs: warmupFrom, startMs, endMs, mode: "indicator", ...(equity ? { equityAdjustment: adjustment } : {}),
        ...(isAdmin(req) ? {} : { maxBarsPerFeed: USER_MAX_HISTORY_BARS }),
      });
    } catch (err) {
      const refusal = securityRefusal(compiled.meta, err);
      if (refusal) return refusal;
      throw err;
    }

    const tick = found.instrument.precision.priceTick;
    const result = await executeRun(reply, compiled.meta, {
      source, bars, startIdx, params: run.params, broker: null, htf, symbolFeeds,
      tickSize: tick.state === "known" && tick.value > 0 ? tick.value : undefined,
      timezone: found.instrument.sessions.kind === "calendar" ? found.instrument.sessions.timezone : "Etc/UTC",
    });
    // OWNER17 CH-01: a stock/ETF indicator says which series it was computed on.
    if (equity && result && typeof result === "object" && "ok" in result && (result as { ok: unknown }).ok === true) {
      return { ...(result as object), series: { adjustment: equity.adjustment, session: equity.session, feed: equity.feed } };
    }
    return result;
  } finally {
    admitted.release();
  }
}

type StrategySettings = PineStrategySettings;

/** Only the strategy properties the request actually carries (PINEOPT-01). */
function strategySettingsOf(body: PineStrategySettings): PineStrategySettings {
  const out: PineStrategySettings = {};
  if (body.initialCapital !== undefined) out.initialCapital = body.initialCapital;
  if (body.commissionPct !== undefined) out.commissionPct = body.commissionPct;
  if (body.slippageTicks !== undefined) out.slippageTicks = body.slippageTicks;
  if (body.qtyCash !== undefined) out.qtyCash = body.qtyCash;
  if (body.qtyPctEquity !== undefined) out.qtyPctEquity = body.qtyPctEquity;
  if (typeof body.fillOnBarClose === "boolean") out.fillOnBarClose = body.fillOnBarClose;
  return out;
}

/**
 * RESBT-02: a Pine STRATEGY on a canonical chart (crypto spot off Binance,
 * U.S. stocks/ETFs, OANDA FX), on the same market rules as a native backtest:
 *
 *   - bars through `readSpotFeed`: completed bars only (no lookahead), a bar
 *     missing while the market traded refused, closed nights and weekends not
 *     gaps; stocks at split-adjusted regular-session prices like a native
 *     backtest (review H2: raw prices book a split as a crash);
 *   - the venue's tick (a stock's by price), its default fee unless the
 *     request states one, whole shares/units where the venue trades whole
 *     units, and on OANDA every fill pays half the bid/ask spread;
 *   - warm-up before the start, the account's source-bar ceiling and the
 *     shared history admission, as for an indicator.
 *
 * Fills, sizing and the order model are the engine broker's, unchanged.
 */
async function runStrategyOnCanonical(
  req: FastifyRequest, reply: FastifyReply, registry: ProviderRegistry, meta: PineMeta,
  run: { source: string; canonicalId: string; plan: ResolutionPlan; startMs: number; endMs: number;
    params?: Record<string, number | string | boolean>; broker?: StrategySettings },
): Promise<unknown> {
  const { source, canonicalId, plan, startMs, endMs } = run;
  const settings = run.broker ?? {};
  const problem = runSettingsProblem({ ...settings, startTime: startMs, endTime: endMs }, Date.now())
    ?? paramsProblem({
      ...(settings.qtyCash === undefined ? {} : { qty_cash: settings.qtyCash }),
      ...(settings.qtyPctEquity === undefined ? {} : { qty_pct_equity: settings.qtyPctEquity }),
    });
  if (problem) return reply.code(400).send({ error: problem });
  const interval = plan.id;
  if (!isInterval(interval)) {
    return reply.code(422).send({ code: "pine_strategy_timeframe",
      error: `Strategy tests on this market run on standard timeframes (1m, 5m, 15m, 1h, 4h, 1d…); ${interval} is not one.` });
  }
  let market: ResolvedSpotMarket;
  try {
    market = await resolveSpotMarket(registry, canonicalId);
  } catch (err) {
    if (err instanceof BacktestMarketError) return reply.code(err.statusCode).send({ code: "pine_strategy_market", error: err.message });
    return marketDataFailure(reply, err);
  }
  const fee = venueDefaultFee(market.venueId);
  if (settings.commissionPct === undefined && !fee) {
    return reply.code(400).send({ error: `No default fee is on file for ${market.venueLabel}. `
      + `Enter the commission ${market.venueLabel} charges you per fill.` });
  }
  const commissionPct = settings.commissionPct ?? fee!.takerPct;
  const stepMs = plan.ms;
  const warmupFrom = startMs - WARMUP_BARS * stepMs;
  const provider = registry.get(market.providerId)!;
  const feedPlan = providerResolutionPlan(interval, provider.candles.resolutions);
  if (!feedPlan) return reply.code(422).send({ error: `${provider.label} cannot serve ${interval} bars exactly` });
  const native = canonicalCandleSource(provider, market.instrument, feedPlan, "regular").source;
  const sourceBars = Math.floor((endMs - warmupFrom) / INTERVAL_MS[native]) + 1;
  if (!isAdmin(req) && sourceBars > USER_MAX_HISTORY_BARS) {
    return reply.code(400).send({
      error: `this run would read about ${sourceBars.toLocaleString("en-US")} ${native} bars `
        + `(warm-up included); an account may run a script over at most `
        + `${USER_MAX_HISTORY_BARS.toLocaleString("en-US")} ${native} bars at a time. `
        + "Shorten the range or choose a coarser resolution.",
    });
  }
  const admitted = admitHistoryRequest(req, reply, sourceBars);
  if (!admitted.ok) return reply;
  try {
    /*
     * The bars, feeds, spread and broker: `pine/strategyRun.ts`, shared with
     * the settings-search worker so a search combination runs on exactly this.
     */
    let loaded: PineStrategyMarket;
    try {
      loaded = await loadPineStrategyMarket(registry, market, {
        interval, startMs, endMs, securityTimeframes: meta.securityTimeframes, settings, commissionPct,
        securitySymbols: meta.securitySymbols, ...(isAdmin(req) ? {} : { maxBarsPerFeed: USER_MAX_HISTORY_BARS }),
      });
    } catch (err) {
      const refusal = securityRefusal(meta, err);
      if (refusal) return refusal;
      if (err instanceof BacktestMarketError) return reply.code(err.statusCode).send({ code: "pine_strategy_market", error: err.message });
      return marketDataFailure(reply, err);
    }
    const { bars, startIdx, htf, broker, tickSize, spread, chartSource } = loaded;
    const result = await executeRun(reply, meta, {
      source, bars, startIdx, params: run.params, broker, htf, symbolFeeds: loaded.symbolFeeds, tickSize, timezone: loaded.timezone,
      strategyOverrides: loaded.strategyOverrides,
    });
    // What this test ran on, so the tester can say it (RESBT-02).
    if (result && typeof result === "object" && "ok" in result && (result as { ok: unknown }).ok === true) {
      return { ...(result as object), market: {
        canonicalId: market.canonicalId, venueLabel: market.venueLabel, providerLabel: market.providerLabel,
        accountCurrency: market.quoteAsset, sizing: market.sizing, tickSize,
        fee: pineFeeBasis(market.venueId, commissionPct, settings.commissionPct !== undefined, meta,
          (result as { strategySettings?: PineStrategyProperties }).strategySettings),
        ...(spread ? { spread: spread.summary } : {}),
        /*
         * OWNER17 CH-01: what the strategy read, not what the chart draws —
         * the chart's adjustment is now the reader's choice, and the tester
         * compares the two (`pineMarketNotes`).
         */
        prices: market.kind === "equity"
          ? "regular session, split-adjusted: a strategy test always reads split-adjusted bars, whatever the chart draws"
          : market.kind === "fx" ? "OANDA mid; buys at the ask, sells at the bid" : "venue trades",
        ...(chartSource.adjustment ? { adjustment: chartSource.adjustment } : {}),
        ...(chartSource.warmupShortened ? { warmupShortened: chartSource.warmupShortened } : {}),
        ...(chartSource.noTradeBars ? { noTradeBars: chartSource.noTradeBars } : {}),
        ...(chartSource.closedDays ? { closedDays: chartSource.closedDays } : {}),
        margin: "none: cash account, long only, no leverage",
      } };
    }
    return result;
  } finally {
    admitted.release();
  }
}
