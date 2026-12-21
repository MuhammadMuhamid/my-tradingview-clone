/**
 * R23 C3: a modest, filing-based overview of a U.S. STOCK listing from SEC
 * EDGAR's public XBRL API (data.sec.gov companyfacts + submissions), for the
 * read-only analysis workspace.
 *
 * ── Identity ───────────────────────────────────────────────────────────────
 * The listing's ticker must resolve to ONE SEC registrant (CIK) and that
 * registrant's own submissions record must list the SAME ticker on the SAME
 * exchange as the listing (Nasdaq ↔ NASDAQ, NYSE ↔ NYSE, …). Otherwise the
 * overview is refused with the reason. CIK candidates come from SEC's
 * documented ticker file when the installation has declared an EDGAR contact
 * (`SEC_EDGAR_USER_AGENT`, owner decision: SEC's fair-access policy asks for
 * a company name and contact address, and this host is refused that file
 * without one), otherwise from a small bundled seed (`CIK_SEED`, each pair
 * read from SEC's own submissions record on 2026-12-20). Either way the
 * submissions check above is what admits it.
 *
 * ── Figures ────────────────────────────────────────────────────────────────
 * Annual (10-K / 10-K/A, a 350–380 day period) values for the latest four
 * fiscal years, labelled by PERIOD END (companyfacts' `fy` is the filing's
 * year, not the period's). For each period the most recently FILED value
 * wins, so an amendment or a later restatement replaces the original — and
 * says so. Only USD (EPS: USD/share) facts are used; another unit is not
 * converted. Ratios are derived only from two values of the same period
 * (margins, free cash flow, current ratio). No valuation is computed here:
 * the browser pairs a price with these figures and says which.
 *
 * Nothing here decides Shariah eligibility or changes AAOIFI inputs; those
 * stay with the account's own adopted equity facts.
 */
import { parseInstrumentId } from "../shariah/underlyingIdentity";
import { SourceCache, SourceError, getJson, type Cached, type Fetcher } from "./sourceCache";
import { ANALYSIS_CONTRACT_VERSION } from "./cryptoFundamentals";

/** Read from data.sec.gov/submissions/CIK##########.json on 2026-12-20 (ticker listed, exchange shown). */
export const CIK_SEED: Readonly<Record<string, number>> = Object.freeze({
  AAPL: 320193, MSFT: 789019, NVDA: 1045810, AMZN: 1018724, GOOGL: 1652044, GOOG: 1652044, META: 1326801,
  TSLA: 1318605, AVGO: 1730168, JPM: 19617, V: 1403161, WMT: 104169, JNJ: 200406, MA: 1141391, PG: 80424,
  COST: 909832, HD: 354950, NFLX: 1065280, AMD: 2488, INTC: 50863, KO: 21344, PEP: 77476, ORCL: 1341439,
  CSCO: 858877, ADBE: 796343, CRM: 1108524, QCOM: 804328, TXN: 97476, UNH: 731766,
});

/** SEC's exchange names → the registry venue ids a stock listing uses. */
const EXCHANGE_VENUE: Readonly<Record<string, string>> = Object.freeze({
  NASDAQ: "NASDAQ", NYSE: "NYSE", "NYSE ARCA": "ARCA", "NYSE AMERICAN": "AMEX", "NYSE MKT": "AMEX", "CBOE BZX": "BATS", CBOE: "BATS",
});

/** SEC writes share classes with a dash (BRK-B); listings may use a dot (BRK.B). */
export const secTicker = (ticker: string): string => ticker.toUpperCase().replace(/\./g, "-");

export type FilingIdentity =
  | { ok: true; cik: string; name: string; ticker: string; venueId: string; exchange: string; fiscalYearEnd: string | null }
  | { ok: false; code: "not_canonical" | "not_stock" | "no_cik" | "identity_mismatch"; reason: string };

