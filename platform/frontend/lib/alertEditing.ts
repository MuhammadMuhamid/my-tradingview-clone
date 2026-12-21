/**
 * The form behind "edit this alert", for every family.
 *
 * Pure on purpose. The editor component renders these fields and calls these
 * functions; it holds no rules of its own. That matters because the same editor
 * opens from the Alerts page and from the chart sidebar, and two copies of
 * "which fields does an RSI alert have" is how one surface ends up silently
 * dropping a value the other saves.
 *
 * ── What a save sends ──────────────────────────────────────────────────────
 *
 * Only what actually CHANGED. The server merges a partial edit onto the row's
 * existing condition and re-validates the whole thing, so sending an unchanged
 * field would be noise — and sending all of them would make every save look
 * like a rewrite in the audit trail. It also means opening an editor and
 * pressing Save without touching anything is a no-op rather than a write.
 */
import {
  ADX_DEFAULTS, ALERT_HISTORY_BARS, BOLLINGER_DEFAULTS, DEFAULT_ALERT_FREQUENCY, FILTER_DEFAULTS,
  MACD_DEFAULTS, RSI_DEFAULTS, STOCHASTIC_DEFAULTS, SUPERTREND_DEFAULTS,
  type AlertFrequency, type AlertGate, type BollingerBand, type ConditionKind, type FilterSide,
  type MaAlert, type ObZone, type StAtrMethod, type StochasticTarget,
  type MaAlertMode, type MaAlertUpdate, type MacdTarget, type MaType,
  type PivotType, type PriceDirection, type RsiTarget, type SrSide,
} from "@/lib/api";
import type { Interval } from "@/lib/types";
import { isPivotType } from "@/lib/ta/core";
import { pivotPeriodFor } from "@/lib/native/levels";

/**
 * The gates a persisted alert already carries.
 *
 * Prefers the list. Falls back to the legacy fields for a row written before
 * it, where a gate counts as configured only when its whole rule is present —
 * matching the server's own reconstruction, because a length with no side is
 * not half a gate, it is no gate, and showing it as enabled would misreport
 * what the alert does.
 *
 * Lives here rather than in `AlertFiltersField` (which re-exports it) because
 * the editor form below is built from it, and a pure module must not reach
 * into a component file for its rules.
 */
export function filtersFromAlert(a: MaAlert): AlertGate[] {
  if (a.filters && a.filters.length > 0) return a.filters.map((g) => ({ ...g }));

  const gates: AlertGate[] = [];
  if (a.filterRsiLength !== null && a.filterRsiSide !== null) {
    gates.push({
      kind: "rsi",
      length: a.filterRsiLength,
      level: a.filterRsiLevel ?? FILTER_DEFAULTS.rsi.level,
      side: a.filterRsiSide as FilterSide,
    });
  }
  if (a.filterMaType !== null && a.filterMaLength !== null && a.filterMaSide !== null) {
    gates.push({
      kind: "ma",
      type: a.filterMaType,
      length: a.filterMaLength,
      side: a.filterMaSide as FilterSide,
    });
  }
  if (a.filterStPeriod !== null && a.filterStSide !== null) {
    gates.push({
      kind: "supertrend",
      period: a.filterStPeriod,
      multiplier: a.filterStMultiplier ?? FILTER_DEFAULTS.supertrend.multiplier,
      atrMethod: (a.filterStAtrMethod as StAtrMethod | null)
        ?? FILTER_DEFAULTS.supertrend.atrMethod,
      side: a.filterStSide as FilterSide,
    });
  }
  return gates;
}

/** Every timeframe the backend supports, in toolbar order. */
export const EDIT_INTERVALS: Interval[] = [
  "1m", "3m", "5m", "15m", "30m", "1h", "2h", "4h", "6h", "12h", "1d",
];

/**
 * Pivot periods an alert can watch (the backend's `PIVOT_ALERT_ANCHORS`).
 * Weekly (ISO week, Monday 00:00 UTC), Monthly, Quarterly and Yearly are folded
 * by the server from closed daily bars on the chart study's own UTC edges
 * (R26-D1), so an alert can watch what Pivot Points Standard draws on "Auto".
 */
export const PIVOT_ANCHORS: { id: string; label: string }[] = [
  { id: "1d", label: "Daily" },
  { id: "12h", label: "12 hours" },
  { id: "6h", label: "6 hours" },
  { id: "4h", label: "4 hours" },
  { id: "1w", label: "Weekly" },
  { id: "1M", label: "Monthly" },
  { id: "3M", label: "Quarterly" },
  { id: "12M", label: "Yearly" },
];

