/**
 * Owner decision item 6 (R20-08): an INDEPENDENT implementation of AAOIFI
 * Shari'ah Standard No. 21 "Financial Paper (Shares and Bonds)" for one exact
 * stock listing, over the shared fact questionnaire (`equityFacts.ts`).
 *
 * Deterministic and pure: the same facts and evaluation date always give the
 * same answer. It is not AAOIFI certification, endorsement or index
 * membership, and it issues no ruling: it applies the standard's published
 * conditions under the interpretations stated below (owner product direction
 * 2026-12-20, pending qualified confirmation — REPORTS/O21-AAOIFI.md).
 *
 * Every condition answers PASS, FAIL or REVIEW with the exact inequality and
 * its inputs. Overall: any FAIL → EXCLUDED (all conditions are necessary);
 * otherwise any REVIEW → REVIEW; otherwise ELIGIBLE. Missing, ambiguous,
 * stale or unverified input is REVIEW — never zero and never EXCLUDED.
 */
import type { Classification } from "./policy";
import {
  compareFractions, toFraction, type Amount, type AmountUnit, type EquityFactsV1,
} from "./equityFacts";

export const AAOIFI_SS21 = "AAOIFI_SS21_TS1" as const;
export const EQUITY_METHODOLOGIES = [AAOIFI_SS21] as const;
export type EquityMethodologyId = (typeof EQUITY_METHODOLOGIES)[number];
export function isEquityMethodology(v: unknown): v is EquityMethodologyId {
  return typeof v === "string" && (EQUITY_METHODOLOGIES as readonly string[]).includes(v);
}

/** How the profile is offered (owner brief item 4): honest, with results REVIEW where unconfirmed. */
export const AAOIFI_SS21_PROFILE = {
  id: AAOIFI_SS21,
  label: "AAOIFI Shari'ah Standard No. 21 — independent implementation (stated interpretations)",
  shortLabel: "AAOIFI SS 21 (independent implementation)",
  implementationVersion: "TS-AAOIFI-SS21-1",
  standard: "AAOIFI Shari'ah Standard No. (21) Financial Paper (Shares and Bonds), issued 20 May 2004, "
    + "as printed in Shari'ah Standards (full text, Safar 1439 AH / November 2017)",
  sourceUrl: "https://aaoifi.com/download/24233/",
  sourceSha256: "b10b13e094de4b59a367320404b9796f8cc11dcce01c7702ec8d7f1c49c0e8f2",
  statusUrl: "https://estandards.aaoifi.com/aaoifi-standards/ss-21-financial-paper-shares-and-bonds",
  availability: "available_with_stated_interpretations" as const,
  description: "Screens one exact stock listing against SS 21 §2/1, §3/4/1–3/4/5 and §3/19 using facts you import "
    + "and adopt. Results are REVIEW wherever a fact or an interpretation is unconfirmed.",
  disclaimer: "Not AAOIFI certification, endorsement or approval, and not index membership. Trading Scene applies "
    + "the published conditions under the stated interpretations below; it does not issue religious rulings.",
  conditions: [
    "Activity (§2/1, §3/4/1): primary activity not riba/interest dealing, pork or liquor; any other potentially impermissible activity is REVIEW.",
    "Memorandum (§3/4/1): objects clause does not state dealing in interest or prohibited goods.",
    "Interest-bearing debt ÷ market capitalisation < 30% (§3/4/2).",
    "Interest-bearing deposits ÷ market capitalisation < 30% (§3/4/3).",
    "Prohibited income (incl. interest) ÷ total income ≤ 5% (§3/4/4).",
    "Market value of tangible assets, benefits and rights ÷ total assets ≥ 30% (§3/19).",
  ],
  interpretations: [
    "I-1 (Q3): the 30% limits are strict (< 30%), following the Arabic «ألا يبلغ» (\"does not reach\"); exactly 30% fails. Pending authoritative confirmation.",
    "I-2 (Q2): market capitalisation is issuer-level, measured on the date of the balance sheet used (§3/4/5 \"recourse is to be had to the last budget or verified financial position\"), or the last trading day up to 4 days before it; any other date is REVIEW.",
    "I-3 (Q4): only the activities SS 21 names (riba/interest dealing, pork, liquor) exclude; any other potentially impermissible activity is REVIEW until a documented, scholar-reviewed list is adopted.",
    "I-4: total income = all revenue and other income, gross; prohibited income includes interest income.",
    "I-5 (Q5): book values are NOT substituted for the market values §3/19 requires; without a cited market-value figure that condition is REVIEW.",
    "I-6 (Q7/Q11): no buffers or index-membership history; missing, stale, mismatched or undisclosed facts are REVIEW.",
    "P-1 (product freshness): a balance sheet more than 18 months old is stale (a newer one is due), so REVIEW.",
    "I-7 (owner direction, §3/4/5 AR «مركز مالي مدقق» = audited): only an AUDITED balance sheet can support ELIGIBLE; a latest-reported (unaudited, e.g. interim) statement is REVIEW. An unaudited statement may still show a ratio failing.",
    "I-8: §3/19 market values must be in the balance sheet's currency, measured at its date (≤ 4 days before), and their total cannot be below the cash and receivables on that balance sheet; otherwise REVIEW.",
  ],
  effect: "Selecting this applies only to stocks for YOUR account: each stock is evaluated from facts you have adopted for "
    + "that exact listing. Without adopted facts a stock stays REVIEW. Under the current interpretations a stock can be "
    + "ELIGIBLE only when its facts come from an AUDITED balance sheet and include a cited MARKET value of tangible assets (§3/19), so most stocks will read "
    + "REVIEW or EXCLUDED. Under Shariah Mode ON, REVIEW and EXCLUDED block new BUY exposure, checked again at the moment "
    + "of every order (including running automations); nothing is sold, no decision is re-approved, ETFs stay REVIEW, "
    + "and your crypto decisions and Mode are unchanged. Other accounts are not affected.",
  openQuestions: [
    "Q2: Is the market capitalisation for §3/4/2–3/4/3 measured at the balance-sheet date (implemented), at evaluation date, or as an average?",
    "Q3: Strict < 30% (implemented, Arabic) or ≤ 30% (English \"does not exceed\")?",
    "Q4: Which other primary activities count as impermissible \"and the like\" (gambling, adult entertainment, tobacco, conventional insurance, weapons, music/cinema, hotels…)?",
    "Q5: May book values stand in for the market values §3/19 requires (and if so, which assets count as tangible)? Until answered §3/19 is REVIEW unless a cited market value exists.",
  ],
} as const;

