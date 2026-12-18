/**
 * OWNER17:CMP-04, retired into ONE limit set by OWNER17:ACCT-A — what any
 * account's searches and backtests may cost.
 *
 * ONE resolver: (the server's limit set, and later a computer's own ceiling)
 * → effective limits. Every account has the same limits: there is no
 * administrator or standard tier. Every route that used the fixed constants
 * in `gridSearch.ts` reads them from here (`limitsFor`), and the UI reads the
 * same object from `GET /api/optimizer/runs/limits`.
 *
 * ── Defaults are today's values (fail closed) ───────────────────────────
 *
 * Unset, the limits are exactly what this server always had (`TODAY`): 200
 * settings per search, 100,000 chart bars and 300,000 candles per setting,
 * 4,000,000 bars and 12,000,000 candles per search, 4 settings varied with
 * 20 values each, 20 markets per batch, 20 backtests waiting per account.
 * Nothing gets looser unless the owner sets it.
 *
 * ── The owner changes a limit by environment (`.env.example`) ───────────
 *
 *   SEARCH_<LIMIT>   e.g. SEARCH_MAX_COMBINATIONS — for every account.
 *
 * The CMP-04 tier names `SEARCH_ADMIN_<LIMIT>` and `SEARCH_USER_<LIMIT>` (and
 * `SEARCH_USER_MAX_ACTIVE_BACKTESTS`) are DEPRECATED ALIASES, read only when
 * the new name is unset: one of them alone is used as is; both set, the
 * STRICTER (smaller) applies to every account. The start-up log says which
 * old name was read and what to rename it to; with the new name set, an old
 * one is ignored and the log says so.
 *
 * A value that is not a whole number of at least 1 (unset, empty, text, NaN,
 * zero, negative) is ignored: that limit keeps its default. A value above the
 * limit's CEILING is lowered to the ceiling. Both are logged at start-up.
 *
 * ── Ceilings: measured from this machine, never unbounded ───────────────
 *
 * Derived once at start-up from the cores and memory the CMP-02 worker caps
 * already measured (`workerBudget()`), and this process's V8 heap limit:
 *  - candles per setting: one setting's feeds must fit BOTH the native
 *    worker thread's heap (half of `NATIVE_WORKER_HEAP_MB`, at 56 B a candle:
 *    7 Float64 columns, CMP-03) AND a quarter of the API process's heap shared
 *    by every queue lane (750 B a candle while the rows are read and mapped on
 *    the API thread, measured: 506 B per pg row + 232 B per Candle object);
 *  - chart bars per setting: the same (a chart bar is one of the candles);
 *  - settings per search: 1,000 per queue lane, at most 10,000 (every
 *    setting is a stored row that each progress read ranks);
 *  - bars / candles per search: what the two ceilings above allow together,
 *    and never more than 24 hours of the slowest measured path (about 9.1 µs
 *    a candle on the API thread with the feed cache missing, CMP-03 §1);
 *  - settings varied 6, values per setting 100 (the grid stays a safe
 *    integer), markets per batch 100;
 *  - settings waiting in the search queue, server-wide: twice the
 *    settings-per-search ceiling.
 *  - A PINE search's setting runs in a Pine worker (`PINE_WORKER_HEAP_MB`,
 *    512 MB) within `PINE_SEARCH_TIME_BUDGET_MS` (45 s), not in the native
 *    worker, so its candles and bars per setting have their own ceiling
 *    (review MEDIUM-2): half the Pine heap at 410 B a bar, and half the time
 *    budget at 21.8 µs a bar (measured on a 4-indicator strategy with
 *    entries, exits and scored windows: 100k–300k bars held 396–410 B a bar
 *    and ran 21.3–21.9 µs a bar; in a 512 MB Pine worker 1.2M bars finished in
 *    26 s and 1.6M ran out of memory). `forPine` applies it.
 * No ceiling is ever below today's value, so the defaults always stand. A
 * machine input that is not a positive finite number is replaced by a safe
 * minimum (review LOW-1), so a ceiling is always a finite number.
 *
 * ── The search queue ─────────────────────────────────────────────────────
 *
 * A search is admitted while every search setting waiting (all accounts)
 * stays within `SEARCH_MAX_QUEUED_COMBINATIONS` (400 by default, raised to at
 * least the settings per search, so a permitted search can ever start). The
 * same room for every account; each account has one running search at a time
 * (migration 063), and the worker takes searches in turn by when each last
 * started a setting (`repositories/backtests.claimNextQueued`), so no account's
 * search waits behind another's whole queue.
 *
 * ── One backtest (or one Stress window) is not one search setting ──────────
 *
 * ACCT-A review H1: a single run is charged its OWN candle limit,
 * `SEARCH_MAX_CANDLES_PER_BACKTEST` (candles over every feed, warm-up
 * included), the same for every account — not a search setting's
 * `candlesPerSetting` (300,000 by default), which would refuse the owner's long
 * default ma_rr_v9 runs (BT-02 loads ~985k candles).
 *
 * Recheck N1: its default IS its ceiling, measured from this machine like the
 * search ceilings: the API thread holds a run's rows at about 750 B a candle
 * while they are read, and up to `lanes` runs are read at once in a process
 * that also hosts LiveRunner, so each may use half the API heap shared by the
 * lanes: floor(apiHeap / 2 / lanes / 750) — about 1.46M candles with 2 lanes
 * and a 4.4 GB heap, which admits BT-02. Never below today's 300,000. A setting
 * may lower it, or raise it only up to that ceiling (start-up log). The native
 * worker holds 56 B a candle (~80 MB at 1.46M). A search's settings keep
 * `candlesPerSetting`.
 *
 * ── A device ceiling later (CMP-05/06) ──────────────────────────────────
 *
 * `limitsFor(device)` takes an optional per-device ceiling and returns the
 * smaller of the two for each limit. Nothing passes one yet.
 *
 * Pine's own time, memory and sandbox limits (`pine/runInWorker.ts`,
 * `pine/interpreter.ts`, `api/routes/pine.ts`) are not here and unchanged.
 * Objective, ranking and the in-sample/out-of-sample/holdout split are not
 * read or changed by anything here.
 */
