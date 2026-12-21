/**
 * R25 re-review: a cache for slow or rate-limited sources (GDELT) that
 *
 *  - keeps the last GOOD answer in memory AND on disk (ANALYSIS_CACHE_DIR),
 *    so a restart does not lose it;
 *  - after `ttlMs` answers the last good copy at once and refreshes it in
 *    the background (a reader never waits on a slow source when it has a copy);
 *  - after a failed refresh does not ask again for `retryAfterMs`, and says
 *    when it will (`nextRetryAt`) — no "try again in a minute" when the next
 *    attempt is ten minutes away;
 *  - with no copy at all, waits for the source once and reports the failure
 *    with the next retry time.
 */
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface DiskCached<T> {
  value: T;
  fetchedAt: number;
  /** True when the last refresh failed and this copy is older than intended. */
  stale: boolean;
  staleReason: string | null;
  /** When a failed source will be asked again (epoch ms), or null. */
  nextRetryAt: number | null;
}

/** This process's user owns the path and nobody else may write to it (POSIX; always true where uids do not exist). */
export function ownedPrivately(path: string): boolean {
  try {
    const s = statSync(path);
    const uid = typeof process.getuid === "function" ? process.getuid() : null;
    if (uid !== null && s.uid !== uid) return false;
    return (s.mode & 0o022) === 0;
  } catch { return false; }
}

const hhmm = (ms: number) => `${new Date(ms).toISOString().slice(11, 16)} UTC`;

export class DiskCache<T> {
  private readonly memory = new Map<string, { value: T; fetchedAt: number }>();
  private readonly inFlight = new Map<string, Promise<void>>();
  private readonly failures = new Map<string, { at: number; message: string }>();
  private readonly dir: string | null;

  constructor(private readonly name: string, private readonly options: { ttlMs: number; maxStaleMs: number; retryAfterMs: number;
    now?: () => number; dir?: string | null }) {
    this.dir = options.dir === undefined ? (process.env.ANALYSIS_CACHE_DIR ?? join(tmpdir(), "trading-scene-analysis")) : options.dir;
  }

  private now(): number { return this.options.now?.() ?? Date.now(); }
  private file(key: string): string | null { return this.dir ? join(this.dir, `${this.name}-${key.replace(/[^A-Za-z0-9_-]/g, "_")}.json`) : null; }

  private copy(key: string): { value: T; fetchedAt: number } | null {
    const mem = this.memory.get(key);
    if (mem) return mem;
    const f = this.file(key);
    if (!f) return null;
    // R26-C7: the default directory is under the shared tmpdir. A copy some other local user (or a sibling
    // container sharing /tmp) planted or can rewrite is not read: it would be served to every account.
    if (!ownedPrivately(f) || !ownedPrivately(this.dir!)) return null;
    try {
      const e = JSON.parse(readFileSync(f, "utf8")) as { value: T; fetchedAt: number };
      if (typeof e.fetchedAt !== "number") return null;
      this.memory.set(key, e);
      return e;
    } catch { return null; }
  }

  private refresh(key: string, load: () => Promise<T>): Promise<void> {
    const pending = this.inFlight.get(key);
    if (pending) return pending;
    const run = load().then((value) => {
      const e = { value, fetchedAt: this.now() };
      this.memory.set(key, e);
      this.failures.delete(key);
      const f = this.file(key);
      if (f) {
        try { mkdirSync(this.dir!, { recursive: true, mode: 0o700 }); writeFileSync(f, JSON.stringify(e), { mode: 0o600 }); }
        catch { /* memory still holds it */ }
      }
    }, (error: unknown) => {
      this.failures.set(key, { at: this.now(), message: error instanceof Error ? error.message : String(error) });
    }).finally(() => this.inFlight.delete(key));
    this.inFlight.set(key, run);
    return run;
  }

  async get(key: string, load: () => Promise<T>): Promise<DiskCached<T>> {
    const t = this.now();
    const failed = this.failures.get(key);
    const blocked = failed && t - failed.at < this.options.retryAfterMs ? failed.at + this.options.retryAfterMs : null;
    let have = this.copy(key);
    if (!have) {
      // Nothing to show yet: wait for the source once (unless it just failed).
      if (!blocked) await this.refresh(key, load);
      have = this.copy(key);
      if (!have) {
        const f = this.failures.get(key);
        const next = f ? f.at + this.options.retryAfterMs : null;
        throw new Error(`${f?.message ?? "The source did not answer"}${next ? `; next try after ${hhmm(next)}` : ""}`);
      }
    } else if (t - have.fetchedAt > this.options.maxStaleMs && !blocked) {
      await this.refresh(key, load); // too old to show: wait for the source
      have = this.copy(key)!;
    } else if (t - have.fetchedAt >= this.options.ttlMs && !blocked) {
      void this.refresh(key, load); // answer with the copy now; the next read gets the new one
    }
    const f = this.failures.get(key);
    const next = f && t - f.at < this.options.retryAfterMs ? f.at + this.options.retryAfterMs : null;
    if (t - have.fetchedAt > this.options.maxStaleMs) {
      throw new Error(`${f?.message ?? "The source did not answer"} and the last copy is too old to show${next ? `; next try after ${hhmm(next)}` : ""}`);
    }
    return { value: have.value, fetchedAt: have.fetchedAt, stale: !!f, staleReason: f ? `${f.message}${next ? `; next try after ${hhmm(next)}` : ""}` : null,
      nextRetryAt: next };
  }

  clear(): void { this.memory.clear(); this.inFlight.clear(); this.failures.clear(); }
}