export type ConditionKey =
  | "freshness" | "audited_statement" | "activity" | "memorandum" | "interest_debt" | "interest_deposits" | "prohibited_income" | "tangible_assets";
export type ConditionOutcome = "PASS" | "FAIL" | "REVIEW";

export interface ConditionResult {
  key: ConditionKey;
  section: string;
  outcome: ConditionOutcome;
  /** The exact inequality tested, e.g. "120 ÷ 400 = 30.0000% < 30% → false". Null when not computable. */
  inequality: string | null;
  reason: string;
}

export interface AaoifiEvaluation {
  methodology: EquityMethodologyId;
  implementationVersion: string;
  status: Classification;
  conditions: ConditionResult[];
  /** One-line summary for a refusal or a status line. */
  summary: string;
  /** §3/4/6/4 purification per share for the facts' income period, informational only. Null when not computable. */
  purificationPerShare: string | null;
  evaluatedAt: string;
}

/** I-2: how far before the balance-sheet date a market-cap figure may be (weekend / holiday close). */
export const MARKET_CAP_DATE_TOLERANCE_DAYS = 4;
/** P-1: a balance sheet older than this is stale. */
export const STALE_AFTER_MONTHS = 18;

const THIRTY = { n: 30n, d: 100n };
const FIVE = { n: 5n, d: 100n };

const dayDiff = (later: string, earlier: string) =>
  Math.round((Date.parse(`${later}T00:00:00Z`) - Date.parse(`${earlier}T00:00:00Z`)) / 86_400_000);

function monthsBefore(date: Date, months: number): string {
  const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() - months, date.getUTCDate()));
  return d.toISOString().slice(0, 10);
}

/** Display a ratio to 4 decimals of a percent. Display only — every comparison is exact. */
function percent(num: { n: bigint; d: bigint }, den: { n: bigint; d: bigint }): string {
  // (num.n/num.d) / (den.n/den.d) * 100, rounded half-up to 4 dp, from exact integers.
  const scaledNum = num.n * den.d * 100n * 10_000n;
  const scaledDen = num.d * den.n;
  const q = (scaledNum * 2n + scaledDen) / (2n * scaledDen);
  const s = q.toString().padStart(5, "0");
  return `${s.slice(0, -4)}.${s.slice(-4)}%`;
}

