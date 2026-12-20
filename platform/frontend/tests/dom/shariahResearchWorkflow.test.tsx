/*
 * SHARIAH-01/02: the research journey on /shariah, as the owner meets it —
 * ① choose market and assets ② set up and export research files
 * ③ import and check results ④ review: approve or reject ⑤ decision history.
 *
 * The backend is the fixture server; what is pinned here is what the page
 * shows and what it sends, never a classification it makes itself.
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { fireEvent, screen, within } from "@testing-library/react";
import { assertAbsent, closeBrowser, render, resetBrowser, server, settle } from "./harness/env";
import { AppRoute } from "./harness/routing";
import ShariahPage from "@/app/shariah/page";
import { resetSessionForTests } from "@/lib/session";
import type { ShariahCatalogAsset } from "@/lib/shariah";

const BATCH = "SB-2026-12-14-01";

function row(base: string, over: Partial<ShariahCatalogAsset> = {}): ShariahCatalogAsset {
  return {
    baseAsset: base, symbol: `${base}USDT`, listed: true, assetId: null, lifecycle: null, effectiveStatus: null,
    binanceAvailable: null, lastResearchedAt: null, decisionAgeDays: null, dueForReReview: false, tracked: false,
    openBatch: null, ...over,
  };
}

/** 103 listed assets: 100 never researched, 3 already in the registry. */
function catalogAssets(): ShariahCatalogAsset[] {
  const out = Array.from({ length: 100 }, (_, i) => row(`T${String(i).padStart(3, "0")}`));
  out.push(row("ZBTC", { assetId: "1", lifecycle: "SCREENED", effectiveStatus: "ELIGIBLE", binanceAvailable: true,
    lastResearchedAt: "2026-09-01T00:00:00.000Z", tracked: true }));
  out.push(row("ZETH", { assetId: "2", lifecycle: "STALE", effectiveStatus: "REVIEW", binanceAvailable: true, tracked: true }));
  out.push(row("ZSOL", { assetId: "3", lifecycle: "SCREENED", effectiveStatus: "EXCLUDED", binanceAvailable: true,
    dueForReReview: true }));
  return out;
}

let assets: ShariahCatalogAsset[] = [];

const SPOT = "Crypto assets (spot)";
const VENUES = [
  { id: "binance-spot-usdt", label: "Binance — Spot, USDT pairs", supported: true, reason: null, instrumentClass: "crypto_spot", classLabel: SPOT },
  { id: "kraken", label: "Kraken — Spot", supported: false, instrumentClass: "crypto_spot", classLabel: SPOT,
    reason: "Not supported yet. A decision is recorded against one exact Binance Spot listing; never a matching ticker." },
  { id: "binance-futures", label: "Binance — USDⓈ-M futures", supported: false, instrumentClass: "crypto_derivative",
    classLabel: "Crypto derivatives (futures, perpetuals)", reason: "Not available. Futures and perpetual contracts need their own screening methodology." },
  { id: "nasdaq", label: "Nasdaq", supported: false, instrumentClass: "security", classLabel: "Securities (stocks, ETFs)",
    reason: "Not available. Stocks and ETFs need a separate equity screening methodology." },
];
const RESEARCH_FIELDS = {
  required: ["What the token does", "Sources: link, title, publisher and date read"],
  optional: [{ key: "instrumentType", label: "What kind of instrument it is" }, { key: "officialWebsite", label: "Official website" }],
};

function batchDetail(states: string[] = ["not_returned", "not_returned", "not_returned", "not_returned"]) {
  return {
    batchId: BATCH, createdAt: "2026-12-14T09:00:00.000Z", createdBy: "owner", status: "open",
    policyVersion: "TS_SHARIAH_V1", assetCount: 100, fileCount: 4,
    files: states.map((state, i) => ({
      fileNo: i + 1, fileId: `${BATCH}-F${i + 1}`, fileName: `${BATCH}-F${i + 1}.json`, assetCount: 25,
      sha256: "ab".repeat(32), state, returnedAt: state === "ready" ? "2026-12-14T10:00:00.000Z" : null,
      approvedAt: null, lastAttemptAt: null, lastIssues: [], assets: [],
    })),
  };
}

function seed(withBatch = false): void {
  assets = catalogAssets();
  server.routes.set("GET /api/shariah/universe", () => ({
    policyVersion: "TS_SHARIAH_V1", prohibitedCategories: [], reviewPolicy: { reviewMaxAgeDays: 365 },
    counts: { total: 3, active: 3, eligible: 1, review: 1, excluded: 1, dueForReReview: 1 }, assets: [],
  }));
  server.routes.set("GET /api/shariah/snapshots", () => ({ snapshots: [] }));
  server.routes.set("GET /api/shariah/mode", () => ({ mode: "enforce", policyVersion: "TS_SHARIAH_V1" }));
  server.routes.set("GET /api/shariah/mode/history", () => ({ changes: [] }));
  server.routes.set("GET /api/shariah/catalog", () => ({
    policyVersion: "TS_SHARIAH_V1", venue: VENUES[0], venues: VENUES, researchFields: RESEARCH_FIELDS,
    lastRefreshedAt: assets.length ? "2026-12-14T08:00:00.000Z" : null, assets,
  }));
  server.routes.set("GET /api/shariah/research-batches", () => ({ batches: withBatch ? [{
    batchId: BATCH, createdAt: "2026-12-14T09:00:00.000Z", createdBy: "owner", status: "open",
    assetCount: 100, fileCount: 4, counts: { outstanding: 100, returned: 0, approved: 0 },
  }] : [] }));
  server.routes.set(`GET /api/shariah/research-batches/${BATCH}`, () => batchDetail());
  server.routes.set("GET /api/shariah/research-decisions", () => ({ decisions: [] }));
}

function me(role: "admin" | "user"): void {
  server.routes.set("GET /api/auth/me", () => ({
    authenticated: true, authEnabled: true,
    user: { id: role === "admin" ? "00000000-0000-4000-8000-000000000001" : "22222222-2222-4222-8222-222222222222",
      email: null, displayName: role, avatarUrl: null, onboarded: true, hasPassword: true,
      passwordManagedByServer: false, googleLinked: false, createdAt: "2026-10-16T00:00:00.000Z", role },
    providers: { google: false, signups: true },
  }));
}

beforeEach(() => { resetBrowser(); resetSessionForTests(); seed(); me("admin"); });
after(closeBrowser);

async function mount(): Promise<void> {
  render(<AppRoute path="/shariah"><ShariahPage /></AppRoute>);
  await settle(6);
}

const button = (name: string | RegExp) => screen.queryByRole("button", { name });

test("the page opens on Research with the numbered steps; Approve is offered to an administrator", async () => {
  await mount();
  assert.equal(screen.getByRole("tab", { name: "Research" }).getAttribute("aria-selected"), "true");
  const steps = within(screen.getByRole("list", { name: "Research steps" })).getAllByRole("listitem")
    .map((li) => li.textContent?.replace(/^\d/, "").trim());
  assert.deepEqual(steps, ["Choose market and assets", "Set up and export research files", "Import and check results",
    "Review: approve or reject", "Decision history"]);
  // ACCT-B review L1: the empty batch list is plain words, not a quoted string.
  assert.ok(screen.getByText("No batch yet."));
  assertAbsent(screen.queryByText(/"No batch yet\."/), "no literal quote marks");
  // Status and screened assets stay one tab away.
  assert.ok(screen.getByRole("tab", { name: "Status" }));
  assert.ok(screen.getByRole("tab", { name: "Screened assets" }));
});

