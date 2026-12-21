/**
 * R25 second investigation: BGeometrics (bitcoin-data.com) free API for the
 * Bitcoin metrics Coin Metrics keeps in its paid tier — SOPR, supply in
 * profit, NVT ratio, market-cap dominance history, mining difficulty.
 *
 * ── Terms (charts.bgeometrics.com/terms.html, read 2026-12-21) ─────────────
 * Free tier: 10 requests/hour, 15/day per client, "for personal projects,
 * research, and evaluation"; non-commercial display with clear attribution
 * is permitted; commercial publishing needs their Commercial Publishing
 * add-on and redistribution through an API needs the Professional plan.
 * Their terms also require a registered free API key and class serving the
 * data through an API or feed as commercial redistribution, so it is OFF
 * unless the owner sets BGEOMETRICS=on AND BGEOMETRICS_API_KEY (owner
 * decisions 1a/1b in docs/ANALYSIS_DATA_SOURCES.md); never served over MCP. Free history starts 2022-12-21; some metrics (SOPR,
 * supply in profit, NVT) withhold the latest 7 days: the panels say so.
 *
 * ── Budget (the binding constraint) ────────────────────────────────────────
 * Five metrics, one request each, at most once a day: each answer is kept
 * 24 h in memory AND on disk (ANALYSIS_CACHE_DIR, default the OS temp dir),
 * so a backend restart does not spend the day's 15 requests again. The
 * source's own X-RateLimit-Remaining-Hour/Day headers are honoured: at the
 * last request of the hour (or day) no further request is sent until the
 * reset it names; meanwhile the last copy (≤ 7 days) is served marked stale,
 * or the panel says why it is missing.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SourceError, type Cached, type Fetcher } from "./sourceCache";
import { DAY_MS, type Point } from "./panels";

export const BG_SOURCE = {
  id: "bgeometrics", name: "BGeometrics", url: "https://charts.bgeometrics.com/",
  attribution: "Data: BGeometrics", licence: "BGeometrics free tier with a free API key (terms 2026-10-14); non-commercial display with attribution; API/data-feed redistribution needs their Professional plan",
} as const;

/** Metric → [path, field]. */
export const BG_METRICS = {
  sopr: ["sopr", "sopr"], supplyProfit: ["supply-profit", "supplyProfitBtc"], nvt: ["nvt-ratio", "nvtRatio"],
  dominance: ["bitcoin-dominance", "bitcoinDominance"], difficulty: ["difficulty-btc", "difficultyBtc"],
} as const;
export type BgMetric = keyof typeof BG_METRICS;

/**
 * R25 re-review (lead decision): OFF unless the owner enables it. BGeometrics' terms (updated 2026-10-14) say the API
 * "is available with a free API key" and class serving its data "through an API or data feed" as commercial
 * redistribution — both owner decisions (docs/ANALYSIS_DATA_SOURCES.md). `BGEOMETRICS=on` switches it on.
 */
export function bgeometricsEnabled(env: Record<string, string | undefined> = process.env): boolean {
  // Both are required: their terms make the API available "with a free API key". On without a key stays off.
  return (env.BGEOMETRICS ?? "off").toLowerCase() === "on" && !!env.BGEOMETRICS_API_KEY?.trim();
}

/** Why BGeometrics is not used on this server (on without a key is named separately). */
export function bgeometricsOffReason(env: Record<string, string | undefined> = process.env): string {
  return (env.BGEOMETRICS ?? "off").toLowerCase() === "on" && !env.BGEOMETRICS_API_KEY?.trim()
    ? "BGeometrics is switched on but no BGEOMETRICS_API_KEY is set; its terms require a registered free key, so it stays off"
    : BG_OFF_REASON;
}

export const BG_OFF_REASON = "BGeometrics is off by default: its terms (updated 2026-10-14) require a free API key and treat access through an API or data feed as commercial redistribution — enabling it (BGEOMETRICS=on, with a registered key) is an owner decision";

/** `[{ d, unixTs, <field> }]` → daily points (numbers or numeric strings; anything else skipped). */
export function parseBgSeries(raw: unknown, field: string): Point[] {
  if (!Array.isArray(raw)) throw new SourceError("BGeometrics sent no series", "malformed");
  const n = (v: unknown) => typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
  const out: Point[] = [];
  for (const row of raw) {
    const r = row as Record<string, unknown>;
    const ts = n(r.unixTs);
    const t = Number.isFinite(ts) ? ts * 1000 : typeof r.d === "string" ? Date.parse(`${r.d.slice(0, 10)}T00:00:00Z`) : NaN;
    const v = n(r[field]);
    if (Number.isFinite(t) && Number.isFinite(v)) out.push([Math.floor(t / DAY_MS) * DAY_MS, v]);
  }
  return out;
}

export type BgData = Partial<Record<BgMetric, Point[]>>;
type Entry = { fetchedAt: number; points: Point[] };

const TTL = 24 * 3_600_000, MAX_STALE = 7 * 24 * 3_600_000;

