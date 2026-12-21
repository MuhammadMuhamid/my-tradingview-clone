/**
 * Pine Script v5 interpreter — bar-by-bar execution over a single feed.
 *
 * Execution model mirrors Pine: the whole script body runs once per bar, in
 * source order. Every expression node owns a ring buffer of its past values,
 * which is what makes `x[1]`, `var` and self-referencing series work the same
 * way they do on TradingView.
 *
 * TA functions are not reimplemented here. Window functions slice a node's
 * history and call the Pine-verified array code in `engine/ta.ts`; recursive
 * ones use the small state machines in `./streamTa.ts`, which are asserted
 * equal to the array versions by `tests/pineStreamTa.test.ts`.
 *
 * Arrays, matrices, user-defined types and methods are reference values —
 * see ./values.ts for why they are boxed handles rather than plain values,
 * and ./collections.ts for the `array.*` / `matrix.*` surface.
 *
 * Deliberately unsupported semantics (maps, libraries, lookahead-on and
 * unknown builtins) raise line-numbered errors. Unsupported visual-only
 * primitives execute their arguments and emit explicit compatibility warnings
 * so a chart never invents a plausible but semantically wrong substitute.
 */
import * as ta from "../engine/ta";
import { Broker, oneUnitAdvice, type BrokerOptions } from "../engine/broker";
import { PineStrategy, type MarketFill, type PineClosedTrade, type StrategySettings, type QtyType, type CommissionType, type OcaType } from "./strategy";
import { pineTfToInterval, type Bars } from "../engine/mtf";
import { parseResolution, resolutionMs, type Resolution } from "../data/resolution";
import type { EquityPoint } from "../types/backtest";
import { parse, type Expr, type Stmt, type TypeField } from "./parser";
import { PineSyntaxError } from "./lexer";
import {
  AllTimeExtreme, Atr, BarsSince, Cum, Dmi, Ema, Keltner, RecursiveMa, Rsi, Sar, Supertrend,
  TrueRange, Tsi, ValueWhen, rmaState,
} from "./streamTa";
import { callArray, callMap, callMatrix } from "./collections";
import { isTaVariable, taVariableSeries, type TaVariable } from "./taVariables";
import { FormatError, formatDecimal, formatMintick, formatVolume, messageFormat, tickDecimals, type FormatArg } from "./format";
import { formatTime, localTime, parseDateString, resolveZone, zonedToUtc } from "./timeFns";
import { DrawingRegistry, callDrawing, paramNamesFor as drawingParamNames, type DrawnOutput } from "./drawings";
import { PineArray, PineDrawing, PineMap, PineMatrix, PineObject, isRef, type PineValue as Value } from "./values";

export type PineValue = Value;
export { PineArray, PineMatrix, PineObject } from "./values";

export interface PineError { line: number; col: number; message: string }

export interface PineCompatibilityWarning { line: number; message: string }

export interface PineInputDef {
  /** variable the input was assigned to (used as the params key) */
  key: string;
  title: string;
  type: "int" | "float" | "bool" | "string" | "source" | "color" | "timeframe";
  defval: number | string | boolean;
  minval?: number;
  maxval?: number;
  step?: number;
  options?: (string | number)[];
  group?: string;
  tooltip?: string;
  /**
   * PINEOPT-02: where the default is written, when it is a plain literal (a
   * number, string, true/false, #colour, or a source's built-in name such as
   * `close`) — so the editor can write new defaults into the script in place.
   * Absent when the default is computed (a constant, an expression).
   */
  defvalAt?: { line: number; col: number; len: number };
}

export interface PinePlot {
  id: string;
  title: string;
  color: string;
  width: number;
  style: "line" | "histogram" | "columns" | "circles" | "cross" | "stepline" | "area";
  /** Pine display offset, in chart bars. */
  offset: number;
  /** A non-overlay script may explicitly force one plot onto the price pane. */
  forceOverlay: boolean;
  /** False suppresses chart output for a hidden or unsupported visual style. */
  renderable: boolean;
  /** Per-bar colours; null hides that point without inventing another colour. */
  colors: (string | null)[];
  /** null = na (line breaks) */
  data: (number | null)[];
}

export interface PineHline {
  id: string;
  price: number;
  color: string;
  title: string;
  width: number;
  style: "solid" | "dashed" | "dotted";
  renderable: boolean;
}

export interface PineFill {
  id: string;
  title: string;
  firstId: string;
  secondId: string;
  /** True when both endpoints belong to the price pane. */
  forceOverlay: boolean;
  renderable: boolean;
  fillgaps: boolean;
  /** Per-bar colours; null means no fill on that bar. */
  colors: (string | null)[];
}

export interface PineBackground {
  id: string;
  title: string;
  offset: number;
  forceOverlay: boolean;
  /** Per-bar colours; null leaves the pane background unchanged. */
  colors: (string | null)[];
}

export interface PineBarColor {
  id: string;
  title: string;
  offset: number;
  /** Per-bar presentation overrides; canonical OHLC is never changed. */
  colors: (string | null)[];
}

export interface PineOhlcPoint {
  open: number;
  high: number;
  low: number;
  close: number;
}

export interface PineOhlcPlot {
  id: string;
  title: string;
  style: "candles" | "bars";
  color: string;
  forceOverlay: boolean;
  renderable: boolean;
  data: (PineOhlcPoint | null)[];
  colors: (string | null)[];
  wickColors: (string | null)[];
  borderColors: (string | null)[];
}

export interface PineShapeMark {
  time: number;
  position: "above" | "below";
  color: string;
  text: string;
  shape: string;
  /**
   * The character to draw, for `plotchar` (and a `plotshape` style that is a
   * glyph — diamond, cross, flag). The chart's own markers only know circles,
   * squares and arrows, so a "◆" drawn as a circle was the wrong shape.
   */
  char?: string;
  /** The bar's high (above) or low (below), which the glyph sits against. */
  price?: number;
  size?: string;
}

/** One `request.security(symbol, timeframe, …)` that names a symbol. */
export interface SecuritySymbolRequest { symbol: string; timeframe: string; line?: number }

/** A feed of another symbol for `request.security`, with that symbol's own tick and exchange timezone. */
export type SecurityFeed = Bars & {
  tickSize?: number; timezone?: string;
  /** Review LOW-4: why this feed's warm-up is shorter than the chart's; reported as a run warning. */
  warmupNote?: string;
};

/**
 * PINEXS-01: the key a caller loads another symbol's feed under. The symbol is
 * compared case-insensitively; the timeframe exactly as the script spells it
 * (the empty string is the chart's timeframe).
 */
export function securityFeedKey(symbol: string, timeframe: string): string {
  return `${symbol.trim().toUpperCase()}|${timeframe.trim()}`;
}

export interface PineMeta {
  kind: "indicator" | "strategy";
  title: string;
  shortTitle: string;
  overlay: boolean;
  format: string;
  precision: number | null;
  inputs: PineInputDef[];
  /** Explicitly surfaced constructs that executed but cannot yet be rendered. */
  warnings: PineCompatibilityWarning[];
  /**
   * Timeframes the script asks for through `request.security`, other than the
   * chart's own. Collected during the declaration pass so the caller knows
   * which extra feeds to load BEFORE the run — the interpreter itself is
   * deterministic and never fetches data.
   */
  securityTimeframes: string[];
  /**
   * PINEXS-01: every `request.security` that names a symbol, as the script
   * spells it (trimmed) with the timeframe it asks for. The caller resolves
   * each to an exact platform market — the chart's own instrument needs no
   * extra feed — and loads the others as `RunOptions.symbolFeeds`, keyed by
   * `securityFeedKey(symbol, timeframe)`.
   */
  securitySymbols?: SecuritySymbolRequest[];
  /**
   * strategy() properties the script declares (initial_capital,
   * default_qty_type, commission_*, pyramiding, …), as TradingView's
   * Properties tab would show them. Absent for indicators.
   */
  strategy?: Partial<StrategySettings>;
}

/**
 * Execution limits. A Pine script is untrusted input. API runs are additionally
 * isolated in runInWorker, while these cooperative limits also protect direct
 * test/research callers. Every limit aborts with a normal PineRuntimeError.
 */
const LIMITS = {
  /** wall-clock budget for one run, ms */
  timeMs: Number(process.env.PINE_TIME_BUDGET_MS ?? 10_000),
  /** ceiling a caller may raise the budget to (interactive chart requests) */
  maxTimeMs: Number(process.env.PINE_MAX_TIME_BUDGET_MS ?? 60_000),
  /** total loop iterations across the whole run, all bars and all loops */
  loopIterations: 20_000_000,
  /** largest `length` argument any ta.* call may use */
  taLength: 100_000,
  /** distinct plot() call sites */
  plots: 64,
  /** largest history offset for `x[n]` */
  historyOffset: 100_000,
};

/** Namespaces handled by ./drawings.ts. */
const DRAWING_NS = /^(line|box|label|table)\./;

const DEFAULT_COLORS = [
  "#2962ff", "#2ebd85", "#f6465d", "#f0b90b", "#a855f7", "#22d3ee", "#fb923c",
];

const NAMED_COLORS: Record<string, string> = {
  red: "#f23645", green: "#089981", blue: "#2962ff", orange: "#ff9800",
  yellow: "#ffeb3b", purple: "#9c27b0", teal: "#00897b", white: "#ffffff",
  black: "#000000", gray: "#787b86", silver: "#b2b5be", maroon: "#880e4f",
  lime: "#00e676", olive: "#808000", navy: "#000080", aqua: "#00bcd4",
  fuchsia: "#e040fb",
};

/**
 * A history read found that a value this series once held was already
 * discarded (its buffer grew too late — e.g. `src[i]` with `i` rising with
 * `bar_index`). TradingView sizes the buffer and re-executes the script in
 * that case (max_bars_back); `run()` does the same, so the read never silently
 * answers na for a bar that exists.
 */
class HistoryLost extends Error {
  constructor(readonly scope: string, readonly ordinal: number, readonly need: number) {
    super("history buffer too small");
  }
}

/** Circular history buffer for one expression node or variable. */
class Series {
  private buf: PineValue[] = [];
  private cap: number;
  /** Identity for re-execution hints: which interpreter pass, nth series created. */
  private readonly scope: string;
  private readonly ordinal: number;

  constructor(cap = 2, scope = "", ordinal = -1) {
    this.cap = cap;
    this.scope = scope;
    this.ordinal = ordinal;
  }
  private head = 0;     // next write slot
  private count = 0;
  /** Bar index of the last committed value; -1 before the first. */
  private lastBar = -1;

  /**
   * Record this bar's value. Pine commits one value per bar to an expression's
   * time series: an expression evaluated several times on one bar (a loop
   * body, a re-evaluated call) overwrites that bar's slot rather than adding
   * a bar of history. The last evaluation on the bar is the committed one.
   */
  commit(v: PineValue, bar: number): void {
    if (this.lastBar === bar && this.count > 0) this.set(v);
    else this.push(v);
    this.lastBar = bar;
  }

  ensure(cap: number): void {
    if (cap <= this.cap) return;
    // Re-linearise oldest→newest before growing so ordering survives.
    // `count` is the total number of bars seen and must NOT be reset here —
    // callers use it to decide whether enough history exists yet.
    const linear = this.toArray();
    this.cap = cap;
    this.buf = linear;
    this.head = linear.length % this.cap;
  }

  push(v: PineValue): void {
    if (this.buf.length < this.cap) {
      this.buf.push(v);
      this.head = this.buf.length % this.cap;
    } else {
      this.buf[this.head] = v;
      this.head = (this.head + 1) % this.cap;
    }
    this.count++;
  }

  /**
   * Value `offset` bars back; na when it predates the buffer.
   *
   * The wrap MUST be taken modulo the buffer's current length, not its
   * capacity: after `ensure()` grows `cap`, the buffer is still short, and
   * padding by `cap` would rotate the index by `cap % length` and return the
   * wrong bar. Normalising a possibly-negative remainder avoids that entirely.
   */
  get(offset: number): PineValue {
    const len = this.buf.length;
    if (offset < 0 || len === 0) return NaN;
    const stored = Math.min(this.count, len);
    if (offset >= stored) {
      // The bar existed but its value was overwritten before the buffer grew.
      if (offset < this.count && this.ordinal >= 0) throw new HistoryLost(this.scope, this.ordinal, offset + 1);
      return NaN;
    }
    const idx = (((this.head - 1 - offset) % len) + len) % len;
    const v = this.buf[idx];
    return v === undefined ? NaN : v;
  }

  /** Overwrite the current bar's value (used by `:=`). */
  set(v: PineValue): void {
    if (this.count === 0) { this.push(v); return; }
    const idx = (this.head - 1 + this.buf.length) % this.buf.length;
    this.buf[idx] = v;
  }

  private toArray(): PineValue[] {
    const n = Math.min(this.count, this.buf.length);
    const out: PineValue[] = [];
    for (let k = n - 1; k >= 0; k--) out.push(this.get(k));
    return out;
  }

  /** Last `len` values oldest→newest, NaN-padded when history is short. */
  window(len: number): number[] {
    this.ensure(len);
    const out = new Array<number>(len);
    for (let k = 0; k < len; k++) {
      const v = this.get(len - 1 - k);
      out[k] = typeof v === "number" ? v : typeof v === "boolean" ? (v ? 1 : 0) : NaN;
    }
    return out;
  }

  get length(): number { return this.count; }
}

interface VarSlot { series: Series; declaredBar: number }

class BreakSignal extends Error {}
class ContinueSignal extends Error {}
/*
 * R25 perf: `break`/`continue` are control flow, thrown on every loop exit. A
 * fresh Error captures a stack trace each time (measurable in loop-heavy
 * scripts); one shared instance of each is thrown instead. Catch sites test
 * only the class, never the instance or its stack.
 */
const BREAK = new BreakSignal();
const CONTINUE = new ContinueSignal();

export class PineRuntimeError extends Error {
  line: number;
  constructor(message: string, line: number) {
    super(message);
    this.name = "PineRuntimeError";
    this.line = line;
  }
}

export interface RunOptions {
  bars: Bars;
  /** inclusive bar index range to execute (warmup bars before startIdx still run) */
  startIdx: number;
  endIdx: number;
  /** user overrides for input.* defaults, keyed by PineInputDef.key */
  params?: Record<string, number | string | boolean>;
  /**
   * Strategy execution; omit for indicator-only evaluation. Its options are the
   * platform's defaults for properties the script's strategy() declaration does
   * not set; the Pine order emulator (./strategy.ts) runs the orders, and its
   * results are mirrored into this broker after the run (and returned in
   * RunOutput.strategy).
   */
  broker?: Broker;
  /** Properties the user set explicitly; these win over the script's declaration. */
  strategyOverrides?: Partial<StrategySettings>;
  /**
   * Wall-clock budget for this run, ms. Defaults to LIMITS.timeMs, which is
   * sized for the live alert runner — an interactive chart request can afford
   * more, because a user is waiting on it and nothing else is blocked behind
   * it. Never unbounded: a runaway script must still terminate.
   */
  timeBudgetMs?: number;
  /**
   * Higher-timeframe feeds for `request.security`, keyed exactly as the script
   * spells the timeframe. Load the ones `meta.securityTimeframes` names; a
   * request for a timeframe that is absent still errors, by name.
   */
  htf?: Record<string, Bars>;
  /**
   * PINEXS-01: other symbols' feeds for `request.security`, keyed by
   * `securityFeedKey(symbol as the script spells it, timeframe)`. Load the
   * ones `meta.securitySymbols` names that are not the chart's own instrument.
   * A request for another symbol that is absent errors, by name: the engine
   * never answers another instrument's request with the chart's bars.
   */
  symbolFeeds?: Record<string, SecurityFeed>;
  /**
   * The chart symbol's minimum price increment (exchange PRICE_FILTER tick or
   * the canonical instrument's `precision.priceTick`). `syminfo.mintick` and
   * `str.tostring(x, format.mintick)` use it. A strategy's broker tick, from
   * the same filters, wins when both are given. When neither is known,
   * `syminfo.mintick` is na and `format.mintick` falls back to Pine's default
   * number format (`#.##########`) rather than inventing a precision.
   */
  tickSize?: number;
  /**
   * IANA timezone of the symbol's exchange (`syminfo.timezone`, and the
   * default timezone of `timestamp`, `str.format_time`, `hour`, `dayofweek`…).
   * Crypto venues trade 24x7 on UTC, which is the default.
   */
  timezone?: string;
}

export interface RunOutput {
  meta: PineMeta;
  plots: PinePlot[];
  hlines: PineHline[];
  fills: PineFill[];
  backgrounds: PineBackground[];
  barColors: PineBarColor[];
  ohlcPlots: PineOhlcPlot[];
  shapes: PineShapeMark[];
  /** final state of every surviving line/box/label/table */
  drawings: DrawnOutput;
  /** bar times (seconds) aligned with plot data */
  times: number[];
  /** close-marked equity, only when a broker was supplied */
  equityCurve: EquityPoint[];
  /** Strategy results, only when a broker was supplied. */
  strategy?: {
    settings: StrategySettings;
    closed: PineClosedTrade[];
    commissionPaid: number;
    netProfit: number;
    positionSize: number;
    avgPrice: number;
    /** Buys filled with a stated qty=, not the default size (PINEXS-01 review MED-2). */
    fixedSizedFills: number;
    /** UNITSKIP-01: entries skipped below one whole step, and the first of them. */
    belowOneUnit?: { count: number; time: number; price: number; qty: number; unitCost: number; cashFree: number };
  };
}

/*
 * R25 perf: one run parses its script once per interpreter — the declaration
 * pass, the run, one pass per higher timeframe, and again on each max_bars_back
 * re-execution — and a settings search parses it again for every combination.
 * The parse is a pure function of the text and the interpreter never writes
 * to the tree (call-site identities live in its own maps), so the last few
 * programs are kept by source text. A syntax error is not kept: it throws
 * again, as before.
 */
const PARSED_KEEP = 4;
const parsed = new Map<string, Stmt[]>();
function parseShared(source: string): Stmt[] {
  const hit = parsed.get(source);
  if (hit) {
    parsed.delete(source);
    parsed.set(source, hit);
    return hit;
  }
  const program = parse(source);
  parsed.set(source, program);
  if (parsed.size > PARSED_KEEP) parsed.delete(parsed.keys().next().value!);
  return program;
}

/** The higher-timeframe passes' results, reusable by a re-execution of the same run. */
interface CapturedHtf {
  values: Map<string, PineValue[]>;
  warnings: PineCompatibilityWarning[];
  loopBudget: number;
}

/** A literal: evaluating it reads no state and has no effect. */
function isLiteralExpr(x: Expr | undefined): boolean {
  if (x === undefined) return true;
  switch (x.k) {
    case "num": case "str": case "bool": case "color": case "na": return true;
    case "un": return x.op === "-" && x.arg.k === "num";
    default: return false;
  }
}

/**
 * An `input.*` call whose value is the same on every evaluation: its default
 * and title are literals and nothing makes it a source input (`type=` is v4's
 * way to say so, and `input(close)` names a series, which is not a literal).
 */
function constantInputCall(e: Extract<Expr, { k: "call" }>): boolean {
  const positional = e.args.filter((a) => !a.name);
  let defval = positional[0]?.value, title = positional[1]?.value;
  for (const a of e.args) {
    if (a.name === "type") return false;
    if (a.name === "defval") defval = a.value;
    if (a.name === "title") title = a.value;
  }
  return isLiteralExpr(defval) && isLiteralExpr(title);
}

export class PineInterpreter {
  private program: Stmt[];
  private nodeSeries = new Map<string, Series>();
  /** Series of nodes evaluated outside any user function, by node (see `seriesOf`). */
  private topSeries = new Map<object, Series>();
  private scopes: Map<string, VarSlot>[] = [new Map()];
  private funcs = new Map<string, Extract<Stmt, { k: "func" }>>();
  /** user `type` declarations, by name */
  private types = new Map<string, TypeField[]>();
  /** `method` declarations, by method name */
  private methods = new Map<string, Extract<Stmt, { k: "func" }>[]>();
  private callState = new Map<string, unknown>();
  /** Per-bar committed state of call sites evaluated inside loops (see stateFor). */
  private stateSnaps = new Map<string, { bar: number; state: unknown }>();
  /** >0 while a for / for…in / while body (or header condition) is executing. */
  private loopDepth = 0;
  /** Whole-feed `ta.*` variable series, valid for `taVarBars` only. */
  private taVarCache = new Map<string, number[]>();
  private taVarBars: Bars | null = null;
  private nextNodeId = 0;
  private nodeIds = new WeakMap<object, number>();

  /**
   * Pine gives every *call site* of a user function its own copy of the
   * function's internal series state — `smooth(close, 10)` and
   * `smooth(close, 30)` must not share one `ta.ema` accumulator. These track
   * the active call-site chain so node history, TA state and local variables
   * are all keyed per frame.
   */
  private frameStack: number[] = [];
  private frameScopes = new Map<string, Map<string, VarSlot>>();
  /** index in `scopes` where the innermost function frame begins */
  private frameFloor = 0;

  private bars!: Bars;
  private i = 0;
  /** The source, kept so a higher-timeframe pass can re-instantiate the program. */
  private source: string;
  /** Higher-timeframe feeds supplied by the caller, keyed by timeframe string. */
  private htf: Record<string, Bars> = {};
  /** RunOptions.symbolFeeds: other symbols, keyed by `securityFeedKey`. */
  private symbolFeeds: Record<string, SecurityFeed> = {};
  /**
   * The chart's own symbol. A capture pass over another symbol's bars keeps
   * the chart's here, so "is this request another symbol?" has one answer in
   * every pass.
   */
  private chartSymbol = "";
  /** The chart's own resolution, kept by capture passes too (see `chartSymbol`). */
  private chartInterval = "";
  /**
   * `request.security` results for a higher timeframe, keyed by its stable AST
   * call id, active user-function call chain and resolved timeframe, then
   * indexed by HTF bar. Filled by a capture pass before the main loop; read
   * during it.
   */
  private htfValues = new Map<string, PineValue[]>();
  /**
   * Set while this instance is the capture pass for one timeframe. Security
   * calls for any OTHER timeframe answer NaN rather than erroring, because a
   * script may legitimately ask for two.
   */
  private captureTf: string | null = null;
  private captureInto: Map<string, PineValue[]> | null = null;
  /** Declaration pass: record requested timeframes instead of refusing. */
  private declaring = false;
  /** Timeframes seen during declaration. */
  private needTf = new Set<string>();
  private needSym = new Map<string, SecuritySymbolRequest>();
  private broker: Broker | undefined;
  /** Pine order emulator for a strategy run (see ./strategy.ts). */
  private strat: PineStrategy | undefined;
  private stratOverrides: Partial<StrategySettings> = {};
  private stratDeclared = false;
  /** Orders of a strategy evaluated with no broker land here and are never filled. */
  private inertStrat: PineStrategy | undefined;
  /** Running max drawdown of close-marked equity (strategy.max_drawdown). */
  private maxDrawdown = 0;
  /** Line of the statement being executed, for internal-error diagnostics. */
  private curLine = 1;
  /** strategy.risk.allow_entry_in */
  private allowEntry: "long" | "short" | "all" = "all";
  /** RunOptions.tickSize (NaN when unknown); see `mintick()`. */
  private tickSize = NaN;
  /** RunOptions.timezone: the exchange timezone. */
  private exchangeTz = "Etc/UTC";
  private inRange = false;