import os from "node:os";
import v8 from "node:v8";
import { envInt, workerBudget } from "../pine/runInWorker";

export interface SearchLimits {
  /** Settings (combinations) one search may test. */
  combinations: number;
  /** Settings one search may vary at once. */
  variedSettings: number;
  /** Values one varied setting may list. */
  valuesPerSetting: number;
  /** Chart bars one setting (or one backtest) may simulate. */
  barsPerSetting: number;
  /** Chart bars a whole search may simulate. */
  totalBars: number;
  /** Candles one setting (or one backtest) may load across every feed, warm-up included. */
  candlesPerSetting: number;
  /** Candles a whole search may load. */
  totalCandles: number;
  /** Markets in one several-markets batch. */
  batchMarkets: number;
}

export type LimitKey = keyof SearchLimits;

/** The limits this server always had: every account's, unless the owner changes one. */
export const TODAY: Readonly<SearchLimits> = Object.freeze({
  combinations: 200,
  variedSettings: 4,
  valuesPerSetting: 20,
  barsPerSetting: 100_000,
  totalBars: 4_000_000,
  candlesPerSetting: 300_000,
  totalCandles: 12_000_000,
  batchMarkets: 20,
});

/** Settings of every account's searches waiting or running at once, server-wide (review F2). */
export const TODAY_QUEUED_COMBINATIONS = 400;

