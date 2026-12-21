/**
 * R26 perf — a strategy's signal arrays reused between the runs of ONE search
 * on a kept engine thread (`native.worker.ts`), when the settings that build
 * them are the same.
 *
 * A settings search varies a few inputs at a time; most combinations differ
 * only in inputs the bar loop reads (exits, sizing, filters on trades), not in
 * those `computeSignals` reads (indicator lengths, timeframes, sources), yet
 * every combination recomputed every indicator. `computeSignals` is a pure
 * function of the feeds, the symbol, the chart interval and the settings, so
 * a result can be reused exactly when all four are the same:
 *
 *   - feeds: the very same column arrays (`FeedStore.list()` compared by
 *     identity) — the kept thread's feeds, which nothing changes;
 *   - settings: the same keys, and the same value (Object.is) of exactly the
 *     settings `computeSignals` READ while building the entry, recorded as it
 *     ran (`recordingSettings`). Code that reads the same values takes the
 *     same path and reads the same settings next time too, so agreeing on that
 *     recorded set is agreeing on everything the result depends on. A
 *     computation that read a setting holding an object is not kept;
 *   - the strategy, symbol, chart interval; and the engine, implicitly: an
 *     entry lives only in the thread whose code computed it, and only for the
 *     scope (one search / one Stress analysis, one account) it was made in.
 *
 * Every run gets its OWN deep copy of the arrays — the one stored is never
 * handed out — so a bar loop that wrote into an array could not change a later
 * run's input. A result holding anything but numbers, strings, booleans,
 * null/undefined, arrays and plain objects (a function, a Map, a class) is not
 * kept. Entries are bounded (`SIGNAL_MEMO_MAX_ENTRIES`, `SIGNAL_MEMO_MAX_MB`),
 * least recently used out first.
 *
 * Off unless a kept thread turns it on for a scoped run (`withSignalMemo`):
 * the chart, the live runner, alerts and any run on the API thread compute
 * exactly as before.
 */
import type { Interval } from "../types/market";
import type { Bars, FeedStore } from "./mtf";

const NOT_FOUND = Symbol("not found");

interface Entry {
  strategy: string;
  symbol: string;
  chartTf: Interval;
  feeds: readonly Bars[];
  /** The settings' keys, in order: an entry serves only settings with exactly these keys. */
  keys: readonly string[];
  /** Every setting read while computing, with its value. */
  read: Map<string, unknown>;
  result: unknown;
  bytes: number;
}

export interface SignalMemoStats { entries: number; bytes: number; hits: number; misses: number; uncacheable: number }

export class SignalMemo {
  private entries: Entry[] = [];
  private bytes = 0;
  private stat = { hits: 0, misses: 0, uncacheable: 0 };

  constructor(private readonly maxEntries: number, private readonly maxBytes: number) {}

  clear(): void { this.entries = []; this.bytes = 0; }

  stats(): SignalMemoStats { return { entries: this.entries.length, bytes: this.bytes, ...this.stat }; }

  lookup(strategy: string, symbol: string, chartTf: Interval, feeds: readonly Bars[], keys: readonly string[],
    params: Record<string, unknown>): unknown {
    for (let at = this.entries.length - 1; at >= 0; at--) {
      const e = this.entries[at]!;
      if (e.strategy !== strategy || e.symbol !== symbol || e.chartTf !== chartTf) continue;
      if (!sameFeeds(e.feeds, feeds) || !sameKeys(e.keys, keys) || !sameSettings(e, params)) continue;
      this.entries.splice(at, 1);
      this.entries.push(e);
      this.stat.hits += 1;
      return cloneSignals(e.result).value;
    }
    this.stat.misses += 1;
    return NOT_FOUND;
  }

  /** A computation this memo will not keep (settings not a plain object, or one read is an object). */
  refused(): void { this.stat.uncacheable += 1; }

  store(e: Omit<Entry, "bytes" | "result">, result: unknown): void {
    let copy: { value: unknown; bytes: number };
    try {
      copy = cloneSignals(result);
    } catch {
      this.stat.uncacheable += 1;
      return;
    }
    if (copy.bytes > this.maxBytes) return;
    this.entries.push({ ...e, result: copy.value, bytes: copy.bytes });
    this.bytes += copy.bytes;
    while (this.entries.length > this.maxEntries || this.bytes > this.maxBytes) {
      const gone = this.entries.shift()!;
      this.bytes -= gone.bytes;
    }
  }
}