  private meta: PineMeta = {
    kind: "indicator", title: "Untitled", shortTitle: "", overlay: false, inputs: [],
    format: "inherit", precision: null, warnings: [], securityTimeframes: [],
  };
  private inputsSeen = new Set<string>();
  /**
   * PINEOPT-02 (review L2): the input() call each key was first declared by. A
   * second call under the same key (two unnamed inputs with one title) is one
   * input whose value reaches both calls, so no single literal is its default.
   */
  private inputCalls = new Map<string, number>();
  private params: Record<string, number | string | boolean> = {};
  private plots = new Map<string, PinePlot>();
  private plotOrder: string[] = [];
  private hlines: PineHline[] = [];
  private fills = new Map<string, PineFill>();
  private fillOrder: string[] = [];
  private backgrounds = new Map<string, PineBackground>();
  private backgroundOrder: string[] = [];
  private barColors = new Map<string, PineBarColor>();
  private barColorOrder: string[] = [];
  private ohlcPlots = new Map<string, PineOhlcPlot>();
  private ohlcPlotOrder: string[] = [];
  private warningsSeen = new Set<string>();
  private drawings = new DrawingRegistry();
  private shapes: PineShapeMark[] = [];
  private times: number[] = [];
  /** name of the variable currently being declared — names anonymous inputs/plots */
  private declName: string | null = null;

  /** resource budgets (see LIMITS) */
  private deadline = Infinity;
  /** the budget actually in force, for the timeout message */
  private budgetMs = LIMITS.timeMs;
  private loopBudget = LIMITS.loopIterations;

  /** Abort the run if it has outstayed its wall-clock budget. */
  private checkDeadline(line: number): void {
    if (Date.now() > this.deadline) {
      throw new PineRuntimeError(
        `script exceeded its ${(this.budgetMs / 1000).toFixed(0)}s execution budget — ` +
        "check for an unbounded loop or a very large length", line
      );
    }
  }

  private spendLoop(n: number, line: number): void {
    this.loopBudget -= n;
    if (this.loopBudget < 0) {
      throw new PineRuntimeError(
        `script exceeded ${LIMITS.loopIterations.toLocaleString()} total loop iterations`, line
      );
    }
  }

  private compatibilityWarning(line: number, message: string): void {
    const key = `${line}:${message}`;
    if (this.warningsSeen.has(key)) return;
    this.warningsSeen.add(key);
    this.meta.warnings.push({ line, message });
  }

  private readonly pineV6: boolean;

  constructor(source: string) {
    this.source = source;
    // `//@version=N`; Pine v6 semantics (negative array indices) only apply from 6.
    this.pineV6 = Number(/^\s*\/\/\s*@version\s*=\s*(\d+)/m.exec(source)?.[1] ?? 0) >= 6;
    this.program = parseShared(source);
    for (const st of this.program) {
      if (st.k === "func") {
        if (st.isMethod) this.methods.set(st.name, [...(this.methods.get(st.name) ?? []), st]);
        else this.funcs.set(st.name, st);
      }
      if (st.k === "typedef") this.types.set(st.name, st.fields);
    }
  }

  /** Parse-and-declare only: metadata + input list, without touching data. */
  static compile(
    source: string,
    params?: Record<string, number | string | boolean>
  ): { meta: PineMeta; errors: PineError[] } {
    try {
      const interp = new PineInterpreter(source);
      // The user's input overrides matter here, not just at run time: a script
      // that picks its `request.security` timeframe from an input reports a
      // different feed once that input is changed, and the caller loads feeds
      // from this result.
      interp.params = params ?? {};
      let meta: PineMeta;
      try {
        meta = interp.collectMeta();
      } catch (first) {
        /*
         * The declaration pass runs on a bar whose prices are all na. A script
         * whose arithmetic is only invalid on na data (an empty array indexed
         * because every value was skipped as na, a history offset computed
         * from na) would be refused before it ever saw a real bar, although
         * it runs on real ones. Retry once on a bar of plain finite prices:
         * if that passes, the failure was an artifact of the synthetic bar
         * and any genuine error will be reported by the run, at its line.
         */
        if (!(first instanceof PineRuntimeError)) throw first;
        const retry = new PineInterpreter(source);
        retry.params = params ?? {};
        try {
          meta = retry.collectMeta(1);
        } catch {
          throw first;
        }
      }
      return { meta, errors: [] };
    } catch (err) {
      if (err instanceof PineSyntaxError) {
        return {
          meta: {
            kind: "indicator", title: "", shortTitle: "", overlay: false,
            format: "inherit", precision: null, inputs: [], warnings: [], securityTimeframes: [],
          },
          errors: [{ line: err.line, col: err.col, message: err.message }],
        };
      }
      if (err instanceof PineRuntimeError) {
        return {
          meta: {
            kind: "indicator", title: "", shortTitle: "", overlay: false,
            format: "inherit", precision: null, inputs: [], warnings: [], securityTimeframes: [],
          },
          errors: [{ line: err.line, col: 1, message: err.message }],
        };
      }
      // Stack exhaustion from a pathological script is a script error, not a
      // server fault — every caller of compile() is an HTTP handler.
      if (err instanceof RangeError) {
        return {
          meta: {
            kind: "indicator", title: "", shortTitle: "", overlay: false,
            format: "inherit", precision: null, inputs: [], warnings: [], securityTimeframes: [],
          },
          errors: [{ line: 1, col: 1, message: "script is too complex to compile (call stack exhausted)" }],
        };
      }
      throw err;
    }
  }

  /**
   * Metadata pass: runs the script over a single synthetic bar so that
   * `indicator()`/`strategy()` and every `input.*` call is observed. Data
   * builtins read as na, which never affects a declaration.
   */
  private collectMeta(price = NaN): PineMeta {
    this.bars = {
      symbol: "", interval: "1m", time: [0], open: [price], high: [price],
      low: [price], close: [price], volume: [price], closeTime: [0], length: 1,
    };
    this.i = 0;
    this.inRange = false;
    this.declaring = true;
    // The editor compiles on every keystroke, so the declaration pass gets a
    // much tighter budget than a full run.
    this.deadline = Date.now() + Math.min(2_000, LIMITS.timeMs);
    this.loopBudget = 1_000_000;
    this.execBar();
    this.declaring = false;
    this.meta.securityTimeframes = [...this.needTf];
    this.meta.securitySymbols = [...this.needSym.values()];
    return this.meta;
  }

  run(opts: RunOptions): RunOutput {
    /*
     * TradingView's max_bars_back: when a history read reaches a bar whose
     * value the buffer already dropped, size that buffer and execute the
     * script again from the first bar, within the same time budget. Buffers
     * grow geometrically, so a reference that deepens every bar costs a
     * handful of re-executions, not one per bar.
     */
    const hints = new Map<string, Map<number, number>>();
    let deadline: number | undefined;
    let capture: CapturedHtf | undefined;
    for (let attempt = 0; ; attempt++) {
      const interp = attempt === 0 ? this : new PineInterpreter(this.source);
      interp.historyHints = hints;
      interp.reuseCapture = capture;
      try {
        return interp.runOnce(opts, deadline);
      } catch (err) {
        if (!(err instanceof HistoryLost)) throw err;
        deadline ??= interp.deadline;
        /*
         * R25 perf: a buffer that ran short on the CHART pass changes nothing
         * the higher-timeframe passes compute (their buffers are sized by their
         * own scopes' hints), so the next execution takes their captured values,
         * warnings and loop-budget use as they were instead of running them again.
         */
        capture = err.scope === "main" ? interp.lastCapture : undefined;
        const scope = hints.get(err.scope) ?? new Map<number, number>();
        hints.set(err.scope, scope);
        const prev = scope.get(err.ordinal) ?? 2;
        const next = Math.min(LIMITS.historyOffset + 1, Math.max(err.need, prev * 4, 64));
        if (attempt >= 12 || next <= prev) {
          throw new PineRuntimeError(
            `a history reference needed ${err.need.toLocaleString()} bars of a series after they were discarded; ` +
            "reference that depth from the first bars (e.g. read x[n] with its largest n early) or use max_bars_back", interp.curLine);
        }
        scope.set(err.ordinal, next);
      }
    }
  }

