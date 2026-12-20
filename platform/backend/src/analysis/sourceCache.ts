/**
 * R23 C3: a small in-memory cache for the public reference sources the
 * analysis workspace reads (CoinGecko, DefiLlama, SEC EDGAR).
 *
 * - One upstream request per key at a time (concurrent readers share it).
 * - A value is fresh for `ttlMs`; after that the next read refreshes it.
 * - When a refresh fails (429, timeout, 5xx) and the last good value is still
 *   younger than `maxStaleMs`, that value is served marked `stale` with the
 *   failure, instead of an error: the reader sees its age, never a silent mix.
 * - Bounded: at most `maxEntries` keys (oldest evicted).
 *
 * Nothing is written anywhere else; a restart starts empty.
 */
export interface Cached<T> {
  value: T;
  /** When the upstream answered (epoch ms). */
  fetchedAt: number;
  stale: boolean;
  /** Why it is stale: the refresh failure, in plain words. */
  staleReason: string | null;
}

export class SourceCache<T> {
  private readonly entries = new Map<string, { value: T; fetchedAt: number }>();
  private readonly inFlight = new Map<string, Promise<Cached<T>>>();

  constructor(private readonly options: { ttlMs: number; maxStaleMs: number; maxEntries: number;
    now?: () => number }) {}

  private now(): number { return this.options.now?.() ?? Date.now(); }

  async get(key: string, load: () => Promise<T>): Promise<Cached<T>> {
    const hit = this.entries.get(key);
    if (hit && this.now() - hit.fetchedAt < this.options.ttlMs) {
      return { value: hit.value, fetchedAt: hit.fetchedAt, stale: false, staleReason: null };
    }
    const pending = this.inFlight.get(key);
    if (pending) return pending;
    const run = (async (): Promise<Cached<T>> => {
      try {
        const value = await load();
        const fetchedAt = this.now();
        this.entries.delete(key);
        this.entries.set(key, { value, fetchedAt });
        while (this.entries.size > this.options.maxEntries) this.entries.delete(this.entries.keys().next().value!);
        return { value, fetchedAt, stale: false, staleReason: null };
      } catch (error) {
        const last = this.entries.get(key);
        if (last && this.now() - last.fetchedAt < this.options.maxStaleMs) {
          return { value: last.value, fetchedAt: last.fetchedAt, stale: true,
            staleReason: error instanceof Error ? error.message : String(error) };
        }
        throw error;
      } finally {
        this.inFlight.delete(key);
      }
    })();
    this.inFlight.set(key, run);
    return run;
  }

  clear(): void { this.entries.clear(); this.inFlight.clear(); }
}

/** A typed upstream failure whose message is safe to show (no URL secrets: these sources take none). */
export class SourceError extends Error {
  constructor(message: string, readonly code: "rate_limited" | "unavailable" | "refused" | "malformed") {
    super(message);
  }
}

export type Fetcher = (url: string, init: { headers: Record<string, string>; signal: AbortSignal }) => Promise<Response>;

/** GET JSON with a timeout; a non-2xx answer becomes a `SourceError` naming the source. */
export async function getJson(fetcher: Fetcher, source: string, url: string, headers: Record<string, string>,
  timeoutMs = 12_000): Promise<unknown> {
  let response: Response;
  try {
    response = await fetcher(url, { headers: { accept: "application/json", ...headers }, signal: AbortSignal.timeout(timeoutMs) });
  } catch {
    throw new SourceError(`${source} did not answer`, "unavailable");
  }
  if (response.status === 429) throw new SourceError(`${source} rate limit reached; try again in a minute`, "rate_limited");
  if (response.status === 403 || response.status === 401) throw new SourceError(`${source} refused the request (HTTP ${response.status})`, "refused");
  if (!response.ok) throw new SourceError(`${source} answered HTTP ${response.status}`, "unavailable");
  try { return await response.json(); }
  catch { throw new SourceError(`${source} sent an unreadable answer`, "malformed"); }
}
