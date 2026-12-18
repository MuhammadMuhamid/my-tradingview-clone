/*
 * OWNER17 SH-01 slice B2: sharing Shariah decisions between accounts on the
 * Shariah page — export, import → preview with categories and reasons, then
 * a deliberate adoption (selected, or all after a confirmation with counts;
 * a decision that differs from yours only by its own choice). A STANDARD
 * account exports and previews, but adopting is the administrator's for now
 * (review F1), and the page says so instead of offering the controls.
 *
 * FIXTURE ONLY: every classification below is a labelled test fixture.
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { fireEvent, screen } from "@testing-library/react";
import { assertAbsent, closeBrowser, render, resetBrowser, server, settle } from "./harness/env";
import { AppRoute } from "./harness/routing";
import ShariahPage from "@/app/shariah/page";
import { resetSessionForTests } from "@/lib/session";
import type { ShariahExchangePreviewItem } from "@/lib/shariah";

const ACCOUNT = {
  id: "77777777-7777-4777-8777-777777777777", email: "b@example.test", displayName: "B",
  avatarUrl: null, onboarded: true, hasPassword: true, passwordManagedByServer: false,
  googleLinked: false, createdAt: "2026-10-16T00:00:00.000Z",
};

function me(role: "admin" | "user"): void {
  server.routes.set("GET /api/auth/me", () => ({
    authenticated: true, authEnabled: true, user: { ...ACCOUNT, role },
    providers: { google: false, signups: true },
  }));
}

const d = (c: string) => c.repeat(64);
const row = (base: string, venue: string, quote: string, category: ShariahExchangePreviewItem["category"],
  classification: "ELIGIBLE" | "EXCLUDED" | "REVIEW", adoptAs: string | null, reasons: string[], mine: string | null = null,
  index = 0): ShariahExchangePreviewItem => ({
  index, digest: d(base[0]!.toLowerCase()), category, reasons,
  listing: { canonicalId: `instrument:v1:${venue}:spot:${base}:${quote}:${quote}:spot`, venue, base, quote },
  projectName: null, classification, adoptAs: adoptAs as never, inBulk: adoptAs !== null && category !== "conflict",
  reviewedAt: "2026-12-10T10:00:00.000Z", publishedAt: "2026-12-10T10:00:00.000Z", evidenceCount: 1,
  reason: `LABELLED TEST FIXTURE — ${base} grounds.`, policyVersion: "TS_SHARIAH_V1", prohibitedCategories: [],
  evidence: [{ url: "https://example.invalid/doc", title: `${base} whitepaper`, publisher: "Fixture", retrievedAt: "2026-12-01T00:00:00.000Z", note: "n" },
    { url: "javascript:alert(1)", title: "Hostile", publisher: null, retrievedAt: null, note: null }],
  provenance: { decidedBy: "Alice research", origin: "account_import",
    originalSource: { label: "Carol desk", exportId: "1b4c3a8e-1111-4222-8333-444455556666", origin: "manual", publishedAt: "2026-11-01T00:00:00.000Z" } },
  mine: mine ? { classification: mine as never, reviewedAt: null } : null, assetId: "1",
});

const PREVIEW = {
  format: "TS_SHARIAH_DECISIONS_EXPORT_V1", exportId: "0b4c3a8e-1111-4222-8333-444455556666",
  exportedAt: "2026-12-16T00:00:00.000Z", sourceLabel: "Alice research", itemCount: 6,
  counts: { addition: 1, duplicate: 1, conflict: 1, stale: 0, incompatible: 2, invalid: 1 },
  items: [
    row("BTC", "BINANCE", "USDT", "addition", "ELIGIBLE", "ELIGIBLE", ["New for you: ELIGIBLE."], null, 0),
    row("SOL", "COINBASE", "USDT", "duplicate", "ELIGIBLE", null, ["Your decision is already ELIGIBLE."], "ELIGIBLE", 1),
    row("ETH", "BINANCE", "USDT", "conflict", "EXCLUDED", "EXCLUDED",
      ["Your decision is REVIEW; this file says EXCLUDED. Choose to keep yours or replace it."], "REVIEW", 2),
    // Superseded (owner decision 2026-12-18, SH-QUOTE): the server no longer gives a quote-currency reason; the
    // remaining review-only reason for a listing is that its venue no longer lists it.
    row("ADA", "COINBASE", "USD", "incompatible", "ELIGIBLE", "REVIEW",
      ["COINBASE no longer lists ADA/USD; it can be kept only as REVIEW."], null, 3),
    row("DOT", "KRAKEN", "USDT", "incompatible", "ELIGIBLE", null,
      ["This installation does not list KRAKEN DOT/USDT, so there is nothing to attach it to."], null, 4),
    row("LTC", "BINANCE", "USDT", "invalid", "ELIGIBLE", null, ["the item was changed after it was exported (its digest does not match)"], null, 5),
  ],
};

let adopts: unknown[] = [];
let previews: unknown[] = [];
let exports: string[] = [];

function seed(): void {
  adopts = []; previews = []; exports = [];
  server.routes.set("GET /api/shariah/universe", () => ({
    policyVersion: "TS_SHARIAH_V1", prohibitedCategories: [], reviewPolicy: { reviewMaxAgeDays: 365 },
    counts: { total: 0, active: 0, eligible: 0, review: 0, excluded: 0, dueForReReview: 0, legacyAdoptable: 0 },
    assets: [],
  }));
  server.routes.set("GET /api/shariah/snapshots", () => ({ snapshots: [] }));
  server.routes.set("GET /api/shariah/mode", () => ({ mode: "enforce", policyVersion: "TS_SHARIAH_V1",
    botControlChannel: false, botMode: null, botFloorExpected: "enforce", botFloorHeldByAnotherAccount: false, inSync: null }));
  server.routes.set("GET /api/shariah/mode/history", () => ({ changes: [] }));
  server.routes.set("GET /api/shariah/exchange/decisions", () => ({ decisions: [
    { assetId: "9", listing: { canonicalId: "instrument:v1:BINANCE:spot:XRP:USDT:USDT:spot", venue: "BINANCE", base: "XRP", quote: "USDT" },
      classification: "ELIGIBLE", reviewedAt: "2026-12-01T00:00:00.000Z" },
  ] }));
  server.routes.set("GET /api/shariah/exchange/export", (_body, url) => {
    exports.push(url.search);
    return { format: "TS_SHARIAH_DECISIONS_EXPORT_V1", exportedAt: "2026-12-17T00:00:00.000Z", itemCount: 1, items: [] };
  });
  server.routes.set("POST /api/shariah/exchange/preview", (body) => { previews.push(body); return PREVIEW; });
  server.routes.set("POST /api/shariah/exchange/adopt", (body) => {
    adopts.push(body);
    return { exportId: PREVIEW.exportId, adopted: [{ index: 0, digest: d("b"), assetId: "1", classification: "ELIGIBLE", publicationId: "50" }],
      skipped: [{ index: 1, digest: d("s"), category: "duplicate", reason: "Your decision is already ELIGIBLE." }] };
  });
}

beforeEach(() => { resetBrowser(); resetSessionForTests(); seed(); });
after(closeBrowser);

async function mount(): Promise<void> {
  render(<AppRoute path="/shariah"><ShariahPage /></AppRoute>);
  await settle();
  fireEvent.click(screen.getByRole("tab", { name: "Status" }));
  await settle();
}

const button = (name: string | RegExp) => screen.queryByRole("button", { name });

async function chooseFile(): Promise<void> {
  const input = screen.getByLabelText("Choose a shared decisions file") as HTMLInputElement;
  fireEvent.change(input, { target: { files: [new File([JSON.stringify({ format: "TS_SHARIAH_DECISIONS_EXPORT_V1", items: [1] })],
    "shared.json", { type: "application/json" })] } });
  await settle(8);
}

test("a standard account exports its completed decisions, naming a source, never its email", async () => {
  me("user");
  await mount();
  const card = document.querySelector("[data-decision-exchange]");
  assert.ok(card, "the sharing tools are offered to a standard account");
  assert.match(card!.textContent ?? "", /never your email or account/);
  fireEvent.change(screen.getByLabelText("Source name in the file"), { target: { value: "Bob" } });
  fireEvent.click(button("Export all completed (1)")!);
  await settle(6);
  assert.deepEqual(exports, ["?all=true&label=Bob"]);
  assert.ok(screen.getByText(/Exported 1 decision to a file\. It carries no email or account id\./));
  fireEvent.click(button("Choose decisions…")!);
  await settle();
  fireEvent.click(screen.getByRole("checkbox", { name: /BINANCE XRP\/USDT · ELIGIBLE/ }));
  fireEvent.click(button("Export selected (1)")!);
  await settle(6);
  assert.equal(exports[1], "?assetIds=9&label=Bob");
});

test("importing previews every item with its category and reason, and adopts nothing by itself", async () => {
  me("admin");
  await mount();
  await chooseFile();
  assert.equal(previews.length, 1);
  assert.deepEqual(adopts, [], "a preview adopts nothing");
  assert.match(document.querySelector("[data-exchange-counts]")?.textContent ?? "",
    /From “Alice research”, exported .*: 1 new for you, 2 listing not covered, 1 differs from yours, 1 same as yours, 1 not valid\./);
  const rows = [...document.querySelectorAll("[data-exchange-row]")].map((r) => r.getAttribute("data-exchange-row"));
  assert.deepEqual(rows, ["addition", "duplicate", "conflict", "incompatible", "incompatible", "invalid"]);
  assert.match(screen.getByText("COINBASE ADA/USD").closest("tr")!.textContent ?? "", /ELIGIBLE \(kept as REVIEW\).*no longer lists ADA\/USD/);
  assert.match(screen.getByText("BINANCE LTC/USDT").closest("tr")!.textContent ?? "", /Not valid.*changed after it was exported/);
  // Only adoptable items get a checkbox; the conflict gets its own choice, defaulting to keep.
  assert.ok(screen.getByRole("checkbox", { name: "Adopt BINANCE BTC/USDT" }));
  assertAbsent(screen.queryByRole("checkbox", { name: "Adopt KRAKEN DOT/USDT" }), "an unknown listing cannot be adopted");
  assertAbsent(screen.queryByRole("checkbox", { name: "Adopt COINBASE SOL/USDT" }), "the same as yours: nothing to adopt");
  assert.equal((screen.getByLabelText("Choice for BINANCE ETH/USDT") as HTMLSelectElement).value, "keep");
});

test("Adopt all asks first with counts, never takes a conflict unless chosen, and Cancel adopts nothing", async () => {
  me("admin");
  await mount();
  await chooseFile();
  fireEvent.click(button("Adopt all (2)")!);
  await settle();
  assert.deepEqual(adopts, [], "the first click only asks");
  assert.match(document.querySelector("[data-exchange-confirm]")?.textContent ?? "",
    /Adopt 2 decisions as your own \(1 new for you, 1 listing not covered\)\? 1 decision that differs from yours is kept as yours\./);
  fireEvent.click(button("Cancel")!);
  await settle();
  assertAbsent(document.querySelector("[data-exchange-confirm]"), "Cancel adopts nothing");
  assert.deepEqual(adopts, []);
  // The conflict is resolved one by one.
  fireEvent.change(screen.getByLabelText("Choice for BINANCE ETH/USDT"), { target: { value: "replace" } });
  await settle();
  fireEvent.click(button("Adopt all (3)")!);
  await settle();
  assert.match(document.querySelector("[data-exchange-confirm]")?.textContent ?? "", /1 replacing yours as you chose/);
  fireEvent.click(button("Adopt 3")!);
  await settle(8);
  assert.equal(adopts.length, 1);
  const sent = adopts[0] as { select: unknown; replace: unknown; document: unknown };
  assert.equal(sent.select, "all");
  assert.deepEqual(sent.replace, [d("e")]);
  assert.deepEqual(sent.document, { format: "TS_SHARIAH_DECISIONS_EXPORT_V1", items: [1] }, "the file goes back for the server to check again");
  assert.ok(screen.getByText(/Adopted 1 decision as your own; 1 left as they were\./));
  assertAbsent(document.querySelector("[data-exchange-row]"), "the preview is cleared after adopting");
});

test("adopting one item sends exactly that item", async () => {
  me("admin");
  await mount();
  await chooseFile();
  fireEvent.click(screen.getByRole("checkbox", { name: "Adopt COINBASE ADA/USD" }));
  await settle();
  fireEvent.click(button("Adopt selected (1)")!);
  await settle(8);
  assert.deepEqual((adopts[0] as { select: unknown; replace: unknown }), { document: { format: "TS_SHARIAH_DECISIONS_EXPORT_V1", items: [1] },
    select: [d("a")], replace: [] });
});

// OWNER17:ACCT-B (rewritten from "a standard account ... sees the plain reason instead of adopt controls"):
// one equal personal account type — an ordinary account previews AND adopts into its own account.
test("an ordinary account previews and adopts exactly like any other account (into its own account)", async () => {
  me("user");
  await mount();
  await chooseFile();
  assert.equal(previews.length, 1, "previewing is open to every account");
  assert.equal(document.querySelectorAll("[data-exchange-row]").length, 6);
  assertAbsent(document.querySelector("[data-exchange-preview-only]"), "no 'preview only' notice for any account");
  assert.ok(button(/^Adopt selected/), "Adopt selected");
  assert.ok(button(/^Adopt all/), "Adopt all");
  assert.ok(screen.getByLabelText("Choice for BINANCE ETH/USDT"), "conflict choice");
  fireEvent.click(screen.getByRole("checkbox", { name: "Adopt COINBASE ADA/USD" }));
  await settle();
  fireEvent.click(button("Adopt selected (1)")!);
  await settle(8);
  assert.equal(adopts.length, 1, "the ordinary account's adopt reached the server (which scopes it to that account)");
});

test("review F2: each item shows the source's reason, policy, evidence and provenance; only http(s) links are anchors", async () => {
  me("admin");
  await mount();
  await chooseFile();
  const btc = screen.getByText("BINANCE BTC/USDT").closest("tr")!;
  const grounds = btc.querySelector("[data-exchange-grounds]")!;
  assert.ok(grounds, "the grounds are in the row");
  const text = grounds.textContent ?? "";
  assert.match(text, /LABELLED TEST FIXTURE — BTC grounds\./);
  assert.match(text, /Policy TS_SHARIAH_V1/);
  assert.match(text, /BTC whitepaper · Fixture · retrieved /);
  assert.match(text, /Decided by “Alice research” \(adopted from another shared file\), published .*, researched .*\./);
  assert.match(text, /First source: “Carol desk” \(export 1b4c3a8e-1111-4222-8333-444455556666\), published /);
  assert.match(text, /File export 0b4c3a8e-1111-4222-8333-444455556666\./);
  const anchors = [...grounds.querySelectorAll("a")];
  assert.deepEqual(anchors.map((a) => a.getAttribute("href")), ["https://example.invalid/doc"]);
  assert.equal(anchors[0]!.getAttribute("rel"), "noopener noreferrer nofollow");
  assert.match(text, /javascript:alert\(1\) \(not opened: not an http\(s\) link\)/, "a non-http link is text, never an anchor");
});
test("recheck R1: an adopt that stopped part-way says so, shows what was kept, and asks for a fresh preview", async () => {
  me("admin");
  let universeReads = 0;
  let decisionReads = 0;
  const universe = server.routes.get("GET /api/shariah/universe")!;
  server.routes.set("GET /api/shariah/universe", (body, url) => { universeReads += 1; return universe(body, url); });
  const decisions = server.routes.get("GET /api/shariah/exchange/decisions")!;
  server.routes.set("GET /api/shariah/exchange/decisions", (body, url) => { decisionReads += 1; return decisions(body, url); });
  server.routes.set("POST /api/shariah/exchange/adopt", () => new Response(JSON.stringify({ error:
    "Adopting stopped part-way: one of them could not be stored. 25 decisions were adopted before this and kept; the rest were not. "
    + "Preview the file again to see what remains." }), { status: 409, headers: { "content-type": "application/json" } }));
  await mount();
  await chooseFile();
  const [u0, d0] = [universeReads, decisionReads];
  fireEvent.click(screen.getByRole("checkbox", { name: "Adopt COINBASE ADA/USD" }));
  await settle();
  fireEvent.click(button("Adopt selected (1)")!);
  await settle(8);
  assert.ok(screen.getByText(/Adopting did not finish\./), "the headline does not claim nothing was adopted");
  assertAbsent(screen.queryByText(/The decisions were not adopted\./), "no contradicting headline");
  assert.ok(screen.getByText(/25 decisions were adopted before this and kept/));
  assertAbsent(document.querySelector("[data-exchange-row]"), "the stale preview is cleared, so nothing is adopted from it again");
  assert.ok(universeReads > u0, "the page re-reads the account's statuses");
  assert.ok(decisionReads > d0, "and its exportable decisions");
});