  private runOnce(opts: RunOptions, sharedDeadline?: number): RunOutput {
    this.bars = opts.bars;
    this.broker = opts.broker;
    this.stratOverrides = opts.strategyOverrides ?? {};
    // The market's spread and whole-unit sizing are platform rules: passed apart
    // from the settings, so neither strategy() nor an override can change them.
    this.strat = opts.broker
      ? new PineStrategy({ ...settingsFromBroker(opts.broker.opts), ...this.stratOverrides }, marketFromBroker(opts.broker.opts))
      : undefined;
    this.tickSize = opts.tickSize !== undefined && opts.tickSize > 0 && Number.isFinite(opts.tickSize)
      ? opts.tickSize : NaN;
    if (opts.timezone) this.exchangeTz = opts.timezone;
    this.params = opts.params ?? {};
    this.htf = opts.htf ?? {};
    this.symbolFeeds = opts.symbolFeeds ?? {};
    this.chartSymbol = this.bars.symbol;
    this.chartInterval = this.bars.interval;
    const { startIdx, endIdx } = opts;

    const equityCurve: EquityPoint[] = [];
    let peak = NaN;
    const budget = Math.min(
      Math.max(opts.timeBudgetMs ?? LIMITS.timeMs, 1_000),
      LIMITS.maxTimeMs
    );
    this.deadline = sharedDeadline ?? Date.now() + budget;
    this.budgetMs = budget;
    this.loopBudget = LIMITS.loopIterations;

    // Higher-timeframe values must exist before the first chart bar reads one.
    if (Object.keys(this.htf).length > 0 || Object.keys(this.symbolFeeds).length > 0) this.captureHtf();

    for (let i = 0; i <= endIdx && i < this.bars.length; i++) {
      // Cheap enough to check every bar; loops check it internally too.
      this.checkDeadline(0);
      this.i = i;
      this.inRange = i >= startIdx;
      if (this.inRange) {
        this.times.push(this.bars.time[i]! / 1000);
        this.strat?.onBarOpen(this.bars, i);
      }
      this.strat?.beginBar(this.bars, i);
      this.execBar();
      if (this.inRange && this.strat) {
        this.strat.onBarClose(this.bars, i);
        // Same convention as the built-in strategies: close-marked equity,
        // drawdown measured against the running peak using the bar's low.
        const equity = this.strat.equityAt(this.bars.close[i]!);
        const lowEquity = this.strat.equityAt(this.bars.low[i]!);
        if (Number.isNaN(peak)) peak = this.strat.settings.initialCapital;
        if (equity > peak) peak = equity;
        this.maxDrawdown = Math.max(this.maxDrawdown, peak - equity);
        equityCurve.push({
          t: this.bars.time[i]!,
          equity,
          drawdownPct: peak > 0 ? ((peak - Math.min(equity, lowEquity)) / peak) * 100 : 0,
          // Window drawdowns (in-sample / out-of-sample / holdout) mark the low too, as
          // native points do; without it they fell back to closes (REVIEW-PINEOPT-01 M1).
          // Long-only (strategy.ts), so the bar's low is the intrabar worst case.
          low: lowEquity,
        });
      }
    }

    let strategy: RunOutput["strategy"];
    if (this.strat && this.broker) {
      const st = this.strat;
      // Cumulative profit per closed leg (the trade-list column).
      let cum = 0;
      for (const trade of st.closed) {
        cum += trade.pnl ?? 0;
        trade.cumProfit = cum;
      }
      if (st.reducedEntries > 0) {
        this.compatibilityWarning(0, `${st.reducedEntries} entr${st.reducedEntries === 1 ? "y was" : "ies were"} reduced to the cash available (spot account, no margin)`);
      }
      if (st.skippedEntries > 0) {
        this.compatibilityWarning(0, `${st.skippedEntries} entr${st.skippedEntries === 1 ? "y was" : "ies were"} skipped: the order cost more than the cash available (spot account, no margin)`);
      }
      if (st.stepSkippedEntries > 0 && st.firstStepSkip) {
        // UNITSKIP-01: the order size, not the account, was short — say what
        // the first one asked for and the order size that buys one step.
        const f = st.firstStepSkip;
        const unit = this.broker.opts.entryUnit ?? "unit";
        const n = (v: number, digits: number) => v.toLocaleString("en-US", { maximumSignificantDigits: digits });
        this.compatibilityWarning(0, `${st.stepSkippedEntries} entr${st.stepSkippedEntries === 1 ? "y was" : "ies were"} skipped: `
          + `the order was for less than one whole ${unit} (${n(f.qty, 3)} ${unit} at ${n(f.price, 6)}; this market trades in whole ${unit}s). `
          + oneUnitAdvice(unit, f.unitCost, f.cashFree));
      }
      // Callers that hold the broker read results from it.
      this.broker.closed.splice(0, this.broker.closed.length, ...st.closed);
      this.broker.commissionPaid = st.commissionPaid;
      this.broker.spreadPaid = st.spreadPaid;
      this.broker.realizedNet = st.netProfit;
      this.broker.positionQty = st.positionSize;
      this.broker.avgPrice = st.avgPrice;
      strategy = {
        settings: st.settings, closed: st.closed, commissionPaid: st.commissionPaid,
        netProfit: st.netProfit, positionSize: st.positionSize, avgPrice: st.avgPrice,
        fixedSizedFills: st.fixedSizedFills,
        ...(st.firstStepSkip ? { belowOneUnit: { count: st.stepSkippedEntries, ...st.firstStepSkip } } : {}),
      };
    }

    return {
      meta: this.meta,
      plots: this.plotOrder.map((id) => this.plots.get(id)!),
      hlines: this.hlines,
      fills: this.fillOrder.map((id) => this.fills.get(id)!),
      backgrounds: this.backgroundOrder.map((id) => this.backgrounds.get(id)!),
      barColors: this.barColorOrder.map((id) => this.barColors.get(id)!),
      ohlcPlots: this.ohlcPlotOrder.map((id) => this.ohlcPlots.get(id)!),
      shapes: this.shapes,
      drawings: this.drawings.emit({
        timeAt: (b) => this.timeAtBar(b),
        barAt: (x, byTime) => {
          // The bar a label sits on, for `yloc.abovebar` / `belowbar`.
          let i = Math.round(x);
          if (byTime) {
            const t = this.bars.time;
            let lo = 0, hi = t.length - 1;
            if (hi < 0 || x < t[0]! || x > t[hi]!) return null;
            while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (t[mid]! <= x) lo = mid; else hi = mid - 1; }
            i = lo;
          }
          if (i < 0 || i >= this.bars.length) return null;
          return { high: this.bars.high[i]!, low: this.bars.low[i]! };
        },
      }),
      times: this.times,
      equityCurve,
      ...(strategy ? { strategy } : {}),
    };
  }

  /**
   * Bar open time in ms for a bar index. Scripts routinely project drawings
   * into the future (`bar_index + 20`), so indices past the last bar are
   * extrapolated at the feed's own spacing rather than clamped — clamping
   * would pile every projection onto the final candle.
   */
  private timeAtBar(barIndex: number): number {
    const b = this.bars;
    const i = Math.round(barIndex);
    if (!Number.isFinite(i) || b.length === 0) return NaN;
    if (i >= 0 && i < b.length) return b.time[i]!;
    const step = b.length > 1 ? b.time[1]! - b.time[0]! : 60_000;
    return i < 0 ? b.time[0]! + i * step : b.time[b.length - 1]! + (i - (b.length - 1)) * step;
  }

  // ── execution ────────────────────────────────────────────────────────────
  private execBar(): void {
    this.scopes = [this.scopes[0] ?? new Map()];
    this.frameStack = [];
    this.frameKeyCache = null;
    this.frameFloor = 0;
    try {
      for (const st of this.program) this.execStmt(st);
    } catch (err) {
      throw this.asScriptError(err);
    }
  }

  /**
   * Every failure leaves the interpreter as a line-numbered PineRuntimeError
   * in plain English. A JavaScript fault inside the engine (a TypeError from a
   * construct nobody anticipated) must never reach the editor as
   * "undefined is not a function" or a stack trace.
   */
  private asScriptError(err: unknown): unknown {
    if (err instanceof PineRuntimeError || err instanceof PineSyntaxError || err instanceof HistoryLost) return err;
    if (err instanceof RangeError && /call stack/i.test(err.message)) return err;
    const line = this.curLine;
    if (err instanceof BreakSignal || err instanceof ContinueSignal) {
      return new PineRuntimeError(
        `'${err instanceof BreakSignal ? "break" : "continue"}' can only be used inside a for or while loop`, line);
    }
    return new PineRuntimeError(
      "this engine could not evaluate this line — something on it is not supported yet", line);
  }

  private execStmt(st: Stmt): PineValue {
    this.curLine = st.line;
    switch (st.k) {
      case "func": case "typedef":
        return NaN; // hoisted in the constructor
      case "massign": {
        const target = st.target as Extract<Expr, { k: "member" }>;
        const owner = this.evalExpr(target.obj);
        if (!(owner instanceof PineObject)) {
          throw new PineRuntimeError(
            owner === null
              ? `cannot set '${target.name}' on an na object`
              : `'${target.name}' is not a field of a user-defined type`,
            st.line
          );
        }
        if (!owner.fields.has(target.name)) {
          throw new PineRuntimeError(
            `type '${owner.type}' has no field '${target.name}'`, st.line
          );
        }
        const rhs = this.evalExpr(st.value);
        let next = rhs;
        if (st.op !== ":=") {
          const cur = this.num(owner.fields.get(target.name)!, st.line);
          const r = this.num(rhs, st.line);
          next = st.op === "+=" ? cur + r : st.op === "-=" ? cur - r
            : st.op === "*=" ? cur * r : st.op === "/=" ? cur / r : cur % r;
        }
        owner.fields.set(target.name, next);
        return next;
      }
      case "decl": {
        // `var` / `varip` initialise exactly once. The initialiser must not be
        // re-evaluated on later bars: for a pure expression that would only
        // waste work, but for one with an effect — `var t = table.new(…)` —
        // re-running it creates a fresh object every bar and the variable ends
        // up pointing at an orphan.
        if (st.mode !== "none" && st.names.every((n) => this.lookupForDeclare(n))) {
          for (const n of st.names) this.declare(n, NaN, st.mode, st.line);
          const first = this.lookupForDeclare(st.names[0]!);
          return first ? first.series.get(0) : NaN;
        }
        const prev = this.declName;
        this.declName = st.names[0] ?? null;
        let value: PineValue;
        try {
          value = this.evalExpr(st.value);
        } finally {
          this.declName = prev;
        }
        if (st.names.length > 1) {
          const items = Array.isArray(value) ? value : [value];
          st.names.forEach((n, k) => this.declare(n, items[k] ?? NaN, st.mode, st.line));
        } else {
          this.declare(st.names[0]!, value, st.mode, st.line);
        }
        return value;
      }
      case "assign": {
        const slot = this.lookup(st.name);
        if (!slot) throw new PineRuntimeError(`undeclared variable '${st.name}'`, st.line);
        const rhs = this.evalExpr(st.value);
        let next = rhs;
        if (st.op !== ":=") {
          const cur = this.num(slot.series.get(0), st.line);
          const r = this.num(rhs, st.line);
          next = st.op === "+=" ? cur + r : st.op === "-=" ? cur - r
            : st.op === "*=" ? cur * r : st.op === "/=" ? cur / r : cur % r;
        }
        slot.series.set(next);
        return next;
      }
      case "if": {
        const cond = this.truthy(this.evalExpr(st.cond));
        const block = cond ? st.then : st.else;
        if (!block) return NaN;
        return this.execBlock(block);
      }
      case "for": {
        const from = this.num(this.evalExpr(st.from), st.line);
        const to = this.num(this.evalExpr(st.to), st.line);
        const step = st.step ? this.num(this.evalExpr(st.step), st.line) : (from <= to ? 1 : -1);
        if (step === 0) throw new PineRuntimeError("for-loop step cannot be 0", st.line);
        let guard = 0;
        this.loopDepth++;
        try {
          for (let v = from; step > 0 ? v <= to : v >= to; v += step) {
            if (++guard > 100_000) throw new PineRuntimeError("for-loop exceeded 100000 iterations", st.line);
            this.spendLoop(1, st.line);
            if ((guard & 1023) === 0) this.checkDeadline(st.line);
            this.declare(st.name, v, "none", st.line);
            try {
              this.execBlock(st.body);
            } catch (e) {
              if (e instanceof BreakSignal) break;
              if (!(e instanceof ContinueSignal)) throw e;
            }
          }
        } finally {
          this.loopDepth--;
        }
        return NaN;
      }
      case "forin": {
        const coll = this.evalExpr(st.iter);
        // Iterating na is a no-op, matching Pine, rather than an error.
        if (coll === null) return NaN;
        const isMap = coll instanceof PineMap;
        const items = coll instanceof PineArray ? coll.items
          : coll instanceof PineMatrix ? coll.rows.map((r) => new PineArray(coll.type, r))
            : coll instanceof PineMap ? [...coll.entries.values()]
              : null;
        if (items === null) {
          throw new PineRuntimeError("for-in expects an array, matrix or map", st.line);
        }
        // `for [key, value] in myMap` binds the key where an array binds its index.
        const keys = isMap ? [...(coll as PineMap).entries.keys()] : null;
        // Pine iterates a snapshot, so mutating the array inside the body
        // cannot make the loop run forever.
        const snapshot = items.slice();
        this.spendLoop(snapshot.length, st.line);
        this.loopDepth++;
        try {
          for (let k = 0; k < snapshot.length; k++) {
            if ((k & 1023) === 0) this.checkDeadline(st.line);
            if (st.names.length > 1) {
              this.declare(st.names[0]!, keys ? keys[k]! : k, "none", st.line);
              this.declare(st.names[1]!, snapshot[k]!, "none", st.line);
            } else {
              this.declare(st.names[0]!, snapshot[k]!, "none", st.line);
            }
            try {
              this.execBlock(st.body);
            } catch (err) {
              if (err instanceof BreakSignal) break;
              if (!(err instanceof ContinueSignal)) throw err;
            }
          }
        } finally {
          this.loopDepth--;
        }
        return NaN;
      }
      case "while": {
        let guard = 0;
        this.loopDepth++;
        try {
          while (this.truthy(this.evalExpr(st.cond))) {
            if (++guard > 100_000) throw new PineRuntimeError("while-loop exceeded 100000 iterations", st.line);
            this.spendLoop(1, st.line);
            if ((guard & 1023) === 0) this.checkDeadline(st.line);
            try {
              this.execBlock(st.body);
            } catch (e) {
              if (e instanceof BreakSignal) break;
              if (!(e instanceof ContinueSignal)) throw e;
            }
          }
        } finally {
          this.loopDepth--;
        }
        return NaN;
      }
      case "break": throw BREAK;
      case "continue": throw CONTINUE;
      case "expr": return this.evalExpr(st.value);
    }
  }

  /**
   * A block's value is its last statement's value (Pine's block-expression
   * rule). Blocks deliberately share the enclosing scope rather than getting a
   * throwaway one: a variable declared inside an `if` must keep its series
   * across bars, or `var` and `x[1]` would reset every bar.
   */
  private execBlock(block: Stmt[]): PineValue {
    let last: PineValue = NaN;
    for (const st of block) last = this.execStmt(st);
    return last;
  }

  // ── variables ────────────────────────────────────────────────────────────
  private lookup(name: string): VarSlot | undefined {
    for (let k = this.scopes.length - 1; k >= 0; k--) {
      const slot = this.scopes[k]!.get(name);
      if (slot) return slot;
    }
    return undefined;
  }

  /**
   * Declaration lookup stops at the innermost function frame: a local may
   * shadow a global of the same name, but reads (via `lookup`) still see the
   * whole chain, matching Pine's scoping.
   */
  private lookupForDeclare(name: string): VarSlot | undefined {
    for (let k = this.scopes.length - 1; k >= this.frameFloor; k--) {
      const slot = this.scopes[k]!.get(name);
      if (slot) return slot;
    }
    return undefined;
  }

  private declare(name: string, value: PineValue, mode: "var" | "varip" | "none", line: number): void {
    void line;
    const scope = this.scopes[this.scopes.length - 1]!;
    // `var` initialises once and then persists; plain declarations re-evaluate
    // every bar but still keep history for `x[1]`.
    const existing = this.lookupForDeclare(name);
    if (existing) {
      if (mode === "var" || mode === "varip") {
        // Value carries over: push the previous bar's value forward.
        if (existing.declaredBar !== this.i) {
          existing.series.push(existing.series.get(0));
          existing.declaredBar = this.i;
        }
        return;
      }
      if (existing.declaredBar !== this.i) {
        existing.series.push(value);
        existing.declaredBar = this.i;
      } else {
        existing.series.set(value);
      }
      return;
    }
    const slot: VarSlot = { series: this.newSeries(), declaredBar: this.i };
    slot.series.push(value);
    scope.set(name, slot);
  }

  // ── higher-timeframe feeds ───────────────────────────────────────────────

  /**
   * Identity of a `request.security` series, shared between the capture pass
   * and the main run.
   *
   * Both passes parse the exact same source, so the parser's monotonically
   * assigned call id is deterministic across them. The function call chain is
   * deterministic for the same reason and separates one wrapper invocation
   * from another. Including the resolved timeframe also handles a wrapper
   * whose single security node is invoked with different timeframe values.
   */
  private securityKey(e: Extract<Expr, { k: "call" }>, timeframe: string): string {
    return `sec@${this.frameKey()}${e.id}@${timeframe}`;
  }

  /**
   * The HTF value in force at the current chart bar.
   *
   * On historical bars, TradingView's `barmerge.lookahead_off` publishes a new
   * HTF value at the END of each HTF period. The value is therefore visible on
   * the final constituent chart bar, where their close times coincide. A feed
   * bar that closes after the chart bar remains unavailable.
   *
   * Realtime developing HTF values are a separate TradingView behavior and are
   * not synthesized here. This alignment is the historical, confirmed-bar
   * contract supported by this interpreter.
   */
  private alignHtf(series: PineValue[], bars: Bars): PineValue {
    const now = this.bars.closeTime[this.i];
    if (now === undefined) return NaN;
    let lo = 0, hi = bars.length - 1, found = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      // Inclusive close times make simultaneous HTF/chart closes line up.
      if (bars.closeTime[mid]! <= now) { found = mid; lo = mid + 1; }
      else hi = mid - 1;
    }
    if (found < 0) return NaN;
    const v = series[found];
    return v === undefined ? NaN : v;
  }

  /**
   * Run the program once per requested timeframe over that timeframe's bars,
   * recording what each `request.security` expression evaluated to on each of
   * its bars.
   *
   * A fresh interpreter is used rather than re-entering this one: every `ta.*`
   * accumulator and node history in this instance belongs to the chart series,
   * and stepping them through a second, coarser series would corrupt the run
   * the user actually asked for.
   */
  /** What the higher-timeframe passes produced, for a re-execution to reuse (see `run`). */
  private lastCapture: CapturedHtf | undefined;
  private reuseCapture: CapturedHtf | undefined;

  private captureHtf(): void {
    const reuse = this.reuseCapture;
    if (reuse) {
      for (const [key, values] of reuse.values) this.htfValues.set(key, values);
      this.meta.warnings.push(...reuse.warnings);
      this.loopBudget = reuse.loopBudget;
      this.lastCapture = reuse;
      return;
    }
    const warningsBefore = this.meta.warnings.length;
    this.captureHtfPasses();
    // Only plain values can be handed to another execution: an object (a Pine
    // array, map, UDT) could be changed by the chart pass that read it.
    const plain = (v: unknown): boolean => v === null || typeof v !== "object"
      || (Array.isArray(v) && !(v instanceof PineArray) && v.every((x) => x === null || typeof x !== "object"));
    for (const values of this.htfValues.values()) {
      for (const v of values) if (!plain(v)) return;
    }
    this.lastCapture = {
      values: new Map(this.htfValues),
      warnings: this.meta.warnings.slice(warningsBefore),
      loopBudget: this.loopBudget,
    };
  }

  private captureHtfPasses(): void {
    /*
     * PINEXS-01: another symbol's feed is captured the same way, over ITS
     * bars, under its feed key (which holds a "|" and so never equals a
     * timeframe). The expression is evaluated in that symbol's context —
     * `close` is its close, `syminfo.mintick` its tick — as TradingView does.
     */
    const passes: [string, SecurityFeed][] = [
      ...Object.entries(this.htf),
      ...Object.entries(this.symbolFeeds),
    ];
    for (const [tf, bars] of passes) {
      if (!bars || bars.length === 0) continue;
      const other = tf.includes("|");
      const sub = new PineInterpreter(this.source);
      sub.bars = bars;
      sub.params = this.params;
      sub.tickSize = other ? (bars.tickSize !== undefined && bars.tickSize > 0 ? bars.tickSize : NaN) : this.tickSize;
      sub.exchangeTz = other ? bars.timezone ?? this.exchangeTz : this.exchangeTz;
      sub.chartSymbol = this.chartSymbol;
      sub.chartInterval = this.chartInterval;
      sub.captureTf = tf;
      sub.captureInto = new Map();
      sub.historyHints = this.historyHints;
      // The capture pass shares this run's budget: it is part of the same
      // request, and must not be able to double the time it takes.
      sub.deadline = this.deadline;
      sub.budgetMs = this.budgetMs;
      sub.loopBudget = this.loopBudget;
      sub.meta = { ...this.meta, inputs: [] };
      // A strategy's order calls run on the higher timeframe too; they must
      // not fail there (and place nothing: the pass is never in range). The
      // pass sees a flat position.
      if (this.strat) {
        sub.strat = new PineStrategy({ ...this.strat.settings });
        sub.stratDeclared = true;
      }
      for (let j = 0; j < bars.length; j++) {
        sub.checkDeadline(0);
        sub.i = j;
        sub.inRange = false;   // no plots, shapes or equity from this pass
        sub.execBar();
      }
      for (const [key, values] of sub.captureInto) this.htfValues.set(key, values);
      // Loop budget is a shared pool, so hand back what the pass did not use.
      this.loopBudget = sub.loopBudget;
    }
  }

  // ── node history ─────────────────────────────────────────────────────────
  private idOf(node: object): number {
    let id = this.nodeIds.get(node);
    if (id === undefined) {
      id = this.nextNodeId++;
      this.nodeIds.set(node, id);
    }
    return id;
  }

  /** Identity of the current user-function call-site chain (empty at top level). */
  private frameKey(): string {
    if (this.frameStack.length === 0) return "";
    // R25 perf: every series/state lookup inside a user function asks for this;
    // it is rebuilt only when the chain changes (callUser push/pop, execBar).
    if (this.frameKeyCache === null) this.frameKeyCache = `${this.frameStack.join(">")}>`;
    return this.frameKeyCache;
  }
  private frameKeyCache: string | null = null;

  /** History-buffer sizes learned by earlier executions, by pass scope then series ordinal. */
  private historyHints = new Map<string, Map<number, number>>();
  private seriesCount = 0;

  private hintScope(): string {
    return this.captureTf === null ? "main" : `htf:${this.captureTf}`;
  }

  private newSeries(): Series {
    const scope = this.hintScope();
    const ordinal = this.seriesCount++;
    return new Series(this.historyHints.get(scope)?.get(ordinal) ?? 2, scope, ordinal);
  }

  private seriesOf(node: object): Series {
    // R25 perf: outside a user function (most evaluations) the node itself is
    // the key; inside one, its call-site chain is part of the identity.
    if (this.frameStack.length === 0) {
      let top = this.topSeries.get(node);
      if (!top) {
        top = this.newSeries();
        this.topSeries.set(node, top);
      }
      return top;
    }
    const key = `${this.frameKey()}${this.idOf(node)}`;
    let s = this.nodeSeries.get(key);
    if (!s) {
      s = this.newSeries();
      this.nodeSeries.set(key, s);
    }
    return s;
  }

  // ── expressions ──────────────────────────────────────────────────────────
  private evalExpr(e: Expr): PineValue {
    switch (e.k) {
      case "num": return e.v;
      case "str": return e.v;
      case "color": return e.v;
      case "bool": return e.v;
      case "na": return NaN;
      case "tuple": return e.items.map((x) => this.evalExpr(x));
      case "ident": return this.evalIdent(e.name, e.line);
      case "member": return this.evalMember(e);
      case "un": {
        const v = this.evalExpr(e.arg);
        if (e.op === "not") return !this.truthy(v);
        const n = this.num(v, e.line);
        return e.op === "-" ? -n : n;
      }
      case "bin": return this.evalBinary(e);
      case "cond":
        return this.truthy(this.evalExpr(e.c)) ? this.evalExpr(e.t) : this.evalExpr(e.f);
      case "ifexpr": {
        const cond = this.truthy(this.evalExpr(e.cond));
        const block = cond ? e.then : e.else;
        return block ? this.execBlock(block) : NaN;
      }
      case "hist": {
        const offset = Math.trunc(this.num(this.evalExpr(e.offset), e.line));
        // A call owns its history buffer, but reading `call(...)[n]` used to
        // consult that buffer without ever evaluating the call on this bar.
        // It therefore stayed empty forever and the expression was always na.
        // Evaluate exactly once before looking back; evalCall records it.
        if (e.base.k === "call") this.evalExpr(e.base);
        return this.historyOf(e.base, offset, e.line);
      }
      case "switch": {
        // With a subject, arms match it by equality; without one, each arm is
        // a condition. A `match: null` arm is the default and always fires.
        const subject = e.subject ? this.evalExpr(e.subject) : null;
        for (const arm of e.cases) {
          if (arm.match === null) return this.execBlock(arm.body);
          const m = this.evalExpr(arm.match);
          const hit = e.subject ? looseEq(subject, m) : this.truthy(m);
          if (hit) return this.execBlock(arm.body);
        }
        return NaN;
      }
      case "call": return this.evalCall(e);
    }
  }

  /**
   * `expr[n]` — variables read straight from their own series; any other
   * expression reads from the per-node ring buffer recorded on past bars.
   */
  private historyOf(base: Expr, offset: number, line: number): PineValue {
    if (Number.isNaN(offset)) {
      throw new PineRuntimeError("history offset is na — the number of bars back must be a number", line);
    }
    if (offset < 0) throw new PineRuntimeError("history offset cannot be negative", line);
    if (!(offset <= LIMITS.historyOffset)) {
      throw new PineRuntimeError(
        `history offset must be at most ${LIMITS.historyOffset.toLocaleString()}`, line
      );
    }
    if (base.k === "ident") {
      const slot = this.lookup(base.name);
      if (slot) {
        slot.series.ensure(offset + 1);
        return slot.series.get(offset);
      }
      // built-in series: read the bar directly
      return this.builtinSeries(base.name, this.i - offset, line);
    }
    if (base.k === "member") {
      // ta.* variables are whole-feed series: `ta.obv[3]` is a plain lookup.
      const path = memberPath(base);
      if (path && isTaVariable(path)) return this.taVariable(path, this.i - offset);
    }
    const s = this.seriesOf(base);
    s.ensure(offset + 1);
    return s.get(offset);
  }

  /** Record a node's value for later `[n]` access, and return it. */
  private record(node: object, v: PineValue): PineValue {
    this.seriesOf(node).commit(v, this.i);
    return v;
  }

  private evalIdent(name: string, line: number): PineValue {
    const slot = this.lookup(name);
    if (slot) return slot.series.get(0);
    const b = this.builtinSeries(name, this.i, line);
    if (b !== undefined) return b;
    throw new PineRuntimeError(`unknown identifier '${name}'`, line);
  }

  private builtinSeries(name: string, idx: number, line: number): PineValue {
    void line;
    const b = this.bars;
    const at = (arr: number[]): number => (idx >= 0 && idx < b.length ? arr[idx]! : NaN);
    switch (name) {
      case "open": return at(b.open);
      case "high": return at(b.high);
      case "low": return at(b.low);
      case "close": return at(b.close);
      case "volume": return at(b.volume);
      case "hl2": return (at(b.high) + at(b.low)) / 2;
      case "hlc3": return (at(b.high) + at(b.low) + at(b.close)) / 3;
      case "ohlc4": return (at(b.open) + at(b.high) + at(b.low) + at(b.close)) / 4;
      case "hlcc4": return (at(b.high) + at(b.low) + at(b.close) * 2) / 4;
      case "time": return idx >= 0 && idx < b.length ? b.time[idx]! : NaN;
      case "time_close": return idx >= 0 && idx < b.length ? b.closeTime[idx]! : NaN;
      case "bar_index": return idx;
      // Bar-time components in the exchange timezone (Pine: "in exchange timezone").
      case "year": case "month": case "dayofmonth": case "dayofweek":
      case "hour": case "minute": case "second": {
        const t = idx >= 0 && idx < b.length ? b.time[idx]! : NaN;
        return Number.isFinite(t) ? this.timePart(name, t, this.exchangeTz) : NaN;
      }
      case "last_bar_index": return b.length - 1;
      case "barstate": return NaN;
      default: return undefined as unknown as PineValue;
    }
  }

  private evalMember(e: Extract<Expr, { k: "member" }>): PineValue {
    // A field read on a user-defined type instance wins over any namespace of
    // the same shape — `zz.d` is a field, not a builtin path.
    const owner = this.tryEvalObject(e.obj);
    if (owner instanceof PineObject) {
      if (!owner.fields.has(e.name)) {
        throw new PineRuntimeError(`type '${owner.type}' has no field '${e.name}'`, e.line);
      }
      return owner.fields.get(e.name)!;
    }
    // Reading a field off an na object is na in Pine, not an error. A bound
    // variable shadows any same-named namespace, so once we know the base is
    // a variable we must not fall through to the builtin path lookup — that
    // would report `d.sup_area` as an unsupported namespace.
    if (e.obj.k === "ident" && this.lookup(e.obj.name) !== undefined) {
      if (owner === null) return NaN;
      if (typeof owner === "number" && Number.isNaN(owner)) return NaN;
    }

    const path = memberPath(e);
    if (path === null) {
      // The base is an expression — `(d[1]).sup` — so this can only be a field
      // read. On a bar where the base has no history yet it is na, and a field
      // of na is na rather than an error.
      const base = this.evalExpr(e.obj);
      if (base instanceof PineObject) {
        if (!base.fields.has(e.name)) {
          throw new PineRuntimeError(`type '${base.type}' has no field '${e.name}'`, e.line);
        }
        return base.fields.get(e.name)!;
      }
      if (base === null || (typeof base === "number" && Number.isNaN(base))) return NaN;
      throw new PineRuntimeError(`'${e.name}' is not a field of this value`, e.line);
    }

    if (path) {
      const v = this.namespaceConstant(path, e.line);
      if (v !== undefined) return v;
      throw new PineRuntimeError(`'${path}' is not supported by this engine`, e.line);
    }
    throw new PineRuntimeError("unsupported member access", e.line);
  }

  /**
   * Value of a member-access base, when it is something that could hold an
   * object. Deliberately limited to pure reads: evaluating a call here to find
   * out would run its side effects a second time.
   */
  private tryEvalObject(obj: Expr): PineValue | undefined {
    if (obj.k === "ident") {
      const slot = this.lookup(obj.name);
      return slot ? slot.series.get(0) : undefined;
    }
    if (obj.k === "member" || obj.k === "hist" || obj.k === "call") {
      try {
        // Returned as-is, na included: a field holding `na` still identifies
        // the base as a value rather than a namespace, and callers rely on
        // that to no-op setters instead of reporting an unknown function.
        return this.evalExpr(obj);
      } catch (err) {
        if (err instanceof HistoryLost) throw err;
        return undefined;
      }
    }
    return undefined;
  }

  private namespaceConstant(path: string, line: number): PineValue | undefined {
    if (isTaVariable(path)) return this.taVariable(path);
    if (path.startsWith("color.")) {
      const name = path.slice(6);
      if (NAMED_COLORS[name]) return NAMED_COLORS[name];
      return undefined;
    }
    switch (path) {
      case "math.pi": return Math.PI;
      case "math.e": return Math.E;
      case "strategy.long": return "long";
      case "strategy.short": return "short";
      case "strategy.direction.long": return "long";
      case "strategy.direction.short": return "short";
      case "strategy.direction.all": return "all";
      case "dayofweek.sunday": return 1;
      case "dayofweek.monday": return 2;
      case "dayofweek.tuesday": return 3;
      case "dayofweek.wednesday": return 4;
      case "dayofweek.thursday": return 5;
      case "dayofweek.friday": return 6;
      case "dayofweek.saturday": return 7;
      case "strategy.position_size":
        return this.strat ? this.strat.positionSize : 0;
      case "strategy.position_avg_price":
        return this.strat ? this.strat.avgPrice : NaN;
      case "strategy.position_entry_name":
        return this.strat?.open[0]?.entryId ?? "";
      case "strategy.closedtrades":
        return this.strat ? this.strat.closed.length : 0;
      case "strategy.opentrades":
        return this.strat ? this.strat.open.length : 0;
      case "strategy.equity":
        return this.strat ? this.strat.equityAt(this.bars.close[this.i] ?? NaN) : NaN;
      case "strategy.netprofit":
        return this.strat ? this.strat.netProfit : 0;
      case "strategy.max_drawdown":
        return this.maxDrawdown;
      // Pine's default initial_capital is 1,000,000; a run carries the real one.
      case "strategy.initial_capital":
        return this.strat ? this.strat.settings.initialCapital : 1_000_000;
      case "strategy.wintrades": return this.closedLegs().filter((t) => (t.pnl ?? 0) > 0).length;
      case "strategy.losstrades": return this.closedLegs().filter((t) => (t.pnl ?? 0) < 0).length;
      case "strategy.eventrades": return this.closedLegs().filter((t) => (t.pnl ?? 0) === 0).length;
      case "strategy.grossprofit":
        return this.closedLegs().reduce((sum, t) => sum + Math.max(0, t.pnl ?? 0), 0);
      case "strategy.grossloss":
        return this.closedLegs().reduce((sum, t) => sum + Math.max(0, -(t.pnl ?? 0)), 0);
      case "strategy.openprofit":
        return this.strat && this.strat.open.length > 0 ? this.strat.openProfit(this.bars.close[this.i]!) : 0;
      // Sizing / commission / OCA enums are read as plain names, like other enums.
      case "strategy.cash": case "strategy.fixed": case "strategy.percent_of_equity":
        return path.slice(9);
      // `ta.tr` is a series, not a call. Pine reference: "Same as
      // ta.tr(false)" — na on a bar with no previous close (only `ta.atr`
      // uses the high−low fallback, via tr(true)).
      case "ta.tr": {
        const b = this.bars;
        const i = this.i;
        const prev = i > 0 ? b.close[i - 1]! : NaN;
        const hl = b.high[i]! - b.low[i]!;
        return Math.max(hl, Math.abs(b.high[i]! - prev), Math.abs(b.low[i]! - prev));
      }
      case "syminfo.tickerid": case "syminfo.ticker": return this.bars.symbol;
      case "syminfo.mintick": return this.mintick();
      case "syminfo.timezone": return this.exchangeTz;
      case "timeframe.period": return this.bars.interval;
      case "timeframe.isintraday": return resolutionMs(this.bars.interval) < 86_400_000;
      case "timeframe.isdaily": return this.bars.interval === "1d";
      case "timeframe.isdwm": return resolutionMs(this.bars.interval) >= 86_400_000;
      case "timeframe.isweekly": return parseResolution(this.bars.interval)?.calendar === true
        && parseResolution(this.bars.interval)?.unit === "W";
      case "timeframe.ismonthly": return parseResolution(this.bars.interval)?.calendar === true
        && parseResolution(this.bars.interval)?.unit === "M";
      case "timeframe.multiplier": {
        // Review F5: a calendar chart's multiplier is its count of weeks or
        // months (2 on 2W, 3 on 3M), not the nominal 7d/31d step in days.
        const plan = parseResolution(this.bars.interval);
        if (plan?.calendar) return plan.count;
        const ms = resolutionMs(this.bars.interval);
        return ms < 86_400_000 ? ms / 60_000 : ms / 86_400_000;
      }
      // The chart's own palette, as used by scripts that colour text to
      // contrast with the background. Matches the CandleChart theme.
      case "chart.fg_color": return "#d1d4dc";
      case "chart.bg_color": return "#121722";
      case "barstate.islast": return this.i === this.bars.length - 1;
      case "barstate.isfirst": return this.i === 0;
      // Runs read completed bars only, so the last bar is the one before the
      // realtime bar (or the dataset's last bar): Pine's definition.
      case "barstate.islastconfirmedhistory": return this.i === this.bars.length - 1;
      case "barstate.isnew": return true;
      case "barstate.isconfirmed": return true;
      case "barstate.isrealtime": return false;
      case "barstate.ishistory": return true;
      // Style/position enums are accepted and passed through as plain strings.
      default:
        if (/^(plot|hline|shape|location|size|display|scale|format|extend|line|label|text|position|alert|order|xloc|yloc|barmerge|currency|session|adjustment|math|strategy\.commission|strategy\.oca)\./.test(path)) {
          return path.split(".").slice(1).join(".");
        }
        void line;
        return undefined;
    }
  }

  private evalBinary(e: Extract<Expr, { k: "bin" }>): PineValue {
    const op = e.op;
    if (op === "and" || op === "or") {
      /*
       * Pine v6 evaluates `and`/`or` lazily; v5 and earlier evaluate BOTH
       * operands on every bar (v6 migration guide, "Lazy evaluation of
       * conditions"). The difference is visible whenever the right operand
       * holds a stateful call: `position_size == 0 and ta.crossover(a, b)`
       * must advance the crossover on every bar in v5, or it compares against
       * a stale previous bar and fires late.
       */
      const l = this.truthy(this.evalExpr(e.l));
      const decided = op === "and" ? !l : l;
      if (this.pineV6 && decided) return l;
      if (decided) {
        // The value is already known. TradingView v5 would still raise a
        // runtime error from the right operand (e.g. `size > 0 and
        // array.first(a) > 0` on an empty array); the operand is evaluated
        // for its state but such an error is not allowed to abort the run.
        try { this.evalExpr(e.r); } catch (err) { if (!(err instanceof PineRuntimeError)) throw err; }
        return l;
      }
      const r = this.truthy(this.evalExpr(e.r));
      return op === "and" ? l && r : l || r;
    }
    const l = this.evalExpr(e.l);
    const r = this.evalExpr(e.r);
    if (op === "==") return looseEq(l, r);
    if (op === "!=") return !looseEq(l, r);
    if (op === "+" && (typeof l === "string" || typeof r === "string")) {
      return `${toStr(l)}${toStr(r)}`;
    }
    const a = this.num(l, e.line);
    const b = this.num(r, e.line);
    switch (op) {
      case "+": return a + b;
      case "-": return a - b;
      case "*": return a * b;
      case "/": return a / b;
      case "%": return a % b;
      case "<": return a < b;
      case ">": return a > b;
      case "<=": return a <= b;
      case ">=": return a >= b;
      default: throw new PineRuntimeError(`unsupported operator '${op}'`, e.line);
    }
  }

  // ── calls ────────────────────────────────────────────────────────────────
  private evalCall(e: Extract<Expr, { k: "call" }>): PineValue {
    // `Foo.new(…)`, `obj.method(…)` and `myArray.push(x)` are all member calls
    // whose base is a value, not a namespace — resolve those before falling
    // through to the builtin path lookup.
    if (e.callee.k === "member") {
      const dispatched = this.tryMemberCall(e.callee, e);
      if (dispatched !== undefined) return this.record(e, dispatched);
    }

    const path = memberPath(e.callee);
    if (!path) throw new PineRuntimeError("unsupported call target", e.line);

    const user = this.funcs.get(path);
    // Recorded like a builtin, so `f(x)[n]` reads this call's own history.
    if (user) return this.record(e, this.callUser(user, e));

    const value = this.callBuiltin(path, e);
    return this.record(e, value);
  }

  /**
   * Member calls that dispatch on a value rather than a namespace:
   *
   *  - `MyType.new(…)`      constructor for a user `type`
   *  - `obj.someMethod(…)`  a `method` declaration, receiver passed as `self`
   *  - `arr.push(x)`        Pine lets every array/matrix function be a method
   *
   * Returns `undefined` when the callee is an ordinary namespace path such as
   * `ta.sma`, so the builtin lookup carries on unchanged.
   */
  private tryMemberCall(
    callee: Extract<Expr, { k: "member" }>,
    e: Extract<Expr, { k: "call" }>
  ): PineValue | undefined {
    // Constructor: the base names a declared type.
    if (callee.obj.k === "ident" && callee.name === "new") {
      const fields = this.types.get(callee.obj.name);
      if (fields) return this.construct(callee.obj.name, fields, e);
    }

    let recv = this.tryEvalObject(callee.obj);
    // `close.twice()`: a built-in series as the receiver of a user method.
    if (recv === undefined && callee.obj.k === "ident" && this.methods.has(callee.name)) {
      try { recv = this.evalExpr(callee.obj); } catch (err) { if (err instanceof HistoryLost) throw err; recv = undefined; }
    }
    if (recv === undefined) return undefined;

    // A user `method` declared for this receiver's type wins over a built-in
    // of the same name (`method push_cap(array<float> a, …)`, `method
    // double(float x)`), as Pine resolves methods by the first parameter's type.
    const userMethod = this.methodFor(callee.name, recv);
    if (userMethod) return this.callUser(userMethod, e, recv);

    if (recv instanceof PineArray || recv instanceof PineMatrix || recv instanceof PineMap) {
      const ns = recv instanceof PineArray ? "array" : recv instanceof PineMap ? "map" : "matrix";
      const args = [recv, ...e.args.map((a) => this.evalExpr(a.value))];
      try {
        return ns === "array"
          ? callArray(callee.name, args, e.typeArg ?? null, this.pineV6)
          : ns === "map" ? callMap(callee.name, args, e.typeArg ?? null)
            : callMatrix(callee.name, args, e.typeArg ?? null);
      } catch (err) {
        if (err instanceof PineRuntimeError) throw err;
        throw new PineRuntimeError((err as Error).message, e.line);
      }
    }

    if (recv instanceof PineDrawing) {
      return this.dispatchDrawing(
        recv.kind, callee.name,
        this.drawingArgs(recv.kind, callee.name, e, recv),
        e.line
      );
    }

    if (recv instanceof PineObject || recv === null) {
      const m = this.methods.get(callee.name)?.[0];
      if (m) return this.callUser(m, e, recv);
      if (recv instanceof PineObject) {
        throw new PineRuntimeError(
          `type '${recv.type}' has no method '${callee.name}'`, e.line
        );
      }
    }

    // A method call on something that holds `na` — a variable, a field, or a
    // history read. Scripts routinely declare `var box b = na` and call
    // setters before the handle exists; Pine treats that as a no-op rather
    // than an error, and so must this, or the call falls through and gets
    // reported as an unknown function.
    // na arrives as either a null handle (from a cast like `box(na)`) or NaN
    // (from a bare `na` initialiser), and both must behave the same here.
    const baseIsValue = (callee.obj.k === "ident" && this.lookup(callee.obj.name) !== undefined) ||
      callee.obj.k === "member" || callee.obj.k === "hist";
    const isNa = recv === null || (typeof recv === "number" && Number.isNaN(recv));
    if (baseIsValue && isNa) return NaN;
    return undefined;
  }

  /** The user method `name` whose first parameter's type fits `recv`, if any. */
  private methodFor(name: string, recv: PineValue): Extract<Stmt, { k: "func" }> | undefined {
    const candidates = this.methods.get(name);
    if (!candidates) return undefined;
    const fits = (t: string): boolean => {
      const type = t.replace(/\s+/g, "");
      if (recv instanceof PineArray) return type.startsWith("array") || type.endsWith("[]");
      if (recv instanceof PineMatrix) return type.startsWith("matrix");
      if (recv instanceof PineMap) return type.startsWith("map");
      if (recv instanceof PineDrawing) return type === recv.kind;
      if (recv instanceof PineObject) return type === recv.type || type === "";
      if (typeof recv === "number") return type === "float" || type === "int" || type === "";
      if (typeof recv === "string") return type === "string";
      if (typeof recv === "boolean") return type === "bool";
      return false;
    };
    return candidates.find((m) => fits(m.selfType ?? ""));
  }

  /** Build a `type` instance: named args, then positional, then defaults. */
  private construct(
    name: string,
    fields: TypeField[],
    e: Extract<Expr, { k: "call" }>
  ): PineObject {
    const positional = e.args.filter((a) => !a.name);
    const values = new Map<string, PineValue>();
    fields.forEach((f, k) => {
      const named = e.args.find((a) => a.name === f.name);
      const supplied = named ?? positional[k];
      values.set(
        f.name,
        supplied ? this.evalExpr(supplied.value)
          : f.def ? this.evalExpr(f.def)
            : defaultFieldValue(f.type)
      );
    });
    return new PineObject(name, values);
  }

  private callUser(
    fn: Extract<Stmt, { k: "func" }>,
    e: Extract<Expr, { k: "call" }>,
    self?: PineValue
  ): PineValue {
    // Arguments are evaluated in the CALLER's frame, before switching.
    // For a method, the receiver fills the first parameter and the written
    // arguments shift one place right.
    const shift = self !== undefined ? 1 : 0;
    const positional = e.args.filter((a) => !a.name);
    const argValues = fn.params.map((p, k) => {
      if (shift && k === 0) return self!;
      const supplied = e.args.find((a) => a.name === p.name) ?? positional[k - shift];
      return supplied ? this.evalExpr(supplied.value) : p.def ? this.evalExpr(p.def) : NaN;
    });

    const key = `${this.frameKey()}${e.id}`;
    let scope = this.frameScopes.get(key);
    if (!scope) {
      scope = new Map();
      this.frameScopes.set(key, scope);
    }

    this.frameStack.push(e.id);
    this.frameKeyCache = null;
    this.scopes.push(scope);
    const prevFloor = this.frameFloor;
    this.frameFloor = this.scopes.length - 1;
    try {
      fn.params.forEach((p, k) => this.declare(p.name, argValues[k]!, "none", e.line));
      let last: PineValue = NaN;
      for (const st of fn.body) last = this.execStmt(st);
      return last;
    } finally {
      this.frameFloor = prevFloor;
      this.scopes.pop();
      this.frameStack.pop();
      this.frameKeyCache = null;
    }
  }

  /** Positional/named argument resolution against a declared signature. */
  private args(e: Extract<Expr, { k: "call" }>, names: string[]): (Expr | undefined)[] {
    const all = e.args;
    // R25 perf: most calls pass only positional arguments, and every builtin
    // call resolves its arguments here once per evaluation. Same mapping as the
    // general path below, without building its arrays and Map.
    let anyNamed = false;
    for (let j = 0; j < all.length; j++) if (all[j]!.name) { anyNamed = true; break; }
    if (!anyNamed) {
      const out = new Array<Expr | undefined>(names.length);
      for (let k = 0; k < names.length; k++) out[k] = all[k]?.value;
      return out;
    }
    const positional = all.filter((a) => !a.name);
    const named = new Map(all.filter((a) => a.name).map((a) => [a.name!, a] as const));
    return names.map((n, k) => named.get(n)?.value ?? positional[k]?.value);
  }

  private argVal(x: Expr | undefined, fallback: PineValue = NaN): PineValue {
    return x === undefined ? fallback : this.evalExpr(x);
  }

  /**
   * Internal state of a stateful builtin call site (ta.ema, ta.crossover, …).
   *
   * Pine commits a call's internal state once per bar (Execution model, "Time
   * series in scopes"; CW10003): every evaluation on a bar starts from the
   * state committed at the end of the previous bar, and the last evaluation's
   * state is the one carried forward. Outside loops a call site runs at most
   * once per bar, so nothing is needed. Inside a `for`/`while` body it runs
   * once per iteration; without this, `ta.ema` advanced one step per
   * iteration. The committed state is snapshotted on the first evaluation of
   * the bar and restored before each later one.
   */
  private stateFor<T>(e: Extract<Expr, { k: "call" }>, make: () => T): T {
    const key = `${this.frameKey()}${e.id}`;
    let s = this.callState.get(key) as T | undefined;
    if (s === undefined) {
      s = make();
      this.callState.set(key, s);
    }
    if (this.loopDepth > 0) {
      const snap = this.stateSnaps.get(key);
      if (!snap || snap.bar !== this.i) {
        this.stateSnaps.set(key, { bar: this.i, state: cloneState(s) });
      } else {
        s = cloneState(snap.state) as T;
        this.callState.set(key, s);
      }
    }
    return s;
  }

  /**
   * Declared variables already keep their own history; every other argument
   * expression (a builtin like `close`, or a compound like `(high+low)/2`)
   * gets history recorded on its AST node by `evalSeriesArg`.
   */
  private ownsHistory(arg: Expr): boolean {
    return arg.k === "ident" && this.lookup(arg.name) !== undefined;
  }

  /**
   * Reserve history depth for a call argument. Must run on the very first bar
   * a windowed TA call is evaluated — otherwise the node's ring buffer stays
   * at its default capacity and the early bars are overwritten before the
   * window is ever requested.
   */
  private ensureHistory(arg: Expr, len: number): void {
    if (arg.k === "ident") {
      const slot = this.lookup(arg.name);
      if (slot) { slot.series.ensure(len); return; }
    }
    this.seriesOf(arg).ensure(len);
  }

  /** How many bars of history a call argument has accumulated so far. */
  private historyDepth(arg: Expr): number {
    if (arg.k === "ident") {
      const slot = this.lookup(arg.name);
      if (slot) return slot.series.length;
    }
    return this.seriesOf(arg).length;
  }

  /** Series history for a call argument, sliced to `len` (oldest→newest). */
  private windowOf(arg: Expr | undefined, len: number, line: number): number[] {
    if (arg === undefined) throw new PineRuntimeError("missing series argument", line);
    if (arg.k === "ident") {
      const slot = this.lookup(arg.name);
      if (slot) return slot.series.window(len);
    }
    const s = this.seriesOf(arg);
    s.ensure(Math.max(len, 2));
    return s.window(len);
  }

  /** Evaluate an argument AND record it into its node series (so windows work). */
  private evalSeriesArg(arg: Expr | undefined, line: number): number {
    if (arg === undefined) throw new PineRuntimeError("missing series argument", line);
    const s = this.ownsHistory(arg) ? null : this.seriesOf(arg);
    const v = this.evalExpr(arg);
    // A builtin call records its own value (evalCall → record), and a call
    // inside a loop is evaluated once per iteration. `commit` keeps exactly one
    // value per bar either way, so a window never sees a bar twice.
    if (s) s.commit(v, this.i);
    return this.num(v, line);
  }

  private callBuiltin(path: string, e: Extract<Expr, { k: "call" }>): PineValue {
    const line = e.line;
    const L = (x: Expr | undefined, d = NaN): number => this.num(this.argVal(x, d), line);
    const S = (x: Expr | undefined, d = ""): string => toStr(this.argVal(x, d));
    const B = (x: Expr | undefined, d = false): boolean => this.truthy(this.argVal(x, d));

    switch (path) {
      // ── declarations ──
      case "indicator": case "strategy": {
        const [title, shorttitle, overlay, format, precision] = this.args(
          e, ["title", "shorttitle", "overlay", "format", "precision"]
        );
        this.meta.kind = path === "strategy" ? "strategy" : "indicator";
        this.meta.title = S(title, "Untitled");
        this.meta.shortTitle = S(shorttitle, "");
        this.meta.overlay = B(overlay, path === "strategy");
        this.meta.format = S(format, "inherit") || "inherit";
        const digits = L(precision);
        this.meta.precision = Number.isFinite(digits)
          ? Math.max(0, Math.min(16, Math.trunc(digits)))
          : null;
        // Drawing caps are declared here; they bound the emitted payload.
        for (const [arg, kind] of [
          ["max_lines_count", "line"], ["max_boxes_count", "box"],
          ["max_labels_count", "label"],
        ] as const) {
          const supplied = e.args.find((a) => a.name === arg);
          if (supplied) this.drawings.setLimit(kind, this.num(this.evalExpr(supplied.value), line));
        }
        if (path === "strategy") this.declareStrategy(e);
        return NaN;
      }

      // ── inputs ──
      case "input": case "input.int": case "input.float": case "input.bool":
      case "input.string": case "input.source": case "input.color": case "input.timeframe":
      case "input.price": case "input.session": case "input.symbol": case "input.time":
        return this.declareInput(path, e);

      case "time": {
        const [timeframeE, sessionE, timezoneE, barsBackE] = this.args(
          e, ["timeframe", "session", "timezone", "bars_back"]
        );
        // v6 `timeframe_bars_back` (offset on the requested timeframe) is not
        // implemented: refuse it rather than return the current HTF bar.
        if (barsBackE !== undefined || e.args.filter((arg) => !arg.name).length > 3 ||
          e.args.some((arg) => arg.name === "timeframe_bars_back")) {
          for (const arg of e.args) this.evalExpr(arg.value);
          throw new PineRuntimeError(
            "time() supports only time(timeframe), time(timeframe, session), and time(timeframe, session, timezone) — bars_back and timeframe_bars_back are not supported yet",
            line
          );
        }
        const rawTimeframe = S(timeframeE, this.bars.interval).trim();
        let interval: Resolution | null;
        // Weekly / monthly ("W", "1W", "3M") have no platform interval, but
        // their calendar boundaries are known (timeframeStart).
        // Case-sensitive: Pine's "M" is a month; a platform "5m" is minutes.
        const calendarTf = /^(\d+)?[WM]$/.test(rawTimeframe);
        try {
          interval = rawTimeframe === "" || rawTimeframe === this.bars.interval ||
            rawTimeframe.toLowerCase() === "chart"
            ? this.bars.interval
            : calendarTf ? null : pineTfToInterval(rawTimeframe, this.bars.interval);
        } catch {
          throw new PineRuntimeError(`unsupported time() timeframe '${rawTimeframe}'`, line);
        }
        if (interval !== this.bars.interval) {
          /*
           * time("1D") on a 1h chart: the open time of the higher-timeframe bar
           * that contains this bar, so `ta.change(time("1D"))` marks a new day.
           * Supported where the HTF boundaries are plain UTC calendar ones — a
           * 24x7 UTC exchange (every crypto venue here). A session filter, a
           * lower timeframe, or an exchange with its own trading day stays refused.
           */
          const utc = /^(Etc\/)?(UTC|GMT)$/i.test(this.exchangeTz);
          const higher = interval === null || resolutionMs(interval) > resolutionMs(this.bars.interval);
          if (sessionE === undefined && barsBackE === undefined && utc && higher) {
            const t = this.bars.time[this.i] ?? NaN;
            return Number.isFinite(t) ? timeframeStart(rawTimeframe, this.bars.interval, t) : NaN;
          }
          throw new PineRuntimeError(
            higher
              ? `time('${rawTimeframe}', …) with a session, or on an exchange that is not on UTC, supports only the chart timeframe ('${this.bars.interval}')`
              : `time('${rawTimeframe}') asks for a lower timeframe than the chart's ('${this.bars.interval}'), which this engine cannot read`,
            line
          );
        }
        const barTime = this.bars.time[this.i] ?? NaN;
        if (sessionE === undefined) return barTime;
        const session = S(sessionE).trim();
        if (session === "") return barTime;
        // Pine: the session's default timezone is the exchange's (syminfo.timezone).
        const timezone = timezoneE === undefined ? this.exchangeTz : S(timezoneE, this.exchangeTz).trim();
        try {
          return sessionContains(barTime, session, timezone) ? barTime : NaN;
        } catch (err) {
          throw new PineRuntimeError((err as Error).message, line);
        }
      }

      case "timeframe.in_seconds": {
        const [timeframe] = this.args(e, ["timeframe"]);
        const raw = S(timeframe, this.bars.interval);
        try {
          const interval = raw === this.bars.interval
            ? this.bars.interval
            : pineTfToInterval(raw, this.bars.interval);
          return resolutionMs(interval) / 1000;
        } catch {
          throw new PineRuntimeError(`unsupported timeframe '${raw}'`, line);
        }
      }
      case "timeframe.change": {
        const [timeframe] = this.args(e, ["timeframe"]);
        const raw = S(timeframe, this.bars.interval);
        if (this.i === 0) return true;
        try {
          return timeframeBucket(raw, this.bars.interval, this.bars.time[this.i]!) !==
            timeframeBucket(raw, this.bars.interval, this.bars.time[this.i - 1]!);
        } catch {
          throw new PineRuntimeError(`unsupported timeframe '${raw}'`, line);
        }
      }

      // ── plotting ──
      case "plot": return this.doPlot(e);
      case "plotshape": case "plotchar": return this.doPlotShape(e, path === "plotchar");
      case "hline": {
        const [price, title, color, linestyle, linewidth, , display] = this.args(
          e, ["price", "title", "color", "linestyle", "linewidth", "editable", "display"]
        );
        const id = `hline_${e.id}`;
        if (this.i === 0) {
          const rawStyle = S(linestyle, "solid");
          this.hlines.push({
            id,
            price: L(price),
            title: S(title, ""),
            color: pineColor(color ? this.argVal(color) : "#787b86") ?? "#787b86",
            width: Math.max(1, Math.min(4, Math.trunc(L(linewidth, 1)))) as 1 | 2 | 3 | 4,
            style: rawStyle.includes("dot") ? "dotted"
              : rawStyle.includes("dash") ? "dashed" : "solid",
            renderable: S(display, "all") !== "none",
          });
        }
        return id;
      }
      case "fill": return this.doFill(e);
      case "bgcolor": return this.doBackground(e);
      case "barcolor": return this.doBarColor(e);
      case "plotcandle": case "plotbar": return this.doOhlcPlot(path, e);

      // ── colours ──
      case "color.new": {
        // Pine's `transp` is 0 = opaque … 100 = invisible, the inverse of an
        // alpha channel. Dropping it (as this used to) makes every shaded
        // zone render as a solid block that hides the candles behind it.
        const [c, transp] = this.args(e, ["color", "transp"]);
        const base = S(c, "#787b86");
        const t = transp ? L(transp, 0) : 0;
        return withAlpha(base, Number.isFinite(t) ? t : 0);
      }
      case "color.from_gradient": {
        // Linear blend between two colours by where `value` sits in [bottom, top].
        const [val, lo, hi, cLo, cHi] = this.args(
          e, ["value", "bottom_value", "top_value", "bottom_color", "top_color"]
        );
        const v = L(val), a = L(lo), b = L(hi);
        if (Number.isNaN(v)) return null;
        const t = b === a ? 0 : Math.max(0, Math.min(1, (v - a) / (b - a)));
        return mixColors(pineColor(cLo === undefined ? undefined : this.argVal(cLo)),
          pineColor(cHi === undefined ? undefined : this.argVal(cHi)), t);
      }
      case "color.rgb": {
        const [r, g, b, transp] = this.args(e, ["red", "green", "blue", "transp"]);
        const hex = (v: number): string => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, "0");
        const color = `#${hex(L(r, 0))}${hex(L(g, 0))}${hex(L(b, 0))}`;
        return transp === undefined ? color : withAlpha(color, L(transp, 0));
      }

      // ── na handling ──
      case "na": {
        const v = this.argVal(e.args[0]?.value);
        // A null handle is an na object/collection; a live handle never is.
        if (v === null) return true;
        if (isRef(v)) return false;
        return typeof v === "number" ? Number.isNaN(v) : v === undefined;
      }
      case "nz": {
        const v = this.argVal(e.args[0]?.value);
        const repl = e.args[1] ? this.argVal(e.args[1].value) : 0;
        if (typeof v === "number") return Number.isNaN(v) ? repl : v;
        return v;
      }
      case "fixnan": {
        const st = this.stateFor(e, () => ({ last: NaN }));
        const v = L(e.args[0]?.value);
        if (!Number.isNaN(v)) st.last = v;
        return st.last;
      }

      // ── math ──
      case "math.abs": return Math.abs(L(e.args[0]?.value));
      case "math.max": return Math.max(...e.args.map((a) => this.num(this.evalExpr(a.value), line)));
      case "math.min": return Math.min(...e.args.map((a) => this.num(this.evalExpr(a.value), line)));
      case "math.pow": return Math.pow(L(e.args[0]?.value), L(e.args[1]?.value));
      case "math.sqrt": return Math.sqrt(L(e.args[0]?.value));
      case "math.log": return Math.log(L(e.args[0]?.value));
      case "math.log10": return Math.log10(L(e.args[0]?.value));
      case "math.exp": return Math.exp(L(e.args[0]?.value));
      case "math.sign": return Math.sign(L(e.args[0]?.value));
      case "math.floor": return Math.floor(L(e.args[0]?.value));
      case "math.ceil": return Math.ceil(L(e.args[0]?.value));
      case "math.round": {
        const v = L(e.args[0]?.value);
        const p = e.args[1] ? L(e.args[1].value) : 0;
        const f = Math.pow(10, p);
        return Math.round(v * f) / f;
      }
      case "math.avg": {
        const vals = e.args.map((a) => this.num(this.evalExpr(a.value), line));
        return vals.reduce((s, v) => s + v, 0) / vals.length;
      }
      case "math.round_to_mintick": {
        // Nearest multiple of the symbol's tick, ties up (Pine reference).
        // With no known tick the value passes through unchanged.
        const v = L(e.args[0]?.value);
        const tick = this.mintick();
        if (!(tick > 0)) return v;
        const d = tickDecimals(tick);
        return Number((Math.floor(v / tick + 0.5) * tick).toFixed(d));
      }
      case "math.todegrees": return (L(e.args[0]?.value) * 180) / Math.PI;
      case "math.toradians": return (L(e.args[0]?.value) * Math.PI) / 180;
      case "math.sin": return Math.sin(L(e.args[0]?.value));
      case "math.cos": return Math.cos(L(e.args[0]?.value));
      case "math.tan": return Math.tan(L(e.args[0]?.value));
      // Inverse trig (Pine reference: result in radians; asin/acos return na
      // outside [-1, 1], which is what Math.asin/acos's NaN already is).
      case "math.asin": return Math.asin(L(e.args[0]?.value));
      case "math.acos": return Math.acos(L(e.args[0]?.value));
      case "math.atan": return Math.atan(L(e.args[0]?.value));

      // ── strings ──
      case "str.tostring": {
        const [value, format] = this.args(e, ["value", "format"]);
        const v = this.argVal(value);
        if (typeof v !== "number") return toStr(v);
        return this.formatNumber(v, format === undefined ? PINE_DEFAULT_NUMBER_FORMAT : S(format), line);
      }
      case "str.tonumber": return Number(S(e.args[0]?.value)) || NaN;
      case "str.lower": return S(e.args[0]?.value).toLowerCase();
      case "str.upper": return S(e.args[0]?.value).toUpperCase();
      case "str.contains": return S(e.args[0]?.value).includes(S(e.args[1]?.value));
      case "str.startswith": return S(e.args[0]?.value).startsWith(S(e.args[1]?.value));
      case "str.endswith": return S(e.args[0]?.value).endsWith(S(e.args[1]?.value));
      case "str.replace_all":
        return S(e.args[0]?.value).split(S(e.args[1]?.value)).join(S(e.args[2]?.value));
      case "str.substring": {
        const s = S(e.args[0]?.value);
        const from = Math.trunc(L(e.args[1]?.value, 0));
        const to = e.args[2] ? Math.trunc(L(e.args[2].value, s.length)) : s.length;
        return s.slice(from, to);
      }
      case "str.pos": {
        const at = S(e.args[0]?.value).indexOf(S(e.args[1]?.value));
        return at < 0 ? NaN : at;
      }
      case "str.format": {
        // str.format(formatString, arg0, arg1, …) — Java MessageFormat; see ./format.ts.
        const [fmt, ...rest] = e.args.map((a) => this.evalExpr(a.value));
        const args: FormatArg[] = rest.map((v) =>
          typeof v === "number" || typeof v === "string" || typeof v === "boolean" || v === null
            ? v : toStr(v));
        try {
          return messageFormat(toStr(fmt ?? ""), args);
        } catch (err) {
          if (err instanceof FormatError) throw new PineRuntimeError(err.message, line);
          throw err;
        }
      }
      case "str.length": return S(e.args[0]?.value).length;

      // ── time ──
      case "timestamp": return this.timestampCall(e);
      case "str.format_time": {
        const [timeE, formatE, tzE] = this.args(e, ["time", "format", "timezone"]);
        const t = L(timeE);
        const fmt = S(formatE, "yyyy-MM-dd'T'HH:mm:ssZ");
        const tz = tzE === undefined ? this.exchangeTz : S(tzE, this.exchangeTz);
        if (!Number.isFinite(t)) return "NaN";
        try {
          return formatTime(t, fmt, resolveZone(tz));
        } catch (err) {
          throw new PineRuntimeError((err as Error).message, line);
        }
      }
      case "year": case "month": case "dayofmonth": case "dayofweek":
      case "hour": case "minute": case "second": {
        // year(time, timezone) …: a component of any timestamp (default: exchange timezone).
        const [timeE, tzE] = this.args(e, ["time", "timezone"]);
        const t = L(timeE);
        const tz = tzE === undefined ? this.exchangeTz : S(tzE, this.exchangeTz);
        if (!Number.isFinite(t)) return NaN;
        try {
          return this.timePart(path, t, tz);
        } catch (err) {
          throw new PineRuntimeError((err as Error).message, line);
        }
      }
      case "runtime.error": {
        // The declaration pass runs on a synthetic all-na bar, so a guard such
        // as `if na(src) runtime.error(…)` would fire on data that is not real.
        const msg = S(e.args[0]?.value, "");
        if (this.declaring) return NaN;
        throw new PineRuntimeError(`the script stopped with its own error: ${msg}`, line);
      }

      // ── ta: window functions (slice history → engine/ta.ts) ──
      case "ta.sma": case "ta.wma": case "ta.hma": case "ta.highest": case "ta.lowest":
      case "ta.stdev": case "ta.variance": case "ta.median": case "ta.sum":
      case "ta.highestbars": case "ta.lowestbars": case "ta.percentrank":
      case "ta.cci": case "ta.dev": case "math.sum":
      case "ta.range": case "ta.cog": case "ta.mode":
        return this.taWindow(path, e);

      case "ta.linreg": {
        const [src, len, off] = this.args(e, ["source", "length", "offset"]);
        const n = this.taLength(this.argVal(len), line);
        this.evalSeriesArg(src, line);
        const w = this.windowOf(src, n, line);
        return last(ta.linreg(w, n, Math.trunc(L(off, 0))));
      }
      case "ta.vwma": {
        const [src, len] = this.args(e, ["source", "length"]);
        const n = this.taLength(this.argVal(len), line);
        this.evalSeriesArg(src, line);
        const w = this.windowOf(src, n, line);
        const vol = this.barWindow(this.bars.volume, n);
        return last(ta.vwma(w, vol, n));
      }
      case "ta.mfi": {
        if (e.args.length !== 2 || e.args.some((arg) =>
          arg.name !== undefined && arg.name !== "series" && arg.name !== "length" && arg.name !== "source"
        )) {
          for (const arg of e.args) this.evalExpr(arg.value);
          throw new PineRuntimeError("ta.mfi supports only ta.mfi(series, length)", line);
        }
        const [src, len] = this.args(e, ["series", "length"]);
        const source = src ?? e.args.find((arg) => arg.name === "source")?.value;
        const n = this.taLength(this.argVal(len), line);
        this.evalSeriesArg(source, line);
        this.ensureHistory(source!, n + 1);
        if (this.historyDepth(source!) < n + 1) return NaN;
        const values = this.windowOf(source, n + 1, line);
        const volume = this.barWindow(this.bars.volume, n + 1);
        return last(ta.mfi(values, volume, n));
      }

      // ── ta: recursive functions (streaming state) ──
      case "ta.ema": {
        const [src, len] = this.args(e, ["source", "length"]);
        const st = this.stateFor(e, () => new Ema(this.taLength(this.argVal(len), line)));
        return st.next(this.evalSeriesArg(src, line));
      }
      case "ta.rma": {
        const [src, len] = this.args(e, ["source", "length"]);
        const st = this.stateFor(e, () => rmaState(this.taLength(this.argVal(len), line)));
        return (st as RecursiveMa).next(this.evalSeriesArg(src, line));
      }
      case "ta.atr": {
        const [len] = this.args(e, ["length"]);
        const st = this.stateFor(e, () => new Atr(this.taLength(this.argVal(len), line)));
        return st.next(this.bars.high[this.i]!, this.bars.low[this.i]!, this.bars.close[this.i]!);
      }
      case "ta.tr": {
        const handleNa = e.args[0] ? B(e.args[0].value) : false;
        const st = this.stateFor(e, () => new TrueRange(handleNa));
        return st.next(this.bars.high[this.i]!, this.bars.low[this.i]!, this.bars.close[this.i]!);
      }
      case "ta.rsi": {
        const [src, len] = this.args(e, ["source", "length"]);
        const st = this.stateFor(e, () => new Rsi(this.taLength(this.argVal(len), line)));
        return st.next(this.evalSeriesArg(src, line));
      }
      case "ta.cum": {
        const st = this.stateFor(e, () => new Cum());
        return st.next(L(e.args[0]?.value));
      }
      case "ta.vwap": {
        const [source, anchor, multiplier] = this.args(e, ["source", "anchor", "stdev_mult"]);
        const price = L(source);
        const volume = this.bars.volume[this.i] ?? NaN;
        const reset = anchor === undefined
          ? timeframeBucket("D", this.bars.interval, this.bars.time[this.i]!) !==
            (this.i > 0
              ? timeframeBucket("D", this.bars.interval, this.bars.time[this.i - 1]!)
              : -1)
          : B(anchor);
        const st = this.stateFor(e, () => ({ weighted: 0, squared: 0, volume: 0 }));
        if (reset) { st.weighted = 0; st.squared = 0; st.volume = 0; }
        if (Number.isFinite(price) && Number.isFinite(volume) && volume >= 0) {
          st.weighted += price * volume;
          st.squared += price * price * volume;
          st.volume += volume;
        }
        if (!(st.volume > 0)) return multiplier === undefined ? NaN : [NaN, NaN, NaN];
        const mean = st.weighted / st.volume;
        if (multiplier === undefined) return mean;
        const deviation = Math.sqrt(Math.max(0, st.squared / st.volume - mean * mean)) * L(multiplier);
        return [mean, mean + deviation, mean - deviation];
      }
      case "ta.barssince": {
        const st = this.stateFor(e, () => new BarsSince());
        return st.next(this.truthy(this.argVal(e.args[0]?.value)));
      }
      case "ta.valuewhen": {
        const [cond, src, occ] = this.args(e, ["condition", "source", "occurrence"]);
        const st = this.stateFor(e, () => new ValueWhen(Math.trunc(L(occ, 0))));
        return st.next(this.truthy(this.argVal(cond)), L(src));
      }
      case "ta.change": case "ta.mom": {
        const [src, len] = this.args(e, ["source", "length"]);
        const n = this.taLength(this.argVal(len, 1), line);
        const cur = this.evalSeriesArg(src, line);
        const w = this.windowOf(src, n + 1, line);
        return cur - (w[0] ?? NaN);
      }
      case "ta.roc": {
        const [src, len] = this.args(e, ["source", "length"]);
        const n = this.taLength(this.argVal(len, 1), line);
        const cur = this.evalSeriesArg(src, line);
        const w = this.windowOf(src, n + 1, line);
        const prev = w[0] ?? NaN;
        return ((cur - prev) / prev) * 100;
      }
      case "ta.crossover": case "ta.crossunder": case "ta.cross": {
        const [a, b] = this.args(e, ["source1", "source2"]);
        const av = this.evalSeriesArg(a, line);
        const bv = this.evalSeriesArg(b, line);
        const st = this.stateFor(e, () => ({ pa: NaN, pb: NaN, primed: false }));
        const over = st.primed && st.pa <= st.pb && av > bv;
        const under = st.primed && st.pa >= st.pb && av < bv;
        st.pa = av; st.pb = bv; st.primed = true;
        return path === "ta.crossover" ? over : path === "ta.crossunder" ? under : over || under;
      }
      case "ta.pivothigh": case "ta.pivotlow": {
        // (source?, leftbars, rightbars) — source defaults to high/low.
        const hasSrc = e.args.length >= 3;
        const srcExpr = hasSrc ? this.args(e, ["source", "leftbars", "rightbars"])[0] : undefined;
        const [leftA, rightA] = hasSrc
          ? this.args(e, ["source", "leftbars", "rightbars"]).slice(1)
          : this.args(e, ["leftbars", "rightbars"]);
        const left = this.taLength(this.argVal(leftA), line);
        const right = this.taLength(this.argVal(rightA), line);
        const need = left + right + 1;
        let w: number[];
        if (srcExpr) {
          this.evalSeriesArg(srcExpr, line);
          w = this.windowOf(srcExpr, need, line);
        } else {
          w = this.barWindow(path === "ta.pivothigh" ? this.bars.high : this.bars.low, need);
        }
        const series = path === "ta.pivothigh" ? ta.pivothigh(w, left, right) : ta.pivotlow(w, left, right);
        return last(series);
      }
      case "ta.macd": {
        const [src, fast, slow, sig] = this.args(e, ["source", "fastlen", "slowlen", "siglen"]);
        const st = this.stateFor(e, () => ({
          fast: new Ema(this.taLength(this.argVal(fast, 12), line)),
          slow: new Ema(this.taLength(this.argVal(slow, 26), line)),
          sig: new Ema(this.taLength(this.argVal(sig, 9), line)),
        }));
        const v = this.evalSeriesArg(src, line);
        const macd = st.fast.next(v) - st.slow.next(v);
        const signal = st.sig.next(macd);
        return [macd, signal, macd - signal];
      }
      case "ta.bb": {
        const [src, len, mult] = this.args(e, ["series", "length", "mult"]);
        const n = this.taLength(this.argVal(len), line);
        const m = L(mult, 2);
        this.evalSeriesArg(src, line);
        const w = this.windowOf(src, n, line);
        const basis = last(ta.sma(w, n));
        const dev = m * last(ta.stdev(w, n));
        return [basis, basis + dev, basis - dev];
      }
      case "ta.stoch": {
        const [src, hi, lo, len] = this.args(e, ["source", "high", "low", "length"]);
        const n = this.taLength(this.argVal(len), line);
        const c = this.evalSeriesArg(src, line);
        this.evalSeriesArg(hi, line);
        this.evalSeriesArg(lo, line);
        // Pine: 100 × (src − ta.lowest(low, n)) / (ta.highest(high, n) − ta.lowest(low, n)),
        // so na until n bars exist — the same warm-up as ta.highest / ta.lowest.
        this.ensureHistory(hi!, n);
        this.ensureHistory(lo!, n);
        if (this.historyDepth(hi!) < n || this.historyDepth(lo!) < n) return NaN;
        const hh = Math.max(...this.windowOf(hi, n, line).filter((x) => !Number.isNaN(x)));
        const ll = Math.min(...this.windowOf(lo, n, line).filter((x) => !Number.isNaN(x)));
        return hh === ll ? NaN : (100 * (c - ll)) / (hh - ll);
      }

      // ── ta: Pine-reference ports (see streamTa.ts for each definition) ──
      case "ta.supertrend": {
        const [factor, period] = this.args(e, ["factor", "atrPeriod"]);
        const st = this.stateFor(e, () => new Supertrend(L(factor), this.taLength(this.argVal(period), line)));
        return st.next(this.bars.high[this.i]!, this.bars.low[this.i]!, this.bars.close[this.i]!);
      }
      case "ta.dmi": {
        const [diLen, adxLen] = this.args(e, ["diLength", "adxSmoothing"]);
        const st = this.stateFor(e, () => new Dmi(
          this.taLength(this.argVal(diLen), line), this.taLength(this.argVal(adxLen), line)));
        return st.next(this.bars.high[this.i]!, this.bars.low[this.i]!, this.bars.close[this.i]!);
      }
      case "ta.sar": {
        const [start, inc, max] = this.args(e, ["start", "inc", "max"]);
        const st = this.stateFor(e, () => new Sar(L(start), L(inc), L(max)));
        return st.next(this.bars, this.i);
      }
      case "ta.tsi": {
        const [src, shortLen, longLen] = this.args(e, ["source", "short_length", "long_length"]);
        const st = this.stateFor(e, () => new Tsi(
          this.taLength(this.argVal(shortLen), line), this.taLength(this.argVal(longLen), line)));
        return st.next(this.evalSeriesArg(src, line));
      }
      case "ta.kc": {
        const [src, len, mult, useTr] = this.args(e, ["series", "length", "mult", "useTrueRange"]);
        const st = this.stateFor(e, () => new Keltner(
          this.taLength(this.argVal(len), line), L(mult), B(useTr, true)));
        const v = this.evalSeriesArg(src, line);
        return st.next(v, this.bars.high[this.i]!, this.bars.low[this.i]!, this.bars.close[this.i]!);
      }
      case "ta.max": case "ta.min": {
        // All-time extreme since the first bar (Pine reference), not a window.
        const [src] = this.args(e, ["source"]);
        const st = this.stateFor(e, () => new AllTimeExtreme(path === "ta.max"));
        return st.next(this.evalSeriesArg(src, line));
      }
      case "ta.alma": {
        const [src, len, offset, sigma, floor] = this.args(e, ["series", "length", "offset", "sigma", "floor"]);
        const n = this.taLength(this.argVal(len), line);
        const w = this.fullWindow(src, n, line);
        return w ? last(ta.alma(w, n, L(offset), L(sigma), B(floor, false))) : NaN;
      }
      case "ta.swma": {
        // Fixed length 4, weights 1/6, 2/6, 2/6, 1/6 (Pine reference).
        const [src] = this.args(e, ["source"]);
        const w = this.fullWindow(src, 4, line);
        return w ? last(ta.swma(w)) : NaN;
      }
      case "ta.cmo": {
        // 100 × (Σup − Σdown) / (Σup + Σdown) over `length` changes → needs length+1 values.
        const [src, len] = this.args(e, ["series", "length"]);
        const n = this.taLength(this.argVal(len), line);
        const w = this.fullWindow(src, n + 1, line);
        return w ? last(ta.chandeMomentum(w, n)) : NaN;
      }
      case "ta.correlation": {
        const [a, b, len] = this.args(e, ["source1", "source2", "length"]);
        const n = this.taLength(this.argVal(len), line);
        const wa = this.fullWindow(a, n, line);
        const wb = this.fullWindow(b, n, line);
        return wa && wb ? last(ta.correlation(wa, wb, n)) : NaN;
      }
      case "ta.rising": case "ta.falling": {
        // true when the current value is above (below) every one of the
        // previous `length` values; false while any of them is na.
        const [src, len] = this.args(e, ["source", "length"]);
        const n = this.taLength(this.argVal(len), line);
        const w = this.fullWindow(src, n + 1, line);
        if (!w) return false;
        const cur = w[n]!;
        for (let k = 0; k < n; k++) {
          if (!(path === "ta.rising" ? cur > w[k]! : cur < w[k]!)) return false;
        }
        return true;
      }
      case "ta.wpr": {
        // 100 × (close − highest(high)) / (highest(high) − lowest(low)).
        const [len] = this.args(e, ["length"]);
        const n = this.taLength(this.argVal(len), line);
        if (this.i < n - 1) return NaN;
        const close = this.barWindow(this.bars.close, n);
        return last(ta.williamsR(this.barWindow(this.bars.high, n), this.barWindow(this.bars.low, n), close, n));
      }

      // ── strategy ──
      case "strategy.entry": return this.strategyEntry(e, "entry");
      case "strategy.order": return this.strategyEntry(e, "order");
      case "strategy.closedtrades.entry_price": case "strategy.closedtrades.exit_price":
      case "strategy.closedtrades.profit": case "strategy.closedtrades.size":
      case "strategy.closedtrades.entry_bar_index": case "strategy.closedtrades.exit_bar_index":
      case "strategy.closedtrades.entry_time": case "strategy.closedtrades.exit_time":
      case "strategy.closedtrades.commission": case "strategy.closedtrades.entry_id":
      case "strategy.closedtrades.exit_id": case "strategy.closedtrades.entry_comment":
      case "strategy.closedtrades.exit_comment": {
        // Index 0 is the first closed trade (Pine); out of range is na.
        const n = Math.trunc(L(e.args[0]?.value));
        const t = this.closedLegs()[n];
        const field = path.slice(22);
        if (!t) return NaN;
        switch (field) {
          case "entry_price": return t.entryPrice;
          case "exit_price": return t.exitPrice ?? NaN;
          case "profit": return t.pnl ?? NaN;
          case "size": return t.direction === "short" ? -t.qty : t.qty;
          case "entry_bar_index": return t.entryBar;
          case "exit_bar_index": return t.exitBar;
          case "entry_time": return t.entryTime;
          case "exit_time": return t.exitTime ?? NaN;
          case "entry_id": return t.entryId;
          case "exit_id": return t.exitId;
          case "entry_comment": return "";
          case "exit_comment": return t.exitReason ?? "";
          default: return t.commission;
        }
      }
      case "strategy.opentrades.entry_price": case "strategy.opentrades.size":
      case "strategy.opentrades.entry_bar_index": case "strategy.opentrades.entry_time":
      case "strategy.opentrades.entry_id": case "strategy.opentrades.profit":
      case "strategy.opentrades.commission": case "strategy.opentrades.entry_comment": {
        const n = Math.trunc(L(e.args[0]?.value));
        const t = this.strat?.open[n];
        if (!t) return NaN;
        switch (path.slice(20)) {
          case "entry_price": return t.entryPrice;
          case "size": return t.qty;
          case "entry_bar_index": return t.entryBar;
          case "entry_time": return t.entryTime;
          case "entry_id": return t.entryId;
          case "entry_comment": return t.entryComment;
          case "commission": return t.entryCommTotal;
          // Unrealised profit net of the entry commission (equity identity).
          default: return (this.bars.close[this.i]! - t.entryPrice) * t.qty - t.entryComm;
        }
      }
      case "strategy.risk.allow_entry_in": {
        // Pine: entries in the disallowed direction only close the opposite
        // position. Strategies here are long-only, so allow_entry_in(long)
        // is what already happens and allow_entry_in(short) means no long
        // position is ever opened.
        const v = S(e.args[0]?.value, "all");
        this.allowEntry = v === "long" || v === "short" ? v : "all";
        if (this.allowEntry === "short") {
          this.compatibilityWarning(line,
            "strategy.risk.allow_entry_in(strategy.direction.short): strategies here are long-only, so no position will open");
        }
        return NaN;
      }
      case "strategy.close": case "strategy.close_all": {
        const all = path === "strategy.close_all";
        let idE: Expr | undefined, commentE: Expr | undefined, qtyE: Expr | undefined,
          qtyPctE: Expr | undefined, immediatelyE: Expr | undefined;
        if (all) [commentE, , immediatelyE] = this.args(e, ["comment", "alert_message", "immediately"]);
        else [idE, commentE, qtyE, qtyPctE, , immediatelyE] = this.args(e, ["id", "comment", "qty", "qty_percent", "alert_message", "immediately"]);
        const st = this.requireStrategy(line);
        const id = all ? "" : S(idE, "");
        const comment = S(commentE, "");
        const qty = L(qtyE);
        const pct = L(qtyPctE);
        const now = B(immediatelyE, false);
        if (!this.inRange) return NaN;
        if (!all && id === "") return NaN;
        st.placeClose(id, Number.isFinite(qty) ? qty : null,
          Number.isFinite(pct) ? Math.max(0, Math.min(100, pct)) / 100 : 1, comment, now);
        return NaN;
      }
      case "strategy.exit": return this.strategyExit(e);
      case "strategy.cancel": case "strategy.cancel_all": {
        const st = this.requireStrategy(line);
        if (!this.inRange) return NaN;
        st.cancel(path === "strategy.cancel_all" ? null : S(this.args(e, ["id"])[0], ""));
        return NaN;
      }

      // ── alerts (accepted, not delivered from a backtest) ──
      case "alert": case "alertcondition": return NaN;

      // Buffer hints. The engine grows history on demand, so these are
      // declarations with nothing to declare.
      case "max_bars_back": return NaN;

      // ── chart.point ──
      // A plain record of (index, time, price) that polyline/label APIs pass
      // around; modelled as an ordinary object so field reads just work.
      case "chart.point.from_index": case "chart.point.from_time":
      case "chart.point.new": case "chart.point.now": {
        const a0 = this.argVal(e.args[0]?.value);
        const a1 = this.argVal(e.args[1]?.value);
        const fields = new Map<string, PineValue>();
        if (path === "chart.point.from_index") {
          fields.set("index", a0);
          fields.set("time", this.timeAtBar(this.num(a0, line)));
          fields.set("price", a1);
        } else if (path === "chart.point.from_time") {
          fields.set("index", NaN);
          fields.set("time", a0);
          fields.set("price", a1);
        } else if (path === "chart.point.now") {
          fields.set("index", this.i);
          fields.set("time", this.bars.time[this.i] ?? NaN);
          fields.set("price", a0 === undefined ? this.bars.close[this.i] ?? NaN : a0);
        } else {
          fields.set("time", a0);
          fields.set("index", a1);
          fields.set("price", this.argVal(e.args[2]?.value));
        }
        return new PineObject("chart.point", fields);
      }

      // ── type casts ──
      // `box(na)`, `line(na)`, `float(x)` … are casts, not constructors. The
      // engine is dynamically typed, so the value passes through; only the
      // na-to-null mapping matters, so a cast na reads as an absent handle.
      case "color": case "line": case "label": case "box": case "table": case "linefill": {
        const v = this.argVal(e.args[0]?.value);
        return typeof v === "number" && Number.isNaN(v) ? null : v;
      }
      case "int": case "float": {
        const v = this.num(this.argVal(e.args[0]?.value), line);
        return path === "int" ? Math.trunc(v) : v;
      }
      case "bool": return this.truthy(this.argVal(e.args[0]?.value));
      case "string": return toStr(this.argVal(e.args[0]?.value));

      /**
       * Multi-timeframe requests, supported only where they need no second
       * feed: asking for the chart's own timeframe. Scripts commonly gate an
       * intrabar fetch behind a toggle and fall back to `timeframe.period`
       * when it is off, and that path is exactly the current series.
       *
       * A genuinely different timeframe still errors — silently substituting
       * chart-timeframe data there would produce plausible, wrong numbers.
       */
      case "request.security": case "request.security_lower_tf": {
        const [sym, tf, expr, gaps, lookahead] = this.args(
          e,
          ["symbol", "timeframe", "expression", "gaps", "lookahead"]
        );
        /*
         * X-20 / PINEXS-01: the symbol is never ignored. A request for ANOTHER
         * instrument reads that instrument's own bars, which the caller loads
         * (`RunOptions.symbolFeeds`) after resolving the symbol to an exact
         * platform market. It is never answered from the chart's bars: that
         * would be plausible, wrong numbers. Without its feed it is a script
         * error, by name.
         */
        const asked = sym === undefined ? "" : S(sym, "").trim();
        const want = S(tf, "").trim();
        const own = this.bars.interval;
        /*
         * Pine spells the chart's own timeframe its own way — "60" on a "1h"
         * chart. The route does not load a feed for it (it IS the chart), so a
         * raw string compare sent `request.security(…, "60", …)` on a 1h chart
         * looking for a feed nobody would ever supply, and the run failed.
         */
        let wantItv: string | null = null;
        try { wantItv = pineTfToInterval(want, own); } catch { wantItv = null; }
        const sameTf = want === "" || want === own || want.toLowerCase() === "chart"
          || wantItv === own;

        // This engine deliberately implements completed bars with gaps_off and
        // lookahead_off semantics. Optional values outside that subset must be
        // rejected instead of being accepted and silently ignored.
        if (path === "request.security") {
          if (gaps !== undefined) {
            const value = this.evalExpr(gaps);
            if (value !== "gaps_off") {
              throw new PineRuntimeError(
                "request.security gaps supports only barmerge.gaps_off", line
              );
            }
          }
          if (lookahead !== undefined) {
            const value = this.evalExpr(lookahead);
            // Pine v4 scripts commonly spell lookahead_off as `false`.
            if (value !== "lookahead_off" && value !== false) {
              throw new PineRuntimeError(
                "request.security lookahead supports only barmerge.lookahead_off (or false)",
                line
              );
            }
          }
        }
        const fn = `request.${path.slice(8)}`;
        const one = (x: PineValue): PineValue => {
          if (path === "request.security") return x;
          const wrapOne = (y: PineValue): PineValue => new PineArray("float", [y]);
          return Array.isArray(x) ? x.map(wrapOne) : wrapOne(x);
        };
        /*
         * Another symbol at the chart's own timeframe is keyed "" however it is
         * spelled: the declaration pass runs on a synthetic 1m bar, so
         * `timeframe.period` there reads "1m" while the chart may be on 1h.
         */
        const chartItv = this.chartInterval || own;
        let chartWant: string | null = null;
        try { chartWant = pineTfToInterval(want, chartItv); } catch { chartWant = null; }
        const symTf = want === "" || want === chartItv || want.toLowerCase() === "chart" || chartWant === chartItv
          ? "" : want;
        if (this.declaring && asked !== "") {
          // The caller decides which of these is the chart's own instrument.
          this.needSym.set(securityFeedKey(asked, symTf), { symbol: asked, timeframe: symTf, line });
        }
        if (!this.declaring && asked !== "" && this.chartSymbol !== "" && !sameSymbol(asked, this.chartSymbol)) {
          /*
           * Review MED-1: the declaration pass runs on a synthetic 1m bar, so
           * "60" on a 1h chart (or "D" on 1d) is declared — and loaded — under
           * its own spelling, while here it resolves to the chart's timeframe
           * (""). Both keys name the same bars: accept either, in the run and
           * in the capture pass alike.
           */
          const keys = symTf === want ? [securityFeedKey(asked, want)]
            : [securityFeedKey(asked, symTf), securityFeedKey(asked, want)];
          // This pass runs over that symbol's bars: record what the expression gives on each.
          if (this.captureTf !== null && keys.includes(this.captureTf)) {
            const v = expr ? this.evalExpr(expr) : NaN;
            if (this.captureInto) {
              const sk = this.securityKey(e, this.captureTf);
              let arr = this.captureInto.get(sk);
              if (!arr) { arr = []; this.captureInto.set(sk, arr); }
              arr[this.i] = v;
            }
            return one(v);
          }
          // Another pass (another feed) is not collecting this request.
          if (this.captureTf !== null) return one(NaN);
          const key = keys.find((k) => this.symbolFeeds[k] !== undefined) ?? keys[0]!;
          const feed = this.symbolFeeds[key];
          if (feed?.warmupNote && this.captureTf === null) this.compatibilityWarning(line, feed.warmupNote);
          if (!feed) {
            let lower = false;
            try { lower = wantItv !== null && resolutionMs(wantItv as Resolution) < resolutionMs(own); } catch { lower = false; }
            throw new PineRuntimeError(
              lower
                ? `${fn}(${asked}, '${want}') asks for a lower timeframe than the chart's '${own}'. This engine reads ` +
                  "other symbols only at the chart's timeframe or higher"
                : `${fn} asks for ${asked}${want === "" ? "" : ` on '${want}'`}, another instrument than the chart's ` +
                  `(${this.chartSymbol}), and its bars were not loaded for this run, so the script cannot run here`,
              line
            );
          }
          // Loaded, but the expression never ran on its bars (inside a branch never taken there): na.
          const series = this.htfValues.get(this.securityKey(e, key));
          return one(series ? this.alignHtf(series, feed) : NaN);
        }
        /**
         * During a capture pass this instance IS the requested timeframe, even
         * though the two are spelled differently: Pine says "60", the platform
         * calls the same feed "1h". Match on the raw string the pass was
         * started with rather than on `bars.interval`.
         */
        const isCaptureTarget = this.captureTf !== null && want === this.captureTf;

        if (!sameTf && !isCaptureTarget) {
          // Declaration pass: note what the script needs so the caller can
          // load it, and answer with a placeholder.
          if (this.declaring) {
            this.needTf.add(want);
            return path === "request.security" ? NaN : new PineArray("float", [NaN]);
          }
          // A capture pass is running as ONE timeframe; a call for any other is
          // not what it is collecting, so it answers empty rather than failing.
          if (this.captureTf !== null) {
            return path === "request.security" ? NaN : new PineArray("float", [NaN]);
          }
          const series = this.htfValues.get(this.securityKey(e, want));
          if (!series) {
            let lower = false;
            try { lower = wantItv !== null && resolutionMs(wantItv as Resolution) < resolutionMs(own); } catch { lower = false; }
            if (lower || path === "request.security_lower_tf") {
              throw new PineRuntimeError(
                `${fn} asks for '${want}', a lower timeframe than the chart's '${own}'. This engine reads only the ` +
                "chart's timeframe or higher — put the chart on that timeframe (or lower) to run this script",
                line
              );
            }
            throw new PineRuntimeError(
              `${fn} for timeframe '${want}' (the chart is '${own}'): no feed loaded — ` +
              "the bars for that timeframe could not be read for this symbol",
              line
            );
          }
          const bars = this.htf[want];
          const v = bars ? this.alignHtf(series, bars) : NaN;
          if (path === "request.security") return v;
          const wrapOne = (x: PineValue): PineValue => new PineArray("float", [x]);
          return Array.isArray(v) ? v.map(wrapOne) : wrapOne(v);
        }

        const v = expr ? this.evalExpr(expr) : NaN;
        // Capturing this timeframe: record the value this HTF bar produced.
        if (this.captureInto && isCaptureTarget) {
          const key = this.securityKey(e, want);
          let arr = this.captureInto.get(key);
          if (!arr) { arr = []; this.captureInto.set(key, arr); }
          arr[this.i] = v;
        }
        if (path === "request.security") return v;
        // The lower_tf form answers with one array per requested series; at the
        // chart's own resolution each bar contributes exactly one element.
        const wrap = (x: PineValue): PineValue => new PineArray("float", [x]);
        return Array.isArray(v) ? v.map(wrap) : wrap(v);
      }
      default:
        if (path.startsWith("array.") || path.startsWith("matrix.")) {
          return this.callCollection(path, e);
        }
        if (path.startsWith("map.")) return this.callCollection(path, e);
        if (DRAWING_NS.test(path)) return this.callDrawingPath(path, e);
        if (path.startsWith("linefill.") || path.startsWith("polyline.")) {
          for (const arg of e.args) this.evalExpr(arg.value);
          this.compatibilityWarning(
            line,
            `${path} is not rendered by this chart runtime; no substitute was drawn`
          );
          return NaN;
        }
        throw new PineRuntimeError(unknownFunction(path), line);
    }
  }

  /**
   * `array.*` / `matrix.*`. Arguments are positional here — Pine's collection
   * functions take no named arguments — and the flat `Error`s the collection
   * layer throws are re-tagged with this call's line.
   */
  private callCollection(path: string, e: Extract<Expr, { k: "call" }>): PineValue {
    const dot = path.indexOf(".");
    const ns = path.slice(0, dot);
    const fn = path.slice(dot + 1);
    const args = e.args.map((a) => this.evalExpr(a.value));
    try {
      return ns === "array"
        ? callArray(fn, args, e.typeArg ?? null, this.pineV6)
        : ns === "map" ? callMap(fn, args, e.typeArg ?? null)
          : callMatrix(fn, args, e.typeArg ?? null);
    } catch (err) {
      if (err instanceof PineRuntimeError) throw err;
      throw new PineRuntimeError((err as Error).message, e.line);
    }
  }

  /**
   * `line.*` / `box.*` / `label.*` / `table.*`.
   *
   * Named arguments matter here — `label.new(x, y, text, color=…, style=…)` is
   * the normal way these are called — so arguments are resolved against the
   * declared parameter order before dispatch.
   */
  private callDrawingPath(path: string, e: Extract<Expr, { k: "call" }>): PineValue {
    const dot = path.indexOf(".");
    const ns = path.slice(0, dot);
    const fn = path.slice(dot + 1);
    if (fn === "new" && this.isPointForm(ns, e)) {
      return this.dispatchDrawing(ns, "new", this.pointFormArgs(ns, e), e.line);
    }
    return this.dispatchDrawing(ns, fn, this.drawingArgs(ns, fn, e, undefined), e.line);
  }

  /**
   * `box.new(top_left, bottom_right, …)`, `line.new(first_point, second_point,
   * …)` and `label.new(point, …)` — the v5/v6 `chart.point` overloads.
   *
   * Decided from the SYNTAX where it can be (a named point argument, or a
   * `chart.point.*` call in first place) so no argument is evaluated twice: an
   * argument holding a `ta.*` call keeps per-call state, and evaluating it once
   * to sniff its type and again to use it would advance that state twice.
   * Only a bare identifier or a field is looked at by value, and reading those
   * has no side effects.
   */
  private isPointForm(ns: string, e: Extract<Expr, { k: "call" }>): boolean {
    const names = POINT_NEW_PARAMS[ns];
    if (!names) return false;
    const pointNames = ns === "label" ? ["point"] : names.slice(0, 2);
    if (e.args.some((a) => a.name !== undefined && pointNames.includes(a.name))) return true;
    const first = e.args.find((a) => !a.name)?.value;
    if (!first) return false;
    if (first.k === "call") {
      const p = first.callee.k === "member" ? memberPath(first.callee) : null;
      return p !== null && p.startsWith("chart.point.");
    }
    if (first.k === "ident" || first.k === "member") {
      const v = this.tryEvalObject(first);
      return v instanceof PineObject && v.type === "chart.point";
    }
    return false;
  }

  /** The point overload's arguments, rewritten into the coordinate form. */
  private pointFormArgs(ns: string, e: Extract<Expr, { k: "call" }>): PineValue[] {
    const names = POINT_NEW_PARAMS[ns]!;
    const positional = e.args.filter((a) => !a.name);
    const got = new Map<string, PineValue>();
    names.forEach((n, k) => {
      const supplied = e.args.find((a) => a.name === n) ?? positional[k];
      if (supplied) got.set(n, this.evalExpr(supplied.value));
    });
    const xloc = toStr(got.get("xloc") ?? "bar_index");
    // One point taken by time (no index) puts the whole drawing on time, so
    // both ends are read in the same unit.
    const noIndex = (v: PineValue | undefined): boolean => v instanceof PineObject
      && (typeof v.fields.get("index") !== "number" || Number.isNaN(v.fields.get("index") as number));
    const byTime = xloc.includes("time") || [...got.values()].some(noIndex);
    const pt = (v: PineValue | undefined): { x: PineValue; y: PineValue } => {
      if (!(v instanceof PineObject)) return { x: NaN, y: NaN };
      return { x: (byTime ? v.fields.get("time") : v.fields.get("index")) ?? NaN, y: v.fields.get("price") ?? NaN };
    };
    const out = new Map<string, PineValue>();
    for (const [k, v] of got) out.set(k, v);
    if (ns === "box") {
      const a = pt(got.get("top_left"));
      const b = pt(got.get("bottom_right"));
      out.set("left", a.x); out.set("top", a.y); out.set("right", b.x); out.set("bottom", b.y);
    } else if (ns === "line") {
      const a = pt(got.get("first_point"));
      const b = pt(got.get("second_point"));
      out.set("x1", a.x); out.set("y1", a.y); out.set("x2", b.x); out.set("y2", b.y);
    } else {
      const a = pt(got.get("point"));
      out.set("x", a.x); out.set("y", a.y);
    }
    out.set("xloc", byTime ? "bar_time" : "bar_index");
    return drawingParamNames(ns, "new").map((n) => out.get(n) as PineValue);
  }

  /** Positional + named arguments for one drawing call, receiver first. */
  private drawingArgs(
    ns: string, fn: string,
    e: Extract<Expr, { k: "call" }>,
    self: PineValue | undefined
  ): PineValue[] {
    const names = drawingParamNames(ns, fn);
    const positional = e.args.filter((a) => !a.name);
    const out: PineValue[] = [];
    // A method call supplies the receiver; the plain form takes it as arg 0.
    if (self !== undefined) out.push(self);
    const offset = self !== undefined ? 1 : 0;
    // The receiver fills slot 0 of a method call. Starting the loop at 0
    // overwrote it with `positional[-1]` — undefined — so `b.set_right(x)`,
    // `b.delete()` and every other method-form drawing call was a silent no-op.
    for (let k = offset; k < names.length; k++) {
      const pname = names[k]!;
      const named = e.args.find((a) => a.name === pname);
      const supplied = named ?? positional[k - offset];
      out[k] = supplied ? this.evalExpr(supplied.value) : undefined as unknown as PineValue;
    }
    // Any extra positional arguments beyond the known signature still count.
    for (let k = names.length; k < positional.length + offset; k++) {
      const supplied = positional[k - offset];
      if (supplied) out[k] = this.evalExpr(supplied.value);
    }
    return out;
  }

  private dispatchDrawing(ns: string, fn: string, args: PineValue[], line: number): PineValue {
    try {
      return callDrawing(this.drawings, ns, fn, args);
    } catch (err) {
      if (err instanceof PineRuntimeError) throw err;
      throw new PineRuntimeError((err as Error).message, line);
    }
  }

  /**
   * `str.tostring(number, format)`. `format` is a `format.*` constant (which
   * this engine spells as its bare name) or a DecimalFormat pattern.
   */
  private formatNumber(v: number, format: string, line: number): string {
    try {
      switch (format) {
        case "mintick": {
          // With no known tick size, fall back to Pine's default format
          // rather than inventing a precision (RunOptions.tickSize).
          const tick = this.mintick();
          return tick > 0 ? formatMintick(v, tick) : formatDecimal(v, PINE_DEFAULT_NUMBER_FORMAT);
        }
        case "volume": return formatVolume(v);
        case "percent": return `${formatDecimal(v, "0.00")}%`;
        case "price": case "inherit": return formatDecimal(v, PINE_DEFAULT_NUMBER_FORMAT);
        default: return formatDecimal(v, format);
      }
    } catch (err) {
      if (err instanceof FormatError) throw new PineRuntimeError(err.message, line);
      throw err;
    }
  }

  /** The strategy's closed trade legs (none in an indicator or the declaration pass). */
  private closedLegs(): PineClosedTrade[] {
    return this.strat ? this.strat.closed : [];
  }

  /** One calendar field of UNIX ms `t` in timezone `tz` (Pine numbering for dayofweek). */
  private timePart(name: string, t: number, tz: string): number {
    const lt = localTime(t, resolveZone(tz));
    switch (name) {
      case "year": return lt.year;
      case "month": return lt.month;
      case "dayofmonth": return lt.day;
      case "dayofweek": return lt.dayOfWeek;
      case "hour": return lt.hour;
      case "minute": return lt.minute;
      default: return lt.second;
    }
  }

  /**
   * timestamp(dateString) | timestamp(year, month, day, hour?, minute?, second?)
   * | timestamp(timezone, year, month, day, hour?, minute?, second?).
   * The numeric forms read the wall clock in the exchange timezone unless a
   * timezone is given; the date-string form defaults to GMT+0 (Pine reference).
   */
  private timestampCall(e: Extract<Expr, { k: "call" }>): PineValue {
    const line = e.line;
    const named = new Map(e.args.filter((a) => a.name).map((a) => [a.name!, a.value] as const));
    const positional = e.args.filter((a) => !a.name).map((a) => this.evalExpr(a.value));
    try {
      if (named.has("dateString") || (positional.length === 1 && typeof positional[0] === "string")) {
        const raw = named.has("dateString") ? toStr(this.evalExpr(named.get("dateString")!)) : (positional[0] as string);
        return parseDateString(raw);
      }
      let tz = this.exchangeTz;
      if (named.has("timezone")) tz = toStr(this.evalExpr(named.get("timezone")!));
      else if (typeof positional[0] === "string") tz = positional.shift() as string;
      const fields = ["year", "month", "day", "hour", "minute", "second"].map((n, k) => {
        const v = named.has(n) ? this.evalExpr(named.get(n)!) : positional[k];
        return v === undefined ? (k < 3 ? NaN : 0) : this.num(v, line);
      });
      if (fields.some((v) => !Number.isFinite(v))) return NaN;
      const [y, mo, d, h, mi, sec] = fields.map(Math.trunc) as [number, number, number, number, number, number];
      return zonedToUtc(resolveZone(tz), y, mo, d, h, mi, sec);
    } catch (err) {
      if (err instanceof PineRuntimeError || err instanceof HistoryLost) throw err;
      throw new PineRuntimeError((err as Error).message, line);
    }
  }

  /** The symbol's tick: the strategy broker's, else RunOptions.tickSize, else na. */
  private mintick(): number {
    return this.strat?.settings.tickSize ?? this.tickSize;
  }

  /** Value of a `ta.*` built-in variable on the current bar (see ./taVariables.ts). */
  private taVariable(name: TaVariable, at = this.i): number {
    if (this.taVarBars !== this.bars) { this.taVarCache.clear(); this.taVarBars = this.bars; }
    let series = this.taVarCache.get(name);
    if (!series) {
      const b = this.bars;
      series = taVariableSeries(name, b, () => b.time.map((t, i) =>
        i === 0 || timeframeBucket("D", b.interval, t) !== timeframeBucket("D", b.interval, b.time[i - 1]!)));
      this.taVarCache.set(name, series);
    }
    return at >= 0 ? series[at] ?? NaN : NaN;
  }

  /** Rolling window straight off a bar array (high/low/volume). */
  private barWindow(arr: number[], len: number): number[] {
    const out = new Array<number>(len);
    for (let k = 0; k < len; k++) {
      const idx = this.i - (len - 1 - k);
      out[k] = idx >= 0 && idx < arr.length ? arr[idx]! : NaN;
    }
    return out;
  }

  /**
   * Evaluate a series argument for this bar and return its last `n` values,
   * or null while fewer than `n` bars of it exist (the warm-up convention
   * every window function here shares).
   */
  private fullWindow(src: Expr | undefined, n: number, line: number): number[] | null {
    this.evalSeriesArg(src, line);
    this.ensureHistory(src!, n);
    if (this.historyDepth(src!) < n) return null;
    return this.windowOf(src, n, line);
  }

  private taWindow(path: string, e: Extract<Expr, { k: "call" }>): PineValue {
    const line = e.line;
    let n: number;
    let w: number[];
    // `ta.highest(length)` and friends: the one-argument overload reads
    // `high` (highest/highestbars) or `low` (lowest/lowestbars) — Pine reference.
    const barSource = /^ta\.(highest|lowest)(bars)?$/.test(path) && e.args.length === 1 &&
      e.args[0]!.name !== "source";
    if (barSource) {
      n = this.taLength(this.argVal(e.args[0]!.value), line);
      if (this.i < n - 1) return NaN;
      w = this.barWindow(path.startsWith("ta.highest") ? this.bars.high : this.bars.low, n);
    } else {
      const [src, len] = this.args(e, ["source", "length"]);
      n = this.taLength(this.argVal(len), line);
      // ta.hma is a WMA of a WMA difference: its last value needs
      // n + floor(sqrt(n)) − 1 source values, not n.
      const span = path === "ta.hma" ? n + Math.max(1, Math.floor(Math.sqrt(n))) - 1 : n;
      this.evalSeriesArg(src, line);
      this.ensureHistory(src!, span);
      // Not enough bars yet: na, matching engine/ta.ts's warmup convention.
      // (The array helpers that skip NaN would otherwise answer from a partial
      // window — `ta.highest` being the obvious one.)
      if (this.historyDepth(src!) < span) return NaN;
      w = this.windowOf(src, span, line);
    }
    switch (path) {
      case "ta.cci": {
        // (src − SMA) / (0.015 × mean absolute deviation) over the window.
        const mean = w.reduce((s, v) => s + v, 0) / n;
        const md = w.reduce((s, v) => s + Math.abs(v - mean), 0) / n;
        return md === 0 ? 0 : (w[n - 1]! - mean) / (0.015 * md);
      }
      case "ta.dev": {
        const mean = w.reduce((s, v) => s + v, 0) / n;
        return w.reduce((s, v) => s + Math.abs(v - mean), 0) / n;
      }
      case "math.sum": return w.reduce((s, v) => s + v, 0);
      case "ta.range": return last(ta.highest(w, n)) - last(ta.lowest(w, n));
      case "ta.cog": {
        // Pine reference: −Σ source[i]·(i+1) / Σ source, i = 0 is the newest bar.
        let num = 0, sum = 0;
        for (let k = 0; k < n; k++) { const v = w[n - 1 - k]!; num += v * (k + 1); sum += v; }
        const r = -num / sum;
        return Number.isFinite(r) ? r : NaN;
      }
      case "ta.mode": {
        // Most frequent value; ties (including "all distinct") → the smallest.
        const counts = new Map<number, number>();
        for (const v of w) if (!Number.isNaN(v)) counts.set(v, (counts.get(v) ?? 0) + 1);
        let best = NaN, bestCount = 0;
        for (const [v, c] of counts) {
          if (c > bestCount || (c === bestCount && v < best)) { best = v; bestCount = c; }
        }
        return best;
      }
      case "ta.sma": return last(ta.sma(w, n));
      case "ta.wma": return last(ta.wma(w, n));
      case "ta.hma": return last(ta.hma(w, n));
      case "ta.highest": return last(ta.highest(w, n));
      case "ta.lowest": return last(ta.lowest(w, n));
      case "ta.sum": return last(ta.rollSum(w, n));
      case "ta.stdev": case "ta.variance": {
        // `biased` (default true) divides by n; false is the sample
        // estimate, dividing by n − 1 (Pine reference, ta.stdev/ta.variance).
        const [, , biasedArg] = this.args(e, ["source", "length", "biased"]);
        const biased = biasedArg === undefined ? true : this.truthy(this.evalExpr(biasedArg));
        const sd = last(ta.stdev(w, n));
        const v = biased ? sd * sd : n > 1 ? (sd * sd * n) / (n - 1) : NaN;
        return path === "ta.variance" ? v : biased ? sd : Math.sqrt(v);
      }
      case "ta.median": {
        const vals = w.filter((v) => !Number.isNaN(v)).sort((a, b) => a - b);
        if (vals.length < n) return NaN;
        const mid = Math.floor(vals.length / 2);
        return vals.length % 2 ? vals[mid]! : (vals[mid - 1]! + vals[mid]!) / 2;
      }
      case "ta.highestbars": {
        const hi = last(ta.highest(w, n));
        for (let k = w.length - 1; k >= 0; k--) if (w[k] === hi) return -(w.length - 1 - k);
        return NaN;
      }
      case "ta.lowestbars": {
        const lo = last(ta.lowest(w, n));
        for (let k = w.length - 1; k >= 0; k--) if (w[k] === lo) return -(w.length - 1 - k);
        return NaN;
      }
      case "ta.percentrank": {
        const cur = w[w.length - 1]!;
        const prior = w.slice(0, -1).filter((v) => !Number.isNaN(v));
        if (prior.length === 0) return NaN;
        return (prior.filter((v) => v <= cur).length / prior.length) * 100;
      }
      default: throw new PineRuntimeError(unknownFunction(path), line);
    }
  }

  /**
   * Validate a `length` argument. Bounded because a window length ultimately
   * sizes an allocation, and `ta.sma(close, 5e7)` would otherwise try to build
   * a 50-million-element array once enough bars exist.
   */
  private taLength(v: PineValue, line: number): number {
    const n = Math.trunc(this.num(v, line));
    if (!Number.isFinite(n) || n <= 0) {
      throw new PineRuntimeError("length must be a positive number", line);
    }
    if (n > LIMITS.taLength) {
      throw new PineRuntimeError(
        `length must be at most ${LIMITS.taLength.toLocaleString()} (got ${n.toLocaleString()})`, line
      );
    }
    return n;
  }

  private requireStrategy(line: number): PineStrategy {
    if (!this.strat && this.meta.kind === "strategy") {
      // A strategy evaluated without a broker — the declaration pass, or an
      // indicator-style run: its orders go nowhere and it stays flat. Only
      // the run's emulator (this.strat) ever fills anything.
      this.inertStrat ??= new PineStrategy({
        initialCapital: 1_000_000, pyramiding: 1, qtyType: "fixed", qtyValue: 1, commissionType: "percent",
        commissionValue: 0, slippageTicks: 0, tickSize: 0.01, processOrdersOnClose: false, fillLimitsAssumption: 0,
      });
      return this.inertStrat;
    }
    if (!this.strat) {
      throw new PineRuntimeError(
        "strategy.* calls require a strategy() script — declare strategy(\"…\") at the top", line
      );
    }
    return this.strat;
  }

  /**
   * strategy() properties. The script's declaration is what TradingView's
   * Properties tab starts from; properties it does not set keep the platform's
   * defaults (RunOptions.broker), and explicit user overrides win over both.
   * Applied once, on the first bar (declaration arguments are constants).
   */
  private declareStrategy(e: Extract<Expr, { k: "call" }>): void {
    const line = e.line;
    const [, , , , , , pyrE, cooE, , , fillAssumeE, qtyTypeE, qtyValueE, capitalE, , slipE,
      commTypeE, commValueE, pocE, cerE] = this.args(e, [
      "title", "shorttitle", "overlay", "format", "precision", "scale", "pyramiding",
      "calc_on_order_fills", "calc_on_every_tick", "max_bars_back", "backtest_fill_limits_assumption",
      "default_qty_type", "default_qty_value", "initial_capital", "currency", "slippage",
      "commission_type", "commission_value", "process_orders_on_close", "close_entries_rule",
    ]);
    if (this.stratDeclared && !this.declaring) return;
    const num = (x: Expr | undefined): number => this.optNum(x, line);
    const declared: Partial<StrategySettings> = {};
    const capital = num(capitalE);
    if (Number.isFinite(capital)) declared.initialCapital = capital;
    const pyr = num(pyrE);
    if (Number.isFinite(pyr)) declared.pyramiding = Math.max(1, Math.trunc(pyr));
    if (qtyTypeE !== undefined || qtyValueE !== undefined) {
      const t = toStr(this.argVal(qtyTypeE, "fixed"));
      if (t !== "fixed" && t !== "cash" && t !== "percent_of_equity") {
        throw new PineRuntimeError(`strategy(): unknown default_qty_type '${t}'`, line);
      }
      declared.qtyType = t as QtyType;
      const v = num(qtyValueE);
      declared.qtyValue = Number.isFinite(v) ? v : 1;
    }
    if (commTypeE !== undefined || commValueE !== undefined) {
      const t = toStr(this.argVal(commTypeE, "commission.percent")).replace(/^commission\./, "");
      if (t !== "percent" && t !== "cash_per_contract" && t !== "cash_per_order") {
        throw new PineRuntimeError(`strategy(): unknown commission_type '${t}'`, line);
      }
      declared.commissionType = t as CommissionType;
      const v = num(commValueE);
      declared.commissionValue = Number.isFinite(v) ? v : 0;
    }
    const slip = num(slipE);
    if (Number.isFinite(slip)) declared.slippageTicks = Math.max(0, Math.trunc(slip));
    if (pocE !== undefined) declared.processOrdersOnClose = this.truthy(this.evalExpr(pocE));
    const fa = num(fillAssumeE);
    if (Number.isFinite(fa)) declared.fillLimitsAssumption = Math.max(0, Math.trunc(fa));
    if (cooE !== undefined && this.truthy(this.evalExpr(cooE))) {
      throw new PineRuntimeError(
        "strategy(calc_on_order_fills = true) is not supported: the script runs once per bar, on its close", line);
    }
    if (cerE !== undefined && toStr(this.evalExpr(cerE)).toUpperCase() === "ANY") {
      this.compatibilityWarning(line,
        "close_entries_rule = \"ANY\": strategy.close/strategy.exit close the trades of the entry they name; partial FIFO interactions between pyramided entries are not modelled");
    }
    for (const [k, v] of Object.entries(declared)) {
      if (typeof v === "number" && (!Number.isFinite(v) || v < 0)) {
        throw new PineRuntimeError(`strategy(): ${k} must be a nonnegative number (got ${v})`, line);
      }
    }
    if (declared.initialCapital !== undefined && !(declared.initialCapital > 0)) {
      throw new PineRuntimeError("strategy(): initial_capital must be greater than 0", line);
    }
    this.meta.strategy = declared;
    if (this.strat && !this.stratDeclared) {
      this.strat.settings = { ...this.strat.settings, ...declared, ...this.stratOverrides };
    }
    this.stratDeclared = true;
  }

  /** Optional numeric argument: NaN when absent or na. */
  private optNum(x: Expr | undefined, line: number): number {
    return x === undefined ? NaN : this.num(this.evalExpr(x), line);
  }

  /** strategy.entry / strategy.order (see ./strategy.ts for the fill model). */
  private strategyEntry(e: Extract<Expr, { k: "call" }>, kind: "entry" | "order"): PineValue {
    const line = e.line;
    const [idE, directionE, qtyE, limitE, stopE, ocaNameE, ocaTypeE, commentE] = this.args(
      e, ["id", "direction", "qty", "limit", "stop", "oca_name", "oca_type", "comment"]
    );
    const st = this.requireStrategy(line);
    const whenE = e.args.find((a) => a.name === "when")?.value;
    if (whenE !== undefined && !this.truthy(this.evalExpr(whenE))) return NaN;
    const id = toStr(this.argVal(idE, ""));
    const dir = toStr(this.argVal(directionE, "long"));
    const qtyArg = this.optNum(qtyE, line);
    const limit = this.optNum(limitE, line);
    const stop = this.optNum(stopE, line);
    const comment = toStr(this.argVal(commentE, ""));
    const ocaName = toStr(this.argVal(ocaNameE, ""));
    const ocaType = toStr(this.argVal(ocaTypeE, "none")).replace(/^oca\./, "") as OcaType;
    if (!this.inRange) return NaN;
    const close = this.bars.close[this.i]!;
    const priced = Number.isFinite(limit) || Number.isFinite(stop);
    if (dir === "short") {
      if (kind === "order") {
        // A sell order reduces the long position; past it, it would open a short.
        if (st.positionSize <= 0) {
          this.compatibilityWarning(line,
            "strategy.order(…, strategy.short) with no long position would open a short; short positions are not simulated (spot, long only), so it is ignored");
          return NaN;
        }
        const qty = Number.isFinite(qtyArg) ? qtyArg : st.defaultQty(close);
        st.placeEntry({ kind, id, side: -1, qty, pctSized: false, limit, stop, oca: ocaName ? { name: ocaName, type: ocaType } : null, comment });
        return NaN;
      }
      if (priced) {
        throw new PineRuntimeError(
          "strategy.entry(…, strategy.short) with limit/stop: short positions are not simulated here (spot, long only)", line);
      }
      this.compatibilityWarning(line,
        "short entries are not simulated (spot, long only): strategy.entry(…, strategy.short) closes the open long and opens nothing, as with strategy.risk.allow_entry_in(strategy.direction.long); a long/short TradingView backtest will differ");
      st.placeClose("", null, 1, comment || id, false);
      return NaN;
    }
    // allow_entry_in(short): a long entry may only close a short, and there are none.
    if (this.allowEntry === "short") return NaN;
    if (Number.isFinite(qtyArg) && qtyArg <= 0) {
      throw new PineRuntimeError(`${kind === "entry" ? "strategy.entry" : "strategy.order"}: qty must be greater than 0 (got ${qtyArg})`, line);
    }
    const qty = Number.isFinite(qtyArg) ? qtyArg : st.defaultQty(close);
    if (!(qty > 0) || !Number.isFinite(qty)) return NaN;
    st.placeEntry({
      kind, id: id || (kind === "entry" ? "Long" : "order"), side: 1, qty,
      pctSized: !Number.isFinite(qtyArg) && st.settings.qtyType === "percent_of_equity",
      limit, stop, oca: ocaName ? { name: ocaName, type: ocaType } : null, comment,
    });
    return NaN;
  }

  private strategyExit(e: Extract<Expr, { k: "call" }>): PineValue {
    const line = e.line;
    const names = ["id", "from_entry", "qty", "qty_percent", "profit", "limit", "loss", "stop",
      "trail_price", "trail_points", "trail_offset", "oca_name", "comment", "comment_profit",
      "comment_loss", "comment_trailing"];
    const a = this.args(e, names);
    const st = this.requireStrategy(line);
    const whenE = e.args.find((x) => x.name === "when")?.value;
    if (whenE !== undefined && !this.truthy(this.evalExpr(whenE))) return NaN;
    const n = (k: number): number => this.optNum(a[k], line);
    const str = (k: number): string => toStr(this.argVal(a[k], ""));
    const spec = {
      id: str(0) || "exit", fromEntry: str(1), qty: n(2), qtyPercent: n(3), profit: n(4), limit: n(5),
      loss: n(6), stop: n(7), trailPrice: n(8), trailPoints: n(9), trailOffset: n(10),
      comment: str(12), commentProfit: str(13), commentLoss: str(14), commentTrailing: str(15),
    };
    if (!this.inRange) return NaN;
    const trail = Number.isFinite(spec.trailOffset) && (Number.isFinite(spec.trailPrice) || Number.isFinite(spec.trailPoints));
    // With every level na the call creates no order (a common warm-up state).
    if (![spec.profit, spec.limit, spec.loss, spec.stop].some(Number.isFinite) && !trail) return NaN;
    st.placeExit(spec);
    return NaN;
  }

  // ── inputs ───────────────────────────────────────────────────────────────
  /**
   * R25 perf: an input call is evaluated on every bar of every pass, and a
   * real strategy declares hundreds. When its value can only ever be the same
   * — not a source input (which reads the bar's series), default and title
   * literals (so neither evaluates anything) — the value of its first
   * evaluation is returned on later ones. Everything else that first
   * evaluation does (declaring the input, validating an override, which throws
   * on that first bar) is a one-time effect, so skipping the repeats changes
   * no output. Keyed by call site and the variable being declared (the input's
   * key may be that name).
   */
  private inputValues = new Map<object, Map<string | null, PineValue>>();

  private declareInput(path: string, e: Extract<Expr, { k: "call" }>): PineValue {
    const hit = this.inputValues.get(e)?.get(this.declName);
    if (hit !== undefined) return hit;
    const value = this.declareInputOnce(path, e);
    if (path !== "input.source" && !this.declaring && constantInputCall(e)) {
      let byName = this.inputValues.get(e);
      if (!byName) { byName = new Map(); this.inputValues.set(e, byName); }
      byName.set(this.declName, value);
    }
    return value;
  }

  private declareInputOnce(path: string, e: Extract<Expr, { k: "call" }>): PineValue {
    const line = e.line;
    const [defvalE, titleE] = this.args(e, ["defval", "title"]);
    const named = new Map(e.args.filter((a) => a.name).map((a) => [a.name!, a.value] as const));
    // `input.source(high, …)` names a series. Evaluating the default would
    // reduce `high` to the current bar's number and lose the name the input is
    // actually selecting, so take it from the AST instead.
    // Generic `input(close, …)` (and v4 `input(…, type = input.source)`) is a
    // source input too: it names a series, so the editor offers sources and
    // an override selects one, instead of freezing the series into a number.
    const v4Type = named.get("type");
    const v4Kind = path === "input" && v4Type?.k === "member" ? memberPath(v4Type)?.replace(/^input\./, "") : undefined;
    const genericSource = path === "input" && defvalE !== undefined && (
      v4Kind === "source" ||
      (v4Kind === undefined && ((defvalE.k === "ident" && this.lookup(defvalE.name) === undefined &&
        BUILTIN_SOURCES.has(defvalE.name)) || false)));
    const isSource = path === "input.source" || genericSource;
    // An expression default (`input.source(ta.ema(close, 9))`) is evaluated
    // exactly once per bar: a stateful call evaluated twice would advance twice.
    const sourceExpr = isSource && defvalE && defvalE.k !== "ident" && defvalE.k !== "member";
    const exprVal: PineValue = sourceExpr ? this.evalExpr(defvalE) : NaN;
    const sourceName = isSource && defvalE
      ? (defvalE.k === "ident" ? defvalE.name
        : defvalE.k === "member" ? (memberPath(defvalE) ?? "close")
          : toStr(exprVal) || "close")
      : "";
    const raw = isSource ? sourceName : this.argVal(defvalE, NaN);
    // input.price / input.symbol / input.session all carry plain string values.
    const v4Suffix: Record<string, string> = {
      integer: "int", float: "float", bool: "bool", string: "string", resolution: "timeframe",
      session: "session", symbol: "symbol", color: "color", time: "time", price: "price",
    };
    const suffix = isSource ? "source"
      : path === "input" ? (v4Kind && v4Suffix[v4Kind] ? v4Suffix[v4Kind]! : inferKind(raw)) : path.split(".")[1]!;
    const kind: PineInputDef["type"] =
      suffix === "price" || suffix === "symbol" || suffix === "session"
        ? "string"
        // input.time's value is a UNIX-ms timestamp; the editor edits it as a number.
        : suffix === "time" ? "int"
          : (suffix as PineInputDef["type"]);
    const title = toStr(this.argVal(titleE ?? named.get("title"), ""));
    const key = this.declName ?? (title || `input_${e.id}`);

    if (this.inputsSeen.has(key) && this.inputCalls.get(key) !== e.id) {
      const shared = this.meta.inputs.find((d) => d.key === key);
      if (shared?.defvalAt) delete shared.defvalAt;
    }
    if (!this.inputsSeen.has(key)) {
      this.inputsSeen.add(key);
      this.inputCalls.set(key, e.id);
      /*
       * Positional parameters follow each function's signature:
       * input.int/float(defval, title, minval, maxval, step, tooltip, …) or
       * (defval, title, options, tooltip, …); input.string/timeframe/session
       * (defval, title, options, tooltip, …).
       */
      const positional = e.args.filter((a) => !a.name).map((a) => a.value);
      const third = positional[2];
      const numeric = kind === "int" || kind === "float";
      const optionsExpr = named.get("options") ??
        (third?.k === "tuple" && (numeric || kind === "string" || kind === "timeframe" || suffix === "session") ? third : undefined);
      const def: PineInputDef = {
        key,
        title: title || key,
        type: kind,
        defval: raw as number | string | boolean,
      };
      const byPos = numeric && third?.k !== "tuple";
      const min = named.get("minval") ?? (byPos ? positional[2] : undefined);
      const max = named.get("maxval") ?? (byPos ? positional[3] : undefined);
      const step = named.get("step") ?? (byPos ? positional[4] : undefined);
      const group = named.get("group");
      const tooltip = named.get("tooltip");
      if (min) def.minval = this.num(this.evalExpr(min), line);
      if (max) def.maxval = this.num(this.evalExpr(max), line);
      if (step) def.step = this.num(this.evalExpr(step), line);
      // input.int steps by 1 unless told otherwise (Pine reference).
      if (kind === "int" && def.step === undefined) def.step = 1;
      for (const k of ["minval", "maxval", "step"] as const) {
        if (def[k] !== undefined && !Number.isFinite(def[k])) delete def[k];
      }
      if (group) def.group = toStr(this.evalExpr(group));
      if (tooltip) def.tooltip = toStr(this.evalExpr(tooltip));
      if (optionsExpr && optionsExpr.k === "tuple") {
        def.options = optionsExpr.items.map((x) => this.evalExpr(x) as string | number);
      }
      const at = defvalE ? literalSpan(defvalE, isSource) : undefined;
      if (at) def.defvalAt = at;
      this.meta.inputs.push(def);
    }

    const override = this.params[key];
    if (override !== undefined) this.checkOverride(key, override, line);
    const value = override !== undefined ? override : raw;
    // input.source names a built-in series; resolve it to that series' value.
    if (kind === "source") {
      // A default that is an expression (`input.source(high - low, "Y")`)
      // rather than a named series is that expression's value, unless the
      // user picked a named source instead.
      // So is a user variable (`input.source(mySeries)`): only built-in
      // series names resolve through builtinSeries.
      const named = this.builtinSeries(toStr(value) || "close", this.i, line);
      if (override === undefined && sourceExpr) return this.num(exprVal, line);
      if (override === undefined && defvalE?.k === "ident" && named === undefined) {
        return this.num(this.evalExpr(defvalE), line);
      }
      const v = named;
      return v === undefined ? NaN : v;
    }
    // Overrides may arrive as strings from a query/form ("14", "false").
    const n = typeof value === "string" && (kind === "int" || kind === "float") ? Number(value) : value;
    if (kind === "int") return Math.trunc(this.num(n, line));
    if (kind === "float") return this.num(n, line);
    if (kind === "bool") return value === "false" ? false : value === "true" ? true : this.truthy(value);
    return value as PineValue;
  }

  /**
   * A user/optimizer override must be a value the input could take in
   * TradingView's settings dialog; anything else is refused by name rather
   * than silently truncated or used out of range.
   */
  private checkOverride(key: string, v: number | string | boolean, line: number): void {
    const def = this.meta.inputs.find((d) => d.key === key);
    if (!def) return;
    const bad = (why: string): never => {
      throw new PineRuntimeError(`input '${def.title}' (${key}) = ${JSON.stringify(v)}: ${why}`, line);
    };
    if (def.type === "int" || def.type === "float") {
      const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
      if (!Number.isFinite(n)) bad(`expected a number`);
      if (def.type === "int" && !Number.isInteger(n)) bad("expected a whole number");
      if (def.minval !== undefined && n < def.minval) bad(`below its minimum ${def.minval}`);
      if (def.maxval !== undefined && n > def.maxval) bad(`above its maximum ${def.maxval}`);
    }
    if (def.type === "bool" && typeof v !== "boolean" && v !== "true" && v !== "false") bad("expected true or false");
    if (def.options && def.options.length > 0 && !def.options.some((o) => String(o) === String(v))) {
      bad(`not one of its options ${JSON.stringify(def.options)}`);
    }
  }

  // ── plots ────────────────────────────────────────────────────────────────
  private doPlot(e: Extract<Expr, { k: "call" }>): PineValue {
    const line = e.line;
    const [seriesE, titleE, colorE, widthE, styleE, , histbaseE, offsetE, , , , displayE, , precisionE, forceOverlayE] = this.args(
      e, [
        "series", "title", "color", "linewidth", "style", "trackprice", "histbase",
        "offset", "join", "editable", "show_last", "display", "format", "precision",
        "force_overlay",
      ]
    );
    const id = `plot_${e.id}`;
    const rawColor = colorE ? this.argVal(colorE) : undefined;
    let plot = this.plots.get(id);
    if (!plot && this.plotOrder.length + this.ohlcPlotOrder.length >= LIMITS.plots) {
      throw new PineRuntimeError(`a script may declare at most ${LIMITS.plots} plots`, line);
    }
    if (!plot) {
      const style = normaliseStyle(toStr(this.argVal(styleE, "line")));
      const initialDisplay = toStr(this.argVal(displayE, "all"));
      const requestedOffset = Math.trunc(this.num(this.argVal(offsetE, 0), line));
      if (!Number.isFinite(requestedOffset) || Math.abs(requestedOffset) > 500) {
        throw new PineRuntimeError("plot offset must be between -500 and 500 bars", line);
      }
      const renderable = initialDisplay !== "none";
      // Evaluate histbase even though the current chart adapter uses Pine's
      // normal zero baseline. A non-zero baseline would otherwise be a silent
      // semantic substitution, so surface it explicitly.
      const histbase = this.num(this.argVal(histbaseE, 0), line);
      if ((style === "histogram" || style === "columns") && histbase !== 0) {
        this.compatibilityWarning(
          line,
          `plot histbase=${histbase} is not rendered; histogram columns use a zero baseline`
        );
      }
      const plotPrecision = this.num(this.argVal(precisionE), line);
      if (Number.isFinite(plotPrecision) && this.meta.precision === null) {
        this.meta.precision = Math.max(0, Math.min(16, Math.trunc(plotPrecision)));
      }
      plot = {
        id,
        title: toStr(this.argVal(titleE, "")) || this.declName || `Plot ${this.plotOrder.length + 1}`,
        color: pineColor(rawColor)
          ?? DEFAULT_COLORS[this.plotOrder.length % DEFAULT_COLORS.length]!,
        width: Math.max(1, Math.trunc(this.num(this.argVal(widthE, 1), line))) || 1,
        style,
        offset: requestedOffset,
        forceOverlay: this.truthy(this.argVal(forceOverlayE, false)),
        renderable,
        colors: [],
        data: [],
      };
      this.plots.set(id, plot);
      this.plotOrder.push(id);
    }
    const v = this.num(this.argVal(seriesE), line);
    const display = toStr(this.argVal(displayE, "all"));
    const pointColor = colorE ? pineColor(rawColor) : plot.color;
    if (this.inRange) {
      plot.data.push(display === "none" || !Number.isFinite(v) ? null : v);
      plot.colors.push(display === "none" ? null : pointColor);
    }
    // `plot()` returns a stable plot handle used by fill().
    return id;
  }

  private doFill(e: Extract<Expr, { k: "call" }>): PineValue {
    const positional = e.args.filter((arg) => !arg.name);
    const gradient = e.args.some((arg) =>
      arg.name === "top_value" || arg.name === "bottom_value" ||
      arg.name === "top_color" || arg.name === "bottom_color"
    ) || positional.length >= 6;
    if (gradient) {
      for (const arg of e.args) this.evalExpr(arg.value);
      this.compatibilityWarning(
        e.line,
        "gradient fill() is not rendered; only fill(plot, plot, color) and fill(hline, hline, color) are supported"
      );
      return NaN;
    }

    const [firstE, secondE, colorE, titleE, , showLastE, fillgapsE, displayE] = this.args(
      e, ["plot1", "plot2", "color", "title", "editable", "show_last", "fillgaps", "display"]
    );
    const firstId = toStr(this.argVal(firstE));
    const secondId = toStr(this.argVal(secondE));
    const color = pineColor(this.argVal(colorE));
    const display = toStr(this.argVal(displayE, "all"));
    const fillgaps = this.truthy(this.argVal(fillgapsE, true));
    if (showLastE !== undefined) {
      this.evalExpr(showLastE);
      this.compatibilityWarning(e.line, "fill() show_last is not supported; the fill was not rendered");
    }

    const id = `fill_${e.id}`;
    let fill = this.fills.get(id);
    if (!fill) {
      const firstKind = firstId.startsWith("plot_") ? "plot"
        : firstId.startsWith("hline_") ? "hline" : "unknown";
      const secondKind = secondId.startsWith("plot_") ? "plot"
        : secondId.startsWith("hline_") ? "hline" : "unknown";
      const firstPlot = this.plots.get(firstId);
      const secondPlot = this.plots.get(secondId);
      const known = firstKind !== "unknown" && firstKind === secondKind &&
        (firstKind === "hline" || (firstPlot !== undefined && secondPlot !== undefined));
      const firstOnPrice = this.meta.overlay || (firstPlot?.forceOverlay ?? false);
      const secondOnPrice = this.meta.overlay || (secondPlot?.forceOverlay ?? false);
      const samePane = firstOnPrice === secondOnPrice;
      const endpointsVisible = firstKind === "hline" ||
        (firstPlot?.renderable === true && secondPlot?.renderable === true);
      const renderable = known && samePane && endpointsVisible && showLastE === undefined && display !== "none";
      if (!known) {
        this.compatibilityWarning(
          e.line,
          "fill() requires two existing plot handles or two existing hline handles; no fill was drawn"
        );
      } else if (!samePane) {
        this.compatibilityWarning(e.line, "fill() endpoints belong to different panes; no fill was drawn");
      } else if (!endpointsVisible) {
        this.compatibilityWarning(e.line, "fill() with a display.none endpoint is not rendered");
      }
      fill = {
        id,
        title: toStr(this.argVal(titleE, "")) || "Fill",
        firstId,
        secondId,
        forceOverlay: firstOnPrice,
        renderable,
        fillgaps,
        colors: [],
      };
      this.fills.set(id, fill);
      this.fillOrder.push(id);
    }
    if (this.inRange) fill.colors.push(fill.renderable && display !== "none" ? color : null);
    return NaN;
  }

  private doBackground(e: Extract<Expr, { k: "call" }>): PineValue {
    const [colorE, offsetE, , showLastE, titleE, displayE, forceOverlayE] = this.args(
      e, ["color", "offset", "editable", "show_last", "title", "display", "force_overlay"]
    );
    const color = pineColor(this.argVal(colorE));
    const offset = Math.trunc(this.num(this.argVal(offsetE, 0), e.line));
    if (!Number.isFinite(offset) || Math.abs(offset) > 500) {
      throw new PineRuntimeError("bgcolor offset must be between -500 and 500 bars", e.line);
    }
    if (showLastE !== undefined) {
      this.evalExpr(showLastE);
      this.compatibilityWarning(e.line, "bgcolor() show_last is not supported; the background was not rendered");
    }
    const display = toStr(this.argVal(displayE, "all"));
    const id = `bgcolor_${e.id}`;
    let background = this.backgrounds.get(id);
    if (!background) {
      background = {
        id,
        title: toStr(this.argVal(titleE, "")) || "Background",
        offset,
        forceOverlay: this.truthy(this.argVal(forceOverlayE, false)),
        colors: [],
      };
      this.backgrounds.set(id, background);
      this.backgroundOrder.push(id);
    }
    if (this.inRange) {
      background.colors.push(showLastE === undefined && display !== "none" ? color : null);
    }
    return NaN;
  }

  private doBarColor(e: Extract<Expr, { k: "call" }>): PineValue {
    const [colorE, offsetE, , showLastE, titleE, displayE] = this.args(
      e, ["color", "offset", "editable", "show_last", "title", "display"]
    );
    const color = pineColor(this.argVal(colorE));
    const offset = Math.trunc(this.num(this.argVal(offsetE, 0), e.line));
    if (!Number.isFinite(offset) || Math.abs(offset) > 500) {
      throw new PineRuntimeError("barcolor offset must be between -500 and 500 bars", e.line);
    }
    if (showLastE !== undefined) {
      this.evalExpr(showLastE);
      this.compatibilityWarning(e.line, "barcolor() show_last is not supported; the override was not rendered");
    }
    const display = toStr(this.argVal(displayE, "all"));
    const id = `barcolor_${e.id}`;
    let barColor = this.barColors.get(id);
    if (!barColor) {
      barColor = {
        id,
        title: toStr(this.argVal(titleE, "")) || "Bar color",
        offset,
        colors: [],
      };
      this.barColors.set(id, barColor);
      this.barColorOrder.push(id);
    }
    if (this.inRange) {
      barColor.colors.push(showLastE === undefined && display !== "none" ? color : null);
    }
    return NaN;
  }

  private doOhlcPlot(
    path: "plotcandle" | "plotbar",
    e: Extract<Expr, { k: "call" }>
  ): PineValue {
    const names = path === "plotcandle"
      ? [
          "open", "high", "low", "close", "title", "color", "wickcolor", "editable",
          "show_last", "bordercolor", "display", "format", "precision", "force_overlay",
        ]
      : [
          "open", "high", "low", "close", "title", "color", "editable", "show_last",
          "display", "format", "precision", "force_overlay",
        ];
    const resolved = this.args(e, names);
    const [openE, highE, lowE, closeE, titleE, colorE] = resolved;
    const wickE = path === "plotcandle" ? resolved[6] : undefined;
    const showLastE = path === "plotcandle" ? resolved[8] : resolved[7];
    const borderE = path === "plotcandle" ? resolved[9] : undefined;
    const displayE = path === "plotcandle" ? resolved[10] : resolved[8];
    const precisionE = path === "plotcandle" ? resolved[12] : resolved[10];
    const forceOverlayE = path === "plotcandle" ? resolved[13] : resolved[11];
    const open = this.num(this.argVal(openE), e.line);
    const high = this.num(this.argVal(highE), e.line);
    const low = this.num(this.argVal(lowE), e.line);
    const close = this.num(this.argVal(closeE), e.line);
    const rawColor = colorE ? this.argVal(colorE) : undefined;
    const rawWick = wickE ? this.argVal(wickE) : rawColor;
    const rawBorder = borderE ? this.argVal(borderE) : rawColor;
    const display = toStr(this.argVal(displayE, "all"));
    if (showLastE !== undefined) {
      this.evalExpr(showLastE);
      this.compatibilityWarning(
        e.line,
        `${path}() show_last is not supported; the custom OHLC series was not rendered`
      );
    }

    const id = `${path}_${e.id}`;
    let plot = this.ohlcPlots.get(id);
    if (!plot && this.plotOrder.length + this.ohlcPlotOrder.length >= LIMITS.plots) {
      throw new PineRuntimeError(`a script may declare at most ${LIMITS.plots} plots`, e.line);
    }
    if (!plot) {
      const fallback = DEFAULT_COLORS[
        (this.plotOrder.length + this.ohlcPlotOrder.length) % DEFAULT_COLORS.length
      ]!;
      const precision = this.num(this.argVal(precisionE), e.line);
      if (Number.isFinite(precision) && this.meta.precision === null) {
        this.meta.precision = Math.max(0, Math.min(16, Math.trunc(precision)));
      }
      plot = {
        id,
        title: toStr(this.argVal(titleE, "")) || `${path === "plotcandle" ? "Candles" : "Bars"} ${this.ohlcPlotOrder.length + 1}`,
        style: path === "plotcandle" ? "candles" : "bars",
        color: pineColor(rawColor) ?? fallback,
        forceOverlay: this.truthy(this.argVal(forceOverlayE, false)),
        renderable: display !== "none" && showLastE === undefined,
        data: [],
        colors: [],
        wickColors: [],
        borderColors: [],
      };
      this.ohlcPlots.set(id, plot);
      this.ohlcPlotOrder.push(id);
    }
    if (this.inRange) {
      const valid = plot.renderable && display !== "none" &&
        [open, high, low, close].every(Number.isFinite);
      plot.data.push(valid ? { open, high, low, close } : null);
      plot.colors.push(valid ? (pineColor(rawColor) ?? plot.color) : null);
      plot.wickColors.push(valid ? (pineColor(rawWick) ?? pineColor(rawColor) ?? plot.color) : null);
      plot.borderColors.push(valid ? (pineColor(rawBorder) ?? pineColor(rawColor) ?? plot.color) : null);
    }
    return NaN;
  }

  private doPlotShape(e: Extract<Expr, { k: "call" }>, isChar: boolean): PineValue {
    // plotchar(series, title, char, location, color, offset, text, textcolor, editable, size)
    // plotshape(series, title, style, location, color, offset, text, textcolor, editable, size)
    const [seriesE, titleE, glyphE, locationE, colorE, offsetE, textE, , , sizeE] = this.args(
      e, ["series", "title", isChar ? "char" : "style", "location", "color", "offset",
        "text", "textcolor", "editable", "size"]
    );
    void titleE;
    if (!this.inRange) return NaN;
    if (!this.truthy(this.argVal(seriesE))) return NaN;
    const loc = toStr(this.argVal(locationE, "abovebar"));
    const below = loc.includes("below") || loc.includes("bottom");
    // `offset` moves the mark by whole bars, as it moves a plot.
    const rawOffset = this.num(this.argVal(offsetE, 0), e.line);
    const offset = Number.isFinite(rawOffset) ? Math.trunc(rawOffset) : 0;
    const at = Math.max(0, Math.min(this.bars.length - 1, this.i + offset));
    const style = isChar ? "" : toStr(this.argVal(glyphE, "xcross"));
    const glyph = isChar ? (toStr(this.argVal(glyphE, "★")) || "★") : SHAPE_GLYPHS[style.replace(/^shape\./, "")];
    this.shapes.push({
      time: this.bars.time[at]! / 1000,
      position: below ? "below" : "above",
      color: toStr(this.argVal(colorE, "")) || "#2962ff",
      text: toStr(this.argVal(textE, "")),
      shape: isChar ? "char" : style,
      ...(glyph ? {
        char: glyph,
        price: below ? this.bars.low[at]! : this.bars.high[at]!,
        size: toStr(this.argVal(sizeE, "auto")),
      } : {}),
    });
    return NaN;
  }

  // ── coercions ────────────────────────────────────────────────────────────
  private num(v: PineValue, line: number): number {
    if (typeof v === "number") return v;
    if (typeof v === "boolean") return v ? 1 : 0;
    if (typeof v === "string") {
      const n = Number(v);
      if (!Number.isNaN(n) && v.trim() !== "") return n;
      return NaN;
    }
    if (Array.isArray(v)) throw new PineRuntimeError("expected a single value, got a tuple", line);
    return NaN;
  }

  private truthy(v: PineValue): boolean {
    if (typeof v === "boolean") return v;
    if (typeof v === "number") return !Number.isNaN(v) && v !== 0;
    if (typeof v === "string") return v.length > 0;
    // A live object/collection handle is truthy; `na` (null) is not.
    if (isRef(v)) return true;
    return false;
  }
}