function scaled(amount: Amount, unit: AmountUnit): string {
  return unit === "units" ? amount : `${amount} ${unit}`;
}

function marketCapRatio(
  key: "interest_debt" | "interest_deposits", section: string, label: string,
  numerator: Amount | null, facts: EquityFactsV1,
): ConditionResult {
  const base = { key, section } as const;
  if (numerator === null) {
    return { ...base, outcome: "REVIEW", inequality: null, reason: `${label} is not disclosed in the adopted facts.` };
  }
  const mc = facts.marketCap;
  if (!mc) return { ...base, outcome: "REVIEW", inequality: null, reason: "No market capitalisation in the adopted facts." };
  const fin = facts.financials;
  if (mc.currency !== fin.currency) {
    return { ...base, outcome: "REVIEW", inequality: null,
      reason: `Market capitalisation is in ${mc.currency} but the balance sheet is in ${fin.currency}; no conversion is assumed.` };
  }
  const gap = dayDiff(fin.balanceSheetDate, mc.asOf);
  if (gap < 0 || gap > MARKET_CAP_DATE_TOLERANCE_DAYS) {
    return { ...base, outcome: "REVIEW", inequality: null,
      reason: `Market capitalisation is dated ${mc.asOf}, not the balance-sheet date ${fin.balanceSheetDate} (interpretation I-2).` };
  }
  const den = toFraction(mc.amount, mc.unit);
  if (den.n === 0n) return { ...base, outcome: "REVIEW", inequality: null, reason: "Market capitalisation is zero." };
  const num = toFraction(numerator, fin.unit);
  const passes = compareFractions({ n: num.n * den.d, d: num.d * den.n }, THIRTY) < 0;
  const inequality = `${scaled(numerator, fin.unit)} ÷ ${scaled(mc.amount, mc.unit)} = ${percent(num, den)} < 30% → ${passes}`;
  return { ...base, outcome: passes ? "PASS" : "FAIL", inequality,
    reason: passes ? `${label} is below 30% of market capitalisation.`
      : `${label} is 30% or more of market capitalisation (strict limit, interpretation I-1).` };
}

/** I-8: cash + receivables (face value) on the balance sheet exceed the stated market-value total assets. */
function monetaryExceeds(total: Amount, unit: AmountUnit, fin: EquityFactsV1["financials"]): boolean {
  const parts = [fin.cashAndEquivalents, fin.receivables].filter((v): v is Amount => typeof v === "string");
  if (parts.length === 0) return false;
  const sum = parts.map((v) => toFraction(v, fin.unit)).reduce((a, b) => ({ n: a.n * b.d + b.n * a.d, d: a.d * b.d }));
  return compareFractions(sum, toFraction(total, unit)) > 0;
}

