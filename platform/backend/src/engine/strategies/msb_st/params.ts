/** Inputs, defaults and feed needs of `msb_st`. See index.ts for the rules. */
import type { StrategyParams } from "../../../types/strategy";
import type { Interval } from "../../../types/market";
import { pineTfToInterval } from "../../mtf";

export const SL_MODES = ["stop", "close", "ema_atr", "msb_line", "pct"] as const;
export const ENTRY_MODES = ["confirmed", "early"] as const;

export const MSB_ST_DEFAULTS = {
  /**
   * "confirmed": the bar the indicator flips to bullish (it needs the new swing
   * high confirmed by a pullback, so it is late). "early": the first close
   * above the level that flip would require — the old swing high plus the Fib
   * margin — which is where the drawn MSB line is crossed on the chart.
   */
  entry_mode: "confirmed",
  zigzag_len: 20,
  fib_factor: 0.33,
  st_tf: "240",
  st_period: 10,
  st_mult: 3,
  /** Supertrend ATR: true = RMA ATR (the TradingView default), false = SMA of TR. */
  st_change_atr: true,
  /**
   * Read the Supertrend from the FORMING higher-timeframe candle as of each
   * chart close (what a live chart shows), instead of only from closed ones.
   * Not a lookahead: the forming candle is built from chart bars that have
   * already closed.
   */
  st_live: false,
  sl_ema_len: 50,
  /** Also require the signal bar to close above the stop EMA (50). */
  entry_above_ema: false,
  sl_buffer_pct: 0,
  sl_mode: "stop",
  /** ATR used by the `ema_atr` and `msb_line` stops. */
  sl_atr_len: 14,
  sl_atr_mult: 1,
  /** `pct` stop: a fixed stop this far below the entry. */
  sl_pct: 3,
  tp1_pct: 2.5,
  tp1_size: 50,
  trail_ema_len: 21,
  trail_after_tp1: true,
  qty_cash: 1000,
  qty_pct_equity: 0,
  fill_bar_close: false,
};

export type MsbStParams = {
  [K in keyof typeof MSB_ST_DEFAULTS]: (typeof MSB_ST_DEFAULTS)[K] extends number ? number
    : (typeof MSB_ST_DEFAULTS)[K] extends boolean ? boolean : string;
};

/** The two systems the user asked for. */
export const MSB_ST_PRESETS: Record<string, Partial<MsbStParams>> = {
  zz20: { zigzag_len: 20 },
  zz10: { zigzag_len: 10 },
};

const num = (v: unknown, d: number): number => {
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
  return Number.isFinite(n) ? n : d;
};
const bool = (v: unknown, d: boolean): boolean =>
  typeof v === "boolean" ? v : typeof v === "string" ? v === "true" : d;

export function resolveParams(raw: StrategyParams): MsbStParams {
  const out: Record<string, number | string | boolean> = { ...MSB_ST_DEFAULTS };
  const got = raw as Record<string, unknown>;
  for (const [key, def] of Object.entries(MSB_ST_DEFAULTS)) {
    const v = got[key];
    if (v === undefined || v === null) continue;
    out[key] = typeof def === "number" ? num(v, def) : typeof def === "boolean" ? bool(v, def) : String(v);
  }
  const p = out as unknown as MsbStParams;
  if (!(SL_MODES as readonly string[]).includes(p.sl_mode)) {
    throw new Error(`sl_mode must be one of ${SL_MODES.join(", ")}, got ${JSON.stringify(p.sl_mode)}`);
  }
  if (!(ENTRY_MODES as readonly string[]).includes(p.entry_mode)) {
    throw new Error(`entry_mode must be "confirmed" or "early", got ${JSON.stringify(p.entry_mode)}`);
  }
  if (!(p.tp1_size > 0 && p.tp1_size <= 100)) throw new Error("tp1_size must be above 0 and at most 100");
  if (!(p.zigzag_len >= 1)) throw new Error("zigzag_len must be at least 1");
  return p;
}

export interface FeedNeed { symbol: string | null; interval: Interval; warmupBars: number }

/** Supertrend ratchets on its own history, so it gets a long warmup. */
const ST_WARMUP_BARS = 500;

export function requiredFeeds(p: MsbStParams, chartTf: Interval): FeedNeed[] {
  const chartWarmup = Math.max(p.sl_ema_len, p.trail_ema_len) * 6 + p.zigzag_len * 20;
  const htf = pineTfToInterval(String(p.st_tf), chartTf);
  const needs: FeedNeed[] = [{ symbol: null, interval: chartTf, warmupBars: chartWarmup }];
  if (htf !== chartTf) needs.push({ symbol: null, interval: htf, warmupBars: ST_WARMUP_BARS });
  else needs[0]!.warmupBars = Math.max(chartWarmup, ST_WARMUP_BARS);
  return needs;
}
