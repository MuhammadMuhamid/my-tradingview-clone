/*
 * SHARIAH-01 client helpers: the split preview (same rule as the backend),
 * the quick selectors, the plain-language status words, and the browser-side
 * pre-check of chosen result files.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  MAX_RESULT_FILE_BYTES, matchesQuickFilter, previewSplit, readChosenResultFiles, researchStatusLabel, splitLabel,
  type ShariahCatalogAsset,
} from "@/lib/shariah";

const sizes = (n: number, r: Parameters<typeof previewSplit>[1]) => {
  const out = previewSplit(n, r);
  assert.ok(out.ok, out.ok ? "" : out.error);
  return out.sizes;
};

test("the split preview follows the contract: 100/4, 103/4, 103 at most 25", () => {
  assert.equal(splitLabel(sizes(100, { fileCount: 4 })), "25 · 25 · 25 · 25");
  assert.equal(splitLabel(sizes(103, { fileCount: 4 })), "26 · 26 · 26 · 25");
  assert.equal(splitLabel(sizes(103, { maxPerFile: 25 })), "21 · 21 · 21 · 20 · 20");
});

test("impossible splits are refused with the reason", () => {
  const error = (n: number, r: Parameters<typeof previewSplit>[1]) => {
    const out = previewSplit(n, r);
    assert.equal(out.ok, false);
    return out.ok ? "" : out.error;
  };
  assert.match(error(3, { fileCount: 4 }), /You selected 3 assets; you cannot make 4 files/);
  assert.match(error(0, { fileCount: 1 }), /Select at least one asset/);
  assert.match(error(150, { fileCount: 1 }), /Use at least 2 files for 150 assets/);
  assert.match(error(150, { maxPerFile: 120 }), /at most 100/);
  assert.match(error(10, { fileCount: Number.NaN }), /whole number/);
});

const row = (over: Partial<ShariahCatalogAsset>): ShariahCatalogAsset => ({
  baseAsset: "AAA", symbol: "AAAUSDT", listed: true, assetId: null, lifecycle: null, effectiveStatus: null,
  binanceAvailable: null, lastResearchedAt: null, decisionAgeDays: null, dueForReReview: false, tracked: false,
  openBatch: null, ...over,
});

test("quick selectors", () => {
  const fresh = row({});
  const unscreened = row({ assetId: "1", lifecycle: "UNSCREENED", effectiveStatus: "REVIEW" });
  const stale = row({ assetId: "2", lifecycle: "STALE", effectiveStatus: "REVIEW" });
  const due = row({ assetId: "3", lifecycle: "SCREENED", effectiveStatus: "ELIGIBLE", dueForReReview: true });
  const out = row({ assetId: "4", lifecycle: "UNSCREENED", openBatch: { batchId: "SB-2026-12-14-01", fileNo: 1, state: "outstanding" } });
  const tracked = row({ tracked: true });
  assert.deepEqual([fresh, unscreened, stale, due].map((a) => matchesQuickFilter(a, "not-researched")), [true, true, false, false]);
  assert.deepEqual([fresh, stale, due].map((a) => matchesQuickFilter(a, "due")), [false, true, true]);
  assert.deepEqual([fresh, out].map((a) => matchesQuickFilter(a, "not-exported")), [true, false]);
  assert.deepEqual([fresh, tracked].map((a) => matchesQuickFilter(a, "tracked")), [false, true]);
});

test("plain status words, with the code kept as secondary text", () => {
  assert.deepEqual(researchStatusLabel({ lifecycle: null, effectiveStatus: null }), { label: "Not researched", code: "not in registry" });
  assert.deepEqual(researchStatusLabel({ lifecycle: "UNSCREENED", effectiveStatus: "REVIEW" }), { label: "Not researched", code: "UNSCREENED" });
  assert.deepEqual(researchStatusLabel({ lifecycle: "STALE", effectiveStatus: "REVIEW" }), { label: "Needs fresh research (relisted)", code: "STALE" });
  assert.deepEqual(researchStatusLabel({ lifecycle: "SCREENED", effectiveStatus: "REVIEW" }), { label: "Needs review", code: "REVIEW" });
  assert.deepEqual(researchStatusLabel({ lifecycle: "SCREENED", effectiveStatus: "ELIGIBLE" }), { label: "Eligible", code: "ELIGIBLE" });
  // OWNER17 SH-01 B1 (review residual b) and review F1 are superseded by owner decision 2026-12-18: quote currency no longer restricts ELIGIBLE under Mode ON.
  // A USD-quoted listing used to read "Researched; buying refused" / "EXCLUDED · USD quote not covered";
  // it now reads exactly like any other listing (an older server's `quoteCovered: false` is ignored).
  const usdListing = { lifecycle: "SCREENED" as const, quoteAsset: "USD", quoteCovered: false };
  assert.deepEqual(researchStatusLabel({ ...usdListing, effectiveStatus: "EXCLUDED" as const }), { label: "Excluded", code: "EXCLUDED" });
  assert.deepEqual(researchStatusLabel({ ...usdListing, effectiveStatus: "REVIEW" as const }), { label: "Needs review", code: "REVIEW" });
  assert.deepEqual(researchStatusLabel({ ...usdListing, effectiveStatus: "ELIGIBLE" as const }), { label: "Eligible", code: "ELIGIBLE" });
});

test("chosen files: non-JSON and two copies of one file are caught before upload", () => {
  const read = readChosenResultFiles([
    { name: "a.json", text: JSON.stringify({ fileId: "SB-2026-12-14-01-F1" }) },
    { name: "b.json", text: JSON.stringify({ fileId: "SB-2026-12-14-01-F1" }) },
    { name: "c.json", text: JSON.stringify({ fileId: "SB-2026-12-14-01-F2" }) },
    { name: "d.json", text: "```json\n{}\n```" },
    { name: "legacy.json", text: JSON.stringify({ format: "TS_SHARIAH_REVIEW_RESULTS_V1" }) },
  ]);
  assert.deepEqual(read.map((r) => r.problem === null), [false, false, true, false, true]);
  assert.match(read[0]!.problem!, /More than one of the chosen files says it is SB-2026-12-14-01-F1/);
  assert.match(read[3]!.problem!, /not JSON/);
});

test("chosen files: one too large to read is reported, not parsed", () => {
  const [big] = readChosenResultFiles([{ name: "huge.json", text: null }]);
  assert.equal(big!.document, null);
  assert.match(big!.problem!, /larger than 4 MB/);
  assert.equal(MAX_RESULT_FILE_BYTES, 4 * 1024 * 1024);
});
