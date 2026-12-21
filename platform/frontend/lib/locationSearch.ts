"use client";
/**
 * R25: the address's `?query` as something a component can follow.
 *
 * Research keeps its open task in `?tab=` and moves between tasks with
 * `history.replaceState` (no navigation: the page's forms keep their state).
 * Its task tabs now live in the top bar with every other section's tabs
 * (`Nav`), so the bar has to know when the page changed the address, and the
 * page has to know when a bar tab asked for another task — without
 * `useSearchParams`, which would force a Suspense boundary on every page the
 * bar is drawn on. One event, `ts:location`, says "the query changed"; the
 * browser's own `popstate` says the same for Back and Forward.
 */
import { useSyncExternalStore } from "react";

export const LOCATION_EVENT = "ts:location";

const read = (): string => (typeof window === "undefined" ? "" : window.location.search);

function subscribe(onChange: () => void): () => void {
  window.addEventListener("popstate", onChange);
  window.addEventListener(LOCATION_EVENT, onChange);
  return () => {
    window.removeEventListener("popstate", onChange);
    window.removeEventListener(LOCATION_EVENT, onChange);
  };
}

/** The current `?query` (with its `?`, or ""), re-read whenever it changes. */
export function useLocationSearch(): string {
  return useSyncExternalStore(subscribe, read, () => "");
}

/** Replace the address's query without navigating, and tell the listeners. */
export function replaceSearch(search: URLSearchParams): void {
  const q = search.toString();
  const url = `${window.location.pathname}${q ? `?${q}` : ""}${window.location.hash}`;
  window.history.replaceState(window.history.state, "", url);
  window.dispatchEvent(new window.Event(LOCATION_EVENT));
}

/**
 * R25 review: move to another view of the page as a history ENTRY (pushState), so Back and Forward walk
 * through the views a reader opened instead of skipping them all.
 */
export function pushSearch(search: URLSearchParams): void {
  const q = search.toString();
  const url = `${window.location.pathname}${q ? `?${q}` : ""}${window.location.hash}`;
  if (url === `${window.location.pathname}${window.location.search}${window.location.hash}`) return;
  window.history.pushState(window.history.state, "", url);
  window.dispatchEvent(new window.Event(LOCATION_EVENT));
}

/** Tell the listeners the query changed (after a caller's own history call). */
export function announceLocation(): void {
  window.dispatchEvent(new window.Event(LOCATION_EVENT));
}
