/**
 * R20-07, the parts that need no database: research-subject grouping, the
 * identity checks, and the V2 research file's scope and unchanged policy.
 * Tickers are labelled fixtures; nothing here is a ruling on any asset.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildBatchFileV2, type BatchFileAsset } from "../src/shariah/researchBatch";
import { expandParsed, groupResearchSubjects, identityChecks } from "../src/shariah/researchSubjects";
import {
  CLASSIFICATIONS, PROHIBITED_CATEGORIES, TS_SHARIAH_V1, TS_SHARIAH_V1_INTERPRETATION_RULES,
} from "../src/shariah/policy";
import { REVIEW_RESULTS_FORMAT, TS_SHARIAH_V1_RESEARCH_QUESTIONS_R2 } from "../src/shariah/reviewPack";
import { ANSWER_KEYS, parseReviewResults } from "../src/shariah/reviewImport";

const listed = new Set(["BTC", "ETH", "XRP", "AXL", "WBTC", "CBETH", "STETH", "BTC3L", "ETHUP", "WIF", "STX", "SYRUP", "WAXL"]);

test("identity checks flag only a code whose remainder is itself a listed asset", () => {
  for (const [base, rest] of [["WBTC", "BTC"], ["CBETH", "ETH"], ["STETH", "ETH"], ["WAXL", "AXL"]] as const) {
    assert.match(identityChecks(base, listed).join(" "), new RegExp(`wrapped, bridged or liquid-staking form of ${rest}`), base);
  }
  for (const [base, rest] of [["BTC3L", "BTC"], ["ETHUP", "ETH"]] as const) {
    assert.match(identityChecks(base, listed).join(" "), new RegExp(`leveraged or derivative token on ${rest}`), base);
  }
  // Not flagged: the remainder is too short or not listed — no label decides anything.
  for (const base of ["BTC", "XRP", "WIF", "STX", "SYRUP", "AXL"]) assert.deepEqual(identityChecks(base, listed), [], base);
});

const asset = (assetId: string, baseAsset: string, quote: string, over: Partial<BatchFileAsset> = {}): BatchFileAsset => ({
  assetId, baseAsset, projectName: null, binanceAvailable: true, classification: "REVIEW", lifecycle: "UNSCREENED",
  effectiveStatus: "REVIEW", policyVersion: TS_SHARIAH_V1, updatedAt: null, priorPublication: null, priorEvidence: [],
  venueListing: { venueId: "COINBASE", quoteAsset: quote, symbol: `${baseAsset}-${quote}`,
    instrumentId: `instrument:v1:COINBASE:spot:${baseAsset}:${quote}:${quote}:spot` },
  ...over,
});

test("one venue's listings of the same base asset form one subject, keyed by the first listing", () => {
  const subjects = groupResearchSubjects([asset("3", "WBTC", "USD"), asset("5", "XRP", "EUR"), asset("7", "XRP", "USD"), asset("9", "XRP", "USDT")]);
  assert.deepEqual(subjects.map((s) => [s.key, s.baseAsset, s.members.map((m) => m.assetId)]),
    [["3", "WBTC", ["3"]], ["5", "XRP", ["5", "7", "9"]]]);
});

test("a subject result expands to one identical result per mapped listing", () => {
  const parsed = parseReviewResults({
    format: REVIEW_RESULTS_FORMAT, policyVersion: TS_SHARIAH_V1, researchCompletedAt: "2026-12-19T10:00:00Z",
    results: [{ assetId: "5", baseAsset: "XRP", policyVersion: TS_SHARIAH_V1, classification: "REVIEW",
      answers: Object.fromEntries(ANSWER_KEYS.map((k) => [k, "Fixture."])), reason: "LABELLED FIXTURE.",
      prohibitedCategories: [], evidence: [], unresolvedUncertainties: ["Fixture"] }],
  });
  const expanded = expandParsed(parsed, new Map([["5", ["5", "7", "9"]]]));
  assert.deepEqual(expanded.results.map((r) => [r.assetId, r.classification, r.reason]),
    [["5", "REVIEW", "LABELLED FIXTURE."], ["7", "REVIEW", "LABELLED FIXTURE."], ["9", "REVIEW", "LABELLED FIXTURE."]]);
  assert.equal(expandParsed(parsed, new Map()), parsed, "a V1 batch (no subjects) is left exactly as parsed");
});

test("a V2 file names its actual venue, scopes the USDT premise, and carries TS_SHARIAH_V1 unchanged", () => {
  const stale = asset("7", "XRP", "USD", { lifecycle: "STALE", updatedAt: "2026-12-18T00:00:00.000Z" });
  const doc = buildBatchFileV2({
    batchId: "SB-2026-12-19-01", fileNo: 1, fileCount: 1, generatedAt: "2026-12-19T09:00:00.000Z", needsReviewTotal: 3,
    subjects: groupResearchSubjects([asset("5", "XRP", "EUR"), stale, asset("8", "WBTC", "USD")].sort((a, b) =>
      a.baseAsset < b.baseAsset ? -1 : a.baseAsset > b.baseAsset ? 1 : Number(a.assetId) - Number(b.assetId))),
    venue: { id: "coinbase-spot", label: "Coinbase — Spot" }, listedBases: new Set(["XRP", "WBTC", "BTC"]),
  });
  assert.equal(doc.format, "TS_SHARIAH_REVIEW_PACK_V2");
  assert.deepEqual([doc.assetCount, doc.listingCount], [2, 3]);
  assert.equal(doc.policy.premises[0], "Venue: Coinbase — Spot. Every listing in this file is a spot listing on that venue.");
  assert.ok(!JSON.stringify(doc.policy).includes("Binance"));
  // The substantive policy is TS_SHARIAH_V1's own lists, verbatim.
  assert.equal(doc.policyVersion, TS_SHARIAH_V1);
  assert.deepEqual(doc.policy.prohibitedCategories, PROHIBITED_CATEGORIES);
  assert.deepEqual(doc.policy.interpretationRules, TS_SHARIAH_V1_INTERPRETATION_RULES);
  assert.deepEqual(doc.policy.classifications, CLASSIFICATIONS);
  assert.equal(doc.policy.questions.length, ANSWER_KEYS.length, "still six answers, the same keys");
  assert.deepEqual(doc.policy.questions, TS_SHARIAH_V1_RESEARCH_QUESTIONS_R2);
  assert.doesNotMatch(JSON.stringify(doc), /\b\d+(\.\d+)?\s?%/, "no percentage threshold is introduced");
  const xrp = doc.assets.find((a) => a.baseAsset === "XRP")!;
  assert.equal(xrp.assetId, "5");
  assert.equal(xrp.requiresFullFreshScreening, true, "one STALE listing makes the subject a full fresh screening");
  assert.equal(xrp.staleSince, "2026-12-18T00:00:00.000Z");
  assert.match(xrp.reviewReason, /^STALE — XRP\/USD on Coinbase — Spot reappeared/);
  assert.match(doc.assets.find((a) => a.baseAsset === "WBTC")!.identity.checks[0]!, /form of BTC/);
  // Nothing private rides along.
  assert.doesNotMatch(JSON.stringify(doc), /createdBy|created_by|publishedBy|email|session|password/i);
});
