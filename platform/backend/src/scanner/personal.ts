/**
 * R20-02 (owner V5 mission): the Screener over an account's OWN list.
 *
 * The universe is one of the account's watchlists (canonical instrument ids,
 * any reachable venue, stocks, ETFs, FX, metals). Bars are read through the
 * Platform's own candle route — same providers, calendars, sessions, candle
 * cache and the account's own connections — and scored by the screener
 * service's `/api/screener/rows`, the same calculation as the shared table.
 *
 * Bounded on purpose: at most PERSONAL_SCREENER_LIMIT markets per scan, a few
 * reads at a time, one scan per account in flight, and a result reused for
 * PERSONAL_SCREENER_TTL_MS. Nothing runs in the background: a scan happens
 * when the account opens or refreshes its Screener.
 *
 * R22-04: and bounded in TIME. A cold read of 1,800 bars takes 3–12 s per
 * series on the preview's providers (measured), and nothing bounded the scan
 * itself, so a slow or silent provider held the whole list on "Scoring…"
 * until the web proxy gave up at 120 s. Each read now has a timeout; a venue
 * that timed out is not asked again in the same scan; a read not finished
 * within the scan's budget fails as such; and the scan answers with what it
 * read. Every failure is the row's own, named and shown — no bar is invented.
 */
import { canonicalizeLegacySpotSymbol, normalizeCanonicalInstrumentId } from "../market/model";
import { venueRegistry } from "../market/venues";

export const PERSONAL_SCREENER_LIMIT = 30;
export const PERSONAL_SCREENER_TTL_MS = 60_000;
/** A refresh within this long of the last scan gets that scan (no storms from repeated clicks). */
export const PERSONAL_SCREENER_MIN_REFRESH_MS = 15_000;
const READ_CONCURRENCY = 4;
/** R22-04: one candle read's limit; a provider slower than this is named as not answering. */
export const PERSONAL_READ_TIMEOUT_MS = 25_000;
/** R22-04: all of a scan's reads finish within this (then the screener scores what was read). */
export const PERSONAL_READ_BUDGET_MS = 55_000;
/** R22-04: a session (open/closed) read is a label, never worth holding the scan for. */
export const PERSONAL_SESSION_TIMEOUT_MS = 8_000;

export interface PersonalScanLimits { readTimeoutMs: number; readBudgetMs: number; sessionTimeoutMs: number }

const SCREENABLE = new Set(["spot", "perpetual", "stock", "etf", "fx_pair", "commodity"]);
/** OTC FX and metal quotes carry tick counts, not traded volume. */
const NO_TRADED_VOLUME = new Set(["fx_pair", "commodity"]);
const SESSION_MARKETS = new Set(["stock", "etf", "fx_pair", "commodity"]);

export interface PersonalItem {
  id: string;
  venue: string;
  venueLabel: string;
  marketType: string;
  base: string;
  quote: string;
  /** Plain ticker for display and pattern links: AAPL, BTCUSDT, EURUSD. */
  ticker: string;
  volume: boolean;
  session: boolean;
}

export interface Skipped { symbol: string; reason: string }

/** Which list entries the Screener can score, in list order, and why the rest are left out. */
export function personalUniverse(symbols: readonly string[]): { items: PersonalItem[]; skipped: Skipped[] } {
  const items: PersonalItem[] = [];
  const skipped: Skipped[] = [];
  const seen = new Set<string>();
  for (const symbol of symbols) {
    const id = normalizeCanonicalInstrumentId(symbol) ?? canonicalizeLegacySpotSymbol(symbol);
    if (!id) { skipped.push({ symbol, reason: "Not a market the Screener can identify." }); continue; }
    if (seen.has(id)) continue;
    seen.add(id);
    const [, , venue = "", marketType = "", base = "", quote = ""] = id.split(":");
    if (!SCREENABLE.has(marketType)) {
      skipped.push({ symbol: id, reason: marketType === "index"
        ? "Index charts are not scored by the Screener."
        : "Futures contracts are not scored by the Screener." });
      continue;
    }
    if (items.length >= PERSONAL_SCREENER_LIMIT) {
      skipped.push({ symbol: id, reason: `Over the ${PERSONAL_SCREENER_LIMIT}-market limit for one scan.` });
      continue;
    }
    items.push({
      id, venue, venueLabel: venueRegistry.get(venue)?.label ?? venue, marketType, base, quote,
      ticker: marketType === "stock" || marketType === "etf" ? base : `${base}${quote}`,
      volume: !NO_TRADED_VOLUME.has(marketType), session: SESSION_MARKETS.has(marketType),
    });
  }
  return { items, skipped };
}

