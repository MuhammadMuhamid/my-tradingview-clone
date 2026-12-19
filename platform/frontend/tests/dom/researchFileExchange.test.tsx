/*
 * OWNER17:SHARE-01: the research-file panel under Research → Results —
 * export some or all of the account's own research, import → preview with
 * categories and reasons, then a deliberate adoption (selected, or all after a
 * confirmation with counts; a differing item only as a renamed copy by its own
 * choice). Imported results are always marked as the source's.
 *
 * FIXTURE ONLY: every figure below is a labelled test fixture.
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { fireEvent, screen } from "@testing-library/react";
import { assertAbsent, closeBrowser, render, resetBrowser, server, settle } from "./harness/env";
import { ResearchFileExchange } from "@/components/research/ResearchFileExchange";
import type { ResearchPreviewItem } from "@/lib/researchFiles";

const d = (c: string) => c.repeat(64);
const SUMMARY = {
  engine: { type: "native", strategyKey: "ma_rr_v9", strategyName: "MA + R:R", engineFingerprint: "fp-fixture" },
  market: { symbol: "BTCUSDT" }, timeframe: "1h", startTime: "2026-01-01T00:00:00.000Z", endTime: "2026-06-01T00:00:00.000Z",
  assumptions: { initialCapital: 1000, commissionPct: 0.1, slippageTicks: 2 },
  metrics: { netProfitPct: 12.5, totalTrades: 2, maxDrawdownPct: 4.2 },
};
const row = (index: number, kind: ResearchPreviewItem["kind"], title: string, category: ResearchPreviewItem["category"],
  reasons: string[], adoptAs: string | null = null): ResearchPreviewItem => ({
  index, digest: d(String.fromCharCode(97 + index)), kind, title, category, reasons, inBulk: category === "new", adoptAs,
  provenance: { exportedBy: "Alice research", origin: "created", originalSource: null },
  summary: kind === "backtest_result" ? SUMMARY : null,
});
const PREVIEW = {
  format: "TS_RESEARCH_FILE_V1", exportId: "0b4c3a8e-1111-4222-8333-444455556666", exportedAt: "2026-12-16T00:00:00.000Z",
  sourceLabel: "Alice research", itemCount: 5,
  counts: { new: 2, identical: 1, conflict: 1, incompatible: 0, invalid: 1 },
  items: [
    row(0, "pine_script", "Fixture trend", "new", ["New for you: a Pine script, saved to your scripts. It is not run or added to a chart."], "Fixture trend"),
    row(1, "backtest_result", "Backtest · MA + R:R · BTCUSDT 1h", "new", ["Computed by the source, not reproduced here."], "Backtest · MA + R:R · BTCUSDT 1h"),
    row(2, "strategy_config", "A preset", "identical", ["You already have this config with the same settings."]),
    row(3, "pine_script", "Breakout", "conflict", ["You already have a script named \"Breakout\" with different source (another version)."], "Breakout (imported)"),
    row(4, "strategy_config", "Forged", "invalid", ["it carries a setting named like a credential (\"apiKey\")"]),
  ],
};

let exports: unknown[] = [];
let previews: unknown[] = [];
let adopts: unknown[] = [];
let deletes: string[] = [];
let imported: unknown[] = [];

function seed(): void {
  exports = []; previews = []; adopts = []; deletes = [];
  imported = [{ id: "11111111-2222-4333-8444-555555555555", kind: "backtest", title: "Backtest · MA + R:R · ETHUSDT 4h", summary: SUMMARY,
    source: { label: "Carol desk", exportedBy: "Carol desk", exportedAt: "2026-12-10T00:00:00.000Z", originalSource: null },
    importedAt: "2026-12-11T00:00:00.000Z", reproducedHere: false }];
  server.routes.set("GET /api/research-files/items", () => ({
    pineScripts: [{ id: "a1", title: "My trend", detail: "strategy", at: null }],
    configs: [{ id: "c1", title: "MA + R:R · Mine", detail: "BTCUSDT · 1h", at: null }],
    backtests: [], searches: [], imported: [],
  }));
  server.routes.set("GET /api/research-files/imported", () => ({ results: imported }));
  server.routes.set("POST /api/research-files/export", (body) => {
    exports.push(body);
    return { format: "TS_RESEARCH_FILE_V1", exportedAt: "2026-12-17T00:00:00.000Z", itemCount: 2, items: [] };
  });
  server.routes.set("POST /api/research-files/preview", (body) => { previews.push(body); return PREVIEW; });
  server.routes.set("POST /api/research-files/adopt", (body) => {
    adopts.push(body);
    return { exportId: PREVIEW.exportId, adopted: [{ index: 0, digest: d("a"), kind: "pine_script", name: "Fixture trend" }],
      skipped: [{ index: 3, digest: d("d"), category: "conflict", reason: "Yours was kept." }] };
  });
  server.routes.set("DELETE /api/research-files/imported/11111111-2222-4333-8444-555555555555", () => {
    deletes.push("x"); imported = []; return {};
  });
}

beforeEach(() => { resetBrowser(); seed(); });
after(closeBrowser);

async function mount(): Promise<void> {
  render(<ResearchFileExchange />);
  await settle(6);
}
const button = (name: string | RegExp) => screen.queryByRole("button", { name });
const FILE = { format: "TS_RESEARCH_FILE_V1", items: [1] };
async function chooseFile(): Promise<void> {
  const input = screen.getByLabelText("Choose a shared research file") as HTMLInputElement;
  fireEvent.change(input, { target: { files: [new File([JSON.stringify(FILE)], "shared.json", { type: "application/json" })] } });
  await settle(8);
}

test("exports everything or a selection, naming a source and never an email", async () => {
  await mount();
  const card = document.querySelector("[data-research-files]");
  assert.match(card?.textContent ?? "", /never your email or account/);
  fireEvent.change(screen.getByLabelText("Source name in the file"), { target: { value: "Bob" } });
  fireEvent.click(button("Export everything (2)")!);
  await settle(6);
  assert.deepEqual(exports[0], { select: "all", includeOutput: false, label: "Bob" });
  assert.ok(screen.getByText(/Exported 2 items to a file\. It carries no email, account or device/));
  fireEvent.click(button("Choose items…")!);
  await settle();
  fireEvent.click(screen.getByRole("checkbox", { name: "Export MA + R:R · Mine" }));
  fireEvent.click(screen.getByRole("checkbox", { name: "Include trades and equity curves" }));
  await settle();
  fireEvent.click(button("Export selected (1)")!);
  await settle(6);
  // SHARE-02: Stress analyses and recipe runs are chosen the same way (none chosen here).
  assert.deepEqual(exports[1], { select: { pineScripts: [], configs: ["c1"], backtests: [], searches: [], stress: [], recipes: [], imported: [] },
    includeOutput: true, label: "Bob" });
});

test("a file is previewed item by item and nothing is adopted by itself", async () => {
  await mount();
  await chooseFile();
  assert.deepEqual(previews, [FILE]);
  assert.deepEqual(adopts, [], "a preview adopts nothing");
  assert.match(document.querySelector("[data-research-counts]")?.textContent ?? "",
    /From “Alice research”, exported .*: 2 new for you, 1 differs from yours, 1 same as yours, 1 not valid\./);
  const rows = [...document.querySelectorAll("[data-research-row]")].map((r) => r.getAttribute("data-research-row"));
  assert.deepEqual(rows, ["new", "new", "identical", "conflict", "invalid"]);
  const result = screen.getByText("Backtest · MA + R:R · BTCUSDT 1h").closest("tr")!.textContent ?? "";
  assert.match(result, /Net 12\.5% · 2 trades · worst drop 4\.2%/);
  assert.match(result, /Source-generated, not reproduced here/);
  assert.match(result, /BTCUSDT · 1h .* fee 0\.1% · slippage 2 ticks/);
  assert.match(screen.getByText("Forged").closest("tr")!.textContent ?? "", /Not valid.*named like a credential/);
  assert.ok(screen.getByRole("checkbox", { name: "Adopt Fixture trend" }));
  assertAbsent(screen.queryByRole("checkbox", { name: "Adopt A preset" }), "the same as yours: nothing to adopt");
  assertAbsent(screen.queryByRole("checkbox", { name: "Adopt Forged" }), "an invalid item cannot be adopted");
  assert.equal((screen.getByLabelText("Choice for Breakout") as HTMLSelectElement).value, "keep");
});

test("Adopt all asks first with counts and leaves a differing item out unless it is chosen as a copy", async () => {
  await mount();
  await chooseFile();
  fireEvent.click(button("Adopt all (2)")!);
  await settle();
  assert.deepEqual(adopts, [], "the first click only asks");
  assert.match(document.querySelector("[data-research-confirm]")?.textContent ?? "",
    /Adopt 2 items as your own\? 1 item that differs from yours is left out; yours stay as they are\..*Nothing is run/);
  fireEvent.click(button("Cancel")!);
  await settle();
  assert.deepEqual(adopts, []);
  fireEvent.change(screen.getByLabelText("Choice for Breakout"), { target: { value: "copy" } });
  await settle();
  fireEvent.click(button("Adopt all (3)")!);
  await settle();
  assert.match(document.querySelector("[data-research-confirm]")?.textContent ?? "", /1 as renamed copies, as you chose/);
  fireEvent.click(button("Adopt 3")!);
  await settle(8);
  assert.deepEqual(adopts[0], { document: FILE, select: "all", copy: [d("d")] }, "the file goes back for the server to check again");
  assert.ok(screen.getByText(/Adopted 1 item as your own; 1 left as they were\. Nothing was run\./));
  assertAbsent(document.querySelector("[data-research-row]"), "the preview is cleared after adopting");
});

test("adopting one item sends exactly that item", async () => {
  await mount();
  await chooseFile();
  fireEvent.click(screen.getByRole("checkbox", { name: "Adopt Backtest · MA + R:R · BTCUSDT 1h" }));
  await settle();
  fireEvent.click(button("Adopt selected (1)")!);
  await settle(8);
  assert.deepEqual(adopts[0], { document: FILE, select: [d("b")], copy: [] });
});

test("imported results are shown as the source's, and are deleted only on request", async () => {
  await mount();
  const item = document.querySelector("[data-imported-result]");
  assert.ok(item);
  assert.match(item!.textContent ?? "", /Source-generated, not reproduced here: computed by “Carol desk”.*Run it yourself to reproduce it/);
  fireEvent.click(button("Delete Backtest · MA + R:R · ETHUSDT 4h")!);
  await settle(6);
  assert.equal(deletes.length, 1);
  assertAbsent(document.querySelector("[data-imported-result]"), "the deleted result is gone");
});

test("R20-03: an imported result and the export list name a market as ticker · venue, the id only in the tooltip", async () => {
  const ID = "instrument:v1:COINBASE:spot:BTC:USD:USD:spot";
  imported = [{ id: "11111111-2222-4333-8444-555555555555", kind: "backtest", title: `Backtest · MA + R:R · ${ID} 15m`,
    summary: { ...SUMMARY, market: { symbol: ID } },
    source: { label: "Carol desk", exportedBy: "Carol desk", exportedAt: "2026-12-10T00:00:00.000Z", originalSource: null },
    importedAt: "2026-12-11T00:00:00.000Z", reproducedHere: false }];
  await mount();
  const item = document.querySelector("[data-imported-result]")!;
  assert.doesNotMatch(item.textContent ?? "", /instrument:v1/);
  assert.match(item.textContent ?? "", /Backtest · MA \+ R:R · BTCUSD · Coinbase 15m/);
  assert.equal(item.querySelector("p[title]")?.getAttribute("title"), `Backtest · MA + R:R · ${ID} 15m`);
  assert.ok(button("Delete Backtest · MA + R:R · BTCUSD · Coinbase 15m"));
});

test("a file that is not JSON is refused before anything is sent", async () => {
  await mount();
  const input = screen.getByLabelText("Choose a shared research file") as HTMLInputElement;
  fireEvent.change(input, { target: { files: [new File(["not json"], "x.json", { type: "application/json" })] } });
  await settle(6);
  assert.ok(screen.getByText("This is not a research file (it is not JSON)."));
  assert.deepEqual(previews, []);
});

test("SHARE-02: Reproduce here shows the settings first and starts an ordinary own backtest only on the click, linked beside the import", async () => {
  const REQUEST = { strategyKey: "ma_rr_v9", symbol: "BTCUSDT", timeframe: "1h", startTime: "2026-01-01T00:00:00.000Z",
    endTime: "2026-06-01T00:00:00.000Z", params: { atrLen: 14 }, initialCapital: 1000, commissionPct: 0.1, slippageTicks: 2 };
  const ID = "11111111-2222-4333-8444-555555555555";
  (imported[0] as Record<string, unknown>).reproduce = { request: REQUEST, reason: null };
  (imported[0] as Record<string, unknown>).reproduction = null;
  const started: unknown[] = [];
  const linked: unknown[] = [];
  server.routes.set("POST /api/backtests", (body) => { started.push(body); return { id: "22222222-3333-4444-8555-666666666666", status: "queued" }; });
  server.routes.set(`POST /api/research-files/imported/${ID}/reproduction`, (body) => {
    linked.push(body);
    (imported[0] as Record<string, unknown>).reproduction = { backtestId: "22222222-3333-4444-8555-666666666666", status: "queued", metrics: null };
    return { linked: true };
  });
  await mount();
  fireEvent.click(button("Reproduce Backtest · MA + R:R · ETHUSDT 4h here")!);
  await settle(3);
  assert.equal(started.length, 0, "opening the settings starts nothing");
  assert.match(document.querySelector("[data-reproduce-confirm]")?.textContent ?? "", /Run this yourself, here, with the same settings: ma_rr_v9 on BTCUSDT, 1h/);
  fireEvent.click(button("Run it here")!);
  await settle(8);
  assert.deepEqual(started, [REQUEST], "an ordinary backtest of the account's own, with exactly the imported settings");
  assert.deepEqual(linked, [{ backtestId: "22222222-3333-4444-8555-666666666666" }]);
  const item = document.querySelector("[data-imported-result]")!;
  assert.match(item.textContent ?? "", /Source-generated, not reproduced here: computed by “Carol desk”/, "the import stays the source's");
  assert.match(item.querySelector("[data-reproduced-here]")?.textContent ?? "", /Independently reproduced here: your own backtest \(queued\)/);
});

test("SHARE-02: Stress analyses and recipe runs can be chosen for export", async () => {
  server.routes.set("GET /api/research-files/items", () => ({
    pineScripts: [], configs: [], backtests: [], searches: [], imported: [],
    stress: [{ id: "33333333-2222-4333-8444-555555555555", title: "Stress · MA · BTCUSDT 1h", detail: null, at: null }],
    recipes: [{ id: "bt-20261218T090000Z-0123456789ab", title: "Recipe · Optimize ma_rr_v9 15m · quick", detail: "search", at: null }],
  }));
  await mount();
  fireEvent.click(button("Choose items…")!);
  await settle();
  assert.match(document.body.textContent ?? "", /Finished Stress analyses/);
  assert.ok(screen.getByRole("checkbox", { name: "Export Recipe · Optimize ma_rr_v9 15m · quick" }));
  assert.match(document.body.textContent ?? "", /Finished recipe runs \(your own results\)/);
});

test("review L4: an imported search, Stress or recipe result says how to reproduce it, and offers no prefilled run", async () => {
  imported = [{ id: "44444444-2222-4333-8444-555555555555", kind: "stress", title: "Stress · MA · BTCUSDT 1h", summary: { windows: [], benchmark: { symbol: "BTCUSDT" } },
    source: { label: "Carol desk", exportedBy: "Carol desk", exportedAt: "2026-12-10T00:00:00.000Z", originalSource: null },
    importedAt: "2026-12-11T00:00:00.000Z", reproducedHere: false, reproduction: null,
    reproduce: { request: null, reason: "To reproduce this Stress analysis, run Stress on the same strategy, market and settings with the same benchmark." } }];
  await mount();
  const item = document.querySelector("[data-imported-result]")!;
  assert.match(item.textContent ?? "", /To reproduce this Stress analysis, run Stress/);
  assert.equal(button(/^Reproduce .* here$/), null);
});