/** "Monthly" for "1M" — never shown as a bare "1M", which reads as one minute. */
export function pivotAnchorName(anchor: string | null | undefined): string {
  return PIVOT_ANCHORS.find((a) => a.id === anchor)?.label ?? anchor ?? "";
}

export const PIVOT_TYPES: PivotType[] = [
  "Traditional", "Fibonacci", "Classic", "Woodie", "Camarilla",
];

/**
 * The pivot type a new pivot alert starts on when nothing else says: the
 * Pivot Points Standard study's own default (TradingView's and the owner's
 * reference script's), so a default alert watches the levels a default study
 * draws. R25 COMPAT; was Fibonacci, which the study no longer defaults to.
 */
export const DEFAULT_PIVOT_ALERT_TYPE: PivotType = "Traditional";

const PERIOD_LABELS: Record<string, string> = {
  "1d": "Daily", "1w": "Weekly", "1M": "Monthly", "3M": "Quarterly", "12M": "Yearly",
};

/** What a new pivot alert starts on, and what to tell the user about it. */
export interface PivotAlertSeed {
  pivotType: PivotType;
  /** One of PIVOT_ANCHORS' ids. */
  anchor: string;
  /**
   * Set when the chart's Pivot Points Standard draws a period alerts cannot
   * watch (none since R26-D1 added the calendar anchors; kept for a study
   * period outside PIVOT_ANCHORS): the alert's levels are then NOT the lines
   * on the chart, and it says so.
   */
  notice: string | null;
}

/**
 * Seed a pivot alert from the chart's Pivot Points Standard study, or from
 * that study's defaults when none is applied.
 *
 * The type is copied. The anchor is the period the study actually DRAWS on
 * this chart (`pivotPeriodFor`, "Auto" resolved): kept when alerts can read
 * it, otherwise Daily plus a notice naming the difference — a pivot alert is
 * never silently watching levels other than the ones it appears to.
 */
export function pivotAlertSeed(
  study: { type?: unknown; anchor?: unknown } | null,
  chartIntervalMs: number,
): PivotAlertSeed {
  const pivotType = typeof study?.type === "string" && isPivotType(study.type)
    ? study.type : DEFAULT_PIVOT_ALERT_TYPE;
  const choice = typeof study?.anchor === "string" ? study.anchor : "auto";
  const drawn = pivotPeriodFor(choice, chartIntervalMs);
  if (PIVOT_ANCHORS.some((a) => a.id === drawn)) return { pivotType, anchor: drawn, notice: null };
  const period = PERIOD_LABELS[drawn] ?? drawn;
  const which = study
    ? `Pivot Points Standard on this chart draws ${period} pivots`
    : `Pivot Points Standard, added with its defaults, draws ${period} pivots here`;
  return {
    pivotType,
    anchor: "1d",
    notice: `${which}${choice === "auto" ? " (Pivots timeframe Auto)" : ""}. `
      + `Alerts cannot watch that period, so this alert watches Daily levels — `
      + `not the lines drawn on the chart.`,
  };
}

/** Fibonacci defines P and three levels either side — it has no R4/R5. */
const FIB_LEVELS = ["any", "P", "R1", "S1", "R2", "S2", "R3", "S3"];
const FULL_LEVELS = [
  "any", "P", "R1", "S1", "R2", "S2", "R3", "S3", "R4", "S4", "R5", "S5",
];

export const pivotLevelNames = (type: PivotType): string[] =>
  type === "Fibonacci" ? FIB_LEVELS : FULL_LEVELS;

/** What the editor's title calls this alert. */
export const ALERT_FAMILY_LABELS: Record<ConditionKind, string> = {
  price: "Price",
  ma: "Moving average",
  ma_vs_ma: "MA cross",
  sr_zone: "Support / resistance",
  pivot_level: "Pivot level",
  fib_level: "Auto Fib level",
  msb: "Market structure break",
  order_block: "Order block zone",
  liquidity_swing: "Liquidity swing level",
  rsi: "RSI",
  macd: "MACD",
  supertrend: "Supertrend",
  bollinger: "Bollinger band",
  stochastic: "Stochastic",
  adx: "ADX",
};

/** The modes each family can actually be evaluated with. */
export const MODE_LABELS: Record<MaAlertMode, string> = {
  touch: "Touches the level",
  cross_up: "Crosses above",
  cross_down: "Crosses below",
  near_above: "Approaches from above",
  near_below: "Approaches from below",
};

