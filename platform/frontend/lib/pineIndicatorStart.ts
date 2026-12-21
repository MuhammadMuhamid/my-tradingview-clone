"use client";
/**
 * R26 (verify 2b, "RSI late start"): where a pane's Pine INDICATORS start.
 *
 * Every Pine study used to run from the workspace's fixed backtest start
 * (2025-11-01), so a Pine RSI on a daily, 4h or 1h chart whose bars reached
 * years further back drew nothing before that date when zoomed out, and a 1m
 * chart computed up to 119 000 bars for the 10 000 it shows. An indicator now
 * starts at the pane's FIRST LOADED BAR. Strategies keep the workspace's
 * window: their trades and metrics are a backtest with its own range.
 *
 * Before the window has loaded, the start is the window's expected first bar
 * (`bars` intervals back from now), so the run still starts alongside the bar
 * load. The start then moves only EARLIER, and only by more than one bar: a
 * crypto window lands within a bar of the estimate (no second run), and a
 * session market's (or a deepened) window moves it back once, debounced so a
 * first-paint window followed by the full depth costs one re-run, not two.
 */
import { useEffect, useState } from "react";
import { resolutionMs, type Resolution } from "./resolution";

export const INDICATOR_START_DEBOUNCE_MS = 800;

/** The first bar a window of `bars` intervals ending now is expected to hold. */
export function expectedFirstBar(interval: Resolution, bars: number, nowMs: number): number {
  const step = resolutionMs(interval);
  return Math.floor((nowMs - bars * step) / step) * step;
}

/** Whether a loaded first bar should move the start: earlier by more than one bar. */
export function startShouldMove(currentMs: number, firstBarMs: number | null, interval: Resolution): boolean {
  return firstBarMs !== null && firstBarMs < currentMs - resolutionMs(interval);
}

/**
 * Pine source that declares a strategy (`strategy(...)` as a statement, not
 * in a comment). Used before the first run, when the study's kind is unknown.
 */
export function pineDeclaresStrategy(source: string): boolean {
  const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
  return /(^|\n)\s*strategy\s*\(/.test(code);
}

/**
 * The ISO start for this pane's Pine indicators. `windowKey` names the
 * requested window (symbol, interval, depth, series); `firstBarMs` is the
 * first bar of the window actually held for it, or null while it is not.
 */
export function usePineIndicatorStart(windowKey: string, interval: Resolution, bars: number,
  firstBarMs: number | null): string {
  const [held, setHeld] = useState<{ key: string; start: number }>(() => ({
    key: windowKey, start: firstBarMs ?? expectedFirstBar(interval, bars, Date.now()),
  }));
  // A new window starts from its own bars (or estimate) on the same render the
  // symbol/interval changes, so the context change costs exactly one run.
  const current = held.key === windowKey ? held.start : firstBarMs ?? expectedFirstBar(interval, bars, Date.now());
  useEffect(() => {
    if (held.key !== windowKey) { setHeld({ key: windowKey, start: current }); return undefined; }
    if (!startShouldMove(current, firstBarMs, interval)) return undefined;
    const timer = window.setTimeout(() => setHeld({ key: windowKey, start: firstBarMs! }), INDICATOR_START_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [held.key, windowKey, current, firstBarMs, interval]);
  return new Date(current).toISOString();
}