export function evaluateAaoifiSs21(facts: EquityFactsV1 | null, evaluatedAt: Date = new Date()): AaoifiEvaluation {
  const at = evaluatedAt.toISOString();
  const finish = (conditions: ConditionResult[], purificationPerShare: string | null = null): AaoifiEvaluation => {
    const status: Classification = conditions.some((c) => c.outcome === "FAIL") ? "EXCLUDED"
      : conditions.some((c) => c.outcome === "REVIEW") ? "REVIEW" : "ELIGIBLE";
    const decisive = conditions.filter((c) => c.outcome === (status === "EXCLUDED" ? "FAIL" : "REVIEW"));
    const summary = status === "ELIGIBLE" ? "Every SS 21 condition is met by the adopted facts."
      : decisive.map((c) => `${c.section}: ${c.reason}`).join(" ");
    return { methodology: AAOIFI_SS21, implementationVersion: AAOIFI_SS21_PROFILE.implementationVersion,
      status, conditions, summary, purificationPerShare, evaluatedAt: at };
  };
  if (!facts) {
    return finish([{ key: "freshness", section: "Facts", outcome: "REVIEW", inequality: null,
      reason: "No adopted facts for this exact listing. Import and adopt them on the Shariah page." }]);
  }
  const fin = facts.financials;
  const staleBefore = monthsBefore(evaluatedAt, STALE_AFTER_MONTHS);
  if (fin.balanceSheetDate < staleBefore) {
    return finish([{ key: "freshness", section: "§3/4/5", outcome: "REVIEW", inequality: null,
      reason: `The balance sheet (${fin.balanceSheetDate}) is more than ${STALE_AFTER_MONTHS} months old; a newer one is due, so these facts are stale (P-1).` }]);
  }

  const conditions: ConditionResult[] = [];
  // I-7: the last AUDITED financial position (§3/4/5, owner direction); unaudited facts are unverified → REVIEW.
  conditions.push(fin.statementKind === "audited_annual"
    ? { key: "audited_statement", section: "§3/4/5", outcome: "PASS", inequality: null,
      reason: `The figures come from the audited balance sheet of ${fin.balanceSheetDate}.` }
    : { key: "audited_statement", section: "§3/4/5", outcome: "REVIEW", inequality: null,
      reason: `The figures come from a latest-reported (not audited) balance sheet of ${fin.balanceSheetDate}; only an audited one can support ELIGIBLE (I-7).` });
  const act = facts.activities;
  // Activity (§2/1, §3/4/1 named examples; I-3).
  if (act.namedProhibitedActivity === "riba_interest_dealing" || act.namedProhibitedActivity === "pork"
    || act.namedProhibitedActivity === "liquor") {
    const word = { riba_interest_dealing: "dealing in riba (interest)", pork: "pork", liquor: "liquor" }[act.namedProhibitedActivity];
    conditions.push({ key: "activity", section: "§2/1, §3/4/1", outcome: "FAIL", inequality: null,
      reason: `Primary activity involves ${word}, which SS 21 names as impermissible.` });
  } else if (act.namedProhibitedActivity === "unknown") {
    conditions.push({ key: "activity", section: "§2/1, §3/4/1", outcome: "REVIEW", inequality: null,
      reason: "Whether the primary activity involves riba, pork or liquor is not established." });
  } else if (act.otherPotentiallyImpermissibleActivity !== "no") {
    conditions.push({ key: "activity", section: "§3/4/1 \"and the like\"", outcome: "REVIEW", inequality: null,
      reason: act.otherPotentiallyImpermissibleActivity === "yes"
        ? `A potentially impermissible activity outside SS 21's named examples${act.otherActivityNote ? ` (${act.otherActivityNote})` : ""} needs a documented, scholar-reviewed criterion (I-3, Q4).`
        : "Whether any other potentially impermissible activity exists is not established (I-3)." });
  } else if (act.goldSilverCurrencyDealing !== "no") {
    conditions.push({ key: "activity", section: "§3/19", outcome: "REVIEW", inequality: null,
      reason: act.goldSilverCurrencyDealing === "yes"
        ? "Usual activity is dealing in gold, silver or currencies: SS 21 applies the rules of Sarf, which this implementation does not screen."
        : "Whether the usual activity is dealing in gold, silver or currencies is not established." });
  } else {
    conditions.push({ key: "activity", section: "§2/1, §3/4/1", outcome: "PASS", inequality: null,
      reason: "Primary activity is none of SS 21's named prohibitions, and no other potentially impermissible activity is recorded." });
  }
  // Memorandum (§3/4/1).
  conditions.push(act.memorandumProhibitedObjective === "no"
    ? { key: "memorandum", section: "§3/4/1", outcome: "PASS", inequality: null,
      reason: "The memorandum states no objective of dealing in interest or prohibited goods." }
    : act.memorandumProhibitedObjective === "yes"
      ? { key: "memorandum", section: "§3/4/1", outcome: "FAIL", inequality: null,
        reason: "The memorandum states an objective of dealing in interest or prohibited goods." }
      : { key: "memorandum", section: "§3/4/1", outcome: "REVIEW", inequality: null,
        reason: "The memorandum's objects clause has not been checked." });
  // §3/4/2 and §3/4/3.
  conditions.push(marketCapRatio("interest_debt", "§3/4/2", "Interest-bearing debt", fin.interestBearingDebt, facts));
  conditions.push(marketCapRatio("interest_deposits", "§3/4/3", "Interest-bearing deposits", fin.interestBearingDeposits, facts));
  // §3/4/4.
  let purificationPerShare: string | null = null;
  if (fin.prohibitedIncome === null || fin.totalIncome === null) {
    conditions.push({ key: "prohibited_income", section: "§3/4/4", outcome: "REVIEW", inequality: null,
      reason: "Prohibited income or total income is not disclosed; SS 21 asks for further effort with due care, not an assumption." });
  } else if (fin.incomePeriodEnd !== fin.balanceSheetDate) {
    conditions.push({ key: "prohibited_income", section: "§3/4/4", outcome: "REVIEW", inequality: null,
      reason: `The income period ends ${fin.incomePeriodEnd}, not on the balance-sheet date ${fin.balanceSheetDate}; the figures are from different periods.` });
  } else {
    const num = toFraction(fin.prohibitedIncome, fin.unit);
    const den = toFraction(fin.totalIncome, fin.unit);
    if (den.n === 0n) {
      conditions.push({ key: "prohibited_income", section: "§3/4/4", outcome: "REVIEW", inequality: null, reason: "Total income is zero." });
    } else {
      const passes = compareFractions({ n: num.n * den.d, d: num.d * den.n }, FIVE) <= 0;
      conditions.push({ key: "prohibited_income", section: "§3/4/4", outcome: passes ? "PASS" : "FAIL",
        inequality: `${scaled(fin.prohibitedIncome, fin.unit)} ÷ ${scaled(fin.totalIncome, fin.unit)} = ${percent(num, den)} ≤ 5% → ${passes}`,
        reason: passes ? "Prohibited income is at most 5% of total income." : "Prohibited income exceeds 5% of total income." });
    }
    // §3/4/6/4 informational: prohibited income ÷ shares outstanding, for the period. Never handles money.
    if (fin.sharesOutstanding && toFraction(fin.sharesOutstanding).n > 0n) {
      const shares = toFraction(fin.sharesOutstanding);
      const n = num.n * shares.d * 1_000_000n, d = num.d * shares.n;
      const q = (n * 2n + d) / (2n * d);
      const s = q.toString().padStart(7, "0");
      purificationPerShare = `${s.slice(0, -6)}.${s.slice(-6)} ${fin.currency}`;
    }
  }
  // §3/19 (I-5: market values only).
  const tv = facts.tangibleAssetsMarketValue;
  if (!tv) {
    conditions.push({ key: "tangible_assets", section: "§3/19", outcome: "REVIEW", inequality: null,
      reason: "SS 21 requires the MARKET value of tangible assets, benefits and rights to be at least 30% of total assets; no cited market value is adopted and book values are not substituted (I-5, Q5)." });
  } else if (tv.currency !== fin.currency) {
    conditions.push({ key: "tangible_assets", section: "§3/19", outcome: "REVIEW", inequality: null,
      reason: `The market values are in ${tv.currency} but the balance sheet is in ${fin.currency}; no conversion is assumed (I-8).` });
  } else if (dayDiff(fin.balanceSheetDate, tv.asOf) < 0 || dayDiff(fin.balanceSheetDate, tv.asOf) > MARKET_CAP_DATE_TOLERANCE_DAYS) {
    conditions.push({ key: "tangible_assets", section: "§3/19", outcome: "REVIEW", inequality: null,
      reason: `The market values are dated ${tv.asOf}, not the balance-sheet date ${fin.balanceSheetDate} (I-8).` });
  } else if (monetaryExceeds(tv.totalAssets, tv.unit, fin)) {
    conditions.push({ key: "tangible_assets", section: "§3/19", outcome: "REVIEW", inequality: null,
      reason: "The market-value total assets are below the cash and receivables on the same balance sheet, so the two sets of figures disagree (I-8)." });
  } else {
    const num = toFraction(tv.tangibleAssets, tv.unit);
    const den = toFraction(tv.totalAssets, tv.unit);
    if (den.n === 0n) {
      conditions.push({ key: "tangible_assets", section: "§3/19", outcome: "REVIEW", inequality: null, reason: "Total assets are zero." });
    } else {
      const passes = compareFractions({ n: num.n * den.d, d: num.d * den.n }, THIRTY) >= 0;
      conditions.push({ key: "tangible_assets", section: "§3/19", outcome: passes ? "PASS" : "REVIEW",
        inequality: `${scaled(tv.tangibleAssets, tv.unit)} ÷ ${scaled(tv.totalAssets, tv.unit)} = ${percent(num, den)} ≥ 30% → ${passes}`,
        reason: passes ? "Tangible assets, benefits and rights are at least 30% of total assets at market value."
          : "Tangible assets are below 30%: SS 21 then permits trading only under the rules of Sarf or of debts, which this implementation does not screen." });
    }
  }
  return finish(conditions, purificationPerShare);
}