export function parseStockListing(canonicalId: string):
  { ok: true; venueId: string; ticker: string } | Extract<FilingIdentity, { ok: false }> {
  const parts = parseInstrumentId(canonicalId);
  if (!parts) return { ok: false, code: "not_canonical", reason: "Company filings need one exact listing." };
  if (parts.instrumentType !== "stock") {
    return { ok: false, code: "not_stock", reason: parts.instrumentType === "etf"
      ? "An ETF is a fund; it does not file company financial statements in SEC's company facts."
      : "Company filings apply to U.S. stock listings only." };
  }
  return { ok: true, venueId: parts.venueId, ticker: parts.baseAsset };
}

/** Pure: admit a CIK only when its submissions record lists the ticker on the listing's exchange. */
export function verifyRegistrant(submissions: unknown, listing: { venueId: string; ticker: string }, cik: number): FilingIdentity {
  const s = (submissions && typeof submissions === "object" ? submissions : {}) as Record<string, unknown>;
  const tickers = Array.isArray(s.tickers) ? s.tickers.map(String) : [];
  const exchanges = Array.isArray(s.exchanges) ? s.exchanges.map(String) : [];
  const want = secTicker(listing.ticker);
  const at = tickers.findIndex((t) => t.toUpperCase() === want);
  if (at < 0) {
    return { ok: false, code: "identity_mismatch",
      reason: `SEC's record for CIK ${cik} does not list ${listing.ticker} today, so its filings are not shown for this listing.` };
  }
  const exchange = exchanges[at] ?? "";
  const venue = EXCHANGE_VENUE[exchange.toUpperCase()];
  if (venue !== listing.venueId) {
    return { ok: false, code: "identity_mismatch",
      reason: `SEC lists ${listing.ticker} on ${exchange || "no exchange"}, not on ${listing.venueId}; the registrant is not confirmed for this listing.` };
  }
  return { ok: true, cik: String(cik).padStart(10, "0"), name: typeof s.name === "string" ? s.name : `CIK ${cik}`,
    ticker: listing.ticker, venueId: listing.venueId, exchange,
    fiscalYearEnd: typeof s.fiscalYearEnd === "string" && /^\d{4}$/.test(s.fiscalYearEnd) ? s.fiscalYearEnd : null };
}

/** Pure: SEC ticker file (`company_tickers_exchange.json`) → the CIK of one exact ticker on one exchange. */
export function cikFromTickerFile(raw: unknown, listing: { venueId: string; ticker: string }): number | null {
  const r = raw as { fields?: unknown; data?: unknown } | null;
  if (!r || !Array.isArray(r.fields) || !Array.isArray(r.data)) return null;
  const f = (name: string) => (r.fields as unknown[]).indexOf(name);
  const [ci, ti, ei] = [f("cik"), f("ticker"), f("exchange")];
  const want = secTicker(listing.ticker);
  const hits = (r.data as unknown[][]).filter((row) => Array.isArray(row) && String(row[ti]).toUpperCase() === want &&
    EXCHANGE_VENUE[String(row[ei]).toUpperCase()] === listing.venueId);
  const ciks = new Set(hits.map((row) => Number(row[ci])));
  return ciks.size === 1 ? [...ciks][0]! : null;
}

// ── companyfacts normalisation (pure) ─────────────────────────────────────

interface RawFact { start?: string; end: string; val: number; accn: string; fy?: number; fp?: string; form: string; filed: string }

export interface FiledValue {
  value: number; periodEnd: string; periodStart: string | null; form: string; filed: string; accession: string;
  tag: string; unit: string;
  /** True when this value came from an amendment (10-K/A) or replaced an earlier filed value. */
  revised: boolean;
}

const ANNUAL_FORMS = new Set(["10-K", "10-K/A"]);
const DAY = 86_400_000;

function annualDuration(f: RawFact): boolean {
  if (!f.start) return false;
  const days = (Date.parse(f.end) - Date.parse(f.start)) / DAY;
  return days >= 350 && days <= 380;
}

/**
 * The latest-filed annual value per period end for a concept, trying tags in
 * order (the first tag reporting a period wins that period). `instant`
 * concepts (balance sheet) have no start date.
 */