test("markets are grouped by kind of instrument; choosing one that is not available says why and offers nothing to export", async () => {
  await mount();
  const select = screen.getByRole("combobox", { name: "Exchange or market" }) as HTMLSelectElement;
  const options = [...select.options];
  assert.equal(options[0]!.textContent, "Binance — Spot, USDT pairs");
  assert.equal(select.value, "binance-spot-usdt");
  assert.deepEqual([...select.querySelectorAll("optgroup")].map((g) => g.label),
    [SPOT, "Crypto derivatives (futures, perpetuals)", "Securities (stocks, ETFs)"]);
  assert.ok(options.slice(1).every((o) => / — not available$/.test(o.textContent ?? "")));
  assert.ok(screen.getByText(/identified by its asset number, never by its ticker alone/));
  assert.ok(screen.getByRole("region", { name: "Available assets" }));

  fireEvent.change(select, { target: { value: "nasdaq" } });
  await settle();
  assert.ok(screen.getByText(/Stocks and ETFs need a separate equity screening methodology/));
  assertAbsent(screen.queryByRole("region", { name: "Available assets" }), "an asset list for an unavailable market");
  fireEvent.change(select, { target: { value: "binance-futures" } });
  await settle();
  assert.ok(screen.getByText(/Futures and perpetual contracts need their own screening methodology/));
  fireEvent.change(select, { target: { value: "binance-spot-usdt" } });
  await settle();
  assert.ok(screen.getByRole("region", { name: "Available assets" }));
});

test("an empty list says what to do, and a failed refresh says why where the button is", async () => {
  seed();
  assets = [];
  server.routes.set("POST /api/shariah/catalog/refresh", () => new Response(JSON.stringify({
    error: "Binance could not be reached, so the list was not changed (getaddrinfo ENOTFOUND). Check the server's internet connection, then select Refresh available assets again.",
  }), { status: 502 }));
  await mount();
  assert.ok(screen.getByText("No assets yet. Select Refresh available assets to load the list from Binance."));
  fireEvent.click(button("Refresh available assets")!);
  await settle(4);
  const alert = screen.getAllByRole("alert").find((a) => /not refreshed/.test(a.textContent ?? ""));
  assert.ok(alert, "the refresh failure is visible text");
  assert.match(alert!.textContent ?? "", /The list was not refreshed\. Binance could not be reached/);
});

