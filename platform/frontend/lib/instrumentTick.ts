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
import { autoPriceDigits, fmtPrice, fmtPriceAt } from "./format";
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

  // Review LOW-3: a long watchlist of venue listings asks the catalogue at most 6 at a time.
  let running = 0;
  const queue: (() => void)[] = [];
  const slot = async <T,>(work: () => Promise<T>): Promise<T> => {
    if (running >= 6) await new Promise<void>((ready) => queue.push(ready));
    running += 1;
    try { return await work(); } finally { running -= 1; queue.shift()?.(); }
  };
  const resolve = (symbol: string): Promise<number | null> => slot(() => resolveNow(symbol));
  const resolveNow = async (symbol: string): Promise<number | null> => {
    const table = (): Promise<readonly SymbolRow[]> =>
      (symbols ??= sources.listSymbols().catch((error) => { symbols = null; throw error; }));
    if (isCanonicalInstrumentId(symbol)) {
      /*
       * R23 G1: the venue's published tick first; when the catalogue has none
       * (a refused venue answers {unavailable}) or fails, the symbols table's
       * row for EXACTLY this canonical id — what the pane used before A4, so
       * Kagi / P&F / Range keep their tick. Never another venue's row by
       * base/quote. No local row: a failed read stays a failure (asked again).
       */
      let published: number | null = null;
      let failure: unknown = null;
      try { published = tickFromInstrument(await sources.instrument(symbol)); } catch (error) { failure = error; }
      if (published !== null) return published;
      const local = await table().then(
        (rows) => rows.find((row) => row.canonicalId?.toUpperCase() === symbol.toUpperCase())?.priceTick ?? null,
        () => null);
      if (local !== null && local > 0) return local;
      if (failure !== null) throw failure;
      return null;
    }
    const rows = await table();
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
  // R23 G1: a refused venue (Binance from this host) answers 200 {unavailable}: no tick, magnitude rule, no console error.
  instrument: (id) => api.instrumentCatalogRow(id),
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
  useEffect(() => retryUntilKnown(symbol ? [symbol] : []), [symbol]);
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
  useEffect(() => retryUntilKnown(key ? key.split("|") : []), [key]);
  return (symbol) => store.get(symbol) ?? null;
}
let version = 0;

/** How long a failed tick read waits before it is asked again, and how often (review MEDIUM-1). */
const TICK_RETRY_MS = 15_000;
const TICK_RETRIES = 3;

/**
 * Load each symbol's tick; one that FAILED (still unknown after the read) is
 * asked again after 15 s, three times at most, while the reader is mounted.
 * Returns the effect's cleanup.
 */
function retryUntilKnown(symbols: readonly string[]): () => void {
  let live = true;
  const timers: number[] = [];
  const attempt = (symbol: string, tries: number): void => {
    if (store.get(symbol) !== undefined) return;
    void store.load(symbol).then(() => {
      if (live && store.get(symbol) === undefined && tries < TICK_RETRIES) {
        timers.push(window.setTimeout(() => attempt(symbol, tries + 1), TICK_RETRY_MS));
      }
    });
  };
  for (const symbol of symbols) attempt(symbol, 0);
  return () => { live = false; timers.forEach((timer) => window.clearTimeout(timer)); };
}
store.subscribe(() => { version += 1; });

/**
 * A price for a menu row or a copied value, to the instrument's own tick when
 * known (R23 A4: `Copy price 59.76`, not the pixel's `59.7613`), else the
 * magnitude rule. The VALUE an alert or order is armed at is not rounded here.
 */
export function formatInstrumentPrice(symbol: string, price: number): string {
  const tick = store.get(symbol);
  return tick ? fmtPriceAt(price, autoPriceDigits(tick)) : fmtPrice(price);
}