export function annualValues(usGaap: Record<string, unknown>, tags: readonly string[], unit: string,
  kind: "duration" | "instant"): Map<string, FiledValue> {
  const out = new Map<string, FiledValue>();
  for (const tag of tags) {
    const units = (usGaap[tag] as { units?: Record<string, RawFact[]> } | undefined)?.units;
    const rows = units?.[unit];
    if (!Array.isArray(rows)) continue;
    const byEnd = new Map<string, RawFact[]>();
    for (const row of rows) {
      if (!row || typeof row.val !== "number" || !Number.isFinite(row.val) || !ANNUAL_FORMS.has(row.form)) continue;
      if (typeof row.end !== "string" || !Number.isFinite(Date.parse(row.end))) continue;
      if (kind === "duration" ? !annualDuration(row) : row.start !== undefined) continue;
      const list = byEnd.get(row.end) ?? [];
      list.push(row);
      byEnd.set(row.end, list);
    }
    for (const [end, list] of byEnd) {
      if (out.has(end)) continue;
      const sorted = [...list].sort((a, b) => a.filed.localeCompare(b.filed));
      const latest = sorted[sorted.length - 1]!;
      const revised = latest.form.endsWith("/A") || sorted.some((r) => r.val !== latest.val && r.filed < latest.filed);
      out.set(end, { value: latest.val, periodEnd: end, periodStart: latest.start ?? null, form: latest.form,
        filed: latest.filed, accession: latest.accn, tag, unit, revised });
    }
  }
  return out;
}

/**
 * R25: the latest-filed THREE-MONTH value per quarter end for a flow concept,
 * from quarterly and annual reports (80–100-day durations only; year-to-date
 * six- and nine-month figures are not quarters and are ignored).
 */
export function quarterValues(usGaap: Record<string, unknown>, tags: readonly string[], unit: string): Map<string, FiledValue> {
  const out = new Map<string, FiledValue>();
  const forms = new Set(["10-Q", "10-Q/A", "10-K", "10-K/A"]);
  for (const tag of tags) {
    const rows = (usGaap[tag] as { units?: Record<string, RawFact[]> } | undefined)?.units?.[unit];
    if (!Array.isArray(rows)) continue;
    const byEnd = new Map<string, RawFact[]>();
    for (const row of rows) {
      if (!row || typeof row.val !== "number" || !Number.isFinite(row.val) || !forms.has(row.form) || !row.start) continue;
      const days = (Date.parse(row.end) - Date.parse(row.start)) / DAY;
      if (!(days >= 80 && days <= 100)) continue;
      byEnd.set(row.end, [...(byEnd.get(row.end) ?? []), row]);
    }
    for (const [end, list] of byEnd) {
      if (out.has(end)) continue;
      const sorted = [...list].sort((a, b) => a.filed.localeCompare(b.filed));
      const latest = sorted[sorted.length - 1]!;
      out.set(end, { value: latest.val, periodEnd: end, periodStart: latest.start ?? null, form: latest.form, filed: latest.filed,
        accession: latest.accn, tag, unit, revised: latest.form.endsWith("/A") || sorted.some((r) => r.val !== latest.val && r.filed < latest.filed) });
    }
  }
  return out;
}

export type QuarterKey = "revenue" | "operatingIncome" | "netIncome";
export interface FiscalQuarter {
  periodEnd: string; periodStart: string | null;
  values: Partial<Record<QuarterKey, { value: number; form: string; filed: string;
    /** True for a fourth quarter computed as the annual figure − the three reported quarters of that fiscal year. */
    derived: boolean }>>;
}

/**
 * Quarters newest first. A fiscal Q4 is rarely filed on its own: it is shown
 * only when the annual value and the year's three reported quarters tile the
 * year exactly (Q1 starts on the fiscal year's first day), as annual − Q1 −
 * Q2 − Q3, and marked derived.
 */
