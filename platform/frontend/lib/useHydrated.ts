import { useSyncExternalStore } from "react";

const noop = (): (() => void) => () => {};

/**
 * False on the server and during hydration, true once the client has taken
 * over — without an effect-and-state round trip of its own.
 *
 * R24: content built ONLY from browser state (the restored chart workspace,
 * its symbol and properties, a stored dock tab) cannot be rendered on the
 * server: the server's defaults and the client's restored values differ, and
 * React reports the difference as a hydration error (#418) on every visit.
 * Such content renders after hydration; the frame around it renders on both.
 */
export function useHydrated(): boolean {
  return useSyncExternalStore(noop, () => true, () => false);
}