/** The environment suffix of each limit: SEARCH_<suffix> (deprecated: SEARCH_ADMIN_<suffix>, SEARCH_USER_<suffix>). */
export const ENV_SUFFIX: Readonly<Record<LimitKey, string>> = Object.freeze({
  combinations: "MAX_COMBINATIONS",
  variedSettings: "MAX_VARIED_SETTINGS",
  valuesPerSetting: "MAX_VALUES_PER_SETTING",
  barsPerSetting: "MAX_BARS_PER_SETTING",
  totalBars: "MAX_TOTAL_BARS",
  candlesPerSetting: "MAX_CANDLES_PER_SETTING",
  totalCandles: "MAX_TOTAL_CANDLES",
  batchMarkets: "MAX_BATCH_MARKETS",
});
export const QUEUED_ENV = "SEARCH_MAX_QUEUED_COMBINATIONS";
/**
 * An account's own backtests waiting or running at once (RESFIN-01: 20, and
 * three times that across every account on a server that runs research
 * itself). Its own setting, separate from the batch size (review LOW-2).
 */
export const TODAY_ACTIVE_BACKTESTS = 20;
export const ACTIVE_BACKTESTS_ENV = "SEARCH_MAX_ACTIVE_BACKTESTS";
/** CMP-04's name for it, read as a deprecated alias. */
export const DEPRECATED_ACTIVE_BACKTESTS_ENV = "SEARCH_USER_MAX_ACTIVE_BACKTESTS";
/** Candles one single backtest or Stress window may load (review H1, recheck N1; see the header). */
export const CANDLES_PER_BACKTEST_ENV = "SEARCH_MAX_CANDLES_PER_BACKTEST";

const KEYS = Object.keys(TODAY) as LimitKey[];
/** The one setting name of a limit. */
export const envName = (key: LimitKey): string => `SEARCH_${ENV_SUFFIX[key]}`;
/** CMP-04's tier names of a limit, read only as deprecated aliases (see the header). */
export const deprecatedEnvNames = (key: LimitKey): readonly string[] =>
  [`SEARCH_ADMIN_${ENV_SUFFIX[key]}`, `SEARCH_USER_${ENV_SUFFIX[key]}`];

/** What the ceilings are derived from. */
export interface Machine {
  /** Queue lanes (`BACKTEST_MAX_CONCURRENT_RUNS`, already clamped to cores − 1). */
  lanes: number;
  /** One native worker thread's heap (`NATIVE_WORKER_HEAP_MB`, already clamped to RAM). */
  nativeHeapMb: number;
  /** This process's V8 heap limit, bytes. */
  apiHeapBytes: number;
  /** One Pine worker thread's heap (`PINE_WORKER_HEAP_MB`). */
  pineHeapMb: number;
  /** One Pine search setting's wall clock (`PINE_SEARCH_TIME_BUDGET_MS`). */
  pineSearchTimeMs: number;
}

/** A machine input that is not a positive finite number becomes a safe minimum (review LOW-1). */
const SAFE_MINIMUM: Readonly<Machine> = Object.freeze({
  lanes: 1, nativeHeapMb: 256, apiHeapBytes: 512 * 1024 * 1024, pineHeapMb: 64, pineSearchTimeMs: 1_000,
});
function sane(m: Machine): Machine {
  const out = { ...SAFE_MINIMUM };
  for (const key of Object.keys(SAFE_MINIMUM) as (keyof Machine)[]) {
    const v = m[key];
    if (typeof v === "number" && Number.isFinite(v) && v > 0) out[key] = v;
  }
  return out;
}

/** Measured in CMP-03 / here; see the header. */
const WORKER_BYTES_PER_CANDLE = 56;
const API_BYTES_PER_CANDLE = 750;
const SLOWEST_SECONDS_PER_CANDLE = 9.1e-6;
/** A Pine search setting, measured (see the header). */
const PINE_BYTES_PER_BAR = 410;
const PINE_SECONDS_PER_BAR = 21.8e-6;
const CEILING_HOURS = 24;
/**
 * Settings per search, whatever the machine: every setting is a stored row
 * that each progress read ranks. Migration 076 holds the same number as the
 * database's CHECK on `optimization_runs.budget`; change both together.
 */
export const ABSOLUTE_MAX_COMBINATIONS = 10_000;

