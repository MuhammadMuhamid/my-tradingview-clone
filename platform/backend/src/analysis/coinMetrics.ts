/**
 * R25: Coin Metrics COMMUNITY network data — the keyless tier of the Coin
 * Metrics API (community-api.coinmetrics.io/v4), read for the asset the
 * verified identity names (never a ticker match).
 *
 * ── Licence (checked 2026-12-21) ────────────────────────────────────────────
 * Community data is licensed CC BY-NC 4.0 (Coin Metrics terms of use: use,
 * copy and display for NON-COMMERCIAL purposes, with attribution; commercial
 * use needs a Coin Metrics licence). Trading Scene runs as the owner's
 * self-hosted, non-commercial workstation, which the licence permits; every
 * panel built from it shows "Source: Coin Metrics Community Data (CC BY-NC
 * 4.0)" linked to coinmetrics.io. A commercial deployment must licence the
 * data or switch it off: `COINMETRICS_COMMUNITY=off` removes the source (the
 * panels then say why) — recorded as an owner decision in the R25 report.
 *
 * ── Rate limits ──────────────────────────────────────────────────────────────
 * Community tier: 10 requests / 6 s per IP. One request per asset reads every
 * metric this file uses in one page (≈6,600 daily rows for Bitcoin), cached
 * 12 h (the series are daily; Coin Metrics publishes once a day), and a
 * failed refresh serves the last copy marked stale (SourceCache).
 *
 * ── Which metrics ────────────────────────────────────────────────────────────
 * Only metrics Coin Metrics' own catalogue (v4/catalog-v2/asset-metrics)
 * marks `community: true` for the asset at daily frequency. Asking for one
 * that is not community makes the whole request 403, so the per-asset list
 * below is exact, not aspirational. Metrics NOT in the community tier
 * (realized cap, adjusted transfer value, NVT, supply in profit, SOPR,
 * active supply, balance bands, top-holder concentration, difficulty, USD
 * fees/revenue) are refused by the source; they are listed as unavailable
 * with that reason, never estimated.
 */
import { SourceCache, SourceError, getJson, type Cached, type Fetcher } from "./sourceCache";
import { DAY_MS, type Point } from "./panels";
import { PERSONAL_USE_OFF_REASON, analysisPersonalUse } from "./personalUse";

export const CM_BASE = "https://community-api.coinmetrics.io/v4";
export const CM_SOURCE = {
  id: "coinmetrics", name: "Coin Metrics", url: "https://coinmetrics.io/",
  attribution: "Source: Coin Metrics Community Data", licence: "CC BY-NC 4.0 — non-commercial use with attribution",
} as const;

/** Metric ids we read, with Coin Metrics' own definitions (abridged from its catalogue). */
export const CM_METRICS = {
  PriceUSD: "Coin Metrics reference rate, USD, at the end of the UTC day",
  CapMrktCurUSD: "Market capitalization: current supply × reference price, USD",
  CapMVRVCur: "MVRV: market capitalization ÷ realized capitalization",
  CapMrktEstUSD: "Market capitalization on the ESTIMATED circulating supply × reference price, USD",
  SplyCur: "Current supply: native units ever created, less units provably destroyed",
  AdrActCnt: "Active addresses: unique addresses active (sender or recipient) in the day",
  AdrBalCnt: "Addresses with a non-zero balance at the end of the day",
  TxCnt: "Transactions in the day (changes of ledger state)",
  TxTfrCnt: "Transfers in the day (value moved between addresses)",
  FeeTotNtv: "Fees paid to validate transactions in the day, native units",
  IssTotUSD: "New native units issued in the day (block subsidy), USD",
  IssTotNtv: "New native units issued in the day (block subsidy), native units",
  HashRate: "Mean hash rate of the day, terahashes per second (estimated from difficulty and block times)",
  SplyExNtv: "Supply held at the exchanges Coin Metrics tracks, native units",
  FlowInExUSD: "Value sent to the exchanges Coin Metrics tracks in the day, USD",
  FlowOutExUSD: "Value withdrawn from the exchanges Coin Metrics tracks in the day, USD",
} as const;
export type CmMetric = keyof typeof CM_METRICS;

export interface CmAsset {
  /** Coin Metrics' asset id. */
  asset: string;
  /** Proof-of-work chain: mining metrics apply. */
  proofOfWork: boolean;
  metrics: readonly CmMetric[];
  evidence: string;
}

