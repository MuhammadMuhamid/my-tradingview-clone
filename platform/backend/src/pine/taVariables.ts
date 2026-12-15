/**
 * Pine's built-in `ta.*` VARIABLES (`ta.obv`, `ta.accdist`, …).
 *
 * These are series the runtime computes on every bar from OHLCV alone — no
 * script arguments, no call site — so they are computed once per run over the
 * whole feed and read by bar index. Each one is the formula from its entry in
 * the Pine v5/v6 reference ("the same on pine"), with `ta.cum` treating na as
 * 0 exactly as Pine's does. Where core.ts has a native study of the same name
 * its warm-up differs (it starts the cumulative line at the second bar, or
 * reports na through a data gap), so these do not call it.
 *
 * Pine has no infinities: a ratio whose denominator is 0 (a bar with no range,
 * or no volume) is na here.
 */
import type { Bars } from "../engine/mtf";
import { vwap as coreVwap } from "../ta/core";

export const TA_VARIABLES = [
  "ta.accdist", "ta.iii", "ta.nvi", "ta.obv", "ta.pvi", "ta.pvt", "ta.vwap", "ta.wad", "ta.wvad",
] as const;
export type TaVariable = (typeof TA_VARIABLES)[number];
export const isTaVariable = (p: string): p is TaVariable => (TA_VARIABLES as readonly string[]).includes(p);

const finite = (v: number): number => (Number.isFinite(v) ? v : NaN);

/** ta.cum: running sum with na contributing 0. */
function cum(values: (i: number) => number, n: number): number[] {
  const out = new Array<number>(n);
  let acc = 0;
  for (let i = 0; i < n; i++) {
    const v = values(i);
    if (!Number.isNaN(v)) acc += v;
    out[i] = acc;
  }
  return out;
}

/** ta.nvi / ta.pvi — the index moves only on bars where volume fell / rose. */
function volumeIndex(b: Bars, onRise: boolean): number[] {
  const out = new Array<number>(b.length);
  let prevIdx = NaN;
  for (let i = 0; i < b.length; i++) {
    // prevNvi = nz(nvi[1], 0) == 0 ? 1.0 : nvi[1]
    const prev = Number.isNaN(prevIdx) || prevIdx === 0 ? 1 : prevIdx;
    const c = b.close[i]!;
    const c1 = i > 0 ? b.close[i - 1]! : NaN;
    let next: number;
    if (Number.isNaN(c) || c === 0 || Number.isNaN(c1) || c1 === 0) next = prev;
    else {
      const v = b.volume[i]!;
      const v1 = i > 0 && !Number.isNaN(b.volume[i - 1]!) ? b.volume[i - 1]! : 0;
      next = (onRise ? v > v1 : v < v1) ? prev + ((c - c1) / c1) * prev : prev;
    }
    out[i] = next;
    prevIdx = next;
  }
  return out;
}

/**
 * Whole-feed values of one ta.* variable. `sessionStart` marks the first bar
 * of each VWAP session (the interpreter owns the calendar).
 */
export function taVariableSeries(name: TaVariable, b: Bars, sessionStart: () => boolean[]): number[] {
  const n = b.length;
  const { open, high, low, close, volume } = b;
  const change = (i: number): number => (i > 0 ? close[i]! - close[i - 1]! : NaN);
  switch (name) {
    // ta.cum(math.sign(ta.change(close)) * volume)
    case "ta.obv": return cum((i) => Math.sign(change(i)) * volume[i]!, n);
    // ta.cum(close==high and close==low or high==low ? 0 : ((2*close-low-high)/(high-low))*volume)
    case "ta.accdist": return cum((i) => {
      const h = high[i]!, l = low[i]!, c = close[i]!;
      return (c === h && c === l) || h === l ? 0 : ((2 * c - l - h) / (h - l)) * volume[i]!;
    }, n);
    // ta.cum((ta.change(close) / close[1]) * volume)
    case "ta.pvt": return cum((i) => finite((change(i) / (i > 0 ? close[i - 1]! : NaN)) * volume[i]!), n);
    // (2*close - high - low) / ((high - low) * volume)
    case "ta.iii": return close.map((c, i) => finite((2 * c - high[i]! - low[i]!) / ((high[i]! - low[i]!) * volume[i]!)));
    // (close - open) / (high - low) * volume
    case "ta.wvad": return close.map((c, i) => finite(((c - open[i]!) / (high[i]! - low[i]!)) * volume[i]!));
    case "ta.nvi": return volumeIndex(b, false);
    case "ta.pvi": return volumeIndex(b, true);
    // trueHigh = max(high, close[1]); trueLow = min(low, close[1]); mom = change(close)
    // ta.cum(mom > 0 ? close - trueLow : mom < 0 ? close - trueHigh : 0)
    case "ta.wad": return cum((i) => {
      const c1 = i > 0 ? close[i - 1]! : NaN;
      const mom = change(i);
      return mom > 0 ? close[i]! - Math.min(low[i]!, c1) : mom < 0 ? close[i]! - Math.max(high[i]!, c1) : 0;
    }, n);
    // ta.vwap(hlc3), anchored to the session like the function's default.
    case "ta.vwap": {
      const hlc3 = close.map((c, i) => (high[i]! + low[i]! + c) / 3);
      return coreVwap(hlc3, volume, sessionStart());
    }
  }
}
