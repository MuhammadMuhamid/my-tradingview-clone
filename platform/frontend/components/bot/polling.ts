"use client";
/**
 * Silent auto-refresh for the Bot pages: every 15 s, paused while the tab is
 * hidden, and once at once when it becomes visible again.
 *
 * The loop itself is the app-wide `lib/visiblePolling` (R26 E-17); this file
 * keeps the Bot's 15 s cadence and its test seam.
 */
import { startPolling as startPollingShared, useVisiblePolling as useVisiblePollingShared,
  browserTimers, type PollTimers } from "@/lib/visiblePolling";

export type { PollTimers };

export const BOT_POLL_MS = 15_000;
let pollMs = BOT_POLL_MS;

/** Tests only: poll faster than every 15 s. */
export function setBotPollMsForTests(ms: number | null): void {
  pollMs = ms ?? BOT_POLL_MS;
}

/** Start one refresh loop; the returned cleanup stops it exactly once. */
export function startPolling(refresh: () => void | Promise<void>, timers: PollTimers = browserTimers,
  delayMs = BOT_POLL_MS): () => void {
  return startPollingShared(refresh, timers, delayMs);
}

/**
 * Poll `refresh` while the document is visible. `enabled` false stops it
 * (e.g. an ordinary account, or before the first load).
 */
export function useVisiblePolling(refresh: () => void, enabled = true, delayMs?: number): void {
  useVisiblePollingShared(refresh, enabled, delayMs ?? pollMs);
}