/**
 * What the condition dropdown calls a mode, for this family.
 *
 * Supertrend needs its own words: it does not cross anything, it changes
 * direction, and offering "crosses above" would describe an event this alert
 * does not watch. Everything else keeps the shared labels.
 */
export function modeLabel(kind: ConditionKind, mode: MaAlertMode): string {
  if (kind === "msb") {
    return mode === "cross_up" ? "Bullish break" : mode === "cross_down" ? "Bearish break" : "Either direction";
  }
  if (kind === "order_block") return "Price enters the zone";
  if (kind !== "supertrend") return MODE_LABELS[mode];
  return mode === "cross_down" ? "Flips down (Sell)" : "Flips up (Buy)";
}

/**
 * `rsi`, `macd`, `ma_vs_ma`, `stochastic` and `adx` are crosses of one series
 * against another, and `supertrend` is a direction change; the evaluator offers
 * no touch or band for any of them — showing those would be a control that
 * cannot do anything. `bollinger` compares PRICE against a band, so it keeps
 * the full set the MA family has.
 *
 * The server refuses the extra modes outright
 * (`backend/src/alerts/alertRequest.ts`), so offering them here produced a
 * dropdown whose entries were rejected on save.
 */
const CROSS_ONLY: readonly ConditionKind[] = [
  "rsi", "macd", "ma_vs_ma", "supertrend", "stochastic", "adx",
];

export const modesFor = (kind: ConditionKind): MaAlertMode[] =>
  // A structure break is an event in a direction; entering a zone is one event.
  kind === "msb" ? ["cross_up", "cross_down", "touch"]
  : kind === "order_block" ? ["touch"]
  : CROSS_ONLY.includes(kind)
    ? ["cross_up", "cross_down"]
    : ["near_above", "near_below", "touch", "cross_up", "cross_down"];

/** Whether the percentage approach band is meaningful for this state. */
export const usesBand = (kind: ConditionKind, mode: MaAlertMode): boolean =>
  (kind === "ma" || kind === "sr_zone" || kind === "pivot_level" || kind === "fib_level"
    || kind === "bollinger" || kind === "liquidity_swing") &&
  (mode === "near_above" || mode === "near_below");

/**
 * Whether this family supports the optional trend gates.
 *
 * All of them do. Kept as a function rather than deleted: the callers read
 * better for it, and if a family ever genuinely could not be gated this is the
 * one place that would say so.
 */
export const usesGates = (_kind: ConditionKind): boolean => true;

/**
 * Whether this alert is edited in the dialog that created it.
 *
 * C14: a price alert opens `PriceAlertModal` in its editing mode, so arming one
 * and changing it are the same dialog — the same Condition row, pick-from-
 * chart, gate list, Message and Notifications. Every other family still opens
 * `AlertEditor`, whose per-family rows are the only editor those families have.
 * Both the Alerts page and the chart's rail route through this one predicate,
 * so the two entry points cannot disagree about which dialog an alert gets.
 */
export const editsInPriceDialog = (alert: Pick<MaAlert, "conditionKind">): boolean =>
  alert.conditionKind === "price";

export interface AlertEditForm {
  symbol: string;
  timeframe: Interval;
  frequency: AlertFrequency;
  cooldownMin: number;
  note: string;
  enabled: boolean;
  mode: MaAlertMode;
  /** Kept as text so a half-typed decimal is not rewritten under the cursor. */
  targetPrice: string;
  priceDirection: PriceDirection;
  maType: MaType;
  maLength: number;
  ma2Type: MaType;
  ma2Length: number;
  nearMinPct: number;
  nearMaxPct: number;
  srSide: SrSide;
  pivotLength: number;
  invalidation: "close" | "wick";
  pivotType: PivotType;
  levelName: string;
  anchor: string;
  fibLevel: number;
  fibDeviation: number;
  fibDepth: number;
  fibReverse: boolean;
  msbZigzagLength: number;
  msbFibFactor: number;
  obZone: ObZone;
  lsLength: number;
  lsArea: "wick" | "full";
  lsSide: "high" | "low" | "either";
  rsiLength: number;
  rsiTarget: RsiTarget;
  rsiLevel: number;
  rsiMaLength: number;
  macdFast: number;
  macdSlow: number;
  macdSignal: number;
  macdTarget: MacdTarget;
  stPeriod: number;
  stMultiplier: number;
  stAtrMethod: StAtrMethod;
  bbLength: number;
  bbMult: number;
  bbBand: BollingerBand;
  bbMaType: MaType;
  stochKLength: number;
  stochKSmooth: number;
  stochDSmooth: number;
  stochTarget: StochasticTarget;
  stochLevel: number;
  adxDiLength: number;
  adxSmoothing: number;
  adxLevel: number;
  /**
   * The "only fire when" gates, as the LIST every create dialog edits.
   *
   * This was thirteen fields — one RSI, one moving-average and one Supertrend
   * gate, each on the alert's own timeframe — so the editor could neither show
   * two gates of one kind nor a gate on another timeframe. Worse, for a row
   * that carries the list, the server describes its gates BY the list and
   * ignores the legacy flags, so a gate switched on here showed as saved and
   * never applied.
   */
  gates: AlertGate[];
}

