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
  sources: Array<{ name: string; url: string; attribution: string; fetchedAt: string | null;
    stale: boolean; note: string | null; error: string | null }>;
}

export interface FiledValue {
  value: number; periodEnd: string; periodStart: string | null; form: string; filed: string; accession: string;
  tag: string; unit: string; revised: boolean;
}

export type ConceptKey = "revenue" | "grossProfit" | "operatingIncome" | "netIncome" | "epsDiluted" |
  "operatingCashFlow" | "capex" | "cash" | "longTermDebt" | "longTermDebtNoncurrent" | "currentAssets" | "currentLiabilities";

export interface FiscalYear {
  periodEnd: string;
  values: Partial<Record<ConceptKey, FiledValue>>;
  derived: { grossMargin: number | null; operatingMargin: number | null; netMargin: number | null;
    freeCashFlow: number | null; currentRatio: number | null };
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
  };
  source: { name: "SEC EDGAR"; url: string; filingUrl: string | null; fetchedAt: string; stale: boolean; note: string | null };
}
