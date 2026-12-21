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
import { NEW_PANE_EQUITY_ADJUSTMENT, requestAdjustment, type EquityAdjustment } from "./equityAdjustment";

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
  return period === "1d" ? 30 : period === "1W" ? 12 : period === "12M" ? 3 : 6;
}
const MEMO_MS = 60_000;

const memo = new Map<string, { at: number; bars: Candle[] }>();

async function load(symbol: string, interval: Resolution, bars: number, signal: AbortSignal,
  adjustment?: EquityAdjustment): Promise<Candle[]> {
  const key = `${symbol}|${interval}|${bars}|${adjustment ?? ""}`;
  const hit = memo.get(key);
  if (hit && Date.now() - hit.at < MEMO_MS) return hit.bars;
  let loaded = await loadCandleWindow({ symbol, interval, bars, ...(adjustment ? { adjustment } : {}) }, signal);
  loaded = await reachDepth(symbol, interval, bars, loaded, signal, adjustment);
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
  loaded: Candle[], signal: AbortSignal, adjustment?: EquityAdjustment, nowMs = Date.now()): Promise<Candle[]> {
  /*
   * R25 review T-2: an EMPTY window is paged too — 1,000 one-minute slots that end on a weekend or
   * before the open hold no bars at all, and the listing's last sessions are further back.
   */
  if (!isSessionMarketId(symbol) || loaded.length >= bars) return loaded;
  const step = resolutionMs(interval);
  let out = loaded;
  for (let i = 0; i < 3 && out.length < bars; i++) {
    const missing = bars - out.length;
    const first = out.length > 0 ? out[0]!.openTime : nowMs;
    // Sessions fill a fraction of calendar slots (≈ 1/5 for a regular U.S. equity day): ask wide, limit to what is missing.
    const older = await api.candlesRange(symbol, interval, first - missing * step * 6, first - 1, missing, signal,
      "chart", adjustment ?? "raw");
    const fresh = older.filter((c) => c.openTime < first);
    if (fresh.length === 0) break;
    out = [...fresh.slice(-missing), ...out];
  }
  return out;
}

/** Retry reads afresh: nothing memoised for that request survives. */
function memoDrop(_key: string): void {
  for (const k of [...memo.keys()]) if (k.startsWith(_key.split("|")[0]! + "|")) memo.delete(k);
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

/** R25 review T-3: a read that has not answered by now is reported (with Retry), never an endless spinner. */
export const TECHNICALS_TIMEOUT_MS = 30_000;

export function useTechnicals(
  symbol: string, interval: Resolution, pivotPeriod: Resolution, enabled = true,
  /**
   * R25 review T-1: the price series the CHART draws for a stock/ETF (its pane's adjustment); a
   * listing opened without a pane uses the new-pane default (split-adjusted). Ignored for other markets.
   */
  paneAdjustment?: EquityAdjustment,
): TechnicalsData & { retry: () => void; adjustment: EquityAdjustment | undefined } {
  const [state, setState] = useState<TechnicalsData>(IDLE);
  const [attempt, setAttempt] = useState(0);
  const seq = useRef(new LatestRequest());
  const inFlight = useRef(new CancellableRequest());
  const adjustment = requestAdjustment(symbol, paneAdjustment ?? NEW_PANE_EQUITY_ADJUSTMENT);
  const key = `${symbol}|${interval}|${pivotPeriod}|${adjustment ?? ""}`;

  useEffect(() => {
    if (!enabled || !symbol) { setState(IDLE); return; }
    const token = seq.current.next();
    const signal = inFlight.current.start();
    // Identity and values move together: never show the previous timeframe's
    // ratings under the new timeframe's heading.
    setState({ ...IDLE, status: "loading", key });
    const timer = setTimeout(() => {
      if (!seq.current.isCurrent(token)) return;
      seq.current.next(); // the late answer, if any, is dropped
      inFlight.current.cancel();
      setState({ ...IDLE, status: "error", key, errorDetail: null,
        error: `the price service did not answer within ${TECHNICALS_TIMEOUT_MS / 1000} s` });
    }, TECHNICALS_TIMEOUT_MS);
    void (async () => {
      try {
        // R25 P-40: the pivot period's few bars load alongside the window, not after it.
        const [bars, pivotBars] = pivotPeriod === interval
          ? await load(symbol, interval, TECHNICALS_BARS, signal, adjustment).then((b) => [b, b] as const)
          : await Promise.all([
            load(symbol, interval, TECHNICALS_BARS, signal, adjustment),
            load(symbol, pivotPeriod, pivotBarsFor(pivotPeriod), signal, adjustment),
          ]);
        clearTimeout(timer);
        if (!seq.current.isCurrent(token)) return;
        setState({ status: "ready", bars, pivotBars, error: null, errorDetail: null, key });
      } catch (cause) {
        clearTimeout(timer);
        if (isAbortError(cause) || !seq.current.isCurrent(token)) return;
        setState({ ...IDLE, status: "error", error: failureReason(cause), errorDetail: causeText(cause), key });
      }
    })();
    return () => { clearTimeout(timer); inFlight.current.cancel(); };
  }, [symbol, interval, pivotPeriod, enabled, key, adjustment, attempt]);

  return { ...state, retry: () => { memoDrop(key); setAttempt((n) => n + 1); }, adjustment };
}