/** Default swing length for support/resistance; mirrors DEFAULT_SR_OPTIONS. */
const DEFAULT_SR_PIVOT_LENGTH = 5;

/**
 * Load a persisted alert into the form.
 *
 * Columns that belong to another family are null on this row, so every one of
 * them falls back to the same default the creation dialog would have offered.
 * That is deliberate: the fallback is never SAVED unless the user edits that
 * family's field, because `alertEditRequest` only sends what changed.
 */
export function alertEditForm(alert: MaAlert): AlertEditForm {
  return {
    symbol: alert.symbol,
    timeframe: alert.timeframe,
    frequency: alert.frequency,
    cooldownMin: alert.cooldownMin,
    note: alert.note ?? "",
    enabled: alert.enabled,
    mode: alert.mode ?? "cross_up",
    targetPrice: alert.targetPrice === null ? "" : String(alert.targetPrice),
    priceDirection: alert.priceDirection ?? "either",
    maType: alert.maType ?? "ema",
    maLength: alert.maLength ?? 200,
    ma2Type: alert.ma2Type ?? "sma",
    ma2Length: alert.ma2Length ?? 200,
    nearMinPct: alert.nearMinPct,
    nearMaxPct: alert.nearMaxPct,
    srSide: alert.srSide ?? "either",
    pivotLength: alert.srPivotLength ?? DEFAULT_SR_PIVOT_LENGTH,
    invalidation: alert.srInvalidation === "wick" ? "wick" : "close",
    pivotType: alert.pivotType ?? DEFAULT_PIVOT_ALERT_TYPE,
    levelName: alert.pivotLevelName ?? "any",
    anchor: alert.pivotAnchor ?? "1d",
    fibLevel: alert.fibLevel ?? 0.618,
    fibDeviation: alert.fibDeviation ?? 3,
    fibDepth: alert.fibDepth ?? 30,
    fibReverse: alert.fibReverse ?? false,
    msbZigzagLength: alert.msbZigzagLength ?? 9,
    msbFibFactor: alert.msbFibFactor ?? 0.33,
    obZone: alert.obZone ?? "any",
    lsLength: alert.lsLength ?? 20,
    lsArea: alert.lsArea === "wick" ? "wick" : "full",
    lsSide: alert.lsSide ?? "either",
    rsiLength: alert.rsiLength ?? RSI_DEFAULTS.length,
    // Every MA target is carried through. Reading only "sma" here once meant
    // an EMA alert opened in the editor came back as "level" and a plain Save
    // would have rewritten it into a different alert.
    rsiTarget: alert.indicatorTarget === "sma" || alert.indicatorTarget === "ema"
      ? alert.indicatorTarget : "level",
    rsiLevel: alert.rsiLevel ?? RSI_DEFAULTS.level,
    rsiMaLength: alert.rsiMaLength ?? RSI_DEFAULTS.maLength,
    macdFast: alert.macdFast ?? MACD_DEFAULTS.fast,
    macdSlow: alert.macdSlow ?? MACD_DEFAULTS.slow,
    macdSignal: alert.macdSignal ?? MACD_DEFAULTS.signal,
    macdTarget: alert.indicatorTarget === "zero" ? "zero" : "signal",
    stPeriod: alert.stPeriod ?? SUPERTREND_DEFAULTS.period,
    stMultiplier: alert.stMultiplier ?? SUPERTREND_DEFAULTS.multiplier,
    stAtrMethod: (alert.stAtrMethod as StAtrMethod | null) ?? SUPERTREND_DEFAULTS.atrMethod,
    bbLength: alert.bbLength ?? BOLLINGER_DEFAULTS.length,
    bbMult: alert.bbMult ?? BOLLINGER_DEFAULTS.mult,
    bbBand: (alert.bbBand as BollingerBand | null) ?? BOLLINGER_DEFAULTS.band,
    bbMaType: alert.bbMaType ?? BOLLINGER_DEFAULTS.maType,
    stochKLength: alert.stochKLength ?? STOCHASTIC_DEFAULTS.kLength,
    stochKSmooth: alert.stochKSmooth ?? STOCHASTIC_DEFAULTS.kSmooth,
    stochDSmooth: alert.stochDSmooth ?? STOCHASTIC_DEFAULTS.dSmooth,
    stochTarget: alert.indicatorTarget === "level" ? "level" : "signal",
    stochLevel: alert.stochLevel ?? STOCHASTIC_DEFAULTS.level,
    adxDiLength: alert.adxDiLength ?? ADX_DEFAULTS.diLength,
    adxSmoothing: alert.adxSmoothing ?? ADX_DEFAULTS.smoothing,
    adxLevel: alert.adxLevel ?? ADX_DEFAULTS.level,
    gates: filtersFromAlert(alert),
  };
}

