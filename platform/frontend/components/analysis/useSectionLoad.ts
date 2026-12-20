"use client";
/**
 * One read for one open analysis section: aborted when the section closes
 * or the listing changes, latest request wins, and a short memo so switching
 * tabs back and forth does not refetch. No timer, no polling: a section
 * reads once when opened (and again only on "Try again").
 */
import { useEffect, useRef, useState } from "react";
import { ApiError } from "@/lib/api";
import { CancellableRequest, LatestRequest, isAbortError } from "@/lib/requestGuard";
import { failureReason } from "@/lib/errorCopy";

export type SectionLoad<T> =
  | { status: "loading" }
  | { status: "ready"; value: T }
  /** The server's typed refusal (422): an answer about this listing, not a fault. */
  | { status: "refused"; code: string | null; reason: string }
  | { status: "error"; reason: string };

const MEMO_MS = 5 * 60_000;
const memo = new Map<string, { at: number; value: unknown }>();
export function clearSectionMemo(): void { memo.clear(); }

/** `key` null: nothing to read (the section is not applicable); stays "loading" and sends nothing. */
export function useSectionLoad<T>(key: string | null, read: (signal: AbortSignal) => Promise<T>): [SectionLoad<T>, () => void] {
  const [state, setState] = useState<SectionLoad<T>>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);
  const seq = useRef(new LatestRequest());
  const inFlight = useRef(new CancellableRequest());
  const reader = useRef(read);
  reader.current = read;
  useEffect(() => {
    const token = seq.current.next();
    if (key === null) return;
    const hit = memo.get(key);
    if (hit && Date.now() - hit.at < MEMO_MS && attempt === 0) { setState({ status: "ready", value: hit.value as T }); return; }
    const signal = inFlight.current.start();
    setState({ status: "loading" });
    reader.current(signal).then((value) => {
      if (!seq.current.isCurrent(token)) return;
      memo.set(key, { at: Date.now(), value });
      if (memo.size > 24) memo.delete(memo.keys().next().value!);
      setState({ status: "ready", value });
    }).catch((cause) => {
      if (isAbortError(cause) || !seq.current.isCurrent(token)) return;
      if (cause instanceof ApiError && cause.status === 422) {
        setState({ status: "refused", code: cause.code, reason: cause.detail });
      } else if (cause instanceof ApiError && cause.status === 404 && /^no route for/.test(cause.detail)) {
        setState({ status: "error", reason: "This server does not offer this section yet." });
      } else {
        setState({ status: "error", reason: cause instanceof ApiError ? cause.detail : failureReason(cause) });
      }
    });
    return () => { inFlight.current.cancel(); };
  }, [key, attempt]);
  return [state, () => setAttempt((n) => n + 1)];
}