test("choose 103 assets, see the exact split, and create one batch", async () => {
  const sent: { body: Record<string, unknown> | null } = { body: null };
  server.routes.set("POST /api/shariah/research-batches", (body) => {
    sent.body = body as Record<string, unknown>;
    return { batchId: BATCH, assetCount: 103, fileCount: 4, files: [], addedToRegistry: [] };
  });
  await mount();
  // The table has a labelled Select column.
  assert.ok(screen.getByRole("columnheader", { name: "Select" }));
  assert.ok(button(/^Not yet researched 100$/), "the count is beside the selector");
  assert.ok(button(/^Due for re-review 2$/), "an aged decision and a relisted asset");
  fireEvent.click(button(/^Select all matching \(103\)$/)!);
  await settle();
  assert.match(document.body.textContent ?? "", /103 assets selected/);
  assert.ok(screen.getByText("Split: 4 files — 26 · 26 · 26 · 25"));

  // Maximum per file instead: 103 at most 25 is 5 balanced files.
  fireEvent.click(screen.getByRole("radio", { name: "Maximum assets per file" }));
  await settle();
  assert.ok(screen.getByText("Split: 5 files — 21 · 21 · 21 · 20 · 20"));
  fireEvent.change(screen.getByRole("textbox", { name: "Maximum assets per file" }), { target: { value: "150" } });
  await settle();
  assert.ok(screen.getByText(/One file can hold at most 100 assets/));
  fireEvent.change(screen.getByRole("textbox", { name: "Maximum assets per file" }), { target: { value: "25" } });
  await settle();
  // Research fields: the policy's own are always included; one optional field is chosen.
  assert.ok(screen.getByText(/Always included \(the screening policy needs every one of these/));
  assert.ok(screen.getByText("Official website"), "each optional field is named beside its box");
  fireEvent.click(screen.getByRole("checkbox", { name: "Official website" }));
  await settle();

  server.routes.set("GET /api/shariah/research-batches", () => ({ batches: [{
    batchId: BATCH, createdAt: "2026-12-14T09:00:00.000Z", createdBy: "owner", status: "open",
    assetCount: 103, fileCount: 5, counts: { outstanding: 103, returned: 0, approved: 0 },
  }] }));
  fireEvent.click(button("Create research files")!);
  await settle(6);
  const posted = sent.body;
  assert.ok(posted, "the batch was requested");
  assert.equal((posted.baseAssets as string[]).length, 103);
  assert.equal(posted.maxPerFile, 25);
  assert.equal(posted.includeAlreadyOut, false);
  assert.deepEqual(posted.researchFields, ["officialWebsite"]);
  assert.ok(button("Download all (ZIP)"), "the new batch is ready to download");
  assert.ok(screen.getByText(/AI_RESEARCH_INSTRUCTIONS\.md/));
  // The selection was cleared once the files existed.
  assert.doesNotMatch(document.body.textContent ?? "", /103 assets selected/);
});

test("selected assets already out in an open batch need an explicit choice", async () => {
  seed(true);
  assets[0] = { ...assets[0]!, openBatch: { batchId: BATCH, fileNo: 1, state: "outstanding" } };
  await mount();
  fireEvent.click(screen.getByRole("checkbox", { name: "Select T000" }));
  fireEvent.click(screen.getByRole("checkbox", { name: "Select T001" }));
  await settle();
  fireEvent.change(screen.getByRole("textbox", { name: "Number of files" }), { target: { value: "1" } });
  await settle();
  assert.ok(screen.getByText(new RegExp(`1 of these is already out for research in ${BATCH}`)));
  assert.equal((button("Create research files") as HTMLButtonElement).disabled, true);
  fireEvent.click(button("Leave them out")!);
  await settle();
  assert.equal((button("Create research files") as HTMLButtonElement).disabled, false);
  assertAbsent(screen.queryByText(/already out for research/), "warning once they are left out");
});

test("several returned files import at once, each with its own result", async () => {
  seed(true);
  const posts: string[] = [];
  server.routes.set(`POST /api/shariah/research-batches/${BATCH}/results`, (body) => {
    const { fileName } = body as { fileName: string };
    posts.push(fileName);
    return fileName === "f2.json"
      ? { fileName, fileNo: 2, fileId: `${BATCH}-F2`, status: "needs_attention", unchanged: false, legacy: false, notice: null,
        issues: [{ assetId: "9", baseAsset: "T030", message: "No answer for T030. Every asset in the file must be answered." }] }
      : { fileName, fileNo: 1, fileId: `${BATCH}-F1`, status: "ready", unchanged: false, legacy: false, notice: null, issues: [] };
  });
  await mount();
  const input = screen.getByLabelText("Choose returned results files") as HTMLInputElement;
  assert.equal(input.multiple, true);
  const file = (name: string, doc: unknown) => new File([JSON.stringify(doc)], name, { type: "application/json" });
  fireEvent.change(input, { target: { files: [
    file("f2.json", { fileId: `${BATCH}-F2` }),
    file("f1.json", { fileId: `${BATCH}-F1` }),
    file("copy-of-f1.json", { fileId: `${BATCH}-F1` }),
    new File(["not json"], "notes.txt"),
  ] } });
  await settle(8);
  // The two copies claiming F1 are refused in the browser; the rest go one by one.
  assert.deepEqual(posts, ["f2.json"]);
  const list = screen.getByRole("list", { name: "Files just checked" });
  assert.match(list.textContent ?? "", /f2\.json.*Needs attention.*No answer for T030/);
  assert.match(list.textContent ?? "", /More than one of the chosen files says it is SB-2026-12-14-01-F1/);
  assert.match(list.textContent ?? "", /notes\.txt.*This file is not JSON/);
});

test("Review states the impact, needs each acknowledgement, and approval sends exactly those", async () => {
  seed(true);
  server.routes.set(`GET /api/shariah/research-batches/${BATCH}`, () => batchDetail(["ready", "not_returned", "not_returned", "not_returned"]));
  const result = (assetId: string, baseAsset: string, classification: string, uncertain: boolean) => ({
    assetId, baseAsset, classification, reason: "Grounds.", answers: {}, prohibitedCategories: [], evidenceCount: 1,
    evidence: [{ url: "https://example.test/doc", title: "Doc", publisher: "Fixture", retrievedAt: "2026-12-01T00:00:00.000Z", note: "n" }],
    unresolvedUncertainties: uncertain ? ["Team is pseudonymous"] : [], requiresAcknowledgement: uncertain,
  });
  server.routes.set(`GET /api/shariah/research-batches/${BATCH}/draft`, () => ({
    batchId: BATCH, policyVersion: "TS_SHARIAH_V1", revision: "ab".repeat(32),
    files: [{ fileNo: 1, fileId: `${BATCH}-F1`, researchCompletedAt: "2026-12-01T00:00:00.000Z",
      results: [result("11", "T000", "ELIGIBLE", true), result("12", "T001", "REVIEW", false)] }],
  }));
  let approved: unknown = null;
  server.routes.set(`POST /api/shariah/research-batches/${BATCH}/approve`, (body) => {
    approved = body;
    return { batchId: BATCH, status: "open", outcomes: [{ fileNo: 1, fileId: `${BATCH}-F1`, ok: true,
      summary: { importedCount: 2, counts: { ELIGIBLE: 1, EXCLUDED: 0, REVIEW: 1 } } }] };
  });
  await mount();
  assert.ok(screen.getByText(/2 classifications are waiting for your decision under\s+screening policy TS_SHARIAH_V1/));
  assert.ok(screen.getByText(/Approving changes what your account may BUY when your Shariah Mode is on\./));
  const review = button("Review and approve…") as HTMLButtonElement;
  assert.equal(review.disabled, true, "an unacknowledged ELIGIBLE blocks approval");
  fireEvent.click(screen.getByRole("checkbox", { name: /Acknowledge T000's unresolved uncertainties/ }));
  await settle();
  fireEvent.click(button("Review and approve…")!);
  await settle();
  assert.equal(approved, null, "nothing is sent before the explicit confirmation");
  fireEvent.click(button("Approve 2 classifications")!);
  await settle(6);
  assert.deepEqual(approved, { revision: "ab".repeat(32), acknowledgedAssetIds: ["11"] });
  assert.ok(screen.getByText(/approved 2 classifications/));
});

// OWNER17:ACCT-B (rewritten from "a standard account ... is offered no export, import or approval"):
// research is each account's own, so an ordinary account gets every step; only the installation-wide
// catalogue refresh stays absent.
test("an ordinary account gets every research step for its own research; the shared catalogue refresh stays absent", async () => {
  me("user");
  seed(true);
  await mount();
  const steps = within(screen.getByRole("list", { name: "Research steps" })).getAllByRole("listitem");
  assert.equal(steps.length, 5, "all five steps, review included");
  assert.ok(screen.queryByRole("columnheader", { name: "Select" }), "the account selects its own assets");
  assert.ok(screen.queryByLabelText("Choose returned results files"), "the account imports its own results");
  assertAbsent(button("Refresh available assets"), "the installation-wide catalogue refresh");
  assertAbsent(screen.queryByText(/administrator/i), "any administrator wording");
  // The list itself is readable, with plain status words; R23 D5: the policy code is the word's definition, not glued beside it.
  const stale = screen.getByText("Needs fresh research (relisted)");
  assert.match(stale.getAttribute("aria-description") ?? "", /Policy state STALE/);
});


test("a stale confirmation reloads the changed draft and requires fresh acknowledgement", async () => {
  seed(true);
  const path = `/api/shariah/research-batches/${BATCH}`;
  server.routes.set(`GET ${path}`, () => batchDetail(["ready"]));
  let revision = "a".repeat(64);
  server.routes.set(`GET ${path}/draft`, () => ({
    batchId: BATCH, policyVersion: "TS_SHARIAH_V1", revision,
    files: [{ fileNo: 1, fileId: `${BATCH}-F1`, results: [{
      assetId: "1", baseAsset: "T000", classification: "ELIGIBLE", reason: "Grounds.",
      answers: {}, prohibitedCategories: [], evidence: [], evidenceCount: 0,
      unresolvedUncertainties: [revision.startsWith("a") ? "Original question" : "Replaced question"],
      requiresAcknowledgement: true,
    }] }],
  }));
  server.routes.set(`POST ${path}/approve`, (body) => {
    assert.deepEqual(body, { revision: "a".repeat(64), acknowledgedAssetIds: ["1"] });
    revision = "b".repeat(64);
    return new Response(JSON.stringify({ error: "The results changed after review." }), { status: 409 });
  });
  await mount();
  const ack = () => screen.getByRole("checkbox", { name: /Acknowledge T000/ }) as HTMLInputElement;
  fireEvent.click(ack());
  await settle();
  fireEvent.click(button("Review and approve…")!);
  await settle();
  fireEvent.click(button("Approve 1 classification")!);
  await settle(8);
  assert.ok(screen.getByText(/The results changed after review/));
  assert.ok(screen.getByText("Replaced question"));
  assert.equal(ack().checked, false);
  assert.equal((button("Review and approve…") as HTMLButtonElement).disabled, true);
  assertAbsent(screen.queryByRole("alertdialog", { name: "Confirm approval" }), "stale confirmation stays closed");
});

test("each wide table scrolls inside its own labelled, keyboard-focusable region", async () => {
  seed(true);
  server.routes.set(`GET /api/shariah/research-batches/${BATCH}`, () => batchDetail(["ready"]));
  await mount();
  for (const name of ["Available assets", "Returned research files"]) {
    const region = screen.getByRole("region", { name });
    assert.equal(region.tabIndex, 0, `${name} cannot be scrolled from the keyboard`);
    assert.match(region.className, /overflow-x-auto/);
    assert.ok(region.querySelector("table"), `${name} does not contain its table`);
  }
});

test("reject one classification with a note, then approve the rest; the history shows who, when and which version", async () => {
  seed(true);
  const path = `/api/shariah/research-batches/${BATCH}`;
  server.routes.set(`GET ${path}`, () => batchDetail(["ready"]));
  const result = (assetId: string, baseAsset: string) => ({
    assetId, baseAsset, classification: "REVIEW", reason: "Grounds.", answers: {}, prohibitedCategories: [], evidenceCount: 0,
    evidence: [], unresolvedUncertainties: [], requiresAcknowledgement: false,
    additionalFields: { officialWebsite: baseAsset === "T000" ? "https://t000.example" : null },
  });
  let pending = [result("11", "T000"), result("12", "T001")];
  let revision = "c".repeat(64);
  server.routes.set(`GET ${path}/draft`, () => ({
    batchId: BATCH, policyVersion: "TS_SHARIAH_V1", revision, researchFields: [{ key: "officialWebsite", label: "Official website" }],
    files: [{ fileNo: 1, fileId: `${BATCH}-F1`, researchCompletedAt: "2026-12-01T00:00:00.000Z", results: pending }],
  }));
  const history: unknown[] = [];
  server.routes.set("GET /api/shariah/research-decisions", () => ({ decisions: history }));
  let rejected: unknown = null;
  server.routes.set(`POST ${path}/reject`, (body) => {
    rejected = body;
    pending = pending.filter((r) => r.assetId !== "12");
    revision = "d".repeat(64);
    history.push({ decisionId: "1", batchId: BATCH, fileId: `${BATCH}-F1`, assetId: "12", baseAsset: "T001", decision: "rejected",
      classification: "REVIEW", decidedBy: "owner@preview.test", decidedAt: "2026-12-15T10:00:00.000Z", revision: "c".repeat(64),
      resultSha256: "e".repeat(64), publicationId: null, note: "Sources are about another token." });
    return { batchId: BATCH, status: "open", rejected: [{ assetId: "12", baseAsset: "T001", fileId: `${BATCH}-F1` }] };
  });
  let approved: unknown = null;
  server.routes.set(`POST ${path}/approve`, (body) => {
    approved = body;
    return { batchId: BATCH, status: "closed", outcomes: [{ fileNo: 1, fileId: `${BATCH}-F1`, ok: true,
      summary: { importedCount: 1, counts: { ELIGIBLE: 0, EXCLUDED: 0, REVIEW: 1 } } }] };
  });
  await mount();
  // The extra research field is shown beside the decision, and "unknown" says so.
  assert.ok(screen.getByText("https://t000.example"));
  assert.ok(screen.getByText("Unknown (not established from a source)"));

  assert.equal(screen.getAllByText("Reject this classification").length, 2, "the reject box says what it does");
  fireEvent.click(screen.getByRole("checkbox", { name: "Reject T001" }));
  await settle();
  assert.equal((button("Review and approve…") as HTMLButtonElement).disabled, true, "approval waits until the marked one is rejected");
  const rejectButton = button("Reject 1 classification") as HTMLButtonElement;
  assert.equal(rejectButton.disabled, true, "a note is required");
  fireEvent.change(screen.getByRole("textbox", { name: "Why these are rejected" }), { target: { value: "Sources are about another token." } });
  await settle();
  fireEvent.click(button("Reject 1 classification")!);
  await settle(8);
  assert.deepEqual(rejected, { revision: "c".repeat(64), assetIds: ["12"], note: "Sources are about another token." });
  assert.ok(screen.getByText(/Rejected T001\. Nothing was published and no status\s+changed/));
  assertAbsent(screen.queryByRole("checkbox", { name: "Reject T001" }), "the rejected one is no longer waiting");

  const historyTable = screen.getByRole("region", { name: "Recorded decisions" });
  assert.match(historyTable.textContent ?? "", /owner@preview\.test.*Rejected.*T001.*REVIEW.*F1.*cccccccccccc.*Sources are about another token\./);

  fireEvent.click(button("Review and approve…")!);
  await settle();
  fireEvent.click(button("Approve 1 classification")!);
  await settle(6);
  assert.deepEqual(approved, { revision: "d".repeat(64), acknowledgedAssetIds: [] });
});

test("a file refused because newer decisions exist says it cannot be fixed by editing", async () => {
  seed(true);
  const detail = batchDetail(["needs_attention"]);
  detail.files[0]!.lastIssues = [{ assetId: "7", baseAsset: "T007",
    message: "A newer decision for T007 was published on 2026-12-15 10:00:00 UTC, after this file was exported. This file's research is older and cannot replace it." }] as never;
  server.routes.set(`GET /api/shariah/research-batches/${BATCH}`, () => detail);
  await mount();
  assert.ok(screen.getByText(/cannot be fixed by editing it\. Export the assets again in a new batch/));
  assertAbsent(screen.queryByText("Fix the file and upload it again."), "fix-and-retry advice for out-of-date research");
});

test("an older rejection of the same asset in another batch is shown to the approver; the history says what it covers", async () => {
  seed(true);
  const path = `/api/shariah/research-batches/${BATCH}`;
  server.routes.set(`GET ${path}`, () => batchDetail(["ready"]));
  server.routes.set(`GET ${path}/draft`, () => ({
    batchId: BATCH, policyVersion: "TS_SHARIAH_V1", revision: "f".repeat(64),
    files: [{ fileNo: 1, fileId: `${BATCH}-F1`, researchCompletedAt: "2026-12-01T00:00:00.000Z", results: [{
      assetId: "11", baseAsset: "T000", classification: "REVIEW", reason: "Grounds.", answers: {}, prohibitedCategories: [],
      evidenceCount: 0, evidence: [], unresolvedUncertainties: [], requiresAcknowledgement: false,
      rejectedElsewhere: [
        { batchId: "SB-2026-12-16-01", decidedAt: "2026-12-16T08:00:00.000Z", decidedBy: "second@preview.test", note: "Wrong issuer.", blocks: true },
        { batchId: "SB-2026-12-10-01", decidedAt: "2026-12-10T09:30:00.000Z", decidedBy: "owner@preview.test", note: "Cited a different token.", blocks: false },
      ],
    }] }],
  }));
  await mount();
  const older = screen.getByText(/Earlier research for T000 was rejected on 2026-12-10 09:30 UTC by owner@preview\.test in SB-2026-12-10-01: "Cited a different token\."/);
  assert.match(older.textContent ?? "", /older than this batch, so it does not block this result/);
  // R1: a rejection the server treats as blocking is not labelled "older… does not block".
  const newer = screen.getByText(/A newer review of T000 was rejected on 2026-12-16 08:00 UTC by second@preview\.test in SB-2026-12-16-01: "Wrong issuer\."/);
  assert.match(newer.textContent ?? "", /approving this result will be refused/);
  assert.doesNotMatch(newer.textContent ?? "", /does not block/);
  assert.ok(screen.getByText(/does not include decisions published another way \(the single-file import or a decision typed in by\s+hand\)/));
});

// ── OWNER17 SH-01: Coinbase/Kraken listings while Binance refuses this server ──

test("OWNER17 SH-01: with Binance refusing, Coinbase spot is chosen, refreshed on its own, and exact listings are batched", async () => {
  const SOL_CB = "instrument:v1:COINBASE:spot:SOL:USDT:USDT:spot";
  const SOLD_CB = "instrument:v1:COINBASE:spot:SOL:USD:USD:spot";
  const venues = [
    VENUES[0],
    { id: "coinbase-spot", label: "Coinbase — Spot", supported: true, reason: null, instrumentClass: "crypto_spot", classLabel: SPOT, venueId: "COINBASE" },
    { id: "kraken-spot", label: "Kraken — Spot", supported: true, reason: null, instrumentClass: "crypto_spot", classLabel: SPOT, venueId: "KRAKEN" },
    VENUES[3],
  ];
  const listing = (key: string, base: string, quote: string, over: Partial<ShariahCatalogAsset> = {}): ShariahCatalogAsset =>
    ({ ...row(base), key, pair: `${base}/${quote}`, quoteAsset: quote, instrumentId: key, symbol: `${base}-${quote}`, ...over });
  const coinbase = [
    listing("instrument:v1:COINBASE:spot:ADA:USD:USD:spot", "ADA", "USD"),
    // A researched USD pair (labelled fixture) published ELIGIBLE. Review F1 used to make the server send it as
    // REVIEW with `quoteCovered: false` and a "does not yet cover" note; that is superseded by owner decision 2026-12-18: quote currency no longer restricts ELIGIBLE under Mode ON.
    listing(SOLD_CB, "SOL", "USD", { assetId: "50", lifecycle: "SCREENED", effectiveStatus: "ELIGIBLE",
      lastResearchedAt: "2026-12-17T10:00:00.000Z" }),
    listing(SOL_CB, "SOL", "USDT"),
  ];
  const asked: string[] = [];
  server.routes.set("GET /api/shariah/catalog", (_body, url) => {
    const venue = url.searchParams.get("venue");
    asked.push(venue ?? "binance");
    const chosen = venues.find((v) => v.id === venue) ?? venues[0]!;
    return { policyVersion: "TS_SHARIAH_V1", venue: { id: chosen.id, label: chosen.label }, venues, researchFields: RESEARCH_FIELDS,
      lastRefreshedAt: venue === "coinbase-spot" ? "2026-12-17T08:00:00.000Z" : null,
      assets: venue === "coinbase-spot" ? coinbase : [] };
  });
  const refreshes: unknown[] = [];
  server.routes.set("POST /api/shariah/catalog/refresh", (body) => {
    refreshes.push(body ?? null);
    if (!body || !(body as { venue?: string }).venue) {
      return new Response(JSON.stringify({ error: "Binance refuses requests from this server's location (it answers \"restricted location\"), so the list was not changed. Trying again from this server will not help. The assets already listed can still be researched.",
        // OWNER17 console: the server's typed location refusal (422), not a gateway failure (502).
        unavailable: { kind: "restricted_location", reason: "Binance is not available from this location" } }), { status: 422 });
    }
    if ((body as { venue: string }).venue === "kraken-spot") {
      return new Response(JSON.stringify({ error: "Kraken — Spot could not be read, so its list was not changed (getaddrinfo ENOTFOUND). Other markets are not affected. Check the server's internet connection, then select Refresh available assets again." }), { status: 502 });
    }
    return { venue: { id: "coinbase-spot", label: "Coinbase — Spot" }, catalog: { listed: 3, added: [], noLongerListed: [], refreshedAt: "2026-12-17T09:00:00.000Z" }, registry: { skipped: true, reason: null } };
  });
  const sent: { body: Record<string, unknown> | null } = { body: null };
  server.routes.set("POST /api/shariah/research-batches", (body) => {
    sent.body = body as Record<string, unknown>;
    return { batchId: BATCH, assetCount: 1, fileCount: 1, files: [], addedToRegistry: ["SOL/USD"] };
  });
  await mount();

  // Binance: empty, refused by location, and the page points at the markets that work.
  const select = screen.getByRole("combobox", { name: "Exchange or market" }) as HTMLSelectElement;
  assert.equal(select.value, "binance-spot-usdt");
  assert.deepEqual([...select.options].map((o) => o.textContent),
    ["Binance — Spot, USDT pairs", "Coinbase — Spot", "Kraken — Spot", "Nasdaq — not available"]);
  assert.ok(screen.getByText("No assets yet. Select Refresh available assets to load the list from Binance."));
  assert.match(document.body.textContent ?? "", /If Binance refuses this server’s location, choose another spot market above \(for example Coinbase — Spot or Kraken — Spot\)/);
  fireEvent.click(button("Refresh available assets")!);
  await settle(4);
  const refused = screen.getAllByRole("alert").find((a) => /not refreshed/.test(a.textContent ?? ""));
  assert.match(refused?.textContent ?? "", /Binance refuses requests from this server's location/);

  // Coinbase: its own list, each pair its own row, selectable.
  fireEvent.change(select, { target: { value: "coinbase-spot" } });
  await settle(4);
  assert.deepEqual(asked, ["binance", "coinbase-spot"]);
  assertAbsent(screen.queryAllByRole("alert").find((a) => /Binance refuses/.test(a.textContent ?? "")) ?? null,
    "Binance's refusal carried over to Coinbase");
  const region = screen.getByRole("region", { name: "Available assets" });
  assert.ok(within(region).getByRole("columnheader", { name: "Pair" }));
  assert.deepEqual(within(region).getAllByRole("checkbox").map((c) => c.getAttribute("aria-label")),
    ["Select ADA/USD", "Select SOL/USD", "Select SOL/USDT"]);
  // Review F1 is superseded by owner decision 2026-12-18: quote currency no longer restricts ELIGIBLE under Mode ON.
  // The USD pair used to read "Researched; buying refused · USD quote not covered" under a page notice that
  // USD pairs could not be bought; it now reads its own decision, and no quote notice is shown.
  const usdRow = within(region).getByRole("checkbox", { name: "Select SOL/USD" }).closest("tr")!;
  // R23 D5: one status word; the policy code is the status's definition (tooltip + accessible description).
  assert.match(usdRow.textContent ?? "", /Eligible/);
  assert.doesNotMatch(usdRow.textContent ?? "", /EligibleELIGIBLE|Eligible\s+ELIGIBLE/);
  assert.match(usdRow.querySelector("[aria-description]")?.getAttribute("aria-description") ?? "", /ELIGIBLE/);
  assert.doesNotMatch(usdRow.textContent ?? "", /not covered|buying refused/);
  for (const el of usdRow.querySelectorAll("[data-help]")) assert.doesNotMatch(el.getAttribute("data-help") ?? "", /quote|not covered/);
  assert.doesNotMatch(document.body.textContent ?? "", /does not yet\s+cover|quote not covered/);
  // R20-07: an asset's pairs on one market are researched together, but each pair is still decided (and can be
  // rejected) on its own; a decision never crosses markets. (Was: "never applies to … another pair".)
  assert.ok(screen.getByText(/A decision never applies to the same coin on another market/));
  fireEvent.click(button("Refresh available assets")!);
  await settle(4);
  assert.deepEqual(refreshes.at(-1), { venue: "coinbase-spot" });
  assert.ok(screen.getByText(/Loaded 3 listed assets from Coinbase — Spot/));

  // Choose SOL/USDT only and export one file: the exact listing id is sent, never a ticker.
  fireEvent.click(within(region).getByRole("checkbox", { name: "Select SOL/USDT" }));
  fireEvent.change(screen.getByRole("textbox", { name: "Number of files" }), { target: { value: "1" } });
  await settle();
  fireEvent.click(button("Create research files")!);
  await settle(6);
  assert.deepEqual(sent.body, { venue: "coinbase-spot", instrumentIds: [SOL_CB], includeAlreadyOut: false, fileCount: 1 });

  // Kraken failing says so for Kraken only.
  fireEvent.change(select, { target: { value: "kraken-spot" } });
  await settle(4);
  assert.ok(screen.getByText("No assets yet. Select Refresh available assets to load the list from Kraken — Spot."));
  fireEvent.click(button("Refresh available assets")!);
  await settle(4);
  const kraken = screen.getAllByRole("alert").find((a) => /not refreshed/.test(a.textContent ?? ""));
  assert.match(kraken?.textContent ?? "", /The list was not refreshed\. Kraken — Spot could not be read, so its list was not changed .*Other markets are not affected/);
});

test("OWNER17 SH-01 review F4: a long venue list renders a bounded first page; search and Show more reach the rest", async () => {
  const venues = [VENUES[0], { id: "kraken-spot", label: "Kraken — Spot", supported: true, reason: null, instrumentClass: "crypto_spot",
    classLabel: SPOT, venueId: "KRAKEN" }];
  const rows: ShariahCatalogAsset[] = Array.from({ length: 450 }, (_, i) => {
    const base = `K${String(i).padStart(3, "0")}`;
    const key = `instrument:v1:KRAKEN:spot:${base}:USDT:USDT:spot`;
    return { ...row(base), key, pair: `${base}/USDT`, quoteAsset: "USDT", instrumentId: key };
  });
  server.routes.set("GET /api/shariah/catalog", (_body, url) => {
    const kraken = url.searchParams.get("venue") === "kraken-spot";
    return { policyVersion: "TS_SHARIAH_V1", venue: kraken ? { id: "kraken-spot", label: "Kraken — Spot" } : { id: VENUES[0]!.id, label: VENUES[0]!.label },
      venues, researchFields: RESEARCH_FIELDS, lastRefreshedAt: null, assets: kraken ? rows : [] };
  });
  await mount();
  fireEvent.change(screen.getByRole("combobox", { name: "Exchange or market" }), { target: { value: "kraken-spot" } });
  await settle(4);
  const region = screen.getByRole("region", { name: "Available assets" });
  assert.equal(within(region).getAllByRole("checkbox").length, 200, "only the first page is rendered");
  // R23 D5: matching vs on screen are two numbers with two names (was "450 assets shown · listing the first 200").
  assert.match(document.body.textContent ?? "", /450 listings match · 200 rows on screen/);
  fireEvent.click(button("Show more (250 more)")!);
  await settle();
  assert.equal(within(region).getAllByRole("checkbox").length, 400);
  fireEvent.click(button("Show more (50 more)")!);
  await settle();
  assert.equal(within(region).getAllByRole("checkbox").length, 450);
  assertAbsent(button(/^Show more/), "a Show more button with nothing left");
  // Search reaches a row beyond the first page and resets the page.
  fireEvent.change(screen.getByRole("textbox", { name: "Search ticker" }), { target: { value: "K449" } });
  await settle();
  assert.deepEqual(within(region).getAllByRole("checkbox").map((c) => c.getAttribute("aria-label")), ["Select K449/USDT"]);
  // "Select all matching" means every matching row, rendered or not.
  fireEvent.change(screen.getByRole("textbox", { name: "Search ticker" }), { target: { value: "" } });
  await settle();
  assert.equal(within(region).getAllByRole("checkbox").length, 200);
  fireEvent.click(button(/^Select all matching \(450\)$/)!);
  await settle();
  assert.match(document.body.textContent ?? "", /450 assets selected/);
});

test("OWNER17 SH-01 B1: the decision history names the exact listing (venue, pair, quote), not the ticker alone", async () => {
  seed(true);
  // LABELLED FIXTURE decisions: a Coinbase SOL/USD listing and Binance SOL/USDT.
  const row = (decisionId: string, listing: Record<string, unknown>, classification: string) => ({
    decisionId, batchId: BATCH, fileId: `${BATCH}-F1`, assetId: decisionId, baseAsset: "SOL", decision: "approved",
    classification, decidedBy: "owner@preview.test", decidedAt: "2026-12-15T10:00:00.000Z", revision: "c".repeat(64),
    resultSha256: "e".repeat(64), publicationId: `9${decisionId}`, note: null, listing });
  server.routes.set("GET /api/shariah/research-decisions", () => ({ decisions: [
    row("1", { venue: "Coinbase", pair: "SOL/USD", quoteAsset: "USD" }, "ELIGIBLE"),
    row("2", { venue: "Binance", pair: "SOL/USDT", quoteAsset: "USDT" }, "ELIGIBLE"),
  ] }));
  await mount();
  const history = screen.getByRole("region", { name: "Recorded decisions" });
  const rows = [...history.querySelectorAll("tbody tr")].map((r) => r.textContent ?? "");
  // The SOL/USD row used to add "USD quote not covered by the policy: buying stays refused"; that is
  // superseded by owner decision 2026-12-18: quote currency no longer restricts ELIGIBLE under Mode ON.
  assert.match(rows[0]!, /SOL\/USD\s*Coinbase/);
  assert.match(rows[1]!, /SOL\/USDT\s*Binance/);
  for (const r of rows) assert.doesNotMatch(r, /not covered|stays refused/);
});

// ── R20-07: research subjects, the opening market, per-listing review ────────

test("R20-07: the page opens on a market that has a list, counts research subjects beside listings, and remembers a choice", async () => {
  const venues = [
    { ...VENUES[0], listedCount: 0 },
    { id: "coinbase-spot", label: "Coinbase — Spot", supported: true, reason: null, instrumentClass: "crypto_spot", classLabel: SPOT, venueId: "COINBASE", listedCount: 5 },
    { id: "kraken-spot", label: "Kraken — Spot", supported: true, reason: null, instrumentClass: "crypto_spot", classLabel: SPOT, venueId: "KRAKEN", listedCount: 0 },
  ];
  const listing = (base: string, quote: string, over: Partial<ShariahCatalogAsset> = {}): ShariahCatalogAsset => {
    const key = `instrument:v1:COINBASE:spot:${base}:${quote}:${quote}:spot`;
    return { ...row(base), key, pair: `${base}/${quote}`, quoteAsset: quote, instrumentId: key, symbol: `${base}-${quote}`,
      subjectKey: `COINBASE:${base}`, ...over };
  };
  const coinbase = [listing("BTC", "USD"), listing("WBTC", "USD", { identityChecks: ["WBTC may be a wrapped, bridged or liquid-staking form of BTC."] }),
    listing("XRP", "EUR"), listing("XRP", "USD"), listing("XRP", "USDT")];
  const asked: string[] = [];
  server.routes.set("GET /api/shariah/catalog", (_body, url) => {
    const venue = url.searchParams.get("venue");
    asked.push(venue ?? "binance");
    const chosen = venues.find((v) => v.id === venue) ?? venues[0]!;
    return { policyVersion: "TS_SHARIAH_V1", venue: { id: chosen.id, label: chosen.label }, venues, researchFields: RESEARCH_FIELDS,
      lastRefreshedAt: null, assets: venue === "coinbase-spot" ? coinbase : [] };
  });
  const sent: { body: Record<string, unknown> | null } = { body: null };
  server.routes.set("POST /api/shariah/research-batches", (body) => {
    sent.body = body as Record<string, unknown>;
    return { batchId: BATCH, assetCount: 4, subjectCount: 2, fileCount: 1, files: [], addedToRegistry: [] };
  });
  await mount();
  const select = () => screen.getByRole("combobox", { name: "Exchange or market" }) as HTMLSelectElement;
  // Binance's list is empty here; the page opens on Coinbase, says why, and Binance stays one choice away.
  assert.equal(select().value, "coinbase-spot");
  assert.deepEqual(asked, ["binance", "coinbase-spot"]);
  assert.match(document.querySelector("[data-shariah-venue-note]")?.textContent ?? "",
    /Opened on Coinbase — Spot because Binance — Spot, USDT pairs has no list on this server yet/);
  assert.match(document.body.textContent ?? "", /5 listings match · 3 research subjects/);
  const region = screen.getByRole("region", { name: "Available assets" });
  const wbtc = within(region).getByRole("checkbox", { name: "Select WBTC/USD" }).closest("tr")!;
  assert.equal(wbtc.querySelector("[data-shariah-identity-check]")?.getAttribute("data-help"), "WBTC may be a wrapped, bridged or liquid-staking form of BTC.");

  // Three XRP pairs and WBTC: 4 listings, 2 research subjects; the split is by subject.
  for (const name of ["Select XRP/EUR", "Select XRP/USD", "Select XRP/USDT", "Select WBTC/USD"]) {
    fireEvent.click(within(region).getByRole("checkbox", { name }));
  }
  fireEvent.change(screen.getByRole("textbox", { name: "Number of files" }), { target: { value: "2" } });
  await settle();
  assert.match(document.body.textContent ?? "", /4 listings selected · 2 research subjects/);
  assert.ok(screen.getByText("Split: 2 files — 1 · 1 research subjects"));
  fireEvent.change(screen.getByRole("textbox", { name: "Number of files" }), { target: { value: "3" } });
  await settle();
  assert.ok(screen.getByText("You selected 2 research subjects; you cannot make 3 files."));

  // An explicit choice is remembered and wins over the default next time, even with an empty list.
  fireEvent.change(select(), { target: { value: "kraken-spot" } });
  await settle(4);
  assertAbsent(document.querySelector("[data-shariah-venue-note]"), "the opening note stays after the reader chose");
  resetSessionForTests();
  const { cleanup } = await import("@testing-library/react");
  cleanup();
  await mount();
  assert.equal(select().value, "kraken-spot", "the reader's own choice was replaced by the default");
  assertAbsent(document.querySelector("[data-shariah-venue-note]"), "no note: this is the reader's own choice");
});

test("R20-07: a research subject's one result is reviewed once for its listings; one listing is rejected alone", async () => {
  seed(true);
  const path = `/api/shariah/research-batches/${BATCH}`;
  server.routes.set(`GET ${path}`, () => batchDetail(["ready"]));
  const result = (assetId: string, quote: string) => ({
    assetId, baseAsset: "XRP", subjectAssetId: "21", listing: { venue: "Coinbase", pair: `XRP/${quote}` },
    classification: "ELIGIBLE", reason: "LABELLED FIXTURE.", answers: {}, prohibitedCategories: [], evidenceCount: 1,
    evidence: [{ url: "https://example.invalid/fixture", title: "Fixture", publisher: "Fixture", retrievedAt: "2026-12-19T00:00:00.000Z", note: "Fixture" }],
    unresolvedUncertainties: ["Fixture uncertainty"], requiresAcknowledgement: true, additionalFields: null,
  });
  let pending = [result("21", "USD"), result("22", "EUR"), result("23", "USDT")];
  let revision = "c".repeat(64);
  server.routes.set(`GET ${path}/draft`, () => ({ batchId: BATCH, policyVersion: "TS_SHARIAH_V1", revision, researchFields: [],
    files: [{ fileNo: 1, fileId: `${BATCH}-F1`, researchCompletedAt: "2026-12-19T00:00:00.000Z", results: pending }] }));
  let rejected: unknown = null;
  server.routes.set(`POST ${path}/reject`, (body) => {
    rejected = body;
    pending = pending.filter((r) => r.assetId !== "22");
    revision = "d".repeat(64);
    return { batchId: BATCH, status: "open", rejected: [{ assetId: "22", baseAsset: "XRP", fileId: `${BATCH}-F1` }] };
  });
  let approved: unknown = null;
  server.routes.set(`POST ${path}/approve`, (body) => {
    approved = body;
    return { batchId: BATCH, status: "closed", outcomes: [{ fileNo: 1, fileId: `${BATCH}-F1`, ok: true,
      summary: { importedCount: 2, counts: { ELIGIBLE: 2, EXCLUDED: 0, REVIEW: 0 } } }] };
  });
  await mount();
  const review = screen.getByRole("group", { name: "Decisions to review" });
  assert.equal(review.querySelectorAll("[data-review-asset]").length, 1, "one subject, reviewed once");
  assert.match(review.textContent ?? "", /recorded for each of these 3 listings on Coinbase/);
  assert.match(document.body.textContent ?? "", /3 classifications are waiting for your decision under\s+screening policy TS_SHARIAH_V1\s+\(1 research subject;/);
  fireEvent.click(screen.getByRole("checkbox", { name: "Reject XRP/EUR" }));
  fireEvent.change(screen.getByRole("textbox", { name: "Why these are rejected" }), { target: { value: "LABELLED FIXTURE: identity exception." } });
  await settle();
  assert.match(document.body.textContent ?? "", /Reject XRP\/EUR: not published/);
  fireEvent.click(button("Reject 1 classification")!);
  await settle(8);
  assert.deepEqual(rejected, { revision: "c".repeat(64), assetIds: ["22"], note: "LABELLED FIXTURE: identity exception." });
  // One acknowledgement covers the subject's remaining listings.
  fireEvent.click(screen.getByRole("checkbox", { name: /Acknowledge XRP/ }));
  await settle();
  fireEvent.click(button("Review and approve…")!);
  await settle();
  fireEvent.click(button("Approve 2 classifications")!);
  await settle(6);
  assert.deepEqual(approved, { revision: "d".repeat(64), acknowledgedAssetIds: ["21", "23"] });
});

// ── R23 D5: selection semantics, one status, the active step and batch progress ──

function krakenMarket(count: number): ShariahCatalogAsset[] {
  const venues = [VENUES[0], { id: "kraken-spot", label: "Kraken — Spot", supported: true, reason: null, instrumentClass: "crypto_spot",
    classLabel: SPOT, venueId: "KRAKEN" }];
  const rows: ShariahCatalogAsset[] = Array.from({ length: count }, (_, i) => {
    const base = `K${String(i).padStart(3, "0")}`;
    const key = `instrument:v1:KRAKEN:spot:${base}:USDT:USDT:spot`;
    return { ...row(base), key, pair: `${base}/USDT`, quoteAsset: "USDT", instrumentId: key, lifecycle: "UNSCREENED", effectiveStatus: "REVIEW", assetId: String(i + 1) };
  });
  server.routes.set("GET /api/shariah/catalog", (_body, url) => {
    const kraken = url.searchParams.get("venue") === "kraken-spot";
    return { policyVersion: "TS_SHARIAH_V1", venue: kraken ? { id: "kraken-spot", label: "Kraken — Spot" } : { id: VENUES[0]!.id, label: VENUES[0]!.label },
      venues, researchFields: RESEARCH_FIELDS, lastRefreshedAt: null, assets: kraken ? rows : [] };
  });
  return rows;
}

test("R23 D5: 'Select the N on screen' vs 'Select all matching'; hidden selections are counted; the batch carries exactly the selected listings", async () => {
  const rows = krakenMarket(450);
  const sent: { body: Record<string, unknown> | null } = { body: null };
  server.routes.set("POST /api/shariah/research-batches", (body) => {
    sent.body = body as Record<string, unknown>;
    return { batchId: BATCH, assetCount: 0, fileCount: 1, files: [], addedToRegistry: [] };
  });
  await mount();
  fireEvent.change(screen.getByRole("combobox", { name: "Exchange or market" }), { target: { value: "kraken-spot" } });
  await settle(4);
  const count = () => document.querySelector("[data-shariah-match-count]")?.textContent ?? "";
  assert.equal(count(), "450 listings match · 200 rows on screen");
  assertAbsent(screen.queryByText(/Select all shown/), "the ambiguous 'Select all shown' label");
  // On screen only: exactly the 200 rendered rows.
  fireEvent.click(button("Select the 200 on screen")!);
  await settle();
  assert.match(document.body.textContent ?? "", /200 assets selected/);
  // Narrow the view: the 200 stay selected, and the bar says how many the view hides.
  fireEvent.change(screen.getByRole("textbox", { name: "Search ticker" }), { target: { value: "K44" } });
  await settle();
  assert.equal(count(), "10 listings match");
  assertAbsent(button(/^Select the \d+ on screen$/), "the on-screen choice when every match is on screen");
  assert.match(document.body.textContent ?? "", /200 assets selected · 200 not in this view/);
  fireEvent.click(button("Select all matching (10)")!);
  await settle();
  assert.match(document.body.textContent ?? "", /210 assets selected · 200 not in this view/);
  // Status: one word, its policy code as the definition.
  const region = screen.getByRole("region", { name: "Available assets" });
  const k440 = within(region).getByRole("checkbox", { name: "Select K440/USDT" }).closest("tr")!;
  assert.doesNotMatch(k440.textContent ?? "", /UNSCREENED/);
  assert.match(k440.textContent ?? "", /Not researched/);
  assert.match(k440.querySelector("[aria-description]")?.getAttribute("aria-description") ?? "", /UNSCREENED.*counts as Needs review/);

  fireEvent.change(screen.getByRole("textbox", { name: "Number of files" }), { target: { value: "3" } });
  await settle();
  fireEvent.click(button("Create research files")!);
  await settle(6);
  const expected = [...rows.slice(0, 200), ...rows.slice(440, 450)].map((r) => r.instrumentId).sort();
  assert.deepEqual(((sent.body?.instrumentIds as string[]) ?? []).slice().sort(), expected,
    "exactly the selected listing identities, no more and no fewer");
  assert.equal(sent.body?.venue, "kraken-spot");
});

test("R23 D5: the step the reader is on is marked, and an open batch reads as one progress line with per-file details on demand", async () => {
  await mount();
  const current = () => screen.getByRole("list", { name: "Research steps" }).querySelector("[aria-current='step']")?.textContent?.replace(/^\d/, "");
  assert.equal(current(), "Choose market and assets", "nothing started: step 1");
  assert.ok(document.querySelector("[data-shariah-step2-waiting]"), "step 2 says what it waits for");
  assertAbsent(button("Create research files"), "the export form before anything is selected");
  fireEvent.click(screen.getByRole("checkbox", { name: "Select T000" }));
  await settle();
  assert.equal(current(), "Set up and export research files", "a selection is being made: step 2");
  assert.ok(button("Create research files"), "the export form once something is selected");

  // An open batch of 21 files, none back yet: step 3, one progress line, the file table folded.
  resetBrowser(); resetSessionForTests(); seed(true); me("admin");
  const files = Array.from({ length: 21 }, () => "not_returned");
  server.routes.set(`GET /api/shariah/research-batches/${BATCH}`, () => ({ ...batchDetail(files), fileCount: 21 }));
  await mount();
  assert.equal(current(), "Import and check results");
  assert.equal(document.querySelector("[data-shariah-batch-progress]")?.textContent,
    `${BATCH} · 0 of 21 files back · 21 not returned yet`);
  const details = screen.getByText("Per-file details (21)").closest("details")!;
  assert.equal(details.open, false, "21 file rows are folded behind one line");
  // The exact manifest is still all there.
  assert.equal(within(screen.getByRole("region", { name: "Returned research files" })).getAllByRole("row").length, 22);
});

test("R23 D5: a ready file makes Review the current step and opens the per-file details", async () => {
  seed(true);
  server.routes.set(`GET /api/shariah/research-batches/${BATCH}`, () => batchDetail(["ready", "needs_attention", "approved", "not_returned"]));
  server.routes.set(`GET /api/shariah/research-batches/${BATCH}/draft`, () => ({
    batchId: BATCH, policyVersion: "TS_SHARIAH_V1", revision: "ab".repeat(32),
    files: [{ fileNo: 1, fileId: `${BATCH}-F1`, researchCompletedAt: "2026-12-01T00:00:00.000Z",
      results: [{ assetId: "12", baseAsset: "T001", classification: "REVIEW", reason: "Grounds.", answers: {}, prohibitedCategories: [],
        evidenceCount: 1, evidence: [], unresolvedUncertainties: [], requiresAcknowledgement: false }] }],
  }));
  await mount();
  assert.equal(screen.getByRole("list", { name: "Research steps" }).querySelector("[aria-current='step']")?.textContent?.replace(/^\d/, ""),
    "Review: approve or reject");
  assert.equal(document.querySelector("[data-shariah-batch-progress]")?.textContent,
    `${BATCH} · 2 of 4 files back · 1 ready to review · 1 needs attention · 1 approved · 1 not returned yet`);
  assert.equal(screen.getByText("Per-file details (4)").closest("details")!.open, true);
});