export interface Ceilings extends SearchLimits {
  queuedCombinations: number;
  /** Candles (and chart bars) one PINE search setting may load. */
  pineCandlesPerSetting: number;
  /** An account's backtests waiting or running. */
  activeBacktests: number;
  /** Candles one single backtest or Stress window may load: also its default (recheck N1). */
  candlesPerBacktest: number;
}

export function ceilingsFor(machine: Machine): Ceilings {
  const m = sane(machine);
  const lanes = Math.max(1, Math.floor(m.lanes));
  const perSetting = Math.floor(Math.min(
    (m.nativeHeapMb * 1024 * 1024) / 2 / WORKER_BYTES_PER_CANDLE,
    m.apiHeapBytes / 4 / lanes / API_BYTES_PER_CANDLE,
  ));
  const combinations = Math.min(ABSOLUTE_MAX_COMBINATIONS, 1_000 * lanes);
  const inADay = Math.floor((CEILING_HOURS * 3600) / SLOWEST_SECONDS_PER_CANDLE);
  const atLeast = (key: LimitKey, v: number) => Math.max(TODAY[key], Math.floor(v));
  const c: SearchLimits = {
    combinations: atLeast("combinations", combinations),
    variedSettings: atLeast("variedSettings", 6),
    valuesPerSetting: atLeast("valuesPerSetting", 100),
    barsPerSetting: atLeast("barsPerSetting", perSetting),
    totalBars: 0,
    candlesPerSetting: atLeast("candlesPerSetting", perSetting),
    totalCandles: 0,
    batchMarkets: atLeast("batchMarkets", 100),
  };
  c.totalBars = atLeast("totalBars", Math.min(c.combinations * c.barsPerSetting, inADay));
  c.totalCandles = atLeast("totalCandles", Math.min(c.combinations * c.candlesPerSetting, inADay));
  const pine = Math.min((m.pineHeapMb * 1024 * 1024) / 2 / PINE_BYTES_PER_BAR, m.pineSearchTimeMs / 1000 / 2 / PINE_SECONDS_PER_BAR,
    c.candlesPerSetting);
  return {
    ...c,
    queuedCombinations: Math.max(TODAY_QUEUED_COMBINATIONS, 2 * c.combinations),
    pineCandlesPerSetting: Math.max(TODAY.candlesPerSetting, Math.floor(pine)),
    activeBacktests: Math.max(TODAY_ACTIVE_BACKTESTS, 100),
    candlesPerBacktest: Math.max(TODAY.candlesPerSetting, Math.floor(m.apiHeapBytes / 2 / lanes / API_BYTES_PER_CANDLE)),
  };
}

export interface Resolved {
  /** Every account's limits. */
  limits: SearchLimits;
  /**
   * Server-wide room for search settings waiting, all accounts; at least the
   * settings per search, so a permitted search can ever start.
   */
  queuedCombinations: number;
  /** An account's backtests waiting or running (three times that across all of them on a server that runs research). */
  activeBacktests: number;
  /** Candles one single backtest or Stress window may load, every feed and warm-up (review H1). */
  candlesPerBacktest: number;
  ceilings: Ceilings;
  /** One sentence per setting that was ignored, lowered or read under a deprecated name, for the start-up log. */
  notes: string[];
}

const isSet = (env: NodeJS.ProcessEnv, name: string): boolean => env[name] !== undefined && env[name]!.trim() !== "";

/** A limit from the environment: a whole number ≥ 1, at most `ceiling`; null when unset or not valid (noted). */
function parseLimit(env: NodeJS.ProcessEnv, name: string, fallback: number, ceiling: number, notes: string[]): number | null {
  if (!isSet(env, name)) return null;
  const raw = env[name]!;
  const n = Number(raw.trim());
  if (!Number.isFinite(n) || n < 1) {
    notes.push(`${name}=${JSON.stringify(raw)} is not a whole number of at least 1; using the default ${fallback}.`);
    return null;
  }
  const whole = Math.floor(n);
  // A ceiling that is not a finite number never lets a value through unclamped (review LOW-1).
  if (!Number.isFinite(ceiling)) return null;
  if (whole > ceiling) {
    notes.push(`${name}=${whole} is above this machine's ceiling; using ${ceiling}.`);
    return ceiling;
  }
  return whole;
}

