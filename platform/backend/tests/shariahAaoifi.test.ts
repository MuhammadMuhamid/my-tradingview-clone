/* eslint-disable @typescript-eslint/no-explicit-any -- test/probe code reading untyped JSON bodies and engine outputs */
/**
 * Owner decision item 6 (R20-08): the AAOIFI SS 21 evaluator and its place in
 * the ONE resolver, without a database.
 *
 * SYNTHETIC FIXTURES ONLY: every company, figure and citation below is a
 * labelled test fixture ("Fixture Co"), not research and not a classification
 * of any real security. Each fixture is built to give an intentionally
 * different outcome.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { evaluateAaoifiSs21, AAOIFI_SS21_PROFILE } from "../src/shariah/aaoifi";
import { EquityFactsError, parseEquityFacts, type EquityFactsV1 } from "../src/shariah/equityFacts";
import { evaluateShariahGate, signableContext, type ShariahGateDeps } from "../src/shariah/gate";
import type { ShariahMode } from "../src/shariah/mode";
import { cleanFacts } from "./support/aaoifiFixtures";

const NOW = new Date("2026-12-19T12:00:00Z");
import { FIXTURE_STOCK as STOCK } from "./support/aaoifiFixtures";
const OTHER_STOCK = "instrument:v1:NYSE:stock:FIXT:USD:USD:cash";
const ETF = "instrument:v1:ARCA:etf:FIXE:USD:USD:cash";
const A = "00000000-0000-4000-8000-000000000001";
const B = "77777777-7777-4777-8777-777777777777";
const facts = (o?: (f: Record<string, any>) => void) => parseEquityFacts(cleanFacts(o), NOW);
const evalOf = (o?: (f: Record<string, any>) => void) => evaluateAaoifiSs21(facts(o), NOW);
const outcome = (e: ReturnType<typeof evaluateAaoifiSs21>, key: string) => e.conditions.find((c) => c.key === key)!;

test("clean synthetic facts with cited market values: ELIGIBLE, with every inequality shown exactly", () => {
  const e = evalOf();
  assert.equal(e.status, "ELIGIBLE");
  assert.match(outcome(e, "interest_debt").inequality!, /100 millions ÷ 1000 millions = 10\.0000% < 30% → true/);
  assert.match(outcome(e, "prohibited_income").inequality!, /= 2\.0000% ≤ 5% → true/);
  assert.match(outcome(e, "tangible_assets").inequality!, /= 62\.5000% ≥ 30% → true/);
  // §3/4/6/4: 20m ÷ 1bn shares = 0.02 per share — informational only.
  assert.equal(e.purificationPerShare, "0.020000 USD");
  assert.equal(e.methodology, "AAOIFI_SS21_TS1");
});

test("without a cited MARKET value of tangible assets (§3/19) a clean company is REVIEW, never ELIGIBLE (I-5: no book substitute)", () => {
  const e = evalOf((f) => { f.tangibleAssetsMarketValue = null; });
  assert.equal(e.status, "REVIEW");
  assert.match(outcome(e, "tangible_assets").reason, /book values are not substituted/);
  // Book figures that would pass a book-value proxy change nothing.
  assert.equal(evalOf((f) => { f.tangibleAssetsMarketValue = null; f.financials.cashAndEquivalents = "1"; }).status, "REVIEW");
});

test("boundary exactly 30% fails the strict limit (I-1); a hair below passes; 5% income is inclusive", () => {
  const at30 = evalOf((f) => { f.financials.interestBearingDebt = "300"; });
  assert.equal(at30.status, "EXCLUDED");
  assert.match(outcome(at30, "interest_debt").inequality!, /= 30\.0000% < 30% → false/);
  // 299.9999999999 / 1000 rounds to 30.0000% for display but is below 30% exactly.
  const below = evalOf((f) => { f.financials.interestBearingDebt = "299.999999999999"; });
  assert.equal(outcome(below, "interest_debt").outcome, "PASS");
  assert.match(outcome(below, "interest_debt").inequality!, /= 30\.0000% < 30% → true/, "display rounds; the comparison does not");
  const deposits30 = evalOf((f) => { f.financials.interestBearingDeposits = "300"; });
  assert.equal(outcome(deposits30, "interest_deposits").outcome, "FAIL");
  assert.equal(outcome(evalOf((f) => { f.financials.prohibitedIncome = "50"; f.financials.interestIncome = "10"; }), "prohibited_income").outcome, "PASS");
  assert.equal(evalOf((f) => { f.financials.prohibitedIncome = "50.000001"; f.financials.interestIncome = "10"; }).status, "EXCLUDED");
});

test("units are applied exactly: thousands vs millions changes the ratio, not a rounding", () => {
  // Debt 250,000 thousand = 250 million → 25% of 1000 million.
  const e = evalOf((f) => { f.financials.unit = "thousands"; for (const k of ["interestBearingDebt"]) f.financials[k] = "250000";
    f.financials.interestBearingDeposits = "50000"; f.financials.totalIncome = "1000000"; f.financials.prohibitedIncome = "20000";
    f.financials.interestIncome = "15000"; f.financials.totalAssets = "2000000"; f.financials.cashAndEquivalents = "300000";
    f.financials.receivables = "200000"; });
  assert.equal(outcome(e, "interest_debt").outcome, "PASS");
  assert.match(outcome(e, "interest_debt").inequality!, /= 25\.0000%/);
});

test("prohibited (named) activity or memorandum objective: EXCLUDED with the section; other activities REVIEW (I-3)", () => {
  const pork = evalOf((f) => { f.activities.namedProhibitedActivity = "pork"; });
  assert.equal(pork.status, "EXCLUDED");
  assert.match(pork.summary, /§2\/1, §3\/4\/1: .*pork/);
  assert.equal(evalOf((f) => { f.activities.memorandumProhibitedObjective = "yes"; }).status, "EXCLUDED");
  const gambling = evalOf((f) => { f.activities.otherPotentiallyImpermissibleActivity = "yes"; f.activities.otherActivityNote = "casino (synthetic)"; });
  assert.equal(gambling.status, "REVIEW", "an activity SS 21 does not name is never EXCLUDED by invention");
  assert.match(gambling.summary, /casino \(synthetic\).*Q4/);
  assert.equal(evalOf((f) => { f.activities.goldSilverCurrencyDealing = "yes"; }).status, "REVIEW");
});

test("mixed company: permissible activity, one ratio over → EXCLUDED even when another fact is unknown", () => {
  const e = evalOf((f) => { f.financials.interestBearingDebt = "450"; f.financials.interestBearingDeposits = null; });
  assert.equal(e.status, "EXCLUDED");
  assert.equal(outcome(e, "interest_deposits").outcome, "REVIEW");
});

test("unknown / undisclosed facts are REVIEW, never zero", () => {
  for (const mutate of [
    (f: Record<string, any>) => { f.financials.interestBearingDebt = null; },
    (f: Record<string, any>) => { f.financials.prohibitedIncome = null; f.financials.interestIncome = null; },
    (f: Record<string, any>) => { f.marketCap = null; },
    (f: Record<string, any>) => { f.activities.namedProhibitedActivity = "unknown"; },
    (f: Record<string, any>) => { f.activities.memorandumProhibitedObjective = "unknown"; },
  ]) assert.equal(evalOf(mutate).status, "REVIEW");
  assert.equal(evaluateAaoifiSs21(null, NOW).status, "REVIEW");
});

test("stale, period-mismatched, currency-mismatched or wrongly dated market cap: REVIEW", () => {
  const stale = evalOf((f) => { f.financials.balanceSheetDate = "2025-03-31"; f.financials.incomePeriodStart = "2024-04-01";
    f.financials.incomePeriodEnd = "2025-03-31"; f.marketCap.asOf = "2025-03-31"; });
  assert.equal(stale.status, "REVIEW");
  assert.match(stale.summary, /more than 18 months old/);
  // Stale facts that would have EXCLUDED still read REVIEW (Q11): the answer is "research again".
  assert.equal(evalOf((f) => { f.financials.balanceSheetDate = "2025-03-31"; f.financials.incomePeriodStart = "2024-04-01";
    f.financials.incomePeriodEnd = "2025-03-31"; f.marketCap.asOf = "2025-03-31"; f.financials.interestBearingDebt = "900"; }).status, "REVIEW");
  const period = evalOf((f) => { f.financials.incomePeriodEnd = "2026-03-31"; });
  assert.equal(outcome(period, "prohibited_income").outcome, "REVIEW");
  const currency = evalOf((f) => { f.marketCap.currency = "EUR"; });
  assert.equal(outcome(currency, "interest_debt").outcome, "REVIEW");
  assert.match(outcome(currency, "interest_debt").reason, /no conversion is assumed/);
  const today = evalOf((f) => { f.marketCap.asOf = "2026-12-18"; });
  assert.equal(outcome(today, "interest_debt").outcome, "REVIEW", "market cap at evaluation date is not I-2");
  // The last trading day before a weekend balance-sheet date is accepted (≤ 4 days).
  assert.equal(outcome(evalOf((f) => { f.marketCap.asOf = "2026-06-27"; }), "interest_debt").outcome, "PASS");
  assert.equal(outcome(evalOf((f) => { f.marketCap.asOf = "2026-06-25"; }), "interest_debt").outcome, "REVIEW");
});

test("import validation refuses malformed or self-contradictory facts and funds; never fills a number", () => {
  const bad = (mutate: (f: Record<string, any>) => void, pattern: RegExp) => assert.throws(
    () => parseEquityFacts(cleanFacts(mutate), NOW), (e: unknown) => e instanceof EquityFactsError && pattern.test(e.message));
  bad((f) => { f.financials.interestBearingDebt = "-5"; }, /non-negative decimal/);
  bad((f) => { f.financials.interestBearingDebt = "1e9"; }, /non-negative decimal/);
  bad((f) => { f.financials.prohibitedIncome = "2000"; }, /cannot exceed totalIncome/);
  bad((f) => { f.financials.interestIncome = "30"; }, /interestIncome is part of prohibitedIncome/);
  bad((f) => { f.financials.balanceSheetDate = "2027-01-01"; }, /in the future/);
  bad((f) => { f.financials.balanceSheetDate = "2026-02-30"; }, /real date/);
  bad((f) => { f.security.instrumentId = ETF; }, /STOCK listing/);
  bad((f) => { f.financials.sources = []; }, /citations/);
  bad((f) => { f.activities.sources = [{ url: "javascript:alert(1)", title: "x" }]; }, /http\(s\) link/);
  bad((f) => { f.schema = "TS_EQUITY_FACTS_V2"; }, /schema/);
  const parsed: EquityFactsV1 = facts((f) => { delete f.financials.totalAssets; });
  assert.equal(parsed.financials.totalAssets, null, "an absent figure stays null");
});

test("the profile is labelled as an independent implementation with version, conditions, source and open questions", () => {
  assert.match(AAOIFI_SS21_PROFILE.label, /independent implementation \(stated interpretations\)/);
  assert.match(AAOIFI_SS21_PROFILE.disclaimer, /Not AAOIFI certification, endorsement or approval, and not index membership/);
  assert.equal(AAOIFI_SS21_PROFILE.availability, "available_with_stated_interpretations");
  assert.ok(AAOIFI_SS21_PROFILE.sourceUrl.startsWith("https://aaoifi.com/"));
  assert.equal(AAOIFI_SS21_PROFILE.openQuestions.length, 4);
  assert.doesNotMatch(JSON.stringify(AAOIFI_SS21_PROFILE), /certified by|approved by AAOIFI|index member\b/i);
});

// ── the ONE resolver ────────────────────────────────────────────────────────

function deps(opts: { modes: Record<string, ShariahMode>; methodology: Record<string, "AAOIFI_SS21_TS1" | null>;
  facts: Record<string, Record<string, unknown>> }): ShariahGateDeps {
  return {
    readMode: async (u) => opts.modes[u ?? ""] ?? "off",
    readEquityMethodology: async (u) => opts.methodology[u] ?? null,
    lookupEquityFacts: async (id, u) => {
      const raw = opts.facts[u]?.[id];
      return raw ? { factSetId: "1", facts: parseEquityFacts(raw, NOW) } : null;
    },
    lookupBaseAsset: async () => { throw new Error("a stock must never consult a crypto decision"); },
    now: () => NOW,
  };
}

test("gate: none selected keeps today's answer; AAOIFI answers per account from that account's own adopted facts", async () => {
  const clean = cleanFacts();
  const d = deps({ modes: { [A]: "enforce", [B]: "enforce" }, methodology: { [A]: "AAOIFI_SS21_TS1", [B]: null },
    facts: { [A]: { [STOCK]: clean }, [B]: { [STOCK]: clean } } });
  const a = await evaluateShariahGate({ symbol: STOCK, side: "BUY", userId: A }, d);
  assert.equal(a.allowed, true, "AAOIFI ELIGIBLE under Mode ON allows new exposure");
  assert.equal(a.instrumentRule, "equity_methodology");
  assert.equal(a.equity?.evaluation.status, "ELIGIBLE");
  assert.equal(a.context.assetId, null);
  const b = await evaluateShariahGate({ symbol: STOCK, side: "BUY", userId: B }, d);
  assert.equal(b.allowed, false, "account B selected none: the same facts never answer for it");
  assert.equal(b.instrumentRule, "equity_fund_unassessed");
  assert.equal(b.equity, null);
  assert.match(b.reason!, /no adopted stock\/fund screening methodology/);
  // The same ticker on another venue is another listing: no facts → REVIEW.
  const other = await evaluateShariahGate({ symbol: OTHER_STOCK, side: "BUY", userId: A }, d);
  assert.equal(other.allowed, false);
  assert.equal(other.context.effectiveStatus, "REVIEW");
  assert.match(other.reason!, /No adopted facts for this exact listing/);
  // ETFs stay REVIEW with the reason, under AAOIFI too.
  const etf = await evaluateShariahGate({ symbol: ETF, side: "BUY", userId: A }, d);
  assert.equal(etf.allowed, false);
  assert.equal(etf.context.effectiveStatus, "REVIEW");
  assert.match(etf.reason!, /fund-level facts .* are not supported yet/);
  // SELL is never gated, whatever the evaluation.
  const excluded = deps({ modes: { [A]: "enforce" }, methodology: { [A]: "AAOIFI_SS21_TS1" },
    facts: { [A]: { [STOCK]: cleanFacts((f) => { f.activities.namedProhibitedActivity = "liquor"; }) } } });
  const ex = await evaluateShariahGate({ symbol: STOCK, side: "BUY", userId: A }, excluded);
  assert.equal(ex.allowed, false);
  assert.equal(ex.context.effectiveStatus, "EXCLUDED");
  assert.match(ex.reason!, /EXCLUDED under AAOIFI SS 21 \(independent implementation\).*liquor/);
  assert.equal((await evaluateShariahGate({ symbol: STOCK, side: "SELL", userId: A }, excluded)).allowed, true);
});

test("gate: Mode OFF shows the AAOIFI classification without enforcing; an ownerless automation reads no methodology", async () => {
  const d = deps({ modes: { [A]: "off" }, methodology: { [A]: "AAOIFI_SS21_TS1" },
    facts: { [A]: { [STOCK]: cleanFacts((f) => { f.financials.interestBearingDebt = "600"; }) } } });
  const off = await evaluateShariahGate({ symbol: STOCK, side: "BUY", userId: A }, d);
  assert.equal(off.allowed, true);
  assert.equal(off.context.effectiveStatus, "EXCLUDED");
  const ownerless = await evaluateShariahGate({ symbol: STOCK, side: "BUY", userId: null },
    { ...d, readMode: async () => "enforce" });
  assert.equal(ownerless.allowed, false);
  assert.equal(ownerless.equity, null);
});

test("gate: adopted facts naming a different listing are ignored (REVIEW), and a derivative is never cleared by stock facts", async () => {
  const wrong = cleanFacts((f) => { f.security.instrumentId = OTHER_STOCK; });
  const d = deps({ modes: { [A]: "enforce" }, methodology: { [A]: "AAOIFI_SS21_TS1" }, facts: { [A]: { [STOCK]: wrong } } });
  const r = await evaluateShariahGate({ symbol: STOCK, side: "BUY", userId: A }, d);
  assert.equal(r.allowed, false);
  assert.equal(r.context.effectiveStatus, "REVIEW");
  const perp = await evaluateShariahGate({ symbol: "instrument:v1:BINANCE:perpetual:BTC:USDT:USDT:perpetual", side: "BUY", userId: A }, d);
  assert.equal(perp.context.effectiveStatus, "EXCLUDED");
  assert.equal(perp.instrumentRule, "conventional_derivative");
});

test("review M1 (I-7): an unaudited latest-reported statement is REVIEW, never ELIGIBLE; a failing ratio still EXCLUDES", () => {
  const interim = evalOf((f) => { f.financials.statementKind = "latest_reported"; });
  assert.equal(interim.status, "REVIEW");
  assert.match(outcome(interim, "audited_statement").reason, /not audited.*only an audited one can support ELIGIBLE/);
  assert.equal(outcome(evalOf(), "audited_statement").outcome, "PASS");
  assert.equal(evalOf((f) => { f.financials.statementKind = "latest_reported"; f.financials.interestBearingDebt = "450"; }).status, "EXCLUDED");
  assert.ok(AAOIFI_SS21_PROFILE.interpretations.some((i) => /^I-7 .*AUDITED/.test(i)));
});

test("review L3 (I-8): §3/19 market values in another currency, at another date, or below the balance sheet's cash + receivables are REVIEW", () => {
  for (const mutate of [
    (f: Record<string, any>) => { f.tangibleAssetsMarketValue.currency = "EUR"; },
    (f: Record<string, any>) => { f.tangibleAssetsMarketValue.asOf = "2026-12-01"; },
    (f: Record<string, any>) => { f.tangibleAssetsMarketValue.totalAssets = "450"; f.tangibleAssetsMarketValue.tangibleAssets = "400"; },
  ]) {
    const e = evalOf(mutate);
    assert.equal(e.status, "REVIEW");
    assert.match(outcome(e, "tangible_assets").reason, /I-8/);
  }
});

test("review L4: an AAOIFI answer names its own methodology version and is never signable", async () => {
  const d = deps({ modes: { [A]: "enforce" }, methodology: { [A]: "AAOIFI_SS21_TS1" }, facts: { [A]: { [STOCK]: cleanFacts() } } });
  const r = await evaluateShariahGate({ symbol: STOCK, side: "BUY", userId: A }, d);
  assert.equal(r.context.policyVersion, "AAOIFI_SS21_TS1");
  assert.equal(signableContext(r), null);
  const none = await evaluateShariahGate({ symbol: STOCK, side: "BUY", userId: A }, { ...d, readEquityMethodology: async () => null });
  assert.equal(none.context.policyVersion, "TS_SHARIAH_V1", "no methodology: the unassessed answer is unchanged");
});
