/**
 * R20-08 / owner decision item 6: the SHARED equity fact questionnaire
 * (`TS_EQUITY_FACTS_V1`).
 *
 * One record of researched FACTS about one exact stock listing, independent
 * of any screening methodology: research once, evaluate under whichever
 * methodology the account selects (`aaoifi.ts` today). It carries only the
 * fields the implemented methodology needs (R20-08 §8 table, AAOIFI column) —
 * no index-provider data, no paid feed.
 *
 * Facts are IMPORTED (validated, stored, not yet in force) and then ADOPTED by
 * an explicit account action (`equityMethodology.ts`). Nothing here fetches,
 * estimates or fills a number: an absent figure stays `null`, and the
 * evaluator reads `null` as REVIEW, never as zero.
 *
 * Amounts are decimal STRINGS so ratios are compared exactly (no float
 * rounding at a threshold). `unit` scales every amount of its block.
 */
import { createHash } from "node:crypto";
import { normalizeCanonicalInstrumentId } from "../market/model";

export const EQUITY_FACTS_SCHEMA = "TS_EQUITY_FACTS_V1" as const;

export const AMOUNT_UNITS = { units: 0, thousands: 3, millions: 6, billions: 9 } as const;
export type AmountUnit = keyof typeof AMOUNT_UNITS;

/** A decimal string: digits, optional fraction. Never negative, never exponent notation. */
export type Amount = string;

export interface Citation {
  url: string;
  title: string;
  publisher?: string;
  /** Date the document was read or published (YYYY-MM-DD). */
  date?: string;
}

export const NAMED_ACTIVITY_ANSWERS = ["none", "riba_interest_dealing", "pork", "liquor", "unknown"] as const;
export type NamedActivityAnswer = (typeof NAMED_ACTIVITY_ANSWERS)[number];
export const TRISTATE = ["no", "yes", "unknown"] as const;
export type Tristate = (typeof TRISTATE)[number];
export const STATEMENT_KINDS = ["audited_annual", "latest_reported"] as const;
export type StatementKind = (typeof STATEMENT_KINDS)[number];

export interface EquityFactsV1 {
  schema: typeof EQUITY_FACTS_SCHEMA;
  security: {
    /** The exact canonical stock listing (`instrument:v1:<VENUE>:stock:…`). */
    instrumentId: string;
    issuerName: string;
    ticker: string;
    /** Free text: the issuer's share classes, for the market-cap figure's scope. */
    shareClasses?: string;
  };
  activities: {
    principalActivities: string;
    /** A primary activity SS 21 itself names (§2/1, §3/4/1): riba/interest dealing, pork, liquor. */
    namedProhibitedActivity: NamedActivityAnswer;
    /** §3/4/1: the memorandum/articles state an objective of dealing in interest or prohibited goods. */
    memorandumProhibitedObjective: Tristate;
    /** Any other potentially impermissible primary activity ("and the like" — owner question Q4). */
    otherPotentiallyImpermissibleActivity: Tristate;
    otherActivityNote?: string;
    /** §3/19: usual activity is dealing in gold, silver or currencies (Sirafah). */
    goldSilverCurrencyDealing: Tristate;
    sources: Citation[];
  };
  financials: {
    currency: string;
    unit: AmountUnit;
    /** The last balance sheet / verified financial position (§3/4/5). */
    balanceSheetDate: string;
    statementKind: StatementKind;
    /** The income statement period the income figures cover. */
    incomePeriodStart: string;
    incomePeriodEnd: string;
    interestBearingDebt: Amount | null;
    interestBearingDeposits: Amount | null;
    totalIncome: Amount | null;
    /** All prohibited income, INCLUDING interest income (stated interpretation I-4). */
    prohibitedIncome: Amount | null;
    /** Informational: the interest-income part of `prohibitedIncome`. */
    interestIncome?: Amount | null;
    totalAssets?: Amount | null;
    cashAndEquivalents?: Amount | null;
    receivables?: Amount | null;
    /** Shares outstanding at period end, as a plain count (not scaled by `unit`). */
    sharesOutstanding?: Amount | null;
    sources: Citation[];
  };
  /** Issuer-level market capitalisation (all share classes) and the date it was measured. */
  marketCap: {
    amount: Amount;
    currency: string;
    unit: AmountUnit;
    asOf: string;
    sources: Citation[];
  } | null;
  /**
   * §3/19: MARKET values of tangible assets, benefits and rights and of total
   * assets, only where a cited source publishes them. Book values are not a
   * substitute (owner decision on Q5); absent → that condition is REVIEW.
   */
  tangibleAssetsMarketValue: {
    tangibleAssets: Amount;
    totalAssets: Amount;
    currency: string;
    unit: AmountUnit;
    asOf: string;
    sources: Citation[];
  } | null;
  uncertainty?: string;
}