/**
 * What the user must fix before the server would refuse it.
 *
 * Deliberately a SUBSET of the server's rules, not a replacement: the server
 * validates every one of these again, plus the ones only it can check. These
 * exist so an obvious mistake is named beside the field rather than returned as
 * a 400 after a round trip.
 */
export function validateAlertForm(
  kind: ConditionKind, form: AlertEditForm
): string | null {
  if (!/^[A-Z0-9]{2,24}$/.test(form.symbol.trim().toUpperCase())) {
    return "Symbol must be 2–24 letters or digits, e.g. BTCUSDT.";
  }
  if (!Number.isInteger(form.cooldownMin) || form.cooldownMin < 0) {
    return "Cooldown must be a whole number of minutes, or 0 for none.";
  }
  if (usesBand(kind, form.mode) && !(form.nearMaxPct > form.nearMinPct)) {
    return "The far edge of the band must be larger than the near edge.";
  }
  if (kind === "price") {
    const target = Number(form.targetPrice);
    if (!Number.isFinite(target) || target <= 0) return "Enter a price above zero.";
  }
  if (kind === "ma" || kind === "ma_vs_ma") {
    if (!isLength(form.maLength)) return "MA length must be a whole number from 1 to 1000.";
  }
  if (kind === "ma_vs_ma") {
    if (!isLength(form.ma2Length)) return "The second MA length must be from 1 to 1000.";
    if (form.maType === form.ma2Type && form.maLength === form.ma2Length) {
      return "The two moving averages must differ, or they can never cross.";
    }
  }
  if (kind === "sr_zone") {
    if (!Number.isInteger(form.pivotLength) || form.pivotLength < 2 || form.pivotLength > 100) {
      return "Swing length must be a whole number from 2 to 100.";
    }
  }
  if (kind === "fib_level") {
    if (!(Number.isFinite(form.fibDeviation) && form.fibDeviation >= 0 && form.fibDeviation <= 100)) {
      return "Deviation must be a number from 0 to 100.";
    }
    if (!Number.isInteger(form.fibDepth) || form.fibDepth < 2 || form.fibDepth > 500) {
      return "Depth must be a whole number from 2 to 500.";
    }
  }
  if (kind === "msb" || kind === "order_block") {
    if (!Number.isInteger(form.msbZigzagLength) || form.msbZigzagLength < 1 || form.msbZigzagLength > 500) {
      return "ZigZag length must be a whole number from 1 to 500.";
    }
    if (!(Number.isFinite(form.msbFibFactor) && form.msbFibFactor >= 0 && form.msbFibFactor <= 1)) {
      return "Fib factor must be a number from 0 to 1.";
    }
  }
  if (kind === "liquidity_swing"
    && (!Number.isInteger(form.lsLength) || form.lsLength < 1 || form.lsLength > 500)) {
    return "Pivot lookback must be a whole number from 1 to 500.";
  }
  if (kind === "pivot_level" && !pivotLevelNames(form.pivotType).includes(form.levelName)) {
    return `${form.pivotType} pivots do not define ${form.levelName}.`;
  }
  if (kind === "rsi") {
    if (!isLength(form.rsiLength)) return "RSI length must be a whole number from 1 to 1000.";
    if (form.rsiTarget === "level" && !(form.rsiLevel > 0 && form.rsiLevel < 100)) {
      return "RSI level must be between 0 and 100 — the oscillator cannot leave that range.";
    }
    if (form.rsiTarget !== "level" && !isLength(form.rsiMaLength)) {
      return "The RSI moving-average length must be from 1 to 1000.";
    }
  }
  if (kind === "macd") {
    for (const value of [form.macdFast, form.macdSlow, form.macdSignal]) {
      if (!isLength(value)) return "MACD lengths must be whole numbers from 1 to 1000.";
    }
    if (form.macdFast >= form.macdSlow) {
      return "Fast length must be below slow length, or the oscillator's sign inverts.";
    }
  }
  if (kind === "supertrend") {
    if (!isLength(form.stPeriod)) {
      return "The ATR period must be a whole number from 1 to 1000.";
    }
    if (!isMultiplier(form.stMultiplier)) return MULTIPLIER_MESSAGE;
  }
  if (kind === "bollinger") {
    if (!isLength(form.bbLength) || form.bbLength < 2) {
      return "Bollinger length must be a whole number from 2 to 1000.";
    }
    if (!isMultiplier(form.bbMult)) return MULTIPLIER_MESSAGE;
  }
  if (kind === "stochastic") {
    for (const value of [form.stochKLength, form.stochKSmooth, form.stochDSmooth]) {
      if (!isLength(value)) return "Stochastic lengths must be whole numbers from 1 to 1000.";
    }
    if (form.stochTarget === "level" && !(form.stochLevel > 0 && form.stochLevel < 100)) {
      return "The Stochastic level must be between 0 and 100 — %K cannot leave that range.";
    }
  }
  if (kind === "adx") {
    for (const value of [form.adxDiLength, form.adxSmoothing]) {
      if (!isLength(value)) return "ADX lengths must be whole numbers from 1 to 1000.";
    }
    if (!(form.adxLevel > 0 && form.adxLevel < 100)) {
      return "The ADX level must be between 0 and 100.";
    }
  }
  /*
   * And the combination the per-field bounds cannot see.
   *
   * Every length above is checked at 1..1000 independently, but the runner
   * evaluates against a fixed window of bars. Lengths that individually pass
   * can together need more history than the runner ever loads, which produces
   * an alert that looks armed on the list and can never warm up. The server
   * refuses the same combinations; this exists so the number is named beside
   * the field rather than returned as a 400.
   */
  const need = warmupBars(kind, form);
  if (need > ALERT_HISTORY_BARS) {
    return `These lengths need ${need} bars of history and the alert runner keeps ` +
      `${ALERT_HISTORY_BARS}. Reduce them, or the alert can never warm up.`;
  }
  if (usesGates(kind)) {
    for (const gate of form.gates) {
      const problem = gateProblem(gate);
      if (problem) return problem;
    }
  }
  return null;
}