export type CandleRead =
  | { bars: number[][]; fetchedAt: number }
  | { failure: string };

export interface PersonalScanDeps {
  requirements(): Promise<{ timeframes: string[]; bars: number }>;
  candles(item: PersonalItem, timeframe: string, bars: number): Promise<CandleRead>;
  session(item: PersonalItem): Promise<{ open: boolean; reason?: string } | null>;
  rows(body: unknown): Promise<{ timeframes: string[]; rows: Array<Record<string, unknown>>; settings?: unknown }>;
  now(): number;
  /** Tests only: smaller bounds. */
  limits?: PersonalScanLimits;
}

const seconds = (ms: number) => `${Math.max(1, Math.round(ms / 1000))} s`;

/** A value, or `timedOut` once `ms` passes (the read itself is left to finish on its own). */
function within<T>(work: Promise<T>, ms: number): Promise<T | typeof TIMED_OUT> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<typeof TIMED_OUT>((resolve) => { timer = setTimeout(() => resolve(TIMED_OUT), Math.max(0, ms)); });
  return Promise.race([work, limit]).finally(() => clearTimeout(timer));
}
const TIMED_OUT = Symbol("timed out");

async function pool<T>(jobs: Array<() => Promise<T>>, limit: number): Promise<T[]> {
  const out: T[] = new Array(jobs.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, jobs.length) }, async () => {
    while (next < jobs.length) { const index = next++; out[index] = await jobs[index]!(); }
  }));
  return out;
}

export interface PersonalScan {
  computedAt: number;
  timeframes: string[];
  rows: Array<Record<string, unknown>>;
  skipped: Skipped[];
  /** R22-04: the screener's indicator and checklist settings the rows were scored with. */
  settings?: unknown;
}

