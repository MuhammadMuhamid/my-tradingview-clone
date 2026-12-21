/**
 * R25 second investigation: BGeometrics (bitcoin-data.com) free API for the
 * Bitcoin valuation metrics Coin Metrics keeps in its paid tier — SOPR,
 * supply in profit, NVT ratio.
 *
 * ── Terms (charts.bgeometrics.com/terms.html, read 2026-12-21) ─────────────
 * Free tier: 10 requests/hour, 15/day per client, "for personal projects,
 * research, and evaluation"; non-commercial display with clear attribution
 * is permitted; commercial publishing needs their Commercial Publishing
 * add-on and redistribution through an API needs the Professional plan.
 * Trading Scene is the owner's self-hosted, non-commercial workstation, so
 * the free tier fits; every panel credits "Data: BGeometrics". A commercial
 * deployment must licence it or switch it off (`BGEOMETRICS=off`) — recorded
 * as an owner decision. The free history starts 2022-12-21 and the latest
 * 7 days are withheld (delayed) on the free tier: the panels say so.
 *
 * Three requests per day at most (one per metric, cached 24 h; a failed
 * refresh serves the last copy ≤ 7 days and waits 1 h before retrying).
 */
import { SourceCache, getJson, type Cached, type Fetcher } from "./sourceCache";
import { DAY_MS, type Point } from "./panels";

export const BG_SOURCE = {
  id: "bgeometrics", name: "BGeometrics", url: "https://charts.bgeometrics.com/",
  attribution: "Data: BGeometrics", licence: "BGeometrics free tier — personal/non-commercial use with attribution; free data delayed 7 days",
} as const;

export const BG_METRICS = { sopr: "sopr", supplyProfit: "supplyProfitBtc", nvt: "nvtRatio" } as const;
const PATH: Record<keyof typeof BG_METRICS, string> = { sopr: "sopr", supplyProfit: "supply-profit", nvt: "nvt-ratio" };

export function bgeometricsEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return (env.BGEOMETRICS ?? "on").toLowerCase() !== "off";
}

/** `[{ d, unixTs, <field> }]` → daily points (finite values only). */
export function parseBgSeries(raw: unknown, field: string): Point[] {
  if (!Array.isArray(raw)) throw new Error("BGeometrics sent no series");
  const out: Point[] = [];
  for (const row of raw) {
    const r = row as Record<string, unknown>;
    const t = typeof r.unixTs === "number" ? r.unixTs * 1000 : typeof r.d === "string" ? Date.parse(`${r.d}T00:00:00Z`) : NaN;
    const v = typeof r[field] === "number" ? r[field] as number : typeof r[field] === "string" ? Number(r[field]) : NaN;
    if (Number.isFinite(t) && Number.isFinite(v)) out.push([Math.floor(t / DAY_MS) * DAY_MS, v]);
  }
  return out;
}

export type BgData = Partial<Record<keyof typeof BG_METRICS, Point[]>>;

export function createBgeometrics(deps: { fetcher: Fetcher; now?: () => number }) {
  const cache = new SourceCache<Point[]>({ ttlMs: 24 * 3_600_000, maxStaleMs: 7 * 24 * 3_600_000, maxEntries: 4, retryAfterMs: 3_600_000,
    ...(deps.now ? { now: deps.now } : {}) });
  const headers = { "user-agent": "TradingScene/1.0 (self-hosted analysis workspace)" };
  return {
    /** Bitcoin only. Each metric settles on its own; a failed one is missing with its reason. */
    async read(): Promise<{ data: BgData; reads: Array<Cached<Point[]> | Error> }> {
      const keys = Object.keys(BG_METRICS) as Array<keyof typeof BG_METRICS>;
      const reads = await Promise.all(keys.map((k) => cache.get(k, async () =>
        parseBgSeries(await getJson(deps.fetcher, "BGeometrics", `https://bitcoin-data.com/v1/${PATH[k]}`, headers, 20_000), BG_METRICS[k]))
        .catch((e: unknown) => e instanceof Error ? e : new Error(String(e)))));
      const data: BgData = {};
      keys.forEach((k, i) => { const r = reads[i]!; if (!(r instanceof Error)) data[k] = r.value; });
      return { data, reads };
    },
    clear(): void { cache.clear(); },
  };
}
