/**
 * SHARIAH-01, the parts that need no database: how a selection is split into
 * files, the ZIP the files are downloaded in, the shape of one exported file,
 * the venue list, and the session gate in front of every new write.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { config } from "../src/config";
import { buildServer } from "../src/api/server";
import { SESSION_COOKIE, signUserSession } from "../src/security/session";
import { useUserLoaderForTests } from "../src/security/requestUser";
import type { LiveRunner } from "../src/engine/liveRunner";
import { allocateFiles, splitBySizes } from "../src/shariah/allocation";
import { buildZip, crc32 } from "../src/shariah/zip";
import {
  aiResearchInstructions, buildBatchFile, orderForBatch, readMeFirst, returnTemplate, splitEnvelope,
  type BatchFileAsset,
} from "../src/shariah/researchBatch";
import { locationUnavailable, refreshFailure, venueRefreshFailure } from "../src/api/routes/shariahResearch";
import type { CanonicalInstrument } from "../src/market/model";
import {
  INSTRUMENT_CLASS_LABEL, INSTRUMENT_CLASS_REASON, RESEARCH_VENUE, researchVenueOptions, tradingUsdtListings,
  spotResearchVenue, spotResearchVenues, venueSpotListings,
} from "../src/shariah/catalog";
import { REVIEW_PACK_FORMAT, REVIEW_RESULTS_FORMAT } from "../src/shariah/reviewPack";
import { parseReviewResults } from "../src/shariah/reviewImport";
import * as policy from "../src/shariah/policy";
import { TS_SHARIAH_V1 } from "../src/shariah/policy";

// ── allocation ──────────────────────────────────────────────────────────────

const sizes = (n: number, request: Parameters<typeof allocateFiles>[1]): number[] => {
  const r = allocateFiles(n, request);
  assert.ok(r.ok, r.ok ? "" : r.error);
  return r.sizes;
};
const refusal = (n: number, request: Parameters<typeof allocateFiles>[1]): string => {
  const r = allocateFiles(n, request);
  assert.equal(r.ok, false);
  return r.ok ? "" : r.error;
};

test("100 assets in 4 files is 25 each", () => {
  assert.deepEqual(sizes(100, { fileCount: 4 }), [25, 25, 25, 25]);
});

test("103 assets in 4 files is 26, 26, 26, 25", () => {
  assert.deepEqual(sizes(103, { fileCount: 4 }), [26, 26, 26, 25]);
});

test("103 assets at most 25 per file is 5 balanced files: 21, 21, 21, 20, 20", () => {
  assert.deepEqual(sizes(103, { maxPerFile: 25 }), [21, 21, 21, 20, 20]);
});

test("more files than assets, zero assets, and non-positive inputs are refused", () => {
  assert.match(refusal(3, { fileCount: 4 }), /You selected 3 assets; you cannot make 4 files/);
  assert.match(refusal(0, { fileCount: 1 }), /Select at least one asset/);
  assert.match(refusal(10, { fileCount: 0 }), /at least 1/);
  assert.match(refusal(10, { maxPerFile: 0 }), /at least 1/);
  assert.match(refusal(10, { fileCount: 2.5 }), /whole number/);
});

test("no file may exceed the importer's 100-result limit", () => {
  assert.match(refusal(150, { fileCount: 1 }), /at most 100 assets\. Use at least 2 files for 150 assets/);
  assert.match(refusal(150, { maxPerFile: 120 }), /at most 100/);
  assert.deepEqual(sizes(150, { fileCount: 2 }), [75, 75]);
  assert.deepEqual(sizes(100, { fileCount: 1 }), [100]);
  assert.deepEqual(sizes(1, { maxPerFile: 100 }), [1]);
});

test("the split covers every asset once, in order, without overlap", () => {
  const items = Array.from({ length: 103 }, (_, i) => i);
  const files = splitBySizes(items, sizes(103, { fileCount: 4 }));
  assert.deepEqual(files.map((f) => f.length), [26, 26, 26, 25]);
  assert.deepEqual(files.flat(), items);
  assert.throws(() => splitBySizes(items, [1, 2]), /sum to 3/);
});

test("batch order is ticker, then numeric asset id", () => {
  const ordered = orderForBatch([
    { assetId: "10", baseAsset: "BBB" }, { assetId: "9", baseAsset: "AAA" }, { assetId: "2", baseAsset: "BBB" },
  ]);
  assert.deepEqual(ordered.map((a) => `${a.baseAsset}:${a.assetId}`), ["AAA:9", "BBB:2", "BBB:10"]);
});

// ── the ZIP writer ──────────────────────────────────────────────────────────

test("crc32 matches the standard check value", () => {
  assert.equal(crc32(Buffer.from("123456789")), 0xcbf43926);
  assert.equal(crc32(new Uint8Array()), 0);
});

/** Reads a STORE-only archive back through its central directory. */
function readZip(zip: Buffer): Map<string, string> {
  const end = zip.length - 22;
  assert.equal(zip.readUInt32LE(end), 0x06054b50, "end of central directory");
  const count = zip.readUInt16LE(end + 10);
  let at = zip.readUInt32LE(end + 16);
  const out = new Map<string, string>();
  for (let i = 0; i < count; i += 1) {
    assert.equal(zip.readUInt32LE(at), 0x02014b50);
    const size = zip.readUInt32LE(at + 20);
    const crc = zip.readUInt32LE(at + 16);
    const nameLength = zip.readUInt16LE(at + 28);
    const name = zip.subarray(at + 46, at + 46 + nameLength).toString("utf8");
    const local = zip.readUInt32LE(at + 42);
    assert.equal(zip.readUInt32LE(local), 0x04034b50);
    const dataAt = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    const data = zip.subarray(dataAt, dataAt + size);
    assert.equal(crc32(data), crc, `${name} crc`);
    out.set(name, data.toString("utf8"));
    at += 46 + nameLength;
  }
  return out;
}