/**
 * One limit: its own name; else the deprecated names (one alone as is, both:
 * the stricter); else the default. Always within the ceiling.
 */
function readSetting(
  env: NodeJS.ProcessEnv, name: string, deprecated: readonly string[], fallback: number, ceiling: number, notes: string[],
): number {
  const old = deprecated.filter((d) => isSet(env, d));
  if (isSet(env, name)) {
    if (old.length > 0) notes.push(`${old.join(" and ")} ${old.length > 1 ? "are" : "is"} a deprecated name, ignored because ${name} is set.`);
    return parseLimit(env, name, fallback, ceiling, notes) ?? fallback;
  }
  const values = old.map((d) => parseLimit(env, d, fallback, ceiling, notes)).filter((v): v is number => v !== null);
  if (values.length === 0) return fallback;
  const value = Math.min(...values);
  notes.push(`${old.join(" and ")}: deprecated name${old.length > 1 ? "s" : ""} (one limit set applies to every account); `
    + `using ${value}${values.length > 1 ? ", the stricter" : ""} for every account. Rename to ${name}.`);
  return value;
}

/** Pure: the environment and the machine → the one limit set. */
export function resolveSearchLimits(env: NodeJS.ProcessEnv, machine: Machine): Resolved {
  const ceilings = ceilingsFor(machine);
  const notes: string[] = [];
  const limits = Object.fromEntries(KEYS.map((key) =>
    [key, readSetting(env, envName(key), deprecatedEnvNames(key), TODAY[key], ceilings[key], notes)])) as unknown as SearchLimits;
  const configured = readSetting(env, QUEUED_ENV, [], TODAY_QUEUED_COMBINATIONS, ceilings.queuedCombinations, notes);
  const queuedCombinations = Math.max(configured, limits.combinations);
  if (queuedCombinations > configured) {
    notes.push(`${QUEUED_ENV} raised to ${queuedCombinations} so the largest permitted search fits the queue.`);
  }
  const activeBacktests = readSetting(env, ACTIVE_BACKTESTS_ENV, [DEPRECATED_ACTIVE_BACKTESTS_ENV],
    TODAY_ACTIVE_BACKTESTS, ceilings.activeBacktests, notes);
  const candlesPerBacktest = readSetting(env, CANDLES_PER_BACKTEST_ENV, [],
    ceilings.candlesPerBacktest, ceilings.candlesPerBacktest, notes);
  return { limits, queuedCombinations, activeBacktests, candlesPerBacktest, ceilings, notes };
}

/**
 * Search settings a new search may add to the queue now, given every search
 * setting already waiting or running. The same for every account.
 */
export function queueRoom(waiting: number, resolved: Resolved = RESOLVED): number {
  return resolved.queuedCombinations - waiting;
}

/**
 * A Pine search's limits: the account's, with candles and chart bars per
 * setting no more than the Pine worker's own ceiling (review MEDIUM-2).
 * `capped` lists the limits the Pine ceiling lowered.
 */
export function forPine(limits: SearchLimits, resolved: Resolved = RESOLVED): { limits: SearchLimits; capped: LimitKey[] } {
  const cap = resolved.ceilings.pineCandlesPerSetting;
  const capped = (["barsPerSetting", "candlesPerSetting"] as const).filter((k) => limits[k] > cap);
  return { limits: { ...limits, barsPerSetting: Math.min(limits.barsPerSetting, cap), candlesPerSetting: Math.min(limits.candlesPerSetting, cap) }, capped };
}