export function quarterlyOverview(usGaap: Record<string, unknown>, count = 12): FiscalQuarter[] {
  const byEnd = new Map<string, FiscalQuarter>();
  for (const key of ["revenue", "operatingIncome", "netIncome"] as const) {
    const c = CONCEPTS[key];
    const quarters = quarterValues(usGaap, c.tags, c.unit);
    for (const [end, v] of quarters) {
      const q = byEnd.get(end) ?? { periodEnd: end, periodStart: v.periodStart, values: {} };
      q.values[key] = { value: v.value, form: v.form, filed: v.filed, derived: false };
      byEnd.set(end, q);
    }
    for (const [end, fy] of annualValues(usGaap, c.tags, c.unit, "duration")) {
      if (quarters.has(end) || !fy.periodStart) continue;
      const inside = [...quarters.values()].filter((q) => q.periodStart && q.periodStart >= fy.periodStart! && q.periodEnd < end)
        .sort((a, b) => a.periodEnd.localeCompare(b.periodEnd));
      if (inside.length !== 3 || inside[0]!.periodStart !== fy.periodStart) continue;
      const q4Start = new Date(Date.parse(inside[2]!.periodEnd) + DAY).toISOString().slice(0, 10);
      const q = byEnd.get(end) ?? { periodEnd: end, periodStart: q4Start, values: {} };
      q.values[key] = { value: fy.value - inside.reduce((a, b) => a + b.value, 0), form: fy.form, filed: fy.filed, derived: true };
      byEnd.set(end, q);
    }
  }
  return [...byEnd.values()].sort((a, b) => b.periodEnd.localeCompare(a.periodEnd)).slice(0, count);
}

export const CONCEPTS = {
  revenue: { label: "Revenue", kind: "duration", unit: "USD",
    tags: ["RevenueFromContractWithCustomerExcludingAssessedTax", "Revenues", "SalesRevenueNet",
      "RevenueFromContractWithCustomerIncludingAssessedTax"] },
  grossProfit: { label: "Gross profit", kind: "duration", unit: "USD", tags: ["GrossProfit"] },
  operatingIncome: { label: "Operating income", kind: "duration", unit: "USD", tags: ["OperatingIncomeLoss"] },
  netIncome: { label: "Net income", kind: "duration", unit: "USD", tags: ["NetIncomeLoss"] },
  epsDiluted: { label: "Diluted EPS", kind: "duration", unit: "USD/shares", tags: ["EarningsPerShareDiluted"] },
  operatingCashFlow: { label: "Operating cash flow", kind: "duration", unit: "USD",
    tags: ["NetCashProvidedByUsedInOperatingActivities"] },
  capex: { label: "Capital expenditure", kind: "duration", unit: "USD", tags: ["PaymentsToAcquirePropertyPlantAndEquipment"] },
  cash: { label: "Cash and equivalents", kind: "instant", unit: "USD",
    tags: ["CashAndCashEquivalentsAtCarryingValue", "CashCashEquivalentsRestrictedCashAndRestrictedCashEquivalents"] },
  longTermDebt: { label: "Long-term debt (incl. current portion)", kind: "instant", unit: "USD", tags: ["LongTermDebt"] },
  longTermDebtNoncurrent: { label: "Long-term debt (non-current)", kind: "instant", unit: "USD", tags: ["LongTermDebtNoncurrent"] },
  currentAssets: { label: "Current assets", kind: "instant", unit: "USD", tags: ["AssetsCurrent"] },
  currentLiabilities: { label: "Current liabilities", kind: "instant", unit: "USD", tags: ["LiabilitiesCurrent"] },
  // R25: balance sheet and shareholder figures from the same company facts.
  totalAssets: { label: "Total assets", kind: "instant", unit: "USD", tags: ["Assets"] },
  totalLiabilities: { label: "Total liabilities", kind: "instant", unit: "USD", tags: ["Liabilities"] },
  equity: { label: "Shareholders' equity", kind: "instant", unit: "USD",
    tags: ["StockholdersEquity", "StockholdersEquityIncludingPortionAttributableToNoncontrollingInterest"] },
  dividendsPerShare: { label: "Dividends declared per share", kind: "duration", unit: "USD/shares", tags: ["CommonStockDividendsPerShareDeclared"] },
} as const;
export type ConceptKey = keyof typeof CONCEPTS;

export interface FiscalYear {
  periodEnd: string;
  values: Partial<Record<ConceptKey, FiledValue>>;
  derived: { grossMargin: number | null; operatingMargin: number | null; netMargin: number | null;
    freeCashFlow: number | null; currentRatio: number | null;
    /** R25: net income ÷ shareholders' equity at the same fiscal year end (year-end, not average, equity). */
    returnOnEquity: number | null;
    /** R25: long-term debt (incl. current portion) ÷ shareholders' equity, same balance-sheet date. */
    debtToEquity: number | null };
}