test("the ZIP writer produces a valid, deterministic STORE archive", () => {
  const at = new Date("2026-12-14T09:30:12.000Z");
  const entries = [
    { name: "READ_ME_FIRST.txt", data: "hello — UTF-8 ✓\n" },
    { name: "SB-2026-12-14-01-F1.json", data: JSON.stringify({ a: 1 }) },
    { name: "empty.txt", data: "" },
  ];
  const zip = buildZip(entries, at);
  assert.deepEqual(buildZip(entries, at), zip, "same input, same bytes");
  const back = readZip(zip);
  assert.deepEqual([...back.keys()], entries.map((e) => e.name));
  assert.equal(back.get("READ_ME_FIRST.txt"), "hello — UTF-8 ✓\n");

  // The system's own unzip must agree, when it is installed.
  if (spawnSync("unzip", ["-v"]).status === 0) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shariah-zip-"));
    try {
      const file = path.join(dir, "batch.zip");
      fs.writeFileSync(file, zip);
      const tested = execFileSync("unzip", ["-t", file], { encoding: "utf8" });
      assert.match(tested, /No errors detected/);
      const listed = execFileSync("unzip", ["-Z1", file], { encoding: "utf8" }).trim().split("\n");
      assert.deepEqual(listed, entries.map((e) => e.name));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("the ZIP writer refuses names that could escape the extraction directory", () => {
  const at = new Date("2026-12-14T00:00:00Z");
  for (const name of ["../evil.txt", "/abs.txt", "a/../../b", "a\\b.txt", "", "./x"]) {
    assert.throws(() => buildZip([{ name, data: "x" }], at), /zip entry name/, name);
  }
  assert.throws(() => buildZip([{ name: "a", data: "1" }, { name: "a", data: "2" }], at), /duplicate/);
});

// ── one exported file ───────────────────────────────────────────────────────

const fileAsset = (assetId: string, baseAsset: string): BatchFileAsset => ({
  assetId, baseAsset, projectName: null, binanceAvailable: true, classification: "REVIEW",
  lifecycle: "UNSCREENED", effectiveStatus: "REVIEW", policyVersion: TS_SHARIAH_V1, updatedAt: null,
  priorPublication: null, priorEvidence: [],
});

test("an exported file is the V1 pack extended with batch and file identity", () => {
  const doc = buildBatchFile({
    batchId: "SB-2026-12-14-01", fileNo: 2, fileCount: 4, generatedAt: "2026-12-14T09:00:00.000Z",
    needsReviewTotal: 7, assets: [fileAsset("12", "ZZZ"), fileAsset("13", "QQQX")],
  });
  assert.equal(doc.format, REVIEW_PACK_FORMAT);
  assert.equal(doc.batchId, "SB-2026-12-14-01");
  assert.equal(doc.fileId, "SB-2026-12-14-01-F2");
  assert.equal(doc.fileNo, 2);
  assert.equal(doc.fileCount, 4);
  assert.deepEqual(doc.venue, { id: "binance-spot-usdt", label: "Binance — Spot, USDT pairs" });
  assert.equal(doc.assetCount, 2);
  assert.equal(doc.policyVersion, TS_SHARIAH_V1);
  assert.ok(doc.instructions.some((line) => /Do not add, drop/.test(line)));
  assert.ok(doc.instructions.some((line) => /say it is unknown/.test(line)));
  assert.equal((doc.resultContract.example as { fileId: string }).fileId, "SB-2026-12-14-01-F2");
  // Nothing private rides along: no session, user or operator field.
  const text = JSON.stringify(doc);
  assert.doesNotMatch(text, /createdBy|created_by|publishedBy|email|session|password/i);
});

test("the ZIP documents say what to do and what not to do", () => {
  const readMe = readMeFirst("SB-2026-12-14-01", [{ name: "SB-2026-12-14-01-F1.json", assetCount: 25, sha256: "ab" }]);
  assert.match(readMe, /WHAT TO DO/);
  assert.match(readMe, /WHAT NOT TO DO/);
  assert.match(readMe, /does not issue religious rulings/);
  const prompt = aiResearchInstructions("SB-2026-12-14-01");
  for (const rule of [/Cite sources/, /Say unknown rather than guess/, /exactly one JSON document per input file/, /Do not add or drop assets/]) {
    assert.match(prompt, rule);
  }
  const template = JSON.parse(returnTemplate("SB-2026-12-14-01"));
  assert.equal(template.format, REVIEW_RESULTS_FORMAT);
  assert.equal(template.batchId, "SB-2026-12-14-01");
});

test("the batch envelope comes off before the unchanged V1 validator runs", () => {
  const v1 = {
    format: REVIEW_RESULTS_FORMAT, policyVersion: TS_SHARIAH_V1, researchCompletedAt: "2026-12-01T00:00:00Z",
    results: [{
      assetId: "1", baseAsset: "ZZZ", policyVersion: TS_SHARIAH_V1, classification: "REVIEW",
      answers: { project: "x", tokenFunction: "x", rightsExposure: "x", coreActivities: "x", prohibitedEvidence: "x", evidenceSufficiency: "x" },
      reason: "Unclear.", prohibitedCategories: [], evidence: [], unresolvedUncertainties: [],
    }],
  };
  // The V1 validator still refuses the envelope keys on its own path…
  assert.throws(() => parseReviewResults({ ...v1, batchId: "SB-2026-12-14-01" }), /unrecognised top-level field "batchId"/);
  // …and the batch path removes exactly those two before calling it.
  const envelope = splitEnvelope({ ...v1, batchId: "SB-2026-12-14-01", fileId: "SB-2026-12-14-01-F1" });
  assert.equal(envelope.hasEnvelope, true);
  assert.equal(parseReviewResults(envelope.v1).results.length, 1);
  assert.equal(splitEnvelope(v1).hasEnvelope, false);
});

// ── catalog helpers ─────────────────────────────────────────────────────────

test("the catalog keeps every trading USDT base asset, once, whatever is tracked", () => {
  const listings = tradingUsdtListings([
    { symbol: "BBBUSDT", baseAsset: "BBB", quoteAsset: "USDT", status: "TRADING" },
    { symbol: "AAAUSDT", baseAsset: "AAA", quoteAsset: "USDT", status: "TRADING" },
    { symbol: "AAABTC", baseAsset: "AAA", quoteAsset: "BTC", status: "TRADING" },
    { symbol: "HHHUSDT", baseAsset: "HHH", quoteAsset: "USDT", status: "BREAK" },
  ]);
  assert.deepEqual(listings.map((l) => l.baseAsset), ["AAA", "BBB"]);
});

test("OWNER17 SH-01: Coinbase and Kraken spot are selectable after Binance, each a market of its own; other kinds stay unavailable with their reasons", () => {
  const venues = researchVenueOptions();
  assert.deepEqual(venues[0], {
    id: RESEARCH_VENUE.id, label: "Binance — Spot, USDT pairs", supported: true, reason: null,
    instrumentClass: "crypto_spot", classLabel: INSTRUMENT_CLASS_LABEL.crypto_spot,
  });
  // Before SH-01 only venues[0] was supported, and Coinbase/Kraken were "not supported yet".
  assert.deepEqual(venues.slice(1, 3).map((v) => [v.id, v.label, v.supported, v.venueId]), [
    ["coinbase-spot", "Coinbase — Spot", true, "COINBASE"],
    ["kraken-spot", "Kraken — Spot", true, "KRAKEN"],
  ]);
  const supported = venues.filter((v) => v.supported);
  assert.ok(supported.every((v) => v.instrumentClass === "crypto_spot" && v.reason === null));
  assert.ok(supported.some((v) => v.id === "okx-spot") && supported.some((v) => v.id === "bybit-spot"),
    "the other public spot adapters the registry reads are researchable too");
  // Robinhood's catalogue needs a credential: listed, not selectable, with the adapter's own reason.
  const robinhood = venues.find((v) => v.id === "robinhood-spot");
  assert.equal(robinhood?.supported, false);
  assert.match(robinhood?.reason ?? "", /API key/);
  assert.match(robinhood?.reason ?? "", /never a matching ticker/);
  assert.match(robinhood?.reason ?? "", /selling is never blocked/);
  // Derivatives, securities and other instruments: unavailable, with their unchanged reasons.
  const others = venues.filter((v) => v.instrumentClass !== "crypto_spot");
  assert.ok(others.length > 0);
  for (const v of others) {
    assert.equal(v.supported, false);
    assert.equal(v.reason, INSTRUMENT_CLASS_REASON[v.instrumentClass]);
    assert.equal(v.classLabel, INSTRUMENT_CLASS_LABEL[v.instrumentClass]);
  }
  assert.equal(others.find((v) => v.label === "Nasdaq")?.instrumentClass, "security");
  assert.equal(others.find((v) => v.id === "binance-futures")?.instrumentClass, "crypto_derivative");
  assert.equal(others.find((v) => v.label === "OANDA OTC FX")?.instrumentClass, "other");
  // Each venue appears once: no "kraken" option beside "kraken-spot".
  assert.equal(venues.filter((v) => /kraken/.test(v.id)).length, 1);
  // Grouped: supported first, then spot, derivatives, securities, other.
  const rank = (v: (typeof venues)[number]) => (v.supported ? 0 : 1) * 10
    + ["crypto_spot", "crypto_derivative", "security", "other"].indexOf(v.instrumentClass);
  assert.deepEqual(venues.map(rank), [...venues.map(rank)].sort((x, y) => x - y));
  assert.equal(spotResearchVenue("binance-spot-usdt"), null, "Binance is never read through the registry path");
  assert.equal(spotResearchVenue("robinhood-spot"), null, "an unreadable catalogue cannot be chosen");
  assert.equal(spotResearchVenue("coinbase-spot")?.providerId, "coinbase-spot");
});

test("OWNER17 SH-01: a venue refresh keeps each active spot pair of THAT venue as its own listing, never merged by base", () => {
  const venue = spotResearchVenue("coinbase-spot")!;
  const inst = (venueId: string, base: string, quote: string, over: { type?: string; status?: string; symbol?: string } = {}) => ({
    identity: { canonicalId: "", venueId, assetClass: "crypto", instrumentType: over.type ?? "spot", baseAsset: base,
      quoteAsset: quote, settlementAsset: quote, series: { kind: "spot" } },
    listing: { providerId: "coinbase-spot", providerSymbol: over.symbol ?? `${base}-${quote}`, status: over.status ?? "active" },
  }) as unknown as CanonicalInstrument;
  const rows = venueSpotListings(venue, [
    inst("COINBASE", "SOL", "USD"), inst("COINBASE", "SOL", "USDC"), inst("COINBASE", "SOL", "USD"),
    inst("COINBASE", "ADA", "USD", { status: "halted" }), inst("COINBASE", "BTC", "USD", { type: "perpetual" }),
    inst("KRAKEN", "SOL", "USD", { symbol: "SOL/USD" }),
  ]);
  assert.deepEqual(rows, [
    { baseAsset: "SOL", quoteAsset: "USD", symbol: "SOL-USD", instrumentId: "instrument:v1:COINBASE:spot:SOL:USD:USD:spot" },
    { baseAsset: "SOL", quoteAsset: "USDC", symbol: "SOL-USDC", instrumentId: "instrument:v1:COINBASE:spot:SOL:USDC:USDC:spot" },
  ]);
});

test("OWNER17 SH-01: a venue refresh failure names that venue, never Binance, says the others are unaffected, and shows no provider text", () => {
  const kraken = spotResearchVenue("kraken-spot")!;
  assert.equal(venueRefreshFailure(kraken, "getaddrinfo ENOTFOUND api.kraken.com"),
    "Kraken — Spot could not be reached, so its list was not changed. Other markets are not affected. " +
    "Check the server's internet connection, then select Refresh available assets again.");
  const located = venueRefreshFailure(kraken, 'HTTP 451 {"msg":"restricted location"}');
  assert.match(located, /^Kraken — Spot refuses requests from this server's location/);
  assert.doesNotMatch(located, /\{|451|Binance/);
  // Review F3: plain classes only; a raw provider body never reaches the page.
  for (const [cause, plain] of [
    ['HTTP 403 {"error":["EGeneral:Permission denied"]}', "refused the request"],
    ["HTTP 429 Too Many Requests", "is limiting requests right now"],
    ["The operation was aborted due to timeout", "did not answer in time"],
    ["HTTP 503 Service Unavailable", "reported a server error"],
    ["Unexpected token < in JSON at position 0", "answered in a way Trading Scene could not read"],
    ["HTTP 502: missing Location header", "reported a server error"],
  ] as const) {
    const text = venueRefreshFailure(kraken, cause);
    assert.ok(text.startsWith(`Kraken — Spot ${plain}, so its list was not changed. Other markets are not affected.`), text);
    assert.doesNotMatch(text, /EGeneral|\{|JSON|\b4\d\d\b|\b5\d\d\b|Location header/);
  }
});

test("OWNER17 SH-01 review F5: a registry adapter for BINANCE can never reuse the legacy Binance catalog key", () => {
  const access = { mode: "public", proof: "official_contract" } as const;
  const venues = spotResearchVenues([
    { id: "binance-spot-registry", label: "Binance Spot", venueId: "BINANCE", access },
    { id: "coinbase-spot", label: "Coinbase Exchange Spot", venueId: "COINBASE", access },
  ]);
  assert.deepEqual(venues.map((v) => v.id), ["coinbase-spot"]);
  assert.ok(spotResearchVenues().every((v) => v.id !== "binance-spot" && v.id !== RESEARCH_VENUE.id && v.venueId !== "BINANCE"));
});

// Superseded by owner decision 2026-12-18: quote currency no longer restricts ELIGIBLE under Mode ON.
// This test used to prove TS_SHARIAH_V1 covered the USDT quote only (`policyCoversQuote`,
// `quoteScopedStatus` turning ELIGIBLE into REVIEW for USD/USDC/EUR/BTC, and the "does not yet
// cover USD-quoted pairs" note). It now proves that rule is gone: no quote helper remains, and a
// listing batch of USD/EUR pairs carries no quote flag and no "buying stays refused" instruction.
test("OWNER17 SH-01 review F1 (superseded 2026-12-18): the policy no longer restricts any quote currency", () => {
  for (const removed of ["TS_SHARIAH_V1_QUOTE_ASSETS", "policyCoversQuote", "quoteScopedStatus", "uncoveredQuoteNote"]) {
    assert.equal(removed in policy, false, `${removed} is still exported`);
  }
  assert.equal(policy.effectiveShariahStatus({ classification: "ELIGIBLE", lifecycle: "SCREENED" }), "ELIGIBLE");
  const listing = (assetId: string, quote: string): BatchFileAsset => ({
    ...fileAsset(assetId, "SOL"),
    venueListing: { venueId: "COINBASE", quoteAsset: quote, symbol: `SOL-${quote}`,
      instrumentId: `instrument:v1:COINBASE:spot:SOL:${quote}:${quote}:spot` },
  });
  const doc = buildBatchFile({
    batchId: "SB-2026-12-18-01", fileNo: 1, fileCount: 1, generatedAt: "2026-12-18T09:00:00.000Z",
    needsReviewTotal: 2, assets: [listing("21", "USD"), listing("22", "EUR")],
    venue: { id: "coinbase-spot", label: "Coinbase Exchange Spot" },
  });
  assert.deepEqual(doc.assets.map((a) => (a.listing as { pair: string }).pair), ["SOL/USD", "SOL/EUR"]);
  for (const a of doc.assets) assert.equal("quoteCoveredByPolicy" in a.listing, false);
  const text = JSON.stringify(doc.instructions);
  assert.doesNotMatch(text, /names only USDT|quoteCoveredByPolicy|buying them stays refused/);
  assert.match(text, /do not judge the venue or the quote asset/, "the researcher is still told not to judge the quote");
});

// ── the gate in front of every new write ────────────────────────────────────

// OWNER17:ACCT-B (rewritten from "an ordinary account is refused by the gate on every research write"):
// research is each account's own, so the gate admits an ordinary account to its research writes and the
// handler answers for THAT account (a batch it does not own is "not found"); refreshing the shared
// listings catalogue is installation-wide and stays refused.
test("the gate admits an ordinary account to its own research writes and refuses the shared catalogue refresh", async (t) => {
  const previous = { ...config };
  config.authEnabled = true;
  config.adminUsername = "owner";
  config.sessionSecret = "shariah-research-test-session-secret-0000000000";
  t.after(() => Object.assign(config, previous));
  const ORDINARY = "22222222-2222-4222-8222-222222222222";
  useUserLoaderForTests(async (id) => (id === ORDINARY ? { id, role: "user", sessionVersion: 1 } : null));
  t.after(() => useUserLoaderForTests(null));
  const app = buildServer(() => ({} as LiveRunner));
  t.after(() => app.close());
  const cookie = `${SESSION_COOKIE}=${signUserSession(ORDINARY, 1, config.sessionSecret)}`;
  const refresh = await app.inject({ method: "POST", url: "/api/shariah/catalog/refresh", headers: { cookie }, payload: {} });
  assert.equal(refresh.statusCode, 403, "the shared catalogue refresh is installation-wide");
  // An empty selection is the handler's own 400 — the gate let it through, and nothing was written.
  const create = await app.inject({ method: "POST", url: "/api/shariah/research-batches", headers: { cookie }, payload: {} });
  assert.equal(create.statusCode, 400, create.body);
  for (const action of ["results", "approve", "close"]) {
    const res = await app.inject({ method: "POST", url: `/api/shariah/research-batches/SB-2026-12-14-01/${action}`,
      headers: { cookie }, payload: action === "approve" ? { revision: "0".repeat(64) } : {} });
    assert.notEqual(res.statusCode, 403, `${action}: the gate refused an ordinary account's own research write`);
    assert.notEqual(res.statusCode, 401, action);
  }
  // And without any session, every new route — reads included — is refused.
  for (const url of ["/api/shariah/catalog", "/api/shariah/research-batches"]) {
    const denied = await app.inject({ method: "GET", url });
    assert.equal(denied.statusCode, 401, url);
  }
});

test("a refresh Binance refuses by location is explained plainly, without Binance's raw refusal body", () => {
  const raw = 'Binance 451: { "code": 0, "msg": "Service unavailable from a restricted location according to \'b. Eligibility\' in https://www.binance.com/en/terms." }';
  const text = refreshFailure(raw);
  assert.match(text, /Binance refuses requests from this server's location/);
  assert.match(text, /Trying again from this server will not help/);
  assert.doesNotMatch(text, /\{|"code"|https:\/\/|451/);
  // Any other failure is a plain cause with the retry advice; the raw cause is logged, never shown (review F3).
  const network = refreshFailure("getaddrinfo ENOTFOUND api.binance.com");
  assert.equal(network, "Binance could not be reached, so the list was not changed. " +
    "Check the server's internet connection, then select Refresh available assets again.");
  assert.doesNotMatch(network, /ENOTFOUND|api\.binance/);
  // Only a 451 / "restricted location" is a location refusal — not any text containing "location".
  assert.doesNotMatch(refreshFailure("HTTP 502: missing Location header"), /location/i);
  assert.match(refreshFailure("HTTP 502: missing Location header"), /^Binance reported a server error, so the list was not changed\./);
});

test("console review F3: Binance's 403 location block is a typed location refusal, like its 451; other 403s are not", () => {
  const blocked = "Binance 403: Forbidden";
  assert.deepEqual(locationUnavailable(new Error(blocked), "Binance"),
    { kind: "restricted_location", reason: "Binance is not available from this location" });
  assert.match(refreshFailure(blocked), /Binance refuses requests from this server's location/);
  assert.equal(locationUnavailable(new Error("Coinbase 403: Forbidden"), "Coinbase"), null);
  assert.equal(locationUnavailable(new Error("Binance 503: Service Unavailable"), "Binance"), null);
  assert.equal(locationUnavailable(new Error("getaddrinfo ENOTFOUND api.binance.com"), "Binance"), null);
});