export class EquityFactsError extends Error {
  constructor(readonly problems: string[]) {
    super(`equity facts are invalid: ${problems.join("; ")}`);
    this.name = "EquityFactsError";
  }
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const AMOUNT = /^\d{1,24}(\.\d{1,12})?$/;
const CURRENCY = /^[A-Z]{3}$/;
const STOCK_ID = /^instrument:v1:[A-Z][A-Z0-9_]{1,23}:stock:[A-Z0-9._-]+:[A-Z0-9._-]+:[A-Z0-9._-]+:cash$/;
const MAX_TEXT = 2_000;

function isRealDate(v: unknown): v is string {
  if (typeof v !== "string" || !DATE.test(v)) return false;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}

/** Exact decimal as numerator/denominator bigints, scaled by a unit. */
export function toFraction(amount: Amount, unit: AmountUnit = "units"): { n: bigint; d: bigint } {
  const [whole, frac = ""] = amount.split(".");
  const n = BigInt(`${whole}${frac}`) * 10n ** BigInt(AMOUNT_UNITS[unit]);
  return { n, d: 10n ** BigInt(frac.length) };
}

/** -1, 0, 1 for a < b, a == b, a > b — exact. */
export function compareFractions(a: { n: bigint; d: bigint }, b: { n: bigint; d: bigint }): -1 | 0 | 1 {
  const l = a.n * b.d, r = b.n * a.d;
  return l < r ? -1 : l > r ? 1 : 0;
}

/**
 * Validates an imported fact document. Throws `EquityFactsError` listing every
 * problem. Refuses malformed or self-contradictory input (a part larger than
 * its whole, a date in the future); leaves missing figures as `null` for the
 * evaluator to read as REVIEW.
 */
export function parseEquityFacts(input: unknown, now: Date = new Date()): EquityFactsV1 {
  const problems: string[] = [];
  const today = now.toISOString().slice(0, 10);
  const obj = (v: unknown, path: string): Record<string, unknown> => {
    if (v && typeof v === "object" && !Array.isArray(v)) return v as Record<string, unknown>;
    problems.push(`${path} must be an object`);
    return {};
  };
  const text = (o: Record<string, unknown>, key: string, path: string, optional = false): string | undefined => {
    const v = o[key];
    if (v === undefined || v === null || v === "") {
      if (!optional) problems.push(`${path}.${key} is required`);
      return undefined;
    }
    if (typeof v !== "string" || v.length > MAX_TEXT) { problems.push(`${path}.${key} must be text up to ${MAX_TEXT} characters`); return undefined; }
    return v.trim();
  };
  const oneOf = <T extends string>(o: Record<string, unknown>, key: string, path: string, allowed: readonly T[]): T => {
    const v = o[key];
    if (typeof v === "string" && (allowed as readonly string[]).includes(v)) return v as T;
    problems.push(`${path}.${key} must be one of ${allowed.join(", ")}`);
    return allowed[allowed.length - 1]!;
  };
  const date = (o: Record<string, unknown>, key: string, path: string): string => {
    const v = o[key];
    if (!isRealDate(v)) { problems.push(`${path}.${key} must be a real date YYYY-MM-DD`); return "1970-01-01"; }
    if (v > today) problems.push(`${path}.${key} (${v}) is in the future`);
    return v;
  };
  const amount = (o: Record<string, unknown>, key: string, path: string, nullable: boolean): Amount | null => {
    const v = o[key];
    if (v === null || v === undefined) {
      if (!nullable) problems.push(`${path}.${key} is required`);
      return null;
    }
    const s = typeof v === "number" && Number.isFinite(v) && v >= 0 ? String(v) : v;
    if (typeof s !== "string" || !AMOUNT.test(s)) {
      problems.push(`${path}.${key} must be a non-negative decimal (e.g. "1234.5"), or null when not disclosed`);
      return null;
    }
    return s;
  };
  const currency = (o: Record<string, unknown>, path: string): string => {
    const v = o.currency;
    if (typeof v !== "string" || !CURRENCY.test(v)) { problems.push(`${path}.currency must be an ISO code like USD`); return "XXX"; }
    return v;
  };
  const unit = (o: Record<string, unknown>, path: string): AmountUnit =>
    oneOf(o, "unit", path, Object.keys(AMOUNT_UNITS) as AmountUnit[]);
  const sources = (o: Record<string, unknown>, path: string): Citation[] => {
    const v = o.sources;
    if (!Array.isArray(v) || v.length === 0 || v.length > 20) { problems.push(`${path}.sources must list 1–20 citations`); return []; }
    return v.map((c, i) => {
      const co = obj(c, `${path}.sources[${i}]`);
      const url = text(co, "url", `${path}.sources[${i}]`);
      if (url !== undefined && !/^https?:\/\/[^\s]+$/.test(url)) problems.push(`${path}.sources[${i}].url must be an http(s) link`);
      const citation: Citation = { url: url ?? "", title: text(co, "title", `${path}.sources[${i}]`) ?? "" };
      const publisher = text(co, "publisher", `${path}.sources[${i}]`, true);
      if (publisher) citation.publisher = publisher;
      if (co.date !== undefined && co.date !== null) {
        if (!isRealDate(co.date)) problems.push(`${path}.sources[${i}].date must be YYYY-MM-DD`);
        else citation.date = co.date;
      }
      return citation;
    });
  };

  const root = obj(input, "facts");
  if (root.schema !== EQUITY_FACTS_SCHEMA) problems.push(`schema must be ${EQUITY_FACTS_SCHEMA}`);

  const sec = obj(root.security, "security");
  const rawId = text(sec, "instrumentId", "security") ?? "";
  const instrumentId = normalizeCanonicalInstrumentId(rawId) ?? "";
  if (rawId && (!STOCK_ID.test(instrumentId) || instrumentId !== rawId)) {
    problems.push("security.instrumentId must be an exact canonical STOCK listing (instrument:v1:<VENUE>:stock:<TICKER>:<CCY>:<CCY>:cash); funds/ETFs are not supported by this questionnaire");
  }
  const security: EquityFactsV1["security"] = {
    instrumentId,
    issuerName: text(sec, "issuerName", "security") ?? "",
    ticker: text(sec, "ticker", "security") ?? "",
  };
  const shareClasses = text(sec, "shareClasses", "security", true);
  if (shareClasses) security.shareClasses = shareClasses;

  const act = obj(root.activities, "activities");
  const activities: EquityFactsV1["activities"] = {
    principalActivities: text(act, "principalActivities", "activities") ?? "",
    namedProhibitedActivity: oneOf(act, "namedProhibitedActivity", "activities", NAMED_ACTIVITY_ANSWERS),
    memorandumProhibitedObjective: oneOf(act, "memorandumProhibitedObjective", "activities", TRISTATE),
    otherPotentiallyImpermissibleActivity: oneOf(act, "otherPotentiallyImpermissibleActivity", "activities", TRISTATE),
    goldSilverCurrencyDealing: oneOf(act, "goldSilverCurrencyDealing", "activities", TRISTATE),
    sources: sources(act, "activities"),
  };
  const note = text(act, "otherActivityNote", "activities", true);
  if (note) activities.otherActivityNote = note;

  const fin = obj(root.financials, "financials");
  const financials: EquityFactsV1["financials"] = {
    currency: currency(fin, "financials"),
    unit: unit(fin, "financials"),
    balanceSheetDate: date(fin, "balanceSheetDate", "financials"),
    statementKind: oneOf(fin, "statementKind", "financials", STATEMENT_KINDS),
    incomePeriodStart: date(fin, "incomePeriodStart", "financials"),
    incomePeriodEnd: date(fin, "incomePeriodEnd", "financials"),
    interestBearingDebt: amount(fin, "interestBearingDebt", "financials", true),
    interestBearingDeposits: amount(fin, "interestBearingDeposits", "financials", true),
    totalIncome: amount(fin, "totalIncome", "financials", true),
    prohibitedIncome: amount(fin, "prohibitedIncome", "financials", true),
    interestIncome: amount(fin, "interestIncome", "financials", true),
    totalAssets: amount(fin, "totalAssets", "financials", true),
    cashAndEquivalents: amount(fin, "cashAndEquivalents", "financials", true),
    receivables: amount(fin, "receivables", "financials", true),
    sharesOutstanding: amount(fin, "sharesOutstanding", "financials", true),
    sources: sources(fin, "financials"),
  };
  if (financials.incomePeriodStart >= financials.incomePeriodEnd) {
    problems.push("financials.incomePeriodStart must be before incomePeriodEnd");
  }
  const partOf = (part: Amount | null | undefined, whole: Amount | null | undefined, what: string) => {
    if (part && whole && compareFractions(toFraction(part), toFraction(whole)) > 0) problems.push(what);
  };
  partOf(financials.prohibitedIncome, financials.totalIncome, "financials.prohibitedIncome cannot exceed totalIncome");
  partOf(financials.interestIncome, financials.prohibitedIncome,
    "financials.interestIncome is part of prohibitedIncome (interpretation I-4), so it cannot exceed it");
  partOf(financials.cashAndEquivalents, financials.totalAssets, "financials.cashAndEquivalents cannot exceed totalAssets");
  partOf(financials.receivables, financials.totalAssets, "financials.receivables cannot exceed totalAssets");

  let marketCap: EquityFactsV1["marketCap"] = null;
  if (root.marketCap !== null && root.marketCap !== undefined) {
    const mc = obj(root.marketCap, "marketCap");
    marketCap = {
      amount: amount(mc, "amount", "marketCap", false) ?? "0",
      currency: currency(mc, "marketCap"), unit: unit(mc, "marketCap"),
      asOf: date(mc, "asOf", "marketCap"), sources: sources(mc, "marketCap"),
    };
  }
  let tangible: EquityFactsV1["tangibleAssetsMarketValue"] = null;
  if (root.tangibleAssetsMarketValue !== null && root.tangibleAssetsMarketValue !== undefined) {
    const tv = obj(root.tangibleAssetsMarketValue, "tangibleAssetsMarketValue");
    tangible = {
      tangibleAssets: amount(tv, "tangibleAssets", "tangibleAssetsMarketValue", false) ?? "0",
      totalAssets: amount(tv, "totalAssets", "tangibleAssetsMarketValue", false) ?? "0",
      currency: currency(tv, "tangibleAssetsMarketValue"), unit: unit(tv, "tangibleAssetsMarketValue"),
      asOf: date(tv, "asOf", "tangibleAssetsMarketValue"), sources: sources(tv, "tangibleAssetsMarketValue"),
    };
    partOf(tangible.tangibleAssets, tangible.totalAssets,
      "tangibleAssetsMarketValue.tangibleAssets cannot exceed totalAssets");
  }

  if (problems.length > 0) throw new EquityFactsError(problems);
  const facts: EquityFactsV1 = {
    schema: EQUITY_FACTS_SCHEMA, security, activities, financials, marketCap, tangibleAssetsMarketValue: tangible,
  };
  const uncertainty = text(root, "uncertainty", "facts", true);
  if (uncertainty) facts.uncertainty = uncertainty;
  return facts;
}

/** Stable fingerprint of a validated fact document (key order fixed by `parseEquityFacts`). */
export function equityFactsHash(facts: EquityFactsV1): string {
  return createHash("sha256").update(JSON.stringify(facts)).digest("hex");
}