// ── helpers ────────────────────────────────────────────────────────────────

/** `plotshape` styles the chart's own markers cannot draw, as the glyph TradingView shows. */
const SHAPE_GLYPHS: Record<string, string> = {
  diamond: "◆", xcross: "✕", cross: "✚", flag: "⚑",
};

/** Argument order of the `chart.point` overloads of `X.new`. */
const POINT_NEW_PARAMS: Record<string, string[]> = {
  box: ["top_left", "bottom_right", "border_color", "border_width", "border_style",
    "extend", "xloc", "bgcolor", "text", "text_size", "text_color", "text_halign", "text_valign"],
  line: ["first_point", "second_point", "xloc", "extend", "color", "style", "width"],
  label: ["point", "text", "xloc", "yloc", "color", "style", "textcolor", "size",
    "textalign", "tooltip"],
};

/**
 * Whether a `request.security` symbol names the chart's own instrument.
 *
 * Accepts the spellings a script uses for the chart itself: the bare ticker,
 * `syminfo.tickerid` / `syminfo.ticker` (which read as the chart's ticker
 * here), and the `BINANCE:` prefix — the store every run reads from. Any
 * other exchange prefix is another instrument even with the same ticker, so it
 * is NOT the chart's: `COINBASE:BTCUSDT` would be priced by different trades.
 * An empty symbol is the chart's own (no other symbol was named).
 */