/** The first thing wrong with one gate, in the words its own row uses. */
function gateProblem(gate: AlertGate): string | null {
  switch (gate.kind) {
    case "rsi":
      if (!isLength(gate.length)) return "The RSI filter length must be from 1 to 1000.";
      if (!(gate.level > 0 && gate.level < 100)) {
        return "The RSI filter level must be between 0 and 100.";
      }
      return null;
    case "rsi_ma":
      if (!isLength(gate.length) || !isLength(gate.maLength)) {
        return "The RSI-versus-MA filter lengths must be from 1 to 1000.";
      }
      return null;
    case "ma":
      return isLength(gate.length) ? null
        : "The moving-average filter length must be from 1 to 1000.";
    case "supertrend":
      if (!isLength(gate.period)) return "The Supertrend filter ATR period must be from 1 to 1000.";
      return isMultiplier(gate.multiplier) ? null : MULTIPLIER_MESSAGE;
    case "macd":
      for (const value of [gate.fastLength, gate.slowLength, gate.signalLength]) {
        if (!isLength(value)) return "The MACD filter lengths must be from 1 to 1000.";
      }
      return gate.fastLength < gate.slowLength ? null
        : "The MACD filter's fast length must be below its slow length.";
    case "sr_touch":
      if (!(Number.isInteger(gate.pivotLength) && gate.pivotLength >= 3 && gate.pivotLength <= 50)) {
        return "The S/R touch pivot length must be from 3 to 50.";
      }
      if (!(gate.breakVolumeThreshold >= 0.1 && gate.breakVolumeThreshold <= 2)) {
        return "The S/R touch break volume threshold must be from 0.1 to 2.";
      }
      if (!(Number.isInteger(gate.lookback) && gate.lookback >= 1 && gate.lookback <= 500)) {
        return "The S/R touch lookback must be from 1 to 500 bars.";
      }
      return Number.isFinite(gate.tolerancePct) && gate.tolerancePct >= 0 && gate.tolerancePct <= 10
        ? null : "The S/R touch tolerance must be from 0 to 10%.";
  }
}

const isLength = (v: number): boolean => Number.isInteger(v) && v >= 1 && v <= 1000;

/**
 * A Supertrend multiplier that can actually produce a flip.
 *
 * At or below zero the bands collapse onto the midpoint or swap, so the trend
 * flips on nearly every bar; far above, the band is wider than any move the
 * market makes and it never flips at all. Both are alerts that look armed and
 * are useless, in opposite directions.
 */
