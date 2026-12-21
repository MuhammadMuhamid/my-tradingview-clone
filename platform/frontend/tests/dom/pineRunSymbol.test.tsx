/*
 * The Pine editor's RUN path, driven the way a person drives it.
 *
 * Phase 3D found `Add to chart` dead in ordinary use: the editor posted the
 * pane's canonical `instrument:v1:…` id to `/api/pine/run`, whose contract is
 * `assertSymbol` — `/^[A-Z0-9]{2,24}$/` in `backend/src/data/binanceRest.ts`
 * — so every run on an ordinary chart answered 400 `invalid symbol`. The raw
 * provider string was then printed on the console row BESIDE `no errors`, so
 * the surface said the script compiled cleanly and showed a provider failure
 * as page copy, at the same time, about the same action.
 *
 * This is the same canonical-id leak class Phase 3C closed for the pattern
 * overlays and Positions & Orders, and the same reduction closes it. The
 * existing Pine tests hand the harness a bare `SOLUSDT`, which is why none of
 * them could see it — so this fixture runs the pane on the canonical id the
 * symbol search actually writes.
 *
 * The fixture server has no `/api/pine/run` route, so the run fails at the
 * transport either way. That is deliberate: it lets one mount prove both
 * halves — the symbol the editor SENDS, and what the console says when a run
 * comes back with nothing.
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { fireEvent, screen } from "@testing-library/react";
import { assertAbsent, closeBrowser, compactSeries, resetBrowser, server, settle } from "./harness/env";
import { mountChart } from "./harness/chart";
import { CANONICAL, idFor } from "./harness/market";
import { createWorkspace, WORKSPACE_STORAGE_KEY } from "@/lib/workspace";

/** The run route's own gate, copied from the backend it has to satisfy. */
const RUN_SYMBOL = /^[A-Z0-9]{2,24}$/;

beforeEach(() => {
  resetBrowser();
  server.setDefaultCandles(compactSeries(600));
});
after(closeBrowser);

/** Opens the bottom workstation and selects the Pine Editor tab. */
async function openPineEditor(): Promise<void> {
  fireEvent.click(screen.getAllByRole("button", { name: /go to another part of the application/ })[0]!);
  await settle();
  fireEvent.click(screen.getByRole("menuitem", { name: /Workstation dock — Positions & Orders, Strategy Tester, Pine Editor/ }));
  await settle();
  const tab = screen.getByRole("tab", { name: /Pine Editor/ });
  if (tab.getAttribute("aria-selected") !== "true") {
    fireEvent.click(tab);
    await settle();
  }
}

/** A returning user whose pane holds the canonical id the search writes. */
function paneOnCanonicalId(): void {
  window.localStorage.setItem(WORKSPACE_STORAGE_KEY, JSON.stringify(
    createWorkspace({ symbol: CANONICAL.BTCUSDT!, interval: "1h" }),
  ));
}

test("Add to chart asks the run route for a symbol that route accepts", async () => {
  paneOnCanonicalId();
  await mountChart();
  assert.match(
    JSON.parse(window.localStorage.getItem(WORKSPACE_STORAGE_KEY) ?? "{}").panes?.[0]?.symbol ?? "",
    /^instrument:v1:/,
    "the fixture must run the pane on a canonical id, or it cannot see the defect",
  );

  await openPineEditor();
  fireEvent.click(screen.getByRole("button", { name: /^Add to chart$/ }));
  await settle();

  const runs = server.callsTo("/api/pine/run").filter((call) => call.method === "POST");
  assert.ok(runs.length > 0, "pressing Add to chart asked the engine nothing");
  for (const call of runs) {
    const body = call.body as { symbol?: string };
    assert.match(String(body.symbol), RUN_SYMBOL,
      `the run route would refuse ${JSON.stringify(body.symbol)}`);
  }
});

