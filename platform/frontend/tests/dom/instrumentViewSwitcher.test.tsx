/**
 * R24 B: the instrument view switcher beside the symbol, and the in-chart
 * view host — labelled with the active view, keyboard operable, unavailable
 * views inert with their reason, the host following the instrument it is
 * given (a symbol change never shows the previous instrument).
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { useState } from "react";
import { fireEvent, screen, within } from "@testing-library/react";
import { closeBrowser, compactSeries, render, resetBrowser, server, settle } from "./harness/env";
import { providerSymbolOf } from "./harness/market";
import { InstrumentViewSwitcher } from "@/components/analysis/InstrumentViewSwitcher";
import { InstrumentViewHost } from "@/components/analysis/InstrumentViewHost";
import { clearTechnicalsMemo } from "@/lib/useTechnicals";
import { clearSectionMemo } from "@/components/analysis/useSectionLoad";
import { clearViewContextCache } from "@/lib/analysis/useViewContext";
import type { InstrumentViewId } from "@/lib/analysis/workspace";

const SOL = "instrument:v1:COINBASE:spot:SOL:USDT:USDT:spot";
const AAPL = "instrument:v1:NASDAQ:stock:AAPL:USD:USD:cash";

beforeEach(() => {
  resetBrowser(); clearTechnicalsMemo(); clearSectionMemo(); clearViewContextCache();
  for (const id of [SOL, AAPL]) {
    server.setCandles(providerSymbolOf(id)!, "1h", compactSeries(1000, { intervalMs: 3_600_000, base: id === SOL ? 60 : 300 }));
    server.setCandles(providerSymbolOf(id)!, "1d", compactSeries(60, { intervalMs: 86_400_000, base: id === SOL ? 60 : 300 }));
  }
});
after(closeBrowser);

function Harness({ symbol }: { symbol: string }) {
  const [view, setView] = useState<InstrumentViewId>("chart");
  return (
    <div className="ts-app">
      <InstrumentViewSwitcher symbol={symbol} view={view} onView={setView} />
      <div data-chart-stays-mounted="">chart</div>
      {view !== "chart" && <InstrumentViewHost symbol={symbol} interval="1h" view={view} onView={setView} />}
    </div>
  );
}

test("the switcher is labelled with the active view, groups its rows and marks the active one", async () => {
  render(<Harness symbol={SOL} />);
  const button = screen.getByRole("button", { name: /Instrument view — Chart of SOLUSDT/ });
  fireEvent.click(button);
  const menu = screen.getByRole("menu", { name: /Views of SOLUSDT/ });
  for (const group of ["Chart", "Fundamentals", "Analysis"]) assert.ok(within(menu).getByRole("group", { name: group }));
  const checked = menu.querySelectorAll('[aria-checked="true"]');
  assert.equal(checked.length, 1);
  assert.equal(checked[0]!.getAttribute("data-view"), "chart");
  assert.equal(menu.querySelector('[data-view="fundamentals"]')!.textContent, "Financials");
  // R25: only what SOL genuinely has is offered — no inert "Not connected" rows mixed in.
  assert.deepEqual([...menu.querySelectorAll("[data-view]")].map((el) => el.getAttribute("data-view")),
    ["chart", "fundamentals", "network", "derivatives", "social", "technicals", "seasonality", "news"]);
  assert.equal(menu.querySelector("[aria-disabled]"), null);
  assert.doesNotMatch(menu.textContent ?? "", /Not connected|Community|Ownership/);
  assert.equal(document.querySelector("[data-instrument-view-host]"), null);
});

test("choosing a view shows it over the chart; Chart returns; Escape closes the menu to its button", async () => {
  render(<Harness symbol={SOL} />);
  fireEvent.click(screen.getByRole("button", { name: /Instrument view/ }));
  fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
  assert.equal(screen.queryByRole("menu"), null);
  assert.equal(document.activeElement, screen.getByRole("button", { name: /Instrument view/ }));
  fireEvent.click(screen.getByRole("button", { name: /Instrument view/ }));
  fireEvent.click(document.querySelector('[data-view="technicals"]')!);
  await settle();
  assert.equal(screen.getByRole("button", { name: /Instrument view/ }).getAttribute("data-active-view"), "technicals");
  assert.ok(document.querySelector('[data-instrument-view-host="technicals"]'));
  assert.ok(document.querySelector("[data-chart-stays-mounted]"), "the chart is not unmounted");
  await settle(); await settle();
  assert.ok(screen.getByTestId("technicals-view").getAttribute("data-variant") === "wide");
  fireEvent.click(document.querySelector("[data-return-to-chart]")!);
  assert.equal(document.querySelector("[data-instrument-view-host]"), null);
});

test("a symbol change re-targets the open view; an inapplicable view says why for the new listing", async () => {
  const view = render(<HostOnly symbol={SOL} v="derivatives" />);
  assert.match(document.querySelector("[data-instrument-view-host]")!.getAttribute("aria-label") ?? "", /SOLUSDT/);
  view.rerender(<HostOnly symbol={AAPL} v="derivatives" />);
  const host = document.querySelector<HTMLElement>("[data-instrument-view-host]")!;
  assert.match(host.getAttribute("aria-label") ?? "", /AAPL/);
  assert.ok(host.querySelector('[data-view-unavailable="derivatives"]'));
  assert.match(host.textContent ?? "", /No equity options or single-stock futures provider/);
  assert.doesNotMatch(host.textContent ?? "", /SOLUSDT/, "nothing of the previous instrument remains");
  assert.equal(host.querySelector('[data-view-chip="fundamentals"]')!.textContent?.trim(), "Financials");
});

test("the workspace answers 'why is X not here?' from the registry, without offering X", async () => {
  render(<HostOnly symbol={SOL} v="network" />);
  const host = document.querySelector<HTMLElement>("[data-instrument-view-host]")!;
  // R26 visual parity: the pills are the Fundamentals categories this listing has (the reference's pattern) …
  assert.deepEqual([...host.querySelectorAll("[data-view-chip]")].map((el) => el.getAttribute("data-view-chip")),
    ["fundamentals", "network", "derivatives", "social"]);
  assert.equal(host.querySelector('[data-view-chip="network"]')!.getAttribute("aria-selected"), "true");
  assert.match(host.querySelector("[data-analysis-view-title]")!.textContent ?? "", /Fundamentals/);
  fireEvent.click(within(host).getByRole("button", { name: /Views not covered for SOLUSDT \(2\)/ }));
  const note = within(host).getByRole("region", { name: /Views not available for SOLUSDT/ });
  assert.deepEqual([...note.querySelectorAll("[data-coverage-view]")].map((el) => el.getAttribute("data-coverage-view")),
    ["ownership", "community"]);
  assert.match(note.textContent ?? "", /No free holder data for this asset/);
  assert.equal(note.querySelectorAll("button").length, 0, "nothing in the note opens a view");
});

test("R26 visual parity: an Analysis view has no pills — its title names it and the view menu reaches the others", async () => {
  render(<HostOnly symbol={SOL} v="technicals" />);
  const host = document.querySelector<HTMLElement>("[data-instrument-view-host]")!;
  assert.equal(host.querySelectorAll("[data-view-chip]").length, 0);
  assert.match(host.querySelector("[data-analysis-view-title]")!.textContent ?? "", /Technicals/);
  assert.equal(document.activeElement, host.querySelector("[data-analysis-title]"), "focus starts on the view's title, not a ringed tab");
});

test("review G1-2: when the server does not verify the listing's asset, Financials and Derivatives are not offered", async () => {
  server.routes.set(`GET /api/market/v1/analysis/identity/${encodeURIComponent(SOL)}`, () => ({
    instrumentId: SOL, crypto: { ok: false, code: "no_verified_identity", reason: "not mapped" } }));
  render(<Harness symbol={SOL} />);
  await settle(4);
  fireEvent.click(screen.getByRole("button", { name: /Instrument view/ }));
  const menu = screen.getByRole("menu");
  assert.deepEqual([...menu.querySelectorAll("[data-view]")].map((el) => el.getAttribute("data-view")),
    ["chart", "technicals", "seasonality"]);
  assert.equal(server.callsTo("/analysis/identity/").length, 1, "one static identity read");
  assert.equal(server.callsTo("/analysis/crypto/").length, 0, "no reference-facts read to decide the menu");
});

function HostOnly({ symbol, v }: { symbol: string; v: Exclude<InstrumentViewId, "chart"> }) {
  return <div className="ts-app relative"><InstrumentViewHost symbol={symbol} interval="1h" view={v} onView={() => {}} /></div>;
}
