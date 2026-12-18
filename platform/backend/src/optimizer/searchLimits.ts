/**
 * OWNER17:CMP-04 — what one account's searches and backtests may cost.
 *
 * ONE resolver: (role, and later a Compute Helper device) → effective limits.
 * Every route that used the fixed constants in `gridSearch.ts` reads its
 * account's limits from here (`limitsFor`), and the UI reads the same object
 * from `GET /api/optimizer/runs/limits`.
 *
 * ── Defaults are today's values (fail closed) ───────────────────────────
 *
 * Unset, both tiers are exactly the limits this server always had
 * (`TODAY`): 200 settings per search, 100,000 chart bars and 300,000 candles
 * per setting, 4,000,000 bars and 12,000,000 candles per search, 4 settings
 * varied with 20 values each, 20 markets per batch. Nothing gets looser
 * unless the owner sets it.
 *
 * ── The owner raises a tier by environment (`.env.example`) ─────────────
 *
 *   SEARCH_ADMIN_<LIMIT>  the administrator (owner) account
 *   SEARCH_USER_<LIMIT>   every standard (invited) account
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
 * No ceiling is ever below today's value, so the defaults always stand.
 *
 * ── A device ceiling later (CMP-05/06) ──────────────────────────────────
 *
 * `limitsFor(role, device)` takes an optional per-device ceiling and returns
 * the smaller of the two for each limit. Nothing passes one yet.
 *
 * Pine's own time, memory and sandbox limits (`pine/runInWorker.ts`,
 * `pine/interpreter.ts`, `api/routes/pine.ts`) are not here and unchanged.
 * Objective, ranking and the in-sample/out-of-sample/holdout split are not
 * read or changed by anything here.
 */
import os from "node:os";
import v8 from "node:v8";
import { workerBudget } from "../pine/runInWorker";
import type { UserRole } from "../repositories/users";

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
  /** Markets in one several-markets batch; a standard account's waiting backtests too. */
  batchMarkets: number;
}

export type LimitKey = keyof SearchLimits;

/** The limits this server always had. Both tiers start here. */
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

/** The environment suffix of each limit: SEARCH_ADMIN_<suffix>, SEARCH_USER_<suffix>. */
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

const KEYS = Object.keys(TODAY) as LimitKey[];
const ROLES: readonly UserRole[] = ["admin", "user"];
export const envName = (role: UserRole, key: LimitKey): string => `SEARCH_${role.toUpperCase()}_${ENV_SUFFIX[key]}`;

/** What the ceilings are derived from. */
export interface Machine {
  /** Queue lanes (`BACKTEST_MAX_CONCURRENT_RUNS`, already clamped to cores − 1). */
  lanes: number;
  /** One native worker thread's heap (`NATIVE_WORKER_HEAP_MB`, already clamped to RAM). */
  nativeHeapMb: number;
  /** This process's V8 heap limit, bytes. */
  apiHeapBytes: number;
}

/** Measured in CMP-03 / here; see the header. */
const WORKER_BYTES_PER_CANDLE = 56;
const API_BYTES_PER_CANDLE = 750;
const SLOWEST_SECONDS_PER_CANDLE = 9.1e-6;
const CEILING_HOURS = 24;
/**
 * Settings per search, whatever the machine: every setting is a stored row
 * that each progress read ranks. Migration 076 holds the same number as the
 * database's CHECK on `optimization_runs.budget`; change both together.
 */
export const ABSOLUTE_MAX_COMBINATIONS = 10_000;

export interface Ceilings extends SearchLimits { queuedCombinations: number }

export function ceilingsFor(m: Machine): Ceilings {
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
  return { ...c, queuedCombinations: Math.max(TODAY_QUEUED_COMBINATIONS, 2 * c.combinations) };
}

export interface Resolved {
  admin: SearchLimits;
  user: SearchLimits;
  /** Server-wide: at least the largest tier's settings per search, so a permitted search can ever start. */
  queuedCombinations: number;
  ceilings: Ceilings;
  /** One sentence per setting that was ignored or lowered, for the start-up log. */
  notes: string[];
}

/** A limit from the environment: a whole number ≥ 1, at most `ceiling`; otherwise the default. */
function readLimit(env: NodeJS.ProcessEnv, name: string, fallback: number, ceiling: number, notes: string[]): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw.trim());
  if (!Number.isFinite(n) || n < 1) {
    notes.push(`${name}=${JSON.stringify(raw)} is not a whole number of at least 1; using the default ${fallback}.`);
    return fallback;
  }
  const whole = Math.floor(n);
  if (whole > ceiling) {
    notes.push(`${name}=${whole} is above this machine's ceiling; using ${ceiling}.`);
    return ceiling;
  }
  return whole;
}

/** Pure: the environment and the machine → both tiers. */
export function resolveSearchLimits(env: NodeJS.ProcessEnv, machine: Machine): Resolved {
  const ceilings = ceilingsFor(machine);
  const notes: string[] = [];
  const tier = (role: UserRole): SearchLimits => Object.fromEntries(KEYS.map((key) =>
    [key, readLimit(env, envName(role, key), TODAY[key], ceilings[key], notes)])) as unknown as SearchLimits;
  const admin = tier("admin");
  const user = tier("user");
  const configured = readLimit(env, QUEUED_ENV, TODAY_QUEUED_COMBINATIONS, ceilings.queuedCombinations, notes);
  const queuedCombinations = Math.max(configured, admin.combinations, user.combinations);
  if (queuedCombinations > configured) {
    notes.push(`${QUEUED_ENV} raised to ${queuedCombinations} so the largest permitted search fits the queue.`);
  }
  return { admin, user, queuedCombinations, ceilings, notes };
}

/** This machine, measured once (the CMP-02 caps). */
export function thisMachine(): Machine {
  const b = workerBudget();
  return { lanes: b.backtestLanes, nativeHeapMb: b.nativeHeapMb, apiHeapBytes: v8.getHeapStatistics().heap_size_limit };
}

const RESOLVED = resolveSearchLimits(process.env, thisMachine());

/**
 * A Compute Helper device's own ceiling (CMP-05/06). Each limit it names is
 * the most a job on that device may use; the account's tier still applies.
 */
export type DeviceCeiling = Partial<SearchLimits>;

/** The effective limits for an account of this role (and, later, on this device). */
export function limitsFor(role: UserRole, device?: DeviceCeiling, resolved: Resolved = RESOLVED): SearchLimits {
  const tier = resolved[ROLES.includes(role) ? role : "user"];
  if (!device) return { ...tier };
  return Object.fromEntries(KEYS.map((key) => {
    const d = device[key];
    return [key, typeof d === "number" && Number.isFinite(d) && d >= 1 ? Math.min(tier[key], Math.floor(d)) : tier[key]];
  })) as unknown as SearchLimits;
}

/** Server-wide cap on search settings waiting or running. */
export const MAX_QUEUED_COMBINATIONS = RESOLVED.queuedCombinations;

/** What the start-up log states, once. */
export function searchLimitsSummary(resolved: Resolved = RESOLVED): Resolved & { machine: Machine; cores: number } {
  return { ...resolved, machine: thisMachine(), cores: os.availableParallelism() };
}

/**
 * Who sets a limit, said after a refusal: the owner reads the setting to
 * change; a standard account reads that the administrator decides.
 */
export function limitSource(role: UserRole, key: LimitKey): string {
  return role === "admin"
    ? `the administrator limit ${envName("admin", key)} on this server`
    : "the limit the administrator sets for standard accounts";
}

export const roleOf = (admin: boolean): UserRole => (admin ? "admin" : "user");