export async function scanPersonal(items: PersonalItem[], skipped: Skipped[], deps: PersonalScanDeps): Promise<PersonalScan> {
  const computedAt = deps.now();
  if (items.length === 0) return { computedAt, timeframes: [], rows: [], skipped };
  const { timeframes, bars } = await deps.requirements();
  const limits = deps.limits ?? { readTimeoutMs: PERSONAL_READ_TIMEOUT_MS, readBudgetMs: PERSONAL_READ_BUDGET_MS,
    sessionTimeoutMs: PERSONAL_SESSION_TIMEOUT_MS };
  const deadline = Date.now() + limits.readBudgetMs;
  const budgetSpent = `Not read: this scan's ${seconds(limits.readBudgetMs)} limit for reading market data was reached. Try again.`;
  /** Venues that timed out in this scan, with the words said for each of their later reads. */
  const silent = new Map<string, string>();
  const read = async (item: PersonalItem, tf: string): Promise<CandleRead> => {
    const skip = silent.get(item.venue);
    if (skip) return { failure: skip };
    const left = deadline - Date.now();
    if (left <= 0) return { failure: budgetSpent };
    const cutByBudget = left < limits.readTimeoutMs;
    const result = await within(deps.candles(item, tf, bars), Math.min(limits.readTimeoutMs, left));
    if (result !== TIMED_OUT) return result;
    if (cutByBudget) return { failure: budgetSpent };
    silent.set(item.venue, `${item.venueLabel} did not answer earlier in this scan, so it was not asked again. Try again.`);
    return { failure: `${item.venueLabel} did not answer within ${seconds(limits.readTimeoutMs)}. Try again.` };
  };
  const session = async (item: PersonalItem) => {
    const left = deadline - Date.now();
    if (left <= 0) return null;
    const result = await within(deps.session(item), Math.min(limits.sessionTimeoutMs, left));
    return result === TIMED_OUT ? null : result;
  };
  // Session labels first (few, small), then the bars, in one bounded pool.
  const sessionJobs = items.map((item, index) => async () =>
    ({ index, session: item.session ? await session(item) : null }));
  const readJobs = items.flatMap((item) => timeframes.map((tf) => async () => ({ id: item.id, tf, read: await read(item, tf) })));
  const done = await pool<unknown>([...sessionJobs, ...readJobs], READ_CONCURRENCY);
  const sessions = (done.slice(0, items.length) as Array<{ session: { open: boolean; reason?: string } | null }>)
    .map((entry) => entry.session);
  const reads = (done.slice(items.length) as Array<{ id: string; tf: string; read: CandleRead }>)
    .map((entry) => [entry.id, entry.tf, entry.read] as const);
  const series = new Map<string, Record<string, unknown>>();
  for (const [id, tf, read] of reads) {
    const block = "failure" in read ? { failure: read.failure, fetched_at: null }
      : { bars: read.bars, fetched_at: read.fetchedAt };
    series.set(id, { ...(series.get(id) ?? {}), [tf]: block });
  }
  const scored = await deps.rows({
    as_of: computedAt,
    items: items.map((item) => ({
      key: item.id, volume: item.volume, series: series.get(item.id) ?? {},
      market: { venue: item.venue, market_type: item.marketType, symbol: item.ticker,
        label: item.venueLabel, omits_empty_bars: true },
    })),
  });
  const rows = scored.rows.map((row, index) => {
    const item = items[index]!;
    const session = sessions[index];
    return { ...row, market: { ...(row.market as Record<string, unknown>), base: item.base, quote: item.quote,
      ...(session ? { session } : {}) } };
  });
  return { computedAt, timeframes: scored.timeframes, rows, skipped,
    ...(scored.settings !== undefined ? { settings: scored.settings } : {}) };
}

/** Whether any market's read failed in this scan (kept briefly, so "Try again" can try again). */
function hasFailedRead(scan: PersonalScan): boolean {
  return scan.rows.some((row) => Object.values((row.series ?? {}) as Record<string, { failure?: unknown }>)
    .some((series) => series && series.failure));
}

/**
 * One scan per account in flight; a recent scan is reused. Keyed by account and list contents.
 *
 * Review M3: a request for a DIFFERENT list (or a new revision) while a scan is
 * running waits for that scan to finish before starting its own, so switching
 * lists back and forth never stacks overlapping scans for one account.
 * Review L4: a scan in which some read failed is reused only for the short
 * refresh window, not the full TTL.
 */
export class PersonalScanCache {
  private readonly entries = new Map<string, {
    key: string; at: number; settled: boolean; ttl: number; scan: Promise<PersonalScan>;
  }>();

  constructor(private readonly now: () => number = Date.now) {}

  get(userId: string, key: string, refresh: boolean, run: () => Promise<PersonalScan>): Promise<PersonalScan> {
    const entry = this.entries.get(userId);
    const age = entry ? this.now() - entry.at : Infinity;
    // A scan still running is always joined, never started twice.
    const reusable = entry && entry.key === key && (!entry.settled
      || age < Math.min(entry.ttl, refresh ? PERSONAL_SCREENER_MIN_REFRESH_MS : PERSONAL_SCREENER_TTL_MS));
    if (reusable) return entry.scan;
    const scan = entry && !entry.settled ? entry.scan.then(() => undefined, () => undefined).then(run) : run();
    const fresh = { key, at: this.now(), settled: false, ttl: PERSONAL_SCREENER_TTL_MS, scan };
    this.entries.set(userId, fresh);
    fresh.scan.then((scan) => {
      fresh.settled = true; fresh.at = this.now();
      if (hasFailedRead(scan)) fresh.ttl = PERSONAL_SCREENER_MIN_REFRESH_MS;
    },
    // A failed scan is not kept: the next request tries again.
    () => { if (this.entries.get(userId) === fresh) this.entries.delete(userId); });
    return fresh.scan;
  }
}
