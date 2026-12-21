/**
 * R23 C3: the analysis endpoints' response shapes, as the backend sends them
 * (`backend/src/analysis/cryptoFundamentals.ts`, `secFilings.ts`).
 */
export type Point = [number, number];

export interface Fact {
  key: string; label: string; value: number | null; unit: string; source: string;
  asOf: string | null; note?: string; reason?: string;
}

export interface CryptoAnalysis {
  contractVersion: "analysis.v1";
  instrumentId: string;
  identity: { ok: true; entryId: string; entryName: string; definition: string; mappingVersion: string;
    venueId: string; baseAsset: string; coingeckoId: string; evidence: string };
  facts: Fact[];
  series: { marketCap: { unit: "USD"; source: string; points: Point[]; fetchedAt?: string; stale?: boolean } | null;
    tvl: { unit: "USD"; source: string; chain: string; points: Point[]; fetchedAt?: string; stale?: boolean } | null };
  sources: AnalysisSource[];
  /** R25: historical panels and the families that cannot be shown (absent from an older server). */
  panels?: Panel[];
  unavailable?: Unavailable[];
}

/**
 * R25: one analysis chart as the server sends it (`backend/src/analysis/panels.ts`):
 * daily series as `{ t0, values }` (null = no value that day, drawn as a gap).
 */
export interface DailySeries {
  key: string; label: string; unit: string;
  axis: "left" | "right"; kind: "line" | "area" | "bar"; role: "metric" | "price";
  /** up/down: a signed flow drawn in gain/loss colours (down = a magnitude drawn below zero); loss: a loss measure (drawdown), signed. */
  tone?: "up" | "down" | "loss";
  t0: number; values: Array<number | null>;
}
export type RangeKey = "1M" | "3M" | "6M" | "1Y" | "5Y" | "All";
export interface Panel {
  key: string; title: string; description: string; definition: string;
  group?: string; tab?: string;
  /** R26: the left-axis area series are drawn stacked (each layer on the ones before it). */
  stacked?: boolean;
  /** R26: the range presets this chart offers (the reference's per-page set); the data's span still trims them. */
  ranges?: RangeKey[];
  logAllowed: boolean; scale: "linear" | "log"; defaultRange: RangeKey;
  refLines?: Array<{ value: number; label: string; axis: "left" | "right" }>;
  series: DailySeries[];
  sources: string[];
}
export interface Unavailable { key: string; title: string; reason: string }
export interface AnalysisSource {
  id?: string; name: string; url: string; attribution: string; licence?: string;
  fetchedAt: string | null; stale: boolean; note: string | null; error: string | null;
}
export interface OnchainAnalysis {
  contractVersion: "analysis.v1";
  instrumentId: string;
  identity: CryptoAnalysis["identity"];
  panels: Panel[];
  unavailable: Unavailable[];
  sources: AnalysisSource[];
  /** R26 Social: CoinGecko's community figures for the asset (today's values), when read. */
  community?: { sentimentUpPct: number | null; watchlistUsers: number | null; asOf: string | null };
}
export interface DerivativesHistory {
  contractVersion: "analysis.v1";
  underlying: { entryId: string; entryName: string };
  panels: Panel[];
  unavailable: Unavailable[];
  fundingIntervals: Record<string, number | null>;
  /** R26: long/short liquidations per venue over the last 24 complete hours (absent from an older server). */
  liquidations24h?: { from: number; to: number; venues: Array<{ venue: string; contract: string; long: number; short: number }>;
    missing: Array<{ venue: string; reason: string }> };
  sources: AnalysisSource[];
}

export interface FiledValue {
  value: number; periodEnd: string; periodStart: string | null; form: string; filed: string; accession: string;
  tag: string; unit: string; revised: boolean;
}

export type ConceptKey = "revenue" | "grossProfit" | "operatingIncome" | "netIncome" | "epsDiluted" |
  "operatingCashFlow" | "capex" | "cash" | "longTermDebt" | "longTermDebtNoncurrent" | "currentAssets" | "currentLiabilities"
  | "totalAssets" | "totalLiabilities" | "equity" | "dividendsPerShare";

export interface FiscalYear {
  periodEnd: string;
  values: Partial<Record<ConceptKey, FiledValue>>;
  derived: { grossMargin: number | null; operatingMargin: number | null; netMargin: number | null;
    freeCashFlow: number | null; currentRatio: number | null;
    /** R25 (absent from an older server). */
    returnOnEquity?: number | null; debtToEquity?: number | null };
}

export interface FilingsAnalysis {
  contractVersion: "analysis.v1";
  instrumentId: string;
  identity: { ok: true; cik: string; name: string; ticker: string; venueId: string; exchange: string;
    fiscalYearEnd: string | null; cikSource: "sec_ticker_file" | "bundled_seed" };
  overview: {
    years: FiscalYear[];
    missing: Array<{ key: ConceptKey; label: string; reason: string }>;
    sharesOutstanding: { value: number; asOf: string; filed: string; form: string } | null;
    sharesNote: string | null;
    latestFiling: { form: string; filed: string; accession: string } | null;
    /** R25: up to 12 fiscal quarters, newest first; a Q4 computed as annual − Q1..Q3 is `derived` (absent from an older server). */
    quarters?: Array<{ periodEnd: string; periodStart: string | null;
      values: Partial<Record<"revenue" | "operatingIncome" | "netIncome", { value: number; form: string; filed: string; derived: boolean }>> }>;
  };
  source: { name: "SEC EDGAR"; url: string; filingUrl: string | null; fetchedAt: string; stale: boolean; note: string | null };
}

/** R25 OR-B: one headline row from the normalized news service (relevance filtered, deduplicated). */
export interface NewsArticle {
  id?: string; title: string; url: string; domain: string | null;
  /** Time shown/sorted: the publisher's time when stated, else when GDELT first saw it (`timeKind`). */
  seen: string | null; timeKind?: "published" | "first_seen" | null;
  country: string | null;
  /** headline = the headline names the asset · tagged = publisher's tag · mentions = specialist outlet, named in the text. */
  relevance?: "headline" | "tagged" | "mentions";
  providers?: string[];
}
export interface NewsPage { offset: number; limit: number; total: number; nextOffset: number | null }
export type NewsArticles = { kind: "articles"; contractVersion: "analysis.v1"; subject: { entryId: string; entryName: string; query: string; market?: "crypto" | "equity" };
    articles: NewsArticle[];
    /** Absent from an older server (one unpaged list). */
    page?: NewsPage;
    /** headline (default) = headline/tagged rows; all = plus specialist-outlet text mentions (`mentions` counts them). */
    scope?: "headline" | "all"; mentions?: number;
    coverage?: Array<{ id: string; name: string; rows: number; ok: boolean }>;
    notice?: string;
    sources: AnalysisSource[] };

/** R25 News: headlines (crypto, curated stocks) or a U.S. stock's own SEC filings. */
export type NewsAnalysis =
  | NewsArticles
  | { kind: "filings"; name: string; cik: string; fetchedAt: string; stale: boolean;
    /** True when `view=headlines` has a curated company headline query. */
    headlines?: boolean;
    filings: Array<{ form: string; filed: string; reportDate: string | null; description: string | null; items: string | null; url: string }> };