test("a run that produced nothing is never reported as a clean compile", async () => {
  paneOnCanonicalId();
  await mountChart();
  await openPineEditor();

  // The debounced compile has already filled the console with its own verdict.
  await settle();
  fireEvent.click(screen.getByRole("button", { name: /^Add to chart$/ }));
  await settle();

  const console_ = screen.getByRole("button", { name: /Console/ });
  assertAbsent(
    /no errors/.test(console_.textContent ?? "") ? console_ : null,
    "the console called a run that returned nothing a clean compile",
  );
  assert.match(console_.textContent ?? "", /run failed/,
    "a failed run must be named as one");

  // And the reason the user is given is the product's own sentence, never the
  // transport's. `providerFailureCopy.test.tsx` holds the same rule for the
  // chart; the Pine console is not an exception to it.
  const panel = console_.parentElement;
  assert.ok(panel);
  assertAbsent(
    /invalid symbol|fixture server|404|400|HTTP|\bfetch\b/i.test(panel.textContent ?? "") ? panel : null,
    `the console printed a transport string as page copy: ${JSON.stringify(panel.textContent)}`,
  );
});

test("EVERY run path reduces, not just the editor's button", async () => {
  /*
   * There are two. `PineEditor.run` is the button; `runIndicator` in
   * `lib/indicators.ts` is the path that keeps an APPLIED study live on every
   * chart context change — and it is the more consequential of the two,
   * because a Pine indicator on the chart re-runs constantly.
   *
   * Only the first was reduced, so `Add to chart` succeeded and then every
   * re-run 400'd and the study rendered nothing. Live acceptance caught it:
   * one request carried `BTCUSDT` and the next carried
   * `instrument:v1:BINANCE:spot:BTC:USDT:USDT:spot`.
   *
   * Asserted by ENUMERATION rather than by naming the two known callers: a
   * third run path added later is exactly how this returns.
   */
  const { readFileSync, readdirSync, statSync } = await import("node:fs");
  const root = process.cwd();
  const files: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir)) {
      if (entry === "node_modules" || entry === ".next" || entry === "tests") continue;
      const full = `${dir}/${entry}`;
      if (statSync(full).isDirectory()) walk(full);
      else if (/\.tsx?$/.test(entry)) files.push(full);
    }
  };
  for (const dir of ["app", "components", "lib"]) walk(`${root}/${dir}`);

  const offenders: string[] = [];
  for (const file of files) {
    const source = readFileSync(file, "utf8");
    if (!/api\.runPine\(/.test(source)) continue;
    if (file.endsWith("lib/api.ts")) continue; // the definition
    // A caller must reduce at the boundary before it can send (PINE-MKT:
    // `pineRunSymbol` — a Binance Spot pair as its ticker, any other market as its id).
    if (!/pineRunSymbol/.test(source)) offenders.push(file.slice(root.length + 1));
  }
  assert.deepEqual(offenders, [],
    "these call `/api/pine/run` without `pineRunSymbol`, so a Binance Spot pair "
    + "goes as an id the store path refuses or another market never reaches its bars");
});

/** A returning user whose pane is on Coinbase — a market the Binance store has never held. */
function paneOnCoinbase(): string {
  const id = idFor("COINBASE", "BTC", "USD");
  window.localStorage.setItem(WORKSPACE_STORAGE_KEY, JSON.stringify(createWorkspace({ symbol: id, interval: "1h" })));
  return id;
}

test("PINE-MKT: on a non-Binance chart the editor runs the study with the chart's canonical id", async () => {
  const id = paneOnCoinbase();
  await mountChart();
  await openPineEditor();
  const add = screen.getByRole("button", { name: /^Add to chart$/ });
  assert.equal((add as HTMLButtonElement).disabled, false, "Add to chart is offered on a Coinbase chart");
  fireEvent.click(add);
  await settle();
  const runs = server.callsTo("/api/pine/run").filter((call) => call.method === "POST");
  assert.ok(runs.length > 0, "pressing Add to chart asked the engine nothing");
  for (const call of runs) assert.equal((call.body as { symbol?: string }).symbol, id);
  const console_ = screen.getByRole("button", { name: /Console/ }).parentElement!;
  assertAbsent(/Binance Spot candle store/.test(console_.textContent ?? "") ? console_ : null,
    "the old refusal is still printed on a chart the engine can now read");
});