export function sameSymbol(asked: string, chart: string): boolean {
  const norm = (raw: string): { exchange: string | null; ticker: string } => {
    const text = raw.trim().toUpperCase();
    const at = text.lastIndexOf(":");
    return at < 0
      ? { exchange: null, ticker: text }
      : { exchange: text.slice(0, at), ticker: text.slice(at + 1) };
  };
  const want = norm(asked);
  if (want.ticker === "") return true;
  const own = norm(chart);
  if (want.exchange !== null && want.exchange !== (own.exchange ?? "BINANCE")) return false;
  return want.ticker === own.ticker;
}

function memberPath(e: Expr): string | null {
  if (e.k !== "ident" && e.k !== "member") return null;
  /*
   * R25 perf: a call's path (`ta.sma`) was rebuilt on every evaluation and
   * then compared, character by character, against the case labels of
   * `callBuiltin`'s and `namespaceConstant`'s switches. It is a pure function
   * of the node, so it is built once per node and stored as an internalized
   * string (a property key is one), which V8 compares with a label by identity.
   */
  let path = memberPaths.get(e);
  if (path === undefined) {
    path = e.k === "ident" ? e.name : buildMemberPath(e);
    if (path !== null) path = Object.keys({ [path]: 0 })[0]!;
    memberPaths.set(e, path);
  }
  return path;
}
const memberPaths = new WeakMap<Expr, string | null>();
function buildMemberPath(e: Extract<Expr, { k: "member" }>): string | null {
  const base = memberPath(e.obj);
  return base ? `${base}.${e.name}` : null;
}

