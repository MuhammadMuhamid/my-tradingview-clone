"use client";
/**
 * R25 final review: a debounced server write that is never lost to a closing
 * tab, a hidden tab or an unmount.
 *
 * Study lists were pushed 1.2 s after the last change, and the pending push
 * was lost if the tab closed — so removing a study and closing the tab inside
 * that window never reached the server, and the
 * next visit could restore the study from the server's older row. The pending
 * write now runs at once on `pagehide`, on `visibilitychange` to hidden (the
 * last event a mobile browser reliably delivers); the request
 * itself is sent `keepalive` (api.ts) so it outlives the page.
 */
import { useCallback, useEffect, useRef } from "react";

export function useDebouncedFlush(): (run: () => void, delayMs: number) => void {
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pending = useRef<(() => void) | null>(null);
  const flush = useCallback(() => {
    if (timer.current) { clearTimeout(timer.current); timer.current = null; }
    const run = pending.current;
    pending.current = null;
    run?.();
  }, []);
  const schedule = useCallback((run: () => void, delayMs: number) => {
    if (timer.current) clearTimeout(timer.current);
    pending.current = run;
    timer.current = setTimeout(flush, delayMs);
  }, [flush]);
  useEffect(() => {
    if (typeof window === "undefined") return undefined;
    const onHide = (): void => flush();
    const onVisibility = (): void => { if (document.visibilityState === "hidden") flush(); };
    window.addEventListener("pagehide", onHide);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("pagehide", onHide);
      document.removeEventListener("visibilitychange", onVisibility);
      // Unmount drops a pending write, as before: a pane re-keyed or a stale
      // tab must not push an old list (tests R-A / B-20). Leaving the PAGE is
      // what flushes.
      if (timer.current) { clearTimeout(timer.current); timer.current = null; }
      pending.current = null;
    };
  }, [flush]);
  return schedule;
}
