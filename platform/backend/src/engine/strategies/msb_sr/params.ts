/**
 * Inputs of `msb_sr`: MSB break + VWAP/50 EMA confirmation, optional
 * validated-support test, daily Fibonacci pivot targets. See index.ts.
 */
import type { StrategyParams } from "../../../types/strategy";
import type { Interval } from "../../../types/market";

export const ENTRY_MODES = ["confirmed", "early"] as const;
export const ENTRY_TYPES = ["msb", "sr", "support"] as const;
export const TP_MODES = ["pct", "pivot", "nearest"] as const;
export const SL_MODES = ["vwap", "ema50", "lower", "pivot", "swing", "msb_atr", "atr", "support", "support_atr"] as const;
export const SUPPORT_CONFIRMS = ["none", "bullish", "vwap"] as const;

export const MSB_SR_DEFAULTS = {
  zigzag_len: 10,
  fib_factor: 0.33,
  /** "confirmed": the bar the MSB indicator flips; "early": first close above the level it needs. */
  entry_mode: "confirmed",
  /**
   * "msb": every MSB; "sr": only an MSB that follows a validated support test;
   * "support": buy the validated support test itself, no MSB needed.
   */
  entry_type: "msb",
  /** For "support" entries, what the test candle must also show: nothing, a green candle, or a close above VWAP. */
  support_confirm: "none",
  /** After an MSB, how many 15m bars (the break bar included) may pass before a close above VWAP and the 50 EMA. */
  arm_bars: 8,
  ema_fast: 50,
  ema_regime: 200,

  // Support & resistance (Flux-style pivot zones on 15m, 1h and 4h).
  sr_pivot_len: 15,
  /** Earlier retests a support must have survived to count as validated. */
  sr_min_prior_tests: 1,
  /** How many 15m bars before the MSB the support test may be. */
  sr_window_bars: 32,
  sr_use_15m: true,
  sr_use_1h: true,
  sr_use_4h: true,

  // Targets. Below the 200 EMA: TP1 2% / 80%, TP2 3%. Above: TP1 3% / 75%, TP2 5%.
  tp_mode: "pct",
  tp1_pct_below: 2,
  tp1_size_below: 80,
  tp2_pct_below: 3,
  tp1_pct_above: 3,
  tp1_size_above: 75,
  tp2_pct_above: 5,
  /** A pivot this close above entry is ignored as a target (fees would eat it). */
  pivot_min_gap_pct: 0.5,
  /** Move the stop to the entry price once TP1 has filled. */
  be_after_tp1: true,

  // Stop before TP1.
  sl_mode: "vwap",
  /** Distance below the VWAP / EMA / pivot / swing-low level. */
  sl_buffer_pct: 0.5,
  sl_atr_len: 14,
  sl_atr_mult: 1,
  /** `atr` stop distance in ATRs below entry. */
  sl_atr_dist: 1.5,

  qty_cash: 1000,
  qty_pct_equity: 0,
  fill_bar_close: false,
};

export type MsbSrParams = {
  [K in keyof typeof MSB_SR_DEFAULTS]: (typeof MSB_SR_DEFAULTS)[K] extends number ? number
    : (typeof MSB_SR_DEFAULTS)[K] extends boolean ? boolean : string;
};

const num = (v: unknown, d: number): number => {
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
  return Number.isFinite(n) ? n : d;
};
const bool = (v: unknown, d: boolean): boolean =>
  typeof v === "boolean" ? v : typeof v === "string" ? v === "true" : d;

const oneOf = (name: string, v: string, allowed: readonly string[]): void => {
  if (!allowed.includes(v)) throw new Error(`${name} must be one of ${allowed.join(", ")}, got ${JSON.stringify(v)}`);
};

export function resolveParams(raw: StrategyParams): MsbSrParams {
  const out: Record<string, number | string | boolean> = { ...MSB_SR_DEFAULTS };
  const got = raw as Record<string, unknown>;
  for (const [key, def] of Object.entries(MSB_SR_DEFAULTS)) {
    const v = got[key];
    if (v === undefined || v === null) continue;
    out[key] = typeof def === "number" ? num(v, def) : typeof def === "boolean" ? bool(v, def) : String(v);
  }
  const p = out as unknown as MsbSrParams;
  oneOf("entry_mode", p.entry_mode, ENTRY_MODES);
  oneOf("entry_type", p.entry_type, ENTRY_TYPES);
  oneOf("tp_mode", p.tp_mode, TP_MODES);
  oneOf("sl_mode", p.sl_mode, SL_MODES);
  oneOf("support_confirm", p.support_confirm, SUPPORT_CONFIRMS);
  if ((p.sl_mode === "support" || p.sl_mode === "support_atr") && p.entry_type !== "support") {
    throw new Error(`sl_mode "${p.sl_mode}" needs entry_type "support"`);
  }
  for (const k of ["tp1_size_below", "tp1_size_above"] as const) {
    if (!(p[k] > 0 && p[k] <= 100)) throw new Error(`${k} must be above 0 and at most 100`);
  }
  if (!(p.zigzag_len >= 1)) throw new Error("zigzag_len must be at least 1");
  if (!(p.arm_bars >= 1)) throw new Error("arm_bars must be at least 1");
  return p;
}

export interface FeedNeed { symbol: string | null; interval: Interval; warmupBars: number }

export function requiredFeeds(p: MsbSrParams, chartTf: Interval): FeedNeed[] {
  const needs: FeedNeed[] = [{ symbol: null, interval: chartTf, warmupBars: Math.max(p.ema_regime * 5, 1500) }];
  if (p.sr_use_1h && chartTf !== "1h") needs.push({ symbol: null, interval: "1h", warmupBars: 600 });
  if (p.sr_use_4h && chartTf !== "4h") needs.push({ symbol: null, interval: "4h", warmupBars: 300 });
  return needs;
}

export const MSB_SR_STRATEGY_PARAMS = MSB_SR_DEFAULTS as unknown as StrategyParams;
