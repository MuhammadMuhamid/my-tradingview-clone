/**
 * A Pine strategy() on a canonical market (crypto spot off Binance, U.S.
 * stocks/ETFs, OANDA FX): the bars, feeds, spread and broker it runs with.
 *
 * Shared by `POST /api/pine/run` (RESBT-02's `runStrategyOnCanonical`) and the
 * settings-search worker (PINEOPT-01), so a search combination runs on exactly
 * what a direct run with the same inputs runs on: the same reads (completed
 * bars only, warm-up in bars of trading time, a missing bar while the market
 * traded refused), the same broker defaults, and the same strategy properties.
 *
 * Strategy properties (PINEOPT-01): what the USER sent — capital, commission,
 * slippage, order size, fill on close — is passed as `strategyOverrides` and
 * wins over the script's own strategy() declaration; everything the user did
 * not send stays a platform default in the broker options, which the script's
 * declaration wins over (TradingView's Properties tab starts from the script).
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { extname, join } from "node:path";
import type { BrokerOptions } from "../engine/broker";
import { toBars, type Bars } from "../engine/mtf";
import { nativeEngineFingerprint } from "../engine/backtester";
import {
  BacktestMarketError, entryUnitOf, feeBasis, readHalfSpreads, readSpotFeed, usEquityTick,
  type ResolvedSpotMarket, type SpotFeedSource, type SpreadSummary,
} from "../engine/marketSource";
import { checkSeries } from "../data/candleSeries";
import type { CanonicalInstrument } from "../market/model";
import type { ProviderRegistry } from "../market/registry";
import { INTERVAL_MS, isInterval, type Candle, type Interval } from "../types/market";
import type { StrategySettings } from "./strategy";
import type { PineMeta, SecurityFeed, SecuritySymbolRequest } from "./interpreter";
import { loadSecurityFeeds } from "./securitySymbols";

/** Bars of history loaded before the requested start so indicators settle. */
export const WARMUP_BARS = 1500;
/** The order size a strategy run uses when neither the request nor the script states one. */
export const DEFAULT_PINE_QTY_CASH = 930;

/** The strategy properties a request may set. Absent = not set by the user. */
export interface PineStrategySettings {
  initialCapital?: number; commissionPct?: number; slippageTicks?: number;
  qtyCash?: number; qtyPctEquity?: number; fillOnBarClose?: boolean;
}

/**
 * The properties the user set, as the interpreter's overrides. Only fields
 * that were sent: a property left out keeps the script's declaration.
 */
export function pineStrategyOverrides(s: PineStrategySettings): Partial<StrategySettings> {
  const out: Partial<StrategySettings> = {};
  if (s.initialCapital !== undefined) out.initialCapital = s.initialCapital;
  if (s.commissionPct !== undefined) { out.commissionType = "percent"; out.commissionValue = s.commissionPct; }
  if (s.slippageTicks !== undefined) out.slippageTicks = s.slippageTicks;
  if (s.qtyPctEquity !== undefined && s.qtyPctEquity > 0) {
    out.qtyType = "percent_of_equity"; out.qtyValue = s.qtyPctEquity;
  } else if (s.qtyCash !== undefined) {
    out.qtyType = "cash"; out.qtyValue = s.qtyCash;
  }
  if (s.fillOnBarClose !== undefined) out.processOrdersOnClose = s.fillOnBarClose;
  return out;
}

/**
 * What `syminfo.ticker` / `syminfo.tickerid` read on a canonical chart, and
 * what `request.security` compares a symbol against (`sameSymbol`): the
 * venue-qualified ticker, so `COINBASE:BTCUSD` and a bare `BTCUSD` are the
 * chart's own while `BINANCE:BTCUSD` is another market and stays refused.
 */
export function pineChartSymbol(instrument: CanonicalInstrument): string {
  const { venueId, instrumentType, baseAsset, quoteAsset } = instrument.identity;
  const single = instrumentType === "stock" || instrumentType === "etf" || instrumentType === "index";
  return `${venueId}:${single ? baseAsset : `${baseAsset}${quoteAsset}`}`.toUpperCase();
}

/**
 * Map the timeframe strings Pine scripts use onto the platform's intervals.
 *
 * Pine writes intraday minutes as a bare number ("60" is one hour) and days,
 * weeks and months as "D"/"W"/"M". Returns null for anything this platform has
 * no feed for, including weekly and monthly.
 */