test("PINE-MKT: a strategy on a non-Binance chart is refused in the product's sentence", async () => {
  server.routes.set("POST /api/pine/run", async () => new Response(JSON.stringify({
    code: "pine_strategy_binance_spot_only",
    error: "Strategy tests run on Binance Spot pairs; indicators work on this chart.",
  }), { status: 422, headers: { "content-type": "application/json" } }));
  paneOnCoinbase();
  await mountChart();
  await openPineEditor();
  fireEvent.click(screen.getByRole("button", { name: /^Add to chart$/ }));
  await settle();
  const panel = screen.getByRole("button", { name: /Console/ }).parentElement!;
  assert.match(panel.textContent ?? "",
    /Strategy tests run on Binance Spot pairs; indicators work on this chart\. Nothing was added to the chart\./);
  assertAbsent(/422|pine_strategy/.test(panel.textContent ?? "") ? panel : null, "a status code or code name is page copy");
});

test("PINE-MKT: a market unavailable here says so, never the generic sentence or the raw cause", async () => {
  server.routes.set("POST /api/pine/run", async () => new Response(JSON.stringify({
    code: "market_unavailable", error: "Needs your connection — add your free Alpaca account",
    unavailable: { kind: "not_connected", reason: "Needs your connection — add your free Alpaca account" },
  }), { status: 422, headers: { "content-type": "application/json" } }));
  paneOnCoinbase();
  await mountChart();
  await openPineEditor();
  fireEvent.click(screen.getByRole("button", { name: /^Add to chart$/ }));
  await settle();
  const panel = screen.getByRole("button", { name: /Console/ }).parentElement!;
  assert.match(panel.textContent ?? "", /Needs your connection to this market\. Nothing was added to the chart\./);
  assertAbsent(/Alpaca|422/.test(panel.textContent ?? "") ? panel : null, "the provider's string is page copy");
});

/** A compile answer whose one input names which request it belongs to. */
const compiled = (label: string) => ({
  ok: true, errors: [],
  meta: { kind: "indicator", title: label, shortTitle: label, overlay: true, format: "inherit", precision: null,
    warnings: [], inputs: [{ key: `len_${label}`, title: `${label} length`, type: "int", defval: 14 }] },
});

test("MCP R1: a busy check says so and retries; an older reply never overwrites a newer one", async () => {
  let calls = 0;
  let releaseOld: (() => void) | null = null;
  server.routes.set("POST /api/pine/compile", async (body) => {
    calls += 1;
    const source = String((body as { source?: string }).source ?? "");
    if (calls === 1) {
      return new Response(JSON.stringify({ code: "pine_busy", error: "busy" }), { status: 503, headers: { "content-type": "application/json" } });
    }
    if (source.includes("// new")) return compiled("New");
    if (source.includes("// old")) {
      await new Promise<void>((resolve) => { releaseOld = resolve; });
      return compiled("Old");
    }
    return compiled("First");
  });
  paneOnCanonicalId();
  await mountChart();
  await openPineEditor();

  await new Promise((r) => setTimeout(r, 450));
  await settle();
  const console_ = () => screen.getByRole("button", { name: /Console/ }).textContent ?? "";
  assert.match(console_(), /Checking is busy — retrying…/, "a refused check is named, not hidden under stale diagnostics");
  assert.doesNotMatch(console_(), /no errors/);
  await new Promise((r) => setTimeout(r, 1_100));
  await settle(4);
  assert.doesNotMatch(console_(), /retrying/);
  assert.ok(screen.getByText("First length"), "the retry filled the console");

  const editor = document.querySelector("textarea[data-owns-keys]") as HTMLTextAreaElement;
  fireEvent.change(editor, { target: { value: `${editor.value}\n// old` } });
  await new Promise((r) => setTimeout(r, 450));
  await settle();
  assert.ok(releaseOld, "the older check is in flight");
  fireEvent.change(editor, { target: { value: `${editor.value}\n// new` } });
  await new Promise((r) => setTimeout(r, 450));
  await settle(4);
  (releaseOld as unknown as () => void)();
  await settle(4);
  assert.ok(screen.getByText("New length"));
  assert.equal(screen.queryByText("Old length"), null, "the superseded reply was dropped");
});