const isMultiplier = (v: number): boolean => Number.isFinite(v) && v > 0 && v <= 100;
const MULTIPLIER_MESSAGE =
  "The ATR multiplier must be greater than 0 and at most 100.";

/**
 * The PATCH body for this edit: the keys whose value differs from the alert as
 * the server currently holds it, and nothing else.
 *
 * `conditionKind` is always sent. It changes nothing — the server refuses any
 * value but the row's own — and that is exactly what makes it useful: an editor
 * opened on a stale list cannot save an RSI form onto a row that has since
 * become something else.
 */
export function alertEditRequest(
  alert: MaAlert, form: AlertEditForm
): MaAlertUpdate {
  const body: MaAlertUpdate = { conditionKind: alert.conditionKind };
  const set = <K extends keyof MaAlertUpdate>(
    key: K, next: MaAlertUpdate[K], current: unknown
  ): void => {
    if (next !== current) body[key] = next;
  };

  set("symbol", form.symbol.trim().toUpperCase(), alert.symbol);
  set("timeframe", form.timeframe, alert.timeframe);
  set("frequency", form.frequency, alert.frequency);
  set("cooldownMin", form.cooldownMin, alert.cooldownMin);
  set("enabled", form.enabled, alert.enabled);
  // "" and null both mean "no note"; only a real change is worth sending.
  const note = form.note.trim() === "" ? null : form.note;
  if (note !== (alert.note === "" ? null : alert.note)) body.note = note;

  // Gates are editable on every family, so they are handled once outside the
  // switch. A per-family call is a line a new family can silently omit — which
  // presents as a gate the editor shows, lets you change, and never saves.
  setGates(body, form, alert);

  switch (alert.conditionKind) {
    case "price":
      set("targetPrice", Number(form.targetPrice), alert.targetPrice);
      set("priceDirection", form.priceDirection, alert.priceDirection);
      break;
    case "ma":
      set("maType", form.maType, alert.maType);
      set("maLength", form.maLength, alert.maLength);
      set("mode", form.mode, alert.mode);
      setBand(body, form, alert);
      break;
    case "ma_vs_ma":
      set("maType", form.maType, alert.maType);
      set("maLength", form.maLength, alert.maLength);
      set("ma2Type", form.ma2Type, alert.ma2Type);
      set("ma2Length", form.ma2Length, alert.ma2Length);
      set("mode", form.mode, alert.mode);
      break;
    case "sr_zone":
      set("srSide", form.srSide, alert.srSide);
      set("pivotLength", form.pivotLength, alert.srPivotLength);
      set("invalidation", form.invalidation, alert.srInvalidation);
      set("mode", form.mode, alert.mode);
      setBand(body, form, alert);
      break;
    case "msb":
      set("msbZigzagLength", form.msbZigzagLength, alert.msbZigzagLength);
      set("msbFibFactor", form.msbFibFactor, alert.msbFibFactor);
      set("mode", form.mode, alert.mode);
      break;
    case "order_block":
      set("msbZigzagLength", form.msbZigzagLength, alert.msbZigzagLength);
      set("msbFibFactor", form.msbFibFactor, alert.msbFibFactor);
      set("obZone", form.obZone, alert.obZone);
      break;
    case "liquidity_swing":
      set("lsLength", form.lsLength, alert.lsLength);
      set("lsArea", form.lsArea, alert.lsArea);
      set("lsSide", form.lsSide, alert.lsSide);
      set("mode", form.mode, alert.mode);
      setBand(body, form, alert);
      break;
    case "fib_level":
      set("fibLevel", form.fibLevel, alert.fibLevel);
      set("fibDeviation", form.fibDeviation, alert.fibDeviation);
      set("fibDepth", form.fibDepth, alert.fibDepth);
      set("fibReverse", form.fibReverse, alert.fibReverse);
      set("mode", form.mode, alert.mode);
      setBand(body, form, alert);
      break;
    case "pivot_level":
      set("pivotType", form.pivotType, alert.pivotType);
      set("levelName", form.levelName, alert.pivotLevelName);
      set("anchor", form.anchor, alert.pivotAnchor);
      set("mode", form.mode, alert.mode);
      setBand(body, form, alert);
      break;
    case "rsi":
      set("rsiLength", form.rsiLength, alert.rsiLength);
      set("target", form.rsiTarget, alert.indicatorTarget);
      set("rsiLevel", form.rsiLevel, alert.rsiLevel);
      set("rsiMaLength", form.rsiMaLength, alert.rsiMaLength);
      set("mode", form.mode, alert.mode);
      break;
    case "macd":
      set("macdFast", form.macdFast, alert.macdFast);
      set("macdSlow", form.macdSlow, alert.macdSlow);
      set("macdSignal", form.macdSignal, alert.macdSignal);
      set("target", form.macdTarget, alert.indicatorTarget);
      set("mode", form.mode, alert.mode);
      break;
    case "supertrend":
      set("stPeriod", form.stPeriod, alert.stPeriod);
      set("stMultiplier", form.stMultiplier, alert.stMultiplier);
      set("stAtrMethod", form.stAtrMethod, alert.stAtrMethod);
      set("mode", form.mode, alert.mode);
      break;
    case "bollinger":
      set("bbLength", form.bbLength, alert.bbLength);
      set("bbMult", form.bbMult, alert.bbMult);
      set("bbBand", form.bbBand, alert.bbBand);
      set("bbMaType", form.bbMaType, alert.bbMaType);
      set("mode", form.mode, alert.mode);
      setBand(body, form, alert);
      break;
    case "stochastic":
      set("stochKLength", form.stochKLength, alert.stochKLength);
      set("stochKSmooth", form.stochKSmooth, alert.stochKSmooth);
      set("stochDSmooth", form.stochDSmooth, alert.stochDSmooth);
      set("target", form.stochTarget, alert.indicatorTarget);
      set("stochLevel", form.stochLevel, alert.stochLevel);
      set("mode", form.mode, alert.mode);
      break;
    case "adx":
      set("adxDiLength", form.adxDiLength, alert.adxDiLength);
      set("adxSmoothing", form.adxSmoothing, alert.adxSmoothing);
      set("adxLevel", form.adxLevel, alert.adxLevel);
      set("mode", form.mode, alert.mode);
      break;
  }
  return body;
}