/** This machine, measured once (the CMP-02 caps). */
export function thisMachine(): Machine {
  const b = workerBudget();
  return {
    lanes: b.backtestLanes, nativeHeapMb: b.nativeHeapMb, apiHeapBytes: v8.getHeapStatistics().heap_size_limit,
    pineHeapMb: b.pineHeapMb,
    // The same reading as `pine/searchCombination.ts` PINE_SEARCH_TIME_BUDGET_MS (a test holds them equal).
    pineSearchTimeMs: envInt("PINE_SEARCH_TIME_BUDGET_MS", 45_000, 1_000, 2 ** 31 - 1 - 2_000),
  };
}

const RESOLVED = resolveSearchLimits(process.env, thisMachine());

/**
 * A Compute Helper device's own ceiling (CMP-05/06). Each limit it names is
 * the most a job on that device may use; the server's limit set still applies.
 */
export type DeviceCeiling = Partial<SearchLimits>;

/** The effective limits for any account (and, later, on this device). */
export function limitsFor(device?: DeviceCeiling, resolved: Resolved = RESOLVED): SearchLimits {
  const set = resolved.limits;
  if (!device) return { ...set };
  return Object.fromEntries(KEYS.map((key) => {
    const d = device[key];
    return [key, typeof d === "number" && Number.isFinite(d) && d >= 1 ? Math.min(set[key], Math.floor(d)) : set[key]];
  })) as unknown as SearchLimits;
}

/** Server-wide room for search settings waiting or running. */
export const MAX_QUEUED_COMBINATIONS = RESOLVED.queuedCombinations;
/** An account's backtests waiting or running at once. */
export const ACTIVE_BACKTESTS = RESOLVED.activeBacktests;
/** Candles one single backtest or Stress window may load (every account). */
export const CANDLES_PER_BACKTEST = RESOLVED.candlesPerBacktest;

/** What the start-up log states, once. */
export function searchLimitsSummary(resolved: Resolved = RESOLVED): Resolved & { machine: Machine; cores: number } {
  return { ...resolved, machine: thisMachine(), cores: os.availableParallelism() };
}

/** Which limit refused, said after a refusal: the same words for every account. */
export function limitSource(key: LimitKey): string {
  return `the limit ${envName(key)} set on this server`;
}

/**
 * OWNER17:CMP-10 — what one run on one of the account's computers may hold,
 * from that computer's OWN report (`compute/deviceSample.ts`), not this
 * server's heap: the computer simulates, so its own worker heap is the bound.
 *
 *  - native run / Stress window: half its native worker heap at 56 B a candle
 *    (the CMP-03 measure this server uses for its own lanes);
 *  - Pine search setting: half its Pine worker heap at 410 B a bar (review
 *    MEDIUM-2's measure).
 * A computer that does not state its heaps (an older runner) is taken to have
 * the runner's defaults on its stated memory: the native heap is 2,048 MB, at
 * most half its memory shared by its lanes; the Pine heap 512 MB.
 *
 * This is the computer's side only. The data a computer is handed is still
 * read and packed by THIS server (a computer has no database or provider
 * access), so the claim also keeps this server's own read bound
 * (`candlesPerBacktest` for one run, the search limits for a setting).
 */
export interface DeviceCapacity { nativeCandles: number; pineBars: number }

export function deviceCapacity(sample: {
  memTotalMb: number; lanes: number; nativeHeapMb?: number; pineHeapMb?: number;
} | null): DeviceCapacity | null {
  if (!sample) return null;
  const lanes = Math.max(1, Math.floor(sample.lanes));
  const nativeHeapMb = sample.nativeHeapMb ?? Math.min(2048, Math.max(256, Math.floor(sample.memTotalMb / 2 / lanes)));
  const pineHeapMb = sample.pineHeapMb ?? 512;
  return {
    nativeCandles: Math.floor((nativeHeapMb * 1024 * 1024) / 2 / WORKER_BYTES_PER_CANDLE),
    pineBars: Math.floor((pineHeapMb * 1024 * 1024) / 2 / PINE_BYTES_PER_BAR),
  };
}