export function normaliseTimeframe(raw: string): Interval | null {
  const t = raw.trim();
  if (t === "") return null;
  const upper = t.toUpperCase();
  if (upper === "D" || upper === "1D") return "1d";
  // Bare digits are minutes in Pine.
  if (/^\d+$/.test(t)) {
    const mins = Number(t);
    const byMinutes: Record<number, Interval> = {
      1: "1m", 3: "3m", 5: "5m", 15: "15m", 30: "30m",
      60: "1h", 120: "2h", 240: "4h", 360: "6h", 720: "12h", 1440: "1d",
    };
    return byMinutes[mins] ?? null;
  }
  return isInterval(t) ? t : null;
}

export interface PineStrategyMarket {
  bars: Bars; startIdx: number; htf: Record<string, Bars>;
  /** PINEXS-01: other symbols' feeds for `request.security` (`securitySymbols.ts`). */
  symbolFeeds: Record<string, SecurityFeed>;
  broker: BrokerOptions; strategyOverrides: Partial<StrategySettings>;
  tickSize: number; timezone: string;
  /** The chart feed's closed candles, warm-up included (dataset fingerprints). */
  candles: Candle[];
  chartSource: SpotFeedSource;
  spread: { table: { times: number[]; values: number[] }; summary: SpreadSummary } | null;
}

/**
 * Read everything one strategy run on `market` needs. Throws
 * `BacktestMarketError` for a refusal a reader can act on, and the provider's
 * own error when the market cannot be read; the caller says which.
 */
