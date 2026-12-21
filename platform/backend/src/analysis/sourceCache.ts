/**
 * R23 C3: a small in-memory cache for the public reference sources the
 * analysis workspace reads (CoinGecko, DefiLlama, SEC EDGAR).
 *
 * - One upstream request per key at a time (concurrent readers share it).
 * - A value is fresh for `ttlMs`; after that the next read refreshes it.
 * - When a refresh fails (429, timeout, 5xx) and the last good value is still
 *   younger than `maxStaleMs`, that value is served marked `stale` with the
 *   failure, instead of an error: the reader sees its age, never a silent mix.
 * - After a failed refresh the source is not asked again for `retryAfterMs`
 *   (the stale value, or the failure, is answered meanwhile), so an outage or
 *   a 429 is not prolonged by every reader.
 * - Bounded: at most `maxEntries` keys (oldest evicted).
 *
 * Nothing is written anywhere else; a restart starts empty.
 */
import { request as httpsRequest } from "node:https";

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
    /** After a failed refresh, how long before the source is asked again (default 60 s). */
    retryAfterMs?: number; now?: () => number }) {}

  private now(): number { return this.options.now?.() ?? Date.now(); }

  /** The last failed refresh per key: no new upstream request until `retryAfterMs` has passed. */
  private readonly failures = new Map<string, { at: number; error: unknown }>();

  async get(key: string, load: () => Promise<T>): Promise<Cached<T>> {
    const hit = this.entries.get(key);
    if (hit && this.now() - hit.fetchedAt < this.options.ttlMs) {
      return { value: hit.value, fetchedAt: hit.fetchedAt, stale: false, staleReason: null };
    }
    const pending = this.inFlight.get(key);
    if (pending) return pending;
    const staleOr = (error: unknown): Cached<T> => {
      const last = this.entries.get(key);
      if (last && this.now() - last.fetchedAt < this.options.maxStaleMs) {
        return { value: last.value, fetchedAt: last.fetchedAt, stale: true,
          staleReason: error instanceof Error ? error.message : String(error) };
      }
      throw error;
    };
    // A source that just failed (429, outage) is not asked again on every read.
    const failed = this.failures.get(key);
    const retryAfter = this.options.retryAfterMs ?? 60_000;
    if (failed && this.now() - failed.at < retryAfter) {
      // Say when the source will be asked again.
      const next = new Date(failed.at + retryAfter).toISOString().slice(11, 16);
      const e = failed.error;
      return staleOr(e instanceof SourceError ? new SourceError(`${e.message}; next try after ${next} UTC`, e.code)
        : new Error(`${e instanceof Error ? e.message : String(e)}; next try after ${next} UTC`));
    }
    const run: Promise<Cached<T>> = Promise.resolve().then(load).then((value) => {
      const fetchedAt = this.now();
      this.failures.delete(key);
      this.entries.delete(key);
      this.entries.set(key, { value, fetchedAt });
      while (this.entries.size > this.options.maxEntries) this.entries.delete(this.entries.keys().next().value!);
      return { value, fetchedAt, stale: false, staleReason: null };
    }, (error: unknown) => {
      this.failures.set(key, { at: this.now(), error });
      return staleOr(error);
    }).finally(() => {
      if (this.inFlight.get(key) === run) this.inFlight.delete(key);
    });
    this.inFlight.set(key, run);
    return run;
  }

  clear(): void { this.entries.clear(); this.inFlight.clear(); this.failures.clear(); }
}

/** A typed upstream failure whose message is safe to show (no URL secrets: these sources take none). */
export class SourceError extends Error {
  constructor(message: string, readonly code: "rate_limited" | "unavailable" | "refused" | "malformed") {
    super(message);
  }
}

export type Fetcher = (url: string, init: { headers: Record<string, string>; signal: AbortSignal;
  /** R25: a read that the source only offers as a POST query (Hyperliquid's info endpoint). Never a mutation. */
  method?: "GET" | "POST"; body?: string }) => Promise<Response>;

/** GET JSON with a timeout; a non-2xx answer becomes a `SourceError` naming the source. */
export async function getJson(fetcher: Fetcher, source: string, url: string, headers: Record<string, string>,
  timeoutMs = 12_000, query?: { body: unknown }): Promise<unknown> {
  let response: Response;
  try {
    response = await fetcher(url, { headers: { accept: "application/json", ...headers,
      ...(query ? { "content-type": "application/json" } : {}) }, signal: AbortSignal.timeout(timeoutMs),
    ...(query ? { method: "POST" as const, body: JSON.stringify(query.body) } : {}) });
  } catch {
    throw new SourceError(`${source} did not answer`, "unavailable");
  }
  // The cache in front says when the next attempt is (it differs per source); no fixed promise here.
  if (response.status === 429) throw new SourceError(`${source} rate limit reached`, "rate_limited");
  if (response.status === 403 || response.status === 401) throw new SourceError(`${source} refused the request (HTTP ${response.status})`, "refused");
  if (!response.ok) throw new SourceError(`${source} answered HTTP ${response.status}`, "unavailable");
  try { return await response.json(); }
  catch { throw new SourceError(`${source} sent an unreadable answer`, "malformed"); }
}

/**
 * R25 re-review: a fetch over node:https with an explicit 30 s connect + response budget. Node's built-in fetch
 * gives up connecting after 10 s, which a slow source (GDELT, observed 12.8 s) regularly exceeds. GET or a
 * JSON POST only; the answer is wrapped in a standard Response.
 */
export const patientFetcher: Fetcher = (url, init) => new Promise<Response>((resolve, reject) => {
  const req = httpsRequest(url, { method: init.method ?? "GET", headers: init.headers, timeout: 30_000 }, (res) => {
    const chunks: Buffer[] = [];
    res.on("data", (c: Buffer) => chunks.push(c));
    res.on("end", () => resolve(new Response(Buffer.concat(chunks), { status: res.statusCode ?? 502,
      headers: Object.fromEntries(Object.entries(res.headers).filter(([, v]) => typeof v === "string") as Array<[string, string]>) })));
    res.on("error", reject);
  });
  req.on("timeout", () => req.destroy(new Error("timed out")));
  req.on("error", reject);
  init.signal.addEventListener("abort", () => req.destroy(new Error("aborted")), { once: true });
  if (init.body) req.write(init.body);
  req.end();
});