function sameFeeds(a: readonly Bars[], b: readonly Bars[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function sameKeys(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function sameSettings(e: Entry, now: Record<string, unknown>): boolean {
  for (const [key, value] of e.read) if (!Object.is(value, now[key])) return false;
  return true;
}

class Uncacheable extends Error {}

/**
 * A deep copy of a signal result, and its retained size; throws `Uncacheable`
 * for other kinds. Shared structure stays shared: an object reached twice
 * (msb_sr's one pivot array per day, referenced by every bar of that day) is
 * copied once and referenced twice, as in the original.
 *
 * R26 review F6: the size is what V8 really retains, not 8 bytes a value — an
 * array is a header plus an 8-byte slot per element, and a number in an array
 * that also holds objects/null/strings is a boxed 16-byte heap number; a plain
 * object is ~32 bytes plus 16 a property (and a boxed number per number
 * value); a string ~16 bytes plus its characters. All-number arrays are
 * copied unboxed (below), so their size is known exactly. Measured against the
 * heap an entry really retains (GC to a fixed point, with and without it) the
 * structure is 0.97–1.11× for all five strategies; it is scaled by
 * RETAINED_FACTOR for margin (tests/signalMemo.test.ts pins count ≥ retained).
 */
const RETAINED_FACTOR = 1.25;
function cloneSignals(value: unknown): { value: unknown; bytes: number } {
  let bytes = 0;
  const copies = new Map<object, unknown>();
  const leaf = (v: unknown): void => {
    if (typeof v === "function" || typeof v === "symbol" || typeof v === "bigint") throw new Uncacheable();
    if (typeof v === "string") bytes += 16 + v.length;
  };
  const clone = (v: unknown): unknown => {
    if (v === null || typeof v !== "object") { leaf(v); return v; }
    const seen = copies.get(v);
    if (seen !== undefined) return seen;
    return copyOf(v);
  };
  const copyOf = (v: object): unknown => {
    if (Array.isArray(v)) {
      /*
       * An all-number array is rebuilt element by element, so the copy is unboxed doubles (8 B a value)
       * whatever representation the original had: a generic-elements original (numbers boxed, ~24 B a value
       * — msb_st's signals) would otherwise be copied boxed and its real size be invisible from JS. Same
       * values, Object.is for every element (NaN, -0 included); an all-number array has no holes.
       */
      let allNumbers = true;
      for (let i = 0; i < v.length; i++) if (typeof v[i] !== "number") { allNumbers = false; break; }
      if (allNumbers) {
        const out = new Array<number>(v.length);
        for (let i = 0; i < v.length; i++) out[i] = v[i] as number;
        copies.set(v, out);
        bytes += 16 + 8 * out.length;
        return out;
      }
      // slice keeps holes as holes; only nested objects need a copy of their own.
      const out = v.slice();
      copies.set(v, out);
      bytes += 16 + 8 * out.length;
      let numbers = 0;
      let mixed = false;
      for (let i = 0; i < out.length; i++) {
        const x = out[i];
        if (typeof x === "number") numbers += 1;
        else if (x !== undefined && typeof x !== "boolean") mixed = true;
        if (x !== null && typeof x === "object") out[i] = clone(x);
        else leaf(x);
      }
      if (mixed) bytes += 16 * numbers;
      return out;
    }
    if (ArrayBuffer.isView(v) && !(v instanceof DataView)) {
      bytes += 64 + v.byteLength;
      const out = (v as unknown as { slice(): object }).slice();
      copies.set(v, out);
      return out;
    }
    if (Object.getPrototypeOf(v) !== Object.prototype) throw new Uncacheable();
    const out: Record<string, unknown> = {};
    copies.set(v, out);
    const keys = Reflect.ownKeys(v);
    bytes += 32 + 16 * keys.length;
    for (const key of keys) {
      if (typeof key !== "string") throw new Uncacheable();
      const x = (v as Record<string, unknown>)[key];
      if (typeof x === "number") bytes += 16;
      out[key] = clone(x);
    }
    return out;
  };
  const copy = clone(value);
  return { value: copy, bytes: Math.ceil(bytes * RETAINED_FACTOR) };
}

let active: SignalMemo | null = null;

/** Run `fn` with `memo` serving `memoSignals` (null: compute everything, the default). Synchronous by design. */
export function withSignalMemo<T>(memo: SignalMemo | null, fn: () => T): T {
  const before = active;
  active = memo;
  try {
    return fn();
  } finally {
    active = before;
  }
}

/**
 * `compute(feeds, symbol, chartTf, p)` — a strategy's `computeSignals` — or,
 * inside `withSignalMemo`, a copy of an earlier result for the same feeds and
 * the same values of every setting that computation read (see the header).
 */
export function memoSignals<P extends object, S>(
  strategy: string, feeds: FeedStore, symbol: string, chartTf: Interval, p: P,
  compute: (feeds: FeedStore, symbol: string, chartTf: Interval, p: P) => S,
): S {
  const memo = active;
  if (!memo) return compute(feeds, symbol, chartTf, p);
  const target = p as Record<string, unknown>;
  const keys = Object.keys(target);
  // Only plain settings objects: own enumerable string keys, nothing else (else: computed, not kept).
  if (Object.getPrototypeOf(target) !== Object.prototype || Reflect.ownKeys(target).length !== keys.length) {
    memo.refused();
    return compute(feeds, symbol, chartTf, p);
  }
  const list = feeds.list();
  const hit = memo.lookup(strategy, symbol, chartTf, list, keys, target);
  if (hit !== NOT_FOUND) return hit as S;
  const read = new Map<string, unknown>();
  const result = compute(feeds, symbol, chartTf, recordingSettings(target, keys, read) as P);
  // Kept only when every setting read is a plain value: compared exactly (Object.is), never by a rendering.
  if ([...read.values()].some((v) => v !== null && (typeof v === "object" || typeof v === "function"))) memo.refused();
  else memo.store({ strategy, symbol, chartTf, feeds: list, keys, read }, result);
  return result;
}

/**
 * The settings as `computeSignals` sees them, noting each one the first time
 * it is read. Each is an accessor until then and a plain read-only value after
 * (so hot loops read a plain property — a Proxy made ma_rr_v9's signals 8×
 * slower); the object takes no new properties and none can be changed (the
 * engine's modules are strict, so a write throws). A setting that is absent,
 * or tested with `in`, is covered by the key-set rule: an entry serves only
 * settings with exactly the same keys.
 */
function recordingSettings(p: Record<string, unknown>, keys: readonly string[], read: Map<string, unknown>): object {
  const rec = Object.create(Object.prototype) as Record<string, unknown>;
  for (const key of keys) {
    Object.defineProperty(rec, key, {
      enumerable: true, configurable: true,
      get() {
        const value = p[key];
        read.set(key, value);
        Object.defineProperty(rec, key, { value, writable: false, enumerable: true, configurable: false });
        return value;
      },
      set() { throw new TypeError("computeSignals must not change its settings"); },
    });
  }
  return Object.preventExtensions(rec);
}