export async function loadPineStrategyMarket(registry: ProviderRegistry, market: ResolvedSpotMarket, run: {
  interval: Interval; startMs: number; endMs: number; securityTimeframes: readonly string[];
  /** `meta.securitySymbols`: other symbols are read under the backtest market rules too. */
  securitySymbols?: readonly SecuritySymbolRequest[];
  /** An account's per-feed bar ceiling for those symbols (none for an admin or a search). */
  maxBarsPerFeed?: number;
  /** What the user sent; the commission default is the venue's (`commissionPct`). */
  settings: PineStrategySettings; commissionPct: number;
  /** A search's warm-up start per interval (`searchWarmupFloors`), fixed at creation. */
  warmupFloorMs?: Record<string, number>;
  signal?: AbortSignal; nowMs?: number;
}): Promise<PineStrategyMarket> {
  const { interval, startMs, endMs, settings } = run;
  const stepMs = INTERVAL_MS[interval];
  const warmupFrom = startMs - WARMUP_BARS * stepMs;
  /*
   * Review H2: split-adjusted, as a native backtest reads them. Raw prices
   * book a 4:1 split as a 75% loss on a position held across it; the
   * result says the prices before a split differ from the raw chart.
   * Review H1: on a market that closes the warm-up is WARMUP_BARS bars of
   * trading time, and a higher timeframe is read from the chart's first
   * bar, as on a 24/7 market where both start at `warmupFrom`.
   */
  const read = (tf: Interval, fromMs = warmupFrom, warmupBars = WARMUP_BARS) => readSpotFeed(registry, market, {
    interval: tf, fromMs, startMs, endMs, warmupBars, signal: run.signal, nowMs: run.nowMs,
    ...(run.warmupFloorMs?.[tf] !== undefined ? { warmupFloorMs: run.warmupFloorMs[tf] } : {}),
  });
  /*
   * PINEOPT-01: a hole between two crypto bars is refused, as a native
   * backtest refuses it (`assertNoInternalCandleGaps`): `toBars` would
   * compress the missing time into one bar step. Stocks and FX are checked
   * against their sessions inside `readSpotFeed`.
   */
  const gapless = (rows: Candle[], tf: Interval) => {
    if (market.kind !== "crypto") return rows;
    // The same check as assertNoInternalCandleGaps, said as the reader's sentence (review L4),
    // in the words the canonical market refusals use.
    const gaps = checkSeries(rows, tf).gaps;
    if (gaps.length > 0) {
      const first = gaps[0]!;
      const missing = gaps.reduce((n, g) => n + g.missingBars, 0);
      const at = (ms: number) => `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;
      throw new BacktestMarketError(`${market.venueLabel} ${market.providerSymbol} ${tf}: ${missing} bar${missing === 1 ? " is" : "s are"} `
        + `missing in this period (the first gap is between ${at(first.afterOpenTime)} and ${at(first.beforeOpenTime)}), `
        + `because ${market.venueLabel} published no candle then. The engine does not fill missing bars. `
        + "Choose another timeframe or date range.");
    }
    return rows;
  };
  const chart = await read(interval);
  const candles = gapless(chart.candles, interval);
  if (candles.length === 0) throw new BacktestMarketError(`no ${interval} data for this instrument`, 404);
  const symbol = pineChartSymbol(market.instrument);
  const bars: Bars = { ...toBars(candles), symbol };
  const startIdx = Math.max(0, bars.time.findIndex((t) => t >= startMs));
  const htf: Record<string, Bars> = {};
  for (const raw of run.securityTimeframes) {
    const tf = normaliseTimeframe(raw);
    if (!tf || tf === interval || INTERVAL_MS[tf] <= stepMs) continue;
    try {
      const rows = gapless((await (market.kind === "crypto" ? read(tf) : read(tf, bars.time[0]!, 0))).candles, tf);
      if (rows.length > 0) htf[raw] = { ...toBars(rows), symbol };
    } catch (err) {
      // A cancelled search stops here too; otherwise the run fails naming the timeframe, as on Binance.
      if (run.signal?.aborted) throw err;
    }
  }
  const symbolFeeds = await loadSecurityFeeds(registry, run.securitySymbols, {
    chartSymbol: symbol, chartVenue: market.venueId, chartInterval: interval, fromMs: bars.time[0]!, startMs, endMs,
    mode: "strategy", signal: run.signal, nowMs: run.nowMs,
    ...(run.warmupFloorMs ? { warmupFloorMs: run.warmupFloorMs } : {}),
    ...(run.maxBarsPerFeed !== undefined ? { maxBarsPerFeed: run.maxBarsPerFeed } : {}),
  });
  const spread = market.kind === "fx"
    ? await readHalfSpreads(registry, market, { interval, startMs, endMs, signal: run.signal, nowMs: run.nowMs })
    : null;
  const tickSize = market.tickFromPrice ? usEquityTick(candles) : market.tickSize;
  const broker: BrokerOptions = {
    initialCapital: settings.initialCapital ?? DEFAULT_PINE_INITIAL_CAPITAL,
    commissionPct: run.commissionPct,
    slippageTicks: settings.slippageTicks ?? DEFAULT_PINE_SLIPPAGE_TICKS,
    tickSize,
    qtyCash: settings.qtyCash ?? DEFAULT_PINE_QTY_CASH,
    qtyPctEquity: settings.qtyPctEquity ?? 0,
    ...(market.sizing.entryQtyStep > 0 ? { entryQtyStep: market.sizing.entryQtyStep, entryUnit: entryUnitOf(market) } : {}),
    ...(spread ? { halfSpread: spread.table } : {}),
  };
  return {
    bars, startIdx, htf, symbolFeeds, broker, strategyOverrides: pineStrategyOverrides(settings), tickSize,
    timezone: market.instrument.sessions.kind === "calendar" ? market.instrument.sessions.timezone : "Etc/UTC",
    candles, chartSource: chart.source, spread,
  };
}

/*
 * The route's own defaults (`api/routes/backtests.ts`), repeated here as
 * numbers so this module does not import a route. A test pins them equal.
 */
export const DEFAULT_PINE_INITIAL_CAPITAL = 1000;
export const DEFAULT_PINE_SLIPPAGE_TICKS = 2;

let pineFingerprint: string | undefined;

/**
 * Identify the Pine engine a search combination runs on: every file of the
 * interpreter, its order emulator and this module, plus the native engine
 * (broker, metrics, segment scoring, market reads). A search refuses to rank
 * combinations computed on two of them (`refuseIfEngineChanged`).
 */
export function pineEngineFingerprint(): string {
  if (pineFingerprint) return pineFingerprint;
  const hash = createHash("sha256").update(nativeEngineFingerprint()).update("\0");
  const extension = extname(__filename);
  for (const name of readdirSync(__dirname).sort((a, b) => a.localeCompare(b, "en"))) {
    if (extname(name) !== extension || name.endsWith(".d.ts")) continue;
    hash.update(name).update("\0").update(readFileSync(join(__dirname, name))).update("\0");
  }
  pineFingerprint = `pine:${hash.digest("hex")}`;
  return pineFingerprint;
}

/**
 * PINEOPT-01: the commission a strategy run was charged, and whose it is —
 * the request's, the script's strategy() declaration (which wins over the
 * venue default when the request states none), or the venue's default.
 */
export function pineFeeBasis(venueId: string, defaultPct: number, statedByRequest: boolean, meta: Pick<PineMeta, "strategy">,
  applied: StrategySettings | undefined): Record<string, unknown> {
  if (applied && applied.commissionType !== "percent") {
    return { venueId, appliedPct: null, basis: "script_declared", commissionType: applied.commissionType,
      commissionValue: applied.commissionValue,
      note: "The script's strategy() declaration sets a cash commission; it is charged as declared." };
  }
  const appliedPct = applied ? applied.commissionValue : defaultPct;
  const base = feeBasis(venueId, appliedPct);
  return !statedByRequest && meta.strategy?.commissionValue !== undefined
    ? { ...base, basis: "script_declared" } : base;
}
