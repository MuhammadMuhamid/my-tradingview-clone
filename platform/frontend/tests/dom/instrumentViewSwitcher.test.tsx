/**
 * R24 B: the instrument view switcher beside the symbol, and the in-chart
 * view host — labelled with the active view, keyboard operable, unavailable
 * views inert with their reason, the host following the instrument it is
 * given (a symbol change never shows the previous instrument).
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { useState } from "react";
import { fireEvent, screen } from "@testing-library/react";
import { closeBrowser, compactSeries, render, resetBrowser, server, settle } from "./harness/env";
import { providerSymbolOf } from "./harness/market";
import { InstrumentViewSwitcher } from "@/components/analysis/InstrumentViewSwitcher";
import { InstrumentViewHost } from "@/components/analysis/InstrumentViewHost";
import { clearTechnicalsMemo } from "@/lib/useTechnicals";
import { clearSectionMemo } from "@/components/analysis/useSectionLoad";
import type { InstrumentViewId } from "@/lib/analysis/workspace";

const SOL = "instrument:v1:COINBASE:spot:SOL:USDT:USDT:spot";
const AAPL = "instrument:v1:NASDAQ:stock:AAPL:USD:USD:cash";

beforeEach(() => {
  resetBrowser(); clearTechnicalsMemo(); clearSectionMemo();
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
  for (const group of ["Chart", "Fundamentals", "Analysis"]) assert.ok(screen.getByRole("group", { name: group }));
  const checked = menu.querySelectorAll('[aria-checked="true"]');
  assert.equal(checked.length, 1);
  assert.equal(checked[0]!.getAttribute("data-view"), "chart");
  assert.equal(menu.querySelector('[data-view="fundamentals"]')!.textContent, "Asset facts");
  // Unavailable rows say why, are announced, and do nothing.
  const network = menu.querySelector<HTMLElement>('[data-view="network"]')!;
  assert.equal(network.getAttribute("aria-disabled"), "true");
  assert.match(network.textContent ?? "", /No on-chain data provider connected/);
  assert.ok(document.getElementById(network.getAttribute("aria-describedby")!));
  fireEvent.click(network);
  assert.ok(screen.getByRole("menu"), "an unavailable view keeps the menu open, opening nothing");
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

function HostOnly({ symbol, v }: { symbol: string; v: Exclude<InstrumentViewId, "chart"> }) {
  return <div className="ts-app relative"><InstrumentViewHost symbol={symbol} interval="1h" view={v} onView={() => {}} /></div>;
}