export interface FilingsOverview {
  years: FiscalYear[];
  /** Concepts no year reports in USD (or reports only in another unit). */
  missing: Array<{ key: ConceptKey; label: string; reason: string }>;
  sharesOutstanding: { value: number; asOf: string; filed: string; form: string } | null;
  sharesNote: string | null;
  latestFiling: { form: string; filed: string; accession: string } | null;
  /** R25: up to 12 fiscal quarters, newest first (Q4 derived and marked). */
  quarters: FiscalQuarter[];
}

const ratio = (a: FiledValue | undefined, b: FiledValue | undefined): number | null =>
  a && b && b.value !== 0 ? a.value / b.value : null;

export function normalizeCompanyFacts(raw: unknown, yearsWanted = 4): FilingsOverview {
  const facts = (raw as { facts?: Record<string, Record<string, unknown>> } | null)?.facts;
  if (!facts || typeof facts !== "object") throw new SourceError("SEC sent no company facts", "malformed");
  const gaap = (facts["us-gaap"] ?? {}) as Record<string, unknown>;
  const byConcept = new Map<ConceptKey, Map<string, FiledValue>>();
  const missing: FilingsOverview["missing"] = [];
  for (const [key, c] of Object.entries(CONCEPTS) as [ConceptKey, (typeof CONCEPTS)[ConceptKey]][]) {
    const values = annualValues(gaap, c.tags, c.unit, c.kind);
    byConcept.set(key, values);
    if (values.size === 0) {
      const other = c.tags.flatMap((t) => Object.keys(((gaap[t] as { units?: object } | undefined)?.units) ?? {}))
        .filter((u) => u !== c.unit);
      missing.push({ key, label: c.label, reason: other.length > 0
        ? `reported in ${other.join(", ")}, not ${c.unit}; not converted` : "not reported in annual filings" });
    }
  }
  // Fiscal years = the period ends of revenue or net income, newest first.
  const ends = new Set([...(byConcept.get("revenue")?.keys() ?? []), ...(byConcept.get("netIncome")?.keys() ?? [])]);
  const years: FiscalYear[] = [...ends].sort().reverse().slice(0, yearsWanted).map((end) => {
    const values: FiscalYear["values"] = {};
    for (const key of Object.keys(CONCEPTS) as ConceptKey[]) {
      const v = byConcept.get(key)?.get(end);
      if (v) values[key] = v;
    }
    const fcf = values.operatingCashFlow && values.capex ? values.operatingCashFlow.value - values.capex.value : null;
    return { periodEnd: end, values, derived: {
      grossMargin: ratio(values.grossProfit, values.revenue), operatingMargin: ratio(values.operatingIncome, values.revenue),
      netMargin: ratio(values.netIncome, values.revenue), freeCashFlow: fcf,
      currentRatio: ratio(values.currentAssets, values.currentLiabilities),
      // Ratios to equity only when equity is positive: a negative book value makes them meaningless, not large.
      returnOnEquity: values.equity && values.equity.value > 0 ? ratio(values.netIncome, values.equity) : null,
      debtToEquity: values.equity && values.equity.value > 0 ? ratio(values.longTermDebt, values.equity) : null } };
  });

  // Cover-page shares outstanding: the latest date, only when ONE value is reported for it.
  const dei = (facts.dei ?? {}) as Record<string, unknown>;
  const shareRows = ((dei.EntityCommonStockSharesOutstanding as { units?: Record<string, RawFact[]> } | undefined)?.units?.shares ?? [])
    .filter((r) => r && typeof r.val === "number" && Number.isFinite(r.val) && typeof r.end === "string");
  let sharesOutstanding: FilingsOverview["sharesOutstanding"] = null;
  let sharesNote: string | null = shareRows.length === 0 ? "No cover-page share count reported." : null;
  if (shareRows.length > 0) {
    const latestEnd = shareRows.map((r) => r.end).sort().at(-1)!;
    const atLatest = shareRows.filter((r) => r.end === latestEnd);
    const distinct = new Set(atLatest.map((r) => r.val));
    if (distinct.size === 1) {
      const pick = [...atLatest].sort((a, b) => a.filed.localeCompare(b.filed)).at(-1)!;
      sharesOutstanding = { value: pick.val, asOf: latestEnd, filed: pick.filed, form: pick.form };
    } else {
      sharesNote = `The cover page reports ${distinct.size} share counts for ${latestEnd} (several share classes); market value is not computed from one of them.`;
    }
  }
  const all = [...byConcept.values()].flatMap((m) => [...m.values()]);
  const latest = all.sort((a, b) => a.filed.localeCompare(b.filed)).at(-1) ?? null;
  return { years, missing, sharesOutstanding, sharesNote, quarters: quarterlyOverview(gaap),
    latestFiling: latest ? { form: latest.form, filed: latest.filed, accession: latest.accession } : null };
}