/** UTC bucket used by timeframe.change; Binance candle sessions are UTC. */
function timeframeBucket(raw: string, chart: Resolution, time: number): number {
  const tf = raw.toUpperCase();
  const calendar = /^(\d+)?([DWM])$/.exec(tf);
  if (calendar) {
    const n = Math.max(1, Number(calendar[1] ?? 1));
    if (calendar[2] === "D") return Math.floor(time / (n * 86_400_000));
    if (calendar[2] === "W") {
      // 1970-01-01 was Thursday; +3 makes bucket boundaries Monday 00:00 UTC.
      return Math.floor((Math.floor(time / 86_400_000) + 3) / (n * 7));
    }
    const d = new Date(time);
    return Math.floor((d.getUTCFullYear() * 12 + d.getUTCMonth()) / n);
  }
  const interval = raw === chart ? chart : pineTfToInterval(raw, chart);
  return Math.floor(time / resolutionMs(interval));
}

/** Open time (UTC ms) of the `raw` timeframe bucket containing `time` (see timeframeBucket). */
function timeframeStart(raw: string, chart: Resolution, time: number): number {
  // Pine spells days/weeks/months "D"/"W"/"M" (case-sensitive: "5m" is minutes).
  const calendar = /^(\d+)?([DWM])$/.exec(raw);
  if (calendar) {
    const bucket = timeframeBucket(raw, chart, time);
    const n = Math.max(1, Number(calendar[1] ?? 1));
    if (calendar[2] === "D") return bucket * n * 86_400_000;
    if (calendar[2] === "W") return (bucket * n * 7 - 3) * 86_400_000;
    const months = bucket * n;
    return Date.UTC(Math.floor(months / 12), months % 12, 1);
  }
  const interval = raw === chart ? chart : pineTfToInterval(raw, chart);
  const ms = resolutionMs(interval);
  return Math.floor(time / ms) * ms;
}

