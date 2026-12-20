"use client";
/**
 * R23 A4: the instrument's own price tick, for every surface that prints its price.
 *
 * The chart used to resolve a tick from the Binance symbols table only, so any
 * other venue (Coinbase SOL/USDT publishes 0.01) fell back to the magnitude
 * rule — `59.9900` on the axis, the legend and the tab title. A canonical
 * listing's precision is in its catalogue row (`/api/market/v1/instrument/<id>`,
 * `precision.priceTick`), which is what this reads. One cache per page, so the
 * legend, the axis, the title, the ticket and the watchlist agree and the
 * catalogue is asked once per instrument. A failed read is not remembered as
 * "no tick": the magnitude rule stands in until a later read succeeds.
 * Stored and executed values are never rounded by any of this — it is display.
 */
import { useEffect, useSyncExternalStore } from "react";
import { api } from "./api";
import { isCanonicalInstrumentId } from "./instrument";
import { resolvePriceTick } from "./priceTick";
import type { SymbolInfo } from "./types";

type SymbolRow = Pick<SymbolInfo, "symbol" | "canonicalId" | "priceTick">;

export interface TickSources {
  listSymbols: () => Promise<readonly SymbolRow[]>;
  instrument: (canonicalId: string) => Promise<unknown>;
}

/** `precision.priceTick` of a canonical instrument response, when the venue published one. */
export function tickFromInstrument(body: unknown): number | null {
  const tick = (body as { instrument?: { precision?: { priceTick?: { state?: string; value?: unknown } } } })
    ?.instrument?.precision?.priceTick;
  return tick?.state === "known" && typeof tick.value === "number" && Number.isFinite(tick.value) && tick.value > 0
    ? tick.value : null;
}

export interface TickStore {
  /** The resolved tick (`null` = the venue publishes none), or `undefined` while unknown. */
  get: (symbol: string) => number | null | undefined;
  load: (symbol: string) => Promise<number | null>;
  subscribe: (listener: () => void) => () => void;
}

export function createTickStore(sources: TickSources): TickStore {
  const ticks = new Map<string, number | null>();
  const pending = new Map<string, Promise<number | null>>();
  const listeners = new Set<() => void>();
  let symbols: Promise<readonly SymbolRow[]> | null = null;

  const resolve = async (symbol: string): Promise<number | null> => {
    if (isCanonicalInstrumentId(symbol)) return tickFromInstrument(await sources.instrument(symbol));
    symbols ??= sources.listSymbols().catch((error) => { symbols = null; throw error; });
    const rows = await symbols;
    const own = resolvePriceTick(rows, symbol);
    if (own !== null) return own;
    const row = rows.find((item) => item.symbol.toUpperCase() === symbol.toUpperCase());
    return row?.canonicalId ? tickFromInstrument(await sources.instrument(row.canonicalId)) : null;
  };

  return {
    get: (symbol) => ticks.get(symbol),
    load: (symbol) => {
      if (ticks.has(symbol)) return Promise.resolve(ticks.get(symbol)!);
      const inFlight = pending.get(symbol);
      if (inFlight) return inFlight;
      const request = resolve(symbol).then((tick) => {
        ticks.set(symbol, tick);
        listeners.forEach((listener) => listener());
        return tick;
      }, () => null).finally(() => pending.delete(symbol));
      pending.set(symbol, request);
      return request;
    },
    subscribe: (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
  };
}

const store = createTickStore({
  listSymbols: () => api.listSymbols(),
  instrument: (id) => api.instrumentProvider(id),
});

/** The page-wide store (exported for tests and non-React callers). */
export const instrumentTicks = store;

/**
 * This instrument's tick: `null` until known or where none is published —
 * never the previous instrument's (the value is read by symbol).
 */
export function usePriceTick(symbol: string | null | undefined): number | null {
  const value = useSyncExternalStore(store.subscribe,
    () => (symbol ? store.get(symbol) : null), () => undefined);
  useEffect(() => {
    if (symbol && store.get(symbol) === undefined) void store.load(symbol);
  }, [symbol]);
  return value ?? null;
}

/**
 * Ticks for a list of instruments (the watchlist): a lookup that re-renders
 * as each one resolves. `undefined`/`null` both read as "not known" → null.
 */
export function usePriceTicks(symbols: readonly string[]): (symbol: string) => number | null {
  // A version number is the snapshot: any resolution re-renders the reader.
  useSyncExternalStore(store.subscribe, () => version, () => 0);
  const key = symbols.join("|");
  useEffect(() => {
    for (const symbol of key ? key.split("|") : []) if (store.get(symbol) === undefined) void store.load(symbol);
  }, [key]);
  return (symbol) => store.get(symbol) ?? null;
}
let version = 0;
store.subscribe(() => { version += 1; });