// ── fetching ──────────────────────────────────────────────────────────────

const HOUR = 3_600_000;
export const DEFAULT_EDGAR_USER_AGENT = "TradingScene/1.0 (self-hosted research workstation)";

export interface FilingsAnalysis {
  contractVersion: typeof ANALYSIS_CONTRACT_VERSION;
  instrumentId: string;
  identity: Extract<FilingIdentity, { ok: true }> & { cikSource: "sec_ticker_file" | "bundled_seed" };
  overview: FilingsOverview;
  source: { name: "SEC EDGAR"; url: string; filingUrl: string | null; fetchedAt: string; stale: boolean; note: string | null };
}

export class FilingsRefusal extends Error {
  constructor(readonly code: Extract<FilingIdentity, { ok: false }>["code"], reason: string) { super(reason); }
}

export function createSecFilings(deps: { fetcher?: Fetcher; now?: () => number; userAgent?: string } = {}) {
  const fetcher: Fetcher = deps.fetcher ?? ((url, init) => fetch(url, init));
  const now = deps.now ?? Date.now;
  const declared = deps.userAgent?.trim() || null;
  const headers = { "user-agent": declared ?? DEFAULT_EDGAR_USER_AGENT };
  const tickerFile = new SourceCache<unknown>({ ttlMs: 24 * HOUR, maxStaleMs: 72 * HOUR, maxEntries: 1, now });
  const submissions = new SourceCache<unknown>({ ttlMs: 12 * HOUR, maxStaleMs: 72 * HOUR, maxEntries: 64, now });
  const overviews = new SourceCache<FilingsOverview>({ ttlMs: 12 * HOUR, maxStaleMs: 72 * HOUR, maxEntries: 64, now });

  async function cikFor(listing: { venueId: string; ticker: string }): Promise<{ cik: number; source: "sec_ticker_file" | "bundled_seed" } | null> {
    if (declared) {
      try {
        const file = await tickerFile.get("tickers", () => getJson(fetcher, "SEC EDGAR",
          "https://www.sec.gov/files/company_tickers_exchange.json", headers));
        const cik = cikFromTickerFile(file.value, listing);
        if (cik !== null) return { cik, source: "sec_ticker_file" };
      } catch { /* fall back to the seed */ }
    }
    const seeded = CIK_SEED[secTicker(listing.ticker)];
    return seeded ? { cik: seeded, source: "bundled_seed" } : null;
  }

  return {
    /**
     * R25 review A-9: the registrant's own name for a U.S. stock listing ("Apple Inc."), from the same
     * identity-checked submissions record Financials and News read (cached) — or why there is none.
     */
    async registrant(instrumentId: string): Promise<FilingIdentity> {
      const listing = parseStockListing(instrumentId);
      if (!listing.ok) return listing;
      const found = await cikFor(listing);
      if (!found) return { ok: false, code: "no_cik", reason: `${listing.ticker} is not in the SEC registrant list this installation can read.` };
      const padded = String(found.cik).padStart(10, "0");
      const sub = await submissions.get(padded, () => getJson(fetcher, "SEC EDGAR",
        `https://data.sec.gov/submissions/CIK${padded}.json`, headers));
      return verifyRegistrant(sub.value, listing, found.cik);
    },
    async analyse(instrumentId: string): Promise<FilingsAnalysis> {
      const listing = parseStockListing(instrumentId);
      if (!listing.ok) throw new FilingsRefusal(listing.code, listing.reason);
      const found = await cikFor(listing);
      if (!found) {
        throw new FilingsRefusal("no_cik", declared
          ? `SEC's ticker file lists no single registrant for ${listing.ticker} on ${listing.venueId}.`
          : `${listing.ticker} is not in the bundled SEC registrant list, and this installation has not declared an SEC EDGAR contact, which SEC's full ticker file requires.`);
      }
      const padded = String(found.cik).padStart(10, "0");
      const sub = await submissions.get(padded, () => getJson(fetcher, "SEC EDGAR",
        `https://data.sec.gov/submissions/CIK${padded}.json`, headers));
      const identity = verifyRegistrant(sub.value, listing, found.cik);
      if (!identity.ok) throw new FilingsRefusal(identity.code, identity.reason);
      const facts = await overviews.get(padded, async () => normalizeCompanyFacts(await getJson(fetcher, "SEC EDGAR",
        `https://data.sec.gov/api/xbrl/companyfacts/CIK${padded}.json`, headers, 20_000), 10));
      const latest = facts.value.latestFiling;
      return {
        contractVersion: ANALYSIS_CONTRACT_VERSION, instrumentId, identity: { ...identity, cikSource: found.source },
        overview: facts.value,
        source: { name: "SEC EDGAR", url: `https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK=${padded}&type=10-K`,
          filingUrl: latest ? `https://www.sec.gov/Archives/edgar/data/${found.cik}/${latest.accession.replace(/-/g, "")}/` : null,
          fetchedAt: new Date(facts.fetchedAt).toISOString(), stale: facts.stale,
          note: facts.stale ? `refresh failed (${facts.staleReason}); showing the last answer` : null },
      };
    },
    /**
     * R25 News for a U.S. stock: the registrant's own most recent filings
     * (8-K events, 10-Q/10-K reports, proxy, insider forms) from the same
     * identity-checked submissions record — official, public-domain, linked to
     * the document on sec.gov. Nothing is summarised or ranked.
     */
    async recentFilings(instrumentId: string, limit = 40): Promise<{ name: string; cik: string; fetchedAt: string; stale: boolean;
      filings: Array<{ form: string; filed: string; reportDate: string | null; description: string | null; items: string | null; url: string }> }> {
      const listing = parseStockListing(instrumentId);
      if (!listing.ok) throw new FilingsRefusal(listing.code, listing.reason);
      const found = await cikFor(listing);
      if (!found) throw new FilingsRefusal("no_cik", `${listing.ticker} is not in the SEC registrant list this installation can read.`);
      const padded = String(found.cik).padStart(10, "0");
      const sub = await submissions.get(padded, () => getJson(fetcher, "SEC EDGAR",
        `https://data.sec.gov/submissions/CIK${padded}.json`, headers));
      const identity = verifyRegistrant(sub.value, listing, found.cik);
      if (!identity.ok) throw new FilingsRefusal(identity.code, identity.reason);
      const recent = ((sub.value as { filings?: { recent?: Record<string, unknown[]> } }).filings?.recent ?? {}) as Record<string, unknown[]>;
      const col = (k: string, i: number) => { const v = recent[k]?.[i]; return typeof v === "string" && v.trim() !== "" ? v : null; };
      const n = Math.min(limit, recent.form?.length ?? 0);
      const filings = [];
      for (let i = 0; i < n; i++) {
        const form = col("form", i), filed = col("filingDate", i), acc = col("accessionNumber", i), doc = col("primaryDocument", i);
        if (!form || !filed || !acc) continue;
        filings.push({ form, filed, reportDate: col("reportDate", i), description: col("primaryDocDescription", i), items: col("items", i),
          url: `https://www.sec.gov/Archives/edgar/data/${found.cik}/${acc.replace(/-/g, "")}/${doc ?? ""}` });
      }
      return { name: identity.name, cik: padded, fetchedAt: new Date(sub.fetchedAt).toISOString(), stale: sub.stale, filings };
    },
    clear(): void { tickerFile.clear(); submissions.clear(); overviews.clear(); },
  };
}

export type { Cached };