export function createBgeometrics(deps: { fetcher: Fetcher; now?: () => number; cacheDir?: string | null; apiKey?: string | null }) {
  const now = deps.now ?? Date.now;
  const dir = deps.cacheDir === undefined ? (process.env.ANALYSIS_CACHE_DIR ?? join(tmpdir(), "trading-scene-analysis")) : deps.cacheDir;
  const memory = new Map<BgMetric, Entry>();
  const inFlight = new Map<BgMetric, Promise<Cached<Point[]>>>();
  let blockedUntil = 0, blockReason = "";
  /** A failed read is not retried for 15 minutes (the free budget is 15 a day). */
  const failures = new Map<BgMetric, { at: number; error: unknown }>();
  const file = (m: BgMetric) => dir ? join(dir, `bgeometrics-${m}.json`) : null;
  const fromDisk = (m: BgMetric): Entry | null => {
    const f = file(m);
    if (!f) return null;
    try {
      const e = JSON.parse(readFileSync(f, "utf8")) as Entry;
      return typeof e.fetchedAt === "number" && Array.isArray(e.points) ? e : null;
    } catch { return null; }
  };
  const toDisk = (m: BgMetric, e: Entry) => {
    const f = file(m);
    if (!f) return;
    try { mkdirSync(dir!, { recursive: true }); writeFileSync(f, JSON.stringify(e)); } catch { /* memory still holds it */ }
  };
  // The key travels as an X-API-KEY header; BGeometrics' public API description does not name the transport, so the owner
  // confirms it when registering (docs/ANALYSIS_DATA_SOURCES.md). No key → no request (bgeometricsEnabled).
  const apiKey = (deps.apiKey ?? process.env.BGEOMETRICS_API_KEY ?? "").trim();
  const headers: Record<string, string> = { accept: "application/json", "user-agent": "TradingScene/1.0 (self-hosted analysis workspace)",
    ...(apiKey ? { "x-api-key": apiKey } : {}) };

  async function fetchMetric(m: BgMetric): Promise<Point[]> {
    if (now() < blockedUntil) throw new SourceError(blockReason, "rate_limited");
    let res: Response;
    try {
      res = await deps.fetcher(`https://bitcoin-data.com/v1/${BG_METRICS[m][0]}`, { headers, signal: AbortSignal.timeout(20_000) });
    } catch { throw new SourceError("BGeometrics did not answer", "unavailable"); }
    // Honour the source's own budget: stop at the last request of the hour/day until the reset it names.
    const left = (k: string) => Number(res.headers.get(k) ?? NaN);
    const reset = (k: string) => Number(res.headers.get(k) ?? NaN) * 1000;
    if (left("x-ratelimit-remaining-day") <= 0 && Number.isFinite(reset("x-ratelimit-reset-day"))) {
      blockedUntil = reset("x-ratelimit-reset-day"); blockReason = "BGeometrics' free daily request budget is used up; the next refresh waits for its reset";
    } else if (left("x-ratelimit-remaining-hour") <= 0 && Number.isFinite(reset("x-ratelimit-reset-hour"))) {
      blockedUntil = reset("x-ratelimit-reset-hour"); blockReason = "BGeometrics' free hourly request budget is used up; the next refresh waits for its reset";
    }
    if (res.status === 429) throw new SourceError("BGeometrics rate limit reached (free tier: 10 requests/hour, 15/day)", "rate_limited");
    if (!res.ok) throw new SourceError(`BGeometrics answered HTTP ${res.status}`, "unavailable");
    let raw: unknown;
    try { raw = await res.json(); } catch { throw new SourceError("BGeometrics sent an unreadable answer", "malformed"); }
    return parseBgSeries(raw, BG_METRICS[m][1]);
  }

  function get(m: BgMetric): Promise<Cached<Point[]>> {
    const t = now();
    const mem = memory.get(m) ?? fromDisk(m);
    if (mem) memory.set(m, mem);
    if (mem && t - mem.fetchedAt < TTL) return Promise.resolve({ value: mem.points, fetchedAt: mem.fetchedAt, stale: false, staleReason: null });
    const pending = inFlight.get(m);
    if (pending) return pending;
    const staleOr = (error: unknown): Cached<Point[]> => {
      if (mem && now() - mem.fetchedAt < MAX_STALE) {
        return { value: mem.points, fetchedAt: mem.fetchedAt, stale: true, staleReason: error instanceof Error ? error.message : String(error) };
      }
      throw error;
    };
    const failed = failures.get(m);
    if (failed && t - failed.at < 15 * 60_000) {
      try { return Promise.resolve(staleOr(failed.error)); } catch (e) { return Promise.reject(e); }
    }
    const run = fetchMetric(m).then((points) => {
      const e = { fetchedAt: now(), points };
      failures.delete(m);
      memory.set(m, e); toDisk(m, e);
      return { value: points, fetchedAt: e.fetchedAt, stale: false, staleReason: null };
    }, (error: unknown) => {
      failures.set(m, { at: now(), error });
      return staleOr(error);
    }).finally(() => inFlight.delete(m));
    inFlight.set(m, run);
    return run;
  }

  return {
    /** Bitcoin only. Each metric settles on its own; a failed one is missing with its reason. */
    async read(metrics: readonly BgMetric[]): Promise<{ data: BgData; reads: Array<Cached<Point[]> | Error> }> {
      const reads = await Promise.all(metrics.map((m) => get(m).catch((e: unknown) => e instanceof Error ? e : new Error(String(e)))));
      const data: BgData = {};
      metrics.forEach((m, i) => { const r = reads[i]!; if (!(r instanceof Error)) data[m] = r.value; });
      return { data, reads };
    },
    clear(): void { memory.clear(); inFlight.clear(); failures.clear(); blockedUntil = 0; },
  };
}
