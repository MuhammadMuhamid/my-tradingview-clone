"use client";
/**
 * R26 E-17: one polling loop for the whole app that stops while the tab is
 * hidden and runs once at once when it becomes visible again.
 *
 * A hidden tab asking the backend (and the Bot control plane, which has its
 * own rate limiter) every few seconds spends requests for nobody. Each poller
 * used to own a bare `setInterval`; they now all go through here.
 *
 * `startVisiblePolling` is the effect-friendly form (returns a cleanup), for a
 * caller that owns an AbortController or other per-effect state.
 * `useVisiblePolling` is the hook form, reading the latest `refresh` each run.
 */
import { useEffect, useRef } from "react";

export interface PollTimers {
  setInterval(callback: () => void, delayMs: number): unknown;
  clearInterval(handle: unknown): void;
}

export const browserTimers: PollTimers = {
  setInterval: (callback, delayMs) => globalThis.setInterval(callback, delayMs),
  clearInterval: (handle) => globalThis.clearInterval(handle as ReturnType<typeof globalThis.setInterval>),
};

/** Start one refresh loop; the returned cleanup stops it exactly once. */
export function startPolling(refresh: () => void | Promise<void>, timers: PollTimers = browserTimers,
  delayMs = 15_000): () => void {
  const handle = timers.setInterval(() => void refresh(), delayMs);
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    timers.clearInterval(handle);
  };
}

function documentHidden(): boolean {
  return typeof document !== "undefined" && document.visibilityState === "hidden";
}

/**
 * Run `run` every `delayMs` while the document is visible. Hidden: the timer
 * is stopped. Visible again: `run` fires at once and the timer restarts.
 * Nothing runs at start — the caller does its own first read.
 */
export function startVisiblePolling(run: () => void, delayMs: number, timers: PollTimers = browserTimers): () => void {
  let stop: (() => void) | null = null;
  const sync = () => {
    if (documentHidden()) { stop?.(); stop = null; }
    else if (!stop) stop = startPolling(run, timers, delayMs);
  };
  const onVisibility = () => {
    const wasStopped = stop === null;
    sync();
    if (wasStopped && stop !== null) run();
  };
  sync();
  if (typeof document === "undefined") return () => { stop?.(); };
  document.addEventListener("visibilitychange", onVisibility);
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    document.removeEventListener("visibilitychange", onVisibility);
    stop?.();
    stop = null;
  };
}

/**
 * Poll `refresh` while the document is visible. `enabled` false stops it
 * (e.g. an ordinary account, or before the first load).
 */
export function useVisiblePolling(refresh: () => void, enabled = true, delayMs = 15_000): void {
  const latest = useRef(refresh);
  latest.current = refresh;
  useEffect(() => {
    if (!enabled || typeof document === "undefined") return;
    return startVisiblePolling(() => latest.current(), delayMs);
  }, [enabled, delayMs]);
}