const SESSION_FORMATTERS = new Map<string, Intl.DateTimeFormat>();

/**
 * Common Pine session membership for Binance feeds. Binance's exchange
 * timezone is UTC; explicit IANA zones use Intl so DST transitions come from
 * the host timezone database instead of a fixed-offset approximation.
 */
function sessionContains(time: number, spec: string, timezone: string): boolean {
  if (!Number.isFinite(time)) return false;
  if (spec.toLowerCase() === "24x7") return true;
  const zone = timezone === "" || timezone.toLowerCase() === "exchange" ? "UTC" : timezone;
  let formatter = SESSION_FORMATTERS.get(zone);
  if (!formatter) {
    try {
      formatter = new Intl.DateTimeFormat("en-US", {
        timeZone: zone,
        weekday: "short",
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
      });
      // Force timezone validation now; some runtimes defer it until format().
      formatter.format(0);
    } catch {
      throw new Error(`unsupported time() timezone '${timezone}'`);
    }
    SESSION_FORMATTERS.set(zone, formatter);
  }
  const parts = Object.fromEntries(
    formatter.formatToParts(new Date(time)).map((part) => [part.type, part.value])
  );
  const weekdays: Record<string, number> = {
    Sun: 1, Mon: 2, Tue: 3, Wed: 4, Thu: 5, Fri: 6, Sat: 7,
  };
  const day = weekdays[parts.weekday ?? ""];
  const hour = Number(parts.hour);
  const minute = Number(parts.minute);
  if (day === undefined || !Number.isInteger(hour) || !Number.isInteger(minute)) {
    throw new Error(`could not evaluate time() timezone '${timezone}'`);
  }
  const localMinute = (hour === 24 ? 0 : hour) * 60 + minute;
  const previousDay = day === 1 ? 7 : day - 1;

  for (const period of spec.split(",")) {
    const match = /^(\d{2})(\d{2})-(\d{2})(\d{2})(?::([1-7]+))?$/.exec(period.trim());
    if (!match) throw new Error(`unsupported time() session '${spec}'`);
    const startHour = Number(match[1]);
    const startMinute = Number(match[2]);
    const endHour = Number(match[3]);
    const endMinute = Number(match[4]);
    if (startHour > 23 || startMinute > 59 || endHour > 24 || endMinute > 59 ||
        (endHour === 24 && endMinute !== 0)) {
      throw new Error(`unsupported time() session '${spec}'`);
    }
    const start = startHour * 60 + startMinute;
    const end = endHour * 60 + endMinute;
    const days = match[5] ?? "1234567";
    const allowed = (pineDay: number): boolean => days.includes(String(pineDay));
    if (start === end || (start === 0 && end === 1440)) {
      if (allowed(day)) return true;
    } else if (start < end) {
      if (allowed(day) && localMinute >= start && localMinute < end) return true;
    } else if (
      (localMinute >= start && allowed(day)) ||
      (localMinute < end && allowed(previousDay))
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Apply Pine transparency to a colour, as #rrggbbaa. `transp` is 0 (opaque)
 * to 100 (invisible); an already-8-digit colour has its alpha replaced.
 */
function withAlpha(color: string, transp: number): string {
  const hex = color.startsWith("#") ? color.slice(1) : color;
  const rgb = hex.length >= 6 ? hex.slice(0, 6)
    : hex.length === 3 ? hex.split("").map((c) => c + c).join("")
      : "787b86";
  const clamped = Math.max(0, Math.min(100, transp));
  if (clamped === 0) return `#${rgb}`;
  // Computed in integer space: `1 - 90/100` is 0.0999… in binary floating
  // point, which rounds a 90%-transparent colour to the wrong alpha.
  const alpha = Math.round(((100 - clamped) * 255) / 100);
  return `#${rgb}${alpha.toString(16).padStart(2, "0")}`;
}

/**
 * `color.from_gradient`'s blend, alpha included.
 *
 * An `na` end is the other end fully transparent — so a gradient from
 * `color(na)` fades IN, as TradingView draws it — and a blend that comes out
 * fully transparent is `na`. Dropping alpha, as `mixHex` does, turned every
 * translucent zone opaque and every `na` end opaque black.
 */
function mixColors(a: string | null, b: string | null, t: number): string | null {
  const parse = (h: string): [number, number, number, number] => {
    const s = h.replace("#", "");
    const full = s.length === 3 ? s.split("").map((c) => c + c).join("") : s;
    const n = (i: number): number => parseInt(full.slice(i, i + 2), 16);
    return [n(0) || 0, n(2) || 0, n(4) || 0, full.length >= 8 ? (n(6) || 0) : 255];
  };
  if (a === null && b === null) return null;
  const pa = a !== null ? parse(a) : null;
  const pb = b !== null ? parse(b) : null;
  const ca = pa ?? [pb![0], pb![1], pb![2], 0];
  const cb = pb ?? [pa![0], pa![1], pa![2], 0];
  const mix = ca.map((x, i) => Math.round(x + (cb[i]! - x) * t));
  if (mix[3] === 0) return null;
  const hex = (x: number): string => Math.max(0, Math.min(255, x)).toString(16).padStart(2, "0");
  return `#${hex(mix[0]!)}${hex(mix[1]!)}${hex(mix[2]!)}${mix[3] === 255 ? "" : hex(mix[3]!)}`;
}

/** Pine's documented default for `str.tostring(value)` without a format. */
const PINE_DEFAULT_NUMBER_FORMAT = "#.##########";

/**
 * Plain-English error for a call this engine does not implement. Names the
 * function; the line is attached by PineRuntimeError.
 */
function unknownFunction(path: string): string {
  return `unknown function '${path}': it is not a built-in this engine supports, and the script does not declare it`;
}

/**
 * Deep copy of a call site's internal state (small objects and class
 * instances from ./streamTa.ts, plain records, number arrays), keeping each
 * object's prototype so its methods still work.
 */
function cloneState(v: unknown): unknown {
  if (v === null || typeof v !== "object") return v;
  if (Array.isArray(v)) return v.map(cloneState);
  const out = Object.create(Object.getPrototypeOf(v)) as Record<string, unknown>;
  for (const k of Object.keys(v)) out[k] = cloneState((v as Record<string, unknown>)[k]);
  return out;
}

function last(arr: number[]): number {
  const v = arr[arr.length - 1];
  return v === undefined ? NaN : v;
}

function toStr(v: PineValue): string {
  if (typeof v === "string") return v;
  if (typeof v === "number") return Number.isNaN(v) ? "NaN" : String(v);
  if (typeof v === "boolean") return String(v);
  return "";
}

/** A Pine `na` colour hides a point; never hand an invalid token to canvas. */
function pineColor(v: PineValue | undefined): string | null {
  const color = toStr(v as PineValue).trim();
  if (!color || color === "NaN" || color.toLowerCase() === "na") return null;
  return color;
}

function looseEq(a: PineValue, b: PineValue): boolean {
  // References compare by identity — two arrays with equal contents are still
  // two different arrays, as in Pine.
  if (isRef(a) || isRef(b)) return a === b;
  if (a === null || b === null) return a === b;
  if (typeof a === "number" && typeof b === "number") return a === b;
  return toStr(a) === toStr(b);
}

/** Value a `type` field takes when neither an argument nor a default gives one. */
function defaultFieldValue(type: string): PineValue {
  switch (type) {
    case "int": case "float": return NaN;
    case "bool": return false;
    case "string": return "";
    // Collections and drawing handles start as na, not as empty containers.
    default: return null;
  }
}

/** Built-in series a generic `input(x)` may name as a source. */
const BUILTIN_SOURCES = new Set(["open", "high", "low", "close", "volume", "hl2", "hlc3", "ohlc4", "hlcc4"]);

/**
 * PINEOPT-02: an input's default written as a plain literal, and where; undefined
 * for anything computed. A source input's default may be a built-in name (`close`).
 */
function literalSpan(e: Expr, isSource: boolean): { line: number; col: number; len: number } | undefined {
  switch (e.k) {
    case "num": case "str": case "bool": case "color": return e.at;
    case "un": return e.at;
    case "ident": return isSource && BUILTIN_SOURCES.has(e.name) ? e.at : undefined;
    default: return undefined;
  }
}

function inferKind(v: PineValue): PineInputDef["type"] {
  if (typeof v === "boolean") return "bool";
  if (typeof v === "string") return "string";
  return Number.isInteger(v as number) ? "int" : "float";
}

function normaliseStyle(s: string): PinePlot["style"] {
  const v = s.toLowerCase();
  if (v.includes("histogram")) return "histogram";
  if (v.includes("column")) return "columns";
  if (v.includes("circle")) return "circles";
  if (v.includes("cross")) return "cross";
  if (v.includes("stepline")) return "stepline";
  if (v.includes("area")) return "area";
  return "line";
}

/** The market's fill rules (PINEFIX-01), from the backtest broker options. */
export function marketFromBroker(o: BrokerOptions): MarketFill {
  return {
    ...(o.halfSpread ? { halfSpread: o.halfSpread } : {}),
    ...(o.entryQtyStep !== undefined && o.entryQtyStep > 0 ? { entryQtyStep: o.entryQtyStep } : {}),
  };
}

/** Platform defaults for a strategy run, from the backtest broker options. */
export function settingsFromBroker(o: BrokerOptions): StrategySettings {
  const pct = o.qtyPctEquity ?? 0;
  return {
    initialCapital: o.initialCapital,
    pyramiding: 1,
    qtyType: pct > 0 ? "percent_of_equity" : "cash",
    qtyValue: pct > 0 ? pct : o.qtyCash,
    commissionType: "percent",
    commissionValue: o.commissionPct,
    slippageTicks: o.slippageTicks,
    tickSize: o.tickSize,
    processOrdersOnClose: o.fillOnBarClose ?? false,
    fillLimitsAssumption: 0,
  };
}
