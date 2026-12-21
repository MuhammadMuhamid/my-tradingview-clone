"use client";
/**
 * Bars for the Technicals view (R23 C1): one window of the selected timeframe
 * and, when the pivot period differs, a few bars of that period — nothing
 * else, and nothing while the view is closed.
 *
 * Loads go through `loadCandleWindow`, the chart's own loader, so the bars are
 * the same venue series the chart draws. A short in-memory memo keyed by
 * symbol, resolution and depth means switching timeframes back and forth does
 * not refetch, and a pivot period equal to the timeframe reuses the window
 * instead of a second request.
 */
import { useEffect, useRef, useState } from "react";
import type { Candle } from "./types";
import type { Resolution } from "./resolution";
import { loadCandleWindow } from "./useCandleHistory";
import { api } from "./api";
import { resolutionMs } from "./resolution";
import { isSessionMarketId } from "./instrument";
import { CancellableRequest, LatestRequest, isAbortError } from "./requestGuard";
import { causeText, failureReason } from "./errorCopy";

/** Bars loaded for the ratings: SMA/EMA 200 plus room for EMA convergence. */
export const TECHNICALS_BARS = 1000;
/**
 * Bars of the pivot period to request. Only the newest two are used (the
 * forming period and the completed one before it), but a session market's
 * server answers a bar COUNT as a time window: three daily slots over a
 * weekend hold no FX bars at all. A few weeks / quarters / a year of slots
 * always reach the last completed period and still cost a handful of bars.
 */
export function pivotBarsFor(period: Resolution): number {
  return period === "1d" ? 30 : period === "1W" ? 12 : 6;
}
const MEMO_MS = 60_000;

const memo = new Map<string, { at: number; bars: Candle[] }>();

async function load(symbol: string, interval: Resolution, bars: number, signal: AbortSignal): Promise<Candle[]> {
  const key = `${symbol}|${interval}|${bars}`;
  const hit = memo.get(key);
  if (hit && Date.now() - hit.at < MEMO_MS) return hit.bars;
  let loaded = await loadCandleWindow({ symbol, interval, bars }, signal);
  loaded = await reachDepth(symbol, interval, bars, loaded, signal);
  memo.set(key, { at: Date.now(), bars: loaded });
  if (memo.size > 24) memo.delete(memo.keys().next().value!);
  return loaded;
}

/**
 * R24: a session market's server answers a bar COUNT as a calendar window —
 * 1,000 fifteen-minute slots of a U.S. stock are ten calendar days, about 180
 * regular-session bars, so the ratings were withheld for "too few bars" on a
 * listing with years of history. Page older ranges (at most three reads, each
 * bounded by the bars still missing) until the window has the depth the
 * method needs or the series runs out. Real bars only; nothing is filled.
 */
export async function reachDepth(symbol: string, interval: Resolution, bars: number,
  loaded: Candle[], signal: AbortSignal): Promise<Candle[]> {
  if (!isSessionMarketId(symbol) || loaded.length === 0 || loaded.length >= bars) return loaded;
  const step = resolutionMs(interval);
  let out = loaded;
  for (let i = 0; i < 3 && out.length < bars; i++) {
    const missing = bars - out.length;
    const first = out[0]!.openTime;
    // Sessions fill a fraction of calendar slots (≈ 1/5 for a regular U.S. equity day): ask wide, limit to what is missing.
    const older = await api.candlesRange(symbol, interval, first - missing * step * 6, first - 1, missing, signal);
    const fresh = older.filter((c) => c.openTime < first);
    if (fresh.length === 0) break;
    out = [...fresh.slice(-missing), ...out];
  }
  return out;
}

/** For tests: forget memoised windows. */
export function clearTechnicalsMemo(): void { memo.clear(); }

export interface TechnicalsData {
  status: "idle" | "loading" | "ready" | "error";
  bars: Candle[];
  pivotBars: Candle[];
  /** Plain-language reason, when status is error. */
  error: string | null;
  errorDetail: string | null;
  /** The request these bars answer. */
  key: string;
}

const IDLE: TechnicalsData = { status: "idle", bars: [], pivotBars: [], error: null, errorDetail: null, key: "" };

export function useTechnicals(
  symbol: string, interval: Resolution, pivotPeriod: Resolution, enabled = true,
): TechnicalsData {
  const [state, setState] = useState<TechnicalsData>(IDLE);
  const seq = useRef(new LatestRequest());
  const inFlight = useRef(new CancellableRequest());
  const key = `${symbol}|${interval}|${pivotPeriod}`;

  useEffect(() => {
    if (!enabled || !symbol) { setState(IDLE); return; }
    const token = seq.current.next();
    const signal = inFlight.current.start();
    // Identity and values move together: never show the previous timeframe's
    // ratings under the new timeframe's heading.
    setState({ ...IDLE, status: "loading", key });
    void (async () => {
      try {
        // R25 P-40: the pivot period's few bars load alongside the window, not after it.
        const [bars, pivotBars] = pivotPeriod === interval
          ? await load(symbol, interval, TECHNICALS_BARS, signal).then((b) => [b, b] as const)
          : await Promise.all([
            load(symbol, interval, TECHNICALS_BARS, signal),
            load(symbol, pivotPeriod, pivotBarsFor(pivotPeriod), signal),
          ]);
        if (!seq.current.isCurrent(token)) return;
        setState({ status: "ready", bars, pivotBars, error: null, errorDetail: null, key });
      } catch (cause) {
        if (isAbortError(cause) || !seq.current.isCurrent(token)) return;
        setState({ ...IDLE, status: "error", error: failureReason(cause), errorDetail: causeText(cause), key });
      }
    })();
    return () => { inFlight.current.cancel(); };
  }, [symbol, interval, pivotPeriod, enabled, key]);

  return state;
}
