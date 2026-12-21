/**
 * R26-B2: mempool.space public REST API — Bitcoin network difficulty (every retarget since 2009) and daily hash rate.
 * Fills the "Mining difficulty" gap that Coin Metrics' free tier (paid DiffMean) and the key-gated BGeometrics left.
 *
 * ── Terms (read 2026-12-21) ─────────────────────────────────────────────────
 * The REST API is documented as public and keyless (mempool.space/docs/api/rest); the Terms of Service (open-source
 * frontend, terms-of-service component) contain no API-use restriction, no attribution clause and no rate-limit
 * number; higher limits are an "enterprise sponsorship" product. Because no API licence is stated, it is read only under
 * `ANALYSIS_PERSONAL_USE=1` (personalUse.ts), at ONE request per 12 h (the series is daily), held in memory only,
 * attribution shown ("Source: mempool.space"). A failed refresh serves the last copy ≤ 72 h, marked stale.
 *
 * ── Definition ───────────────────────────────────────────────────────────────
 * `difficulty[]` are the retarget events (time, height, value). The daily series is the difficulty IN EFFECT at the end
 * of each UTC day (a step function; it changes every 2,016 blocks ≈ 2 weeks) — never interpolated.
 */
import { SourceCache, SourceError, getJson, type Cached, type Fetcher } from "./sourceCache";
import { DAY_MS, utcDay, type Point } from "./panels";

export const MEMPOOL_BASE = "https://mempool.space/api/v1";
export const MEMPOOL_SOURCE = {
  id: "mempool", name: "mempool.space", url: "https://mempool.space/graphs/mining/hashrate-difficulty",
  attribution: "Source: mempool.space", licence: "public REST API; no licence stated — private personal use only",
} as const;

export interface MempoolMining { difficulty: Point[]; hashrate: Point[] }

/** `/mining/hashrate/all` → daily difficulty (step, forward-filled to the last hash-rate day) and daily mean hash rate (H/s). */
export function parseMempoolMining(raw: unknown): MempoolMining {
  const root = raw && typeof raw === "object" ? raw as Record<string, unknown> : null;
  if (!root || !Array.isArray(root.difficulty) || !Array.isArray(root.hashrates)) throw new SourceError("mempool.space sent no mining record", "malformed");
  const events: Point[] = [];
  for (const r of root.difficulty) {
    const o = r as Record<string, unknown> | null;
    const t = Number(o?.time), v = Number(o?.difficulty);
    if (Number.isFinite(t) && Number.isFinite(v) && v > 0) events.push([t * 1000, v]);
  }
  events.sort((a, b) => a[0] - b[0]);
  const hashrate: Point[] = [];
  for (const r of root.hashrates) {
    const o = r as Record<string, unknown> | null;
    const t = Number(o?.timestamp), v = Number(o?.avgHashrate);
    if (Number.isFinite(t) && Number.isFinite(v) && v > 0) hashrate.push([utcDay(t * 1000), v]);
  }
  hashrate.sort((a, b) => a[0] - b[0]);
  if (events.length === 0) throw new SourceError("mempool.space sent no difficulty events", "malformed");
  const last = Math.max(utcDay(events[events.length - 1]![0]), hashrate.length ? hashrate[hashrate.length - 1]![0] : 0);
  const difficulty: Point[] = [];
  let i = 0;
  for (let day = utcDay(events[0]![0]); day <= last; day += DAY_MS) {
    while (i + 1 < events.length && events[i + 1]![0] < day + DAY_MS) i++; // last retarget at or before the day's end
    difficulty.push([day, events[i]![1]]);
  }
  return { difficulty, hashrate };
}

const HEADERS = { "user-agent": "TradingScene/1.0 (self-hosted analysis workspace)" };

export function createMempool(deps: { fetcher: Fetcher; now?: () => number }) {
  const cache = new SourceCache<MempoolMining>({ ttlMs: 12 * 3_600_000, maxStaleMs: 72 * 3_600_000, maxEntries: 2,
    retryAfterMs: 15 * 60_000, ...(deps.now ? { now: deps.now } : {}) });
  return {
    read(): Promise<Cached<MempoolMining>> {
      return cache.get("btc-mining", async () => parseMempoolMining(await getJson(deps.fetcher, "mempool.space", `${MEMPOOL_BASE}/mining/hashrate/all`, HEADERS, 30_000)));
    },
    clear(): void { cache.clear(); },
  };
}