function setBand(body: MaAlertUpdate, form: AlertEditForm, alert: MaAlert): void {
  if (form.nearMinPct !== alert.nearMinPct) body.nearMinPct = form.nearMinPct;
  if (form.nearMaxPct !== alert.nearMaxPct) body.nearMaxPct = form.nearMaxPct;
}

/**
 * The gate list, sent whole when it changed and not at all when it did not.
 *
 * Whole, because the server REPLACES the list rather than merging it — so the
 * list sent is exactly the gates the alert will have, and removing the last
 * one is an explicit `[]` rather than an omission that would leave the row's
 * own gates applying while the editor showed none. Sending the list also
 * retires a legacy row's single-gate columns, which the server drops in the
 * same write. Not at all when unchanged, so an untouched Save stays a no-op.
 */
function setGates(body: MaAlertUpdate, form: AlertEditForm, alert: MaAlert): void {
  if (JSON.stringify(form.gates) !== JSON.stringify(filtersFromAlert(alert))) {
    body.filters = form.gates.map((gate) => ({ ...gate }));
  }
}

/**
 * How many bars this configuration must see before it produces a first value.
 *
 * Mirrors `warmupBars` on the server, which refuses the same combinations. Only
 * the families whose warm-up can OUTRUN the window are counted; a single length
 * capped at 1000 always fits, so `ma`, `rsi` and the rest return 0 rather than
 * a number nothing reads.
 */
export function warmupBars(kind: ConditionKind, form: AlertEditForm): number {
  switch (kind) {
    case "macd":
      // The signal line is an EMA of the MACD line, so the two stack.
      return form.macdSlow + form.macdSignal;
    case "stochastic":
      // %K needs its window and its smoothing; %D smooths %K again.
      return form.stochKLength + form.stochKSmooth + form.stochDSmooth;
    case "adx":
      // DI needs `diLength`, and DX is then smoothed over `smoothing` bars.
      return form.adxDiLength + form.adxSmoothing;
    default:
      return 0;
  }
}

/** Whether this edit would actually write anything. */
export const hasAlertChanges = (body: MaAlertUpdate): boolean =>
  Object.keys(body).some((key) => key !== "conditionKind");

/**
 * Whether an edit moved the alert out of what the list is currently showing.
 *
 * The Alerts page uses it to say so, because an edited alert vanishing from a
 * filtered list looks exactly like a failed save.
 */
export const leavesFilteredView = (
  before: MaAlert, after: MaAlert, visible: (alert: MaAlert) => boolean
): boolean => visible(before) && !visible(after);

/** Unchanged default, re-exported so the editor need not import two modules. */
export { DEFAULT_ALERT_FREQUENCY };