/** Keyed by the underlying-identity entry id (as CRYPTO_FUNDAMENTAL_SOURCES). */
export const CM_ASSETS: Readonly<Record<string, CmAsset>> = Object.freeze({
  BTC: { asset: "btc", proofOfWork: true,
    metrics: ["PriceUSD", "CapMrktCurUSD", "CapMVRVCur", "SplyCur", "AdrActCnt", "AdrBalCnt", "TxCnt", "TxTfrCnt",
      "FeeTotNtv", "IssTotUSD", "IssTotNtv", "HashRate", "SplyExNtv", "FlowInExUSD", "FlowOutExUSD"],
    evidence: "catalog-v2/asset-metrics?assets=btc: all listed metrics community:true at 1d (from 2009/2010/2011). Read 2026-12-21." },
  // Ethereum moved to proof of stake on 2022-09-15: no mining metrics, whatever history exists.
  ETH: { asset: "eth", proofOfWork: false,
    metrics: ["PriceUSD", "CapMrktCurUSD", "CapMVRVCur", "SplyCur", "AdrActCnt", "AdrBalCnt", "TxCnt", "TxTfrCnt",
      "FeeTotNtv", "SplyExNtv", "FlowInExUSD", "FlowOutExUSD"],
    evidence: "catalog-v2/asset-metrics?assets=eth: listed metrics community:true at 1d (from 2015). Read 2026-12-21." },
  // Solana: the community tier carries only price and an estimated market cap.
  SOL: { asset: "sol", proofOfWork: false, metrics: ["PriceUSD", "CapMrktEstUSD"],
    evidence: "catalog-v2/asset-metrics?assets=sol: community 1d = PriceUSD, CapMrktEstUSD, ReferenceRate*, volume only. Read 2026-12-21." },
});

/**
 * R26-B2: CC BY-NC data is read only on a private personal-use workstation (`ANALYSIS_PERSONAL_USE=1`, personalUse.ts);
 * `COINMETRICS_COMMUNITY=off` still switches it off there. Default (flag unset): not read.
 */
export function coinMetricsEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return analysisPersonalUse(env) && (env.COINMETRICS_COMMUNITY ?? "on").toLowerCase() !== "off";
}

/** Why Coin Metrics is not used on this server. */
export function coinMetricsOffReason(env: Record<string, string | undefined> = process.env): string {
  return !analysisPersonalUse(env) ? `Coin Metrics Community data (CC BY-NC 4.0) is not read on this server: ${PERSONAL_USE_OFF_REASON}`
    : "Coin Metrics Community data is switched off on this server (COINMETRICS_COMMUNITY=off)";
}

export type CmData = Partial<Record<CmMetric, Point[]>>;

/** One `timeseries/asset-metrics` page → points per metric (string decimals → numbers; null/blank skipped). */
export function parseCmRows(raw: unknown, metrics: readonly CmMetric[]): { data: CmData; next: string | null } {
  const root = raw && typeof raw === "object" ? raw as Record<string, unknown> : null;
  if (!root || !Array.isArray(root.data)) throw new SourceError("Coin Metrics sent no data rows", "malformed");
  const data: CmData = {};
  for (const m of metrics) data[m] = [];
  for (const row of root.data) {
    if (!row || typeof row !== "object") continue;
    const r = row as Record<string, unknown>;
    const t = typeof r.time === "string" ? Date.parse(r.time) : NaN;
    if (!Number.isFinite(t)) continue;
    for (const m of metrics) {
      const v = r[m];
      const n = typeof v === "string" && v.trim() !== "" ? Number(v) : typeof v === "number" ? v : NaN;
      if (Number.isFinite(n)) data[m]!.push([Math.floor(t / DAY_MS) * DAY_MS, n]);
    }
  }
  const next = typeof root.next_page_url === "string" && root.next_page_url.startsWith(CM_BASE) ? root.next_page_url : null;
  return { data, next };
}

const HEADERS = { "user-agent": "TradingScene/1.0 (self-hosted analysis workspace)" };

export function createCoinMetrics(deps: { fetcher: Fetcher; now?: () => number }) {
  const cache = new SourceCache<CmData>({ ttlMs: 12 * 3_600_000, maxStaleMs: 72 * 3_600_000, maxEntries: 8,
    retryAfterMs: 5 * 60_000, ...(deps.now ? { now: deps.now } : {}) });
  return {
    /** Every listed metric's full daily history for one asset (≤ 3 pages). */
    read(entry: CmAsset): Promise<Cached<CmData>> {
      return cache.get(entry.asset, async () => {
        let url: string | null = `${CM_BASE}/timeseries/asset-metrics?assets=${entry.asset}` +
          `&metrics=${entry.metrics.join(",")}&frequency=1d&page_size=10000`;
        const all: CmData = {};
        for (let page = 0; url && page < 3; page++) {
          const { data, next } = parseCmRows(await getJson(deps.fetcher, "Coin Metrics", url, HEADERS, 30_000), entry.metrics);
          for (const m of entry.metrics) all[m] = [...(all[m] ?? []), ...(data[m] ?? [])];
          url = next;
        }
        return all;
      });
    },
    clear(): void { cache.clear(); },
  };
}
