/**
 * R23 C1: the Technicals view, mounted against the fixture server — the groups
 * and their counts, all 26 rows with values and actions, the pivot table with
 * its basis, the timeframe switch (one request per new timeframe, none on
 * return), the forming-bar preview, and the rail cell that opens it.
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { fireEvent, screen, within } from "@testing-library/react";
import { closeBrowser, compactSeries, render, resetBrowser, server, settle } from "./harness/env";
import { TechnicalsView } from "@/components/technicals/TechnicalsView";
import { clearTechnicalsMemo } from "@/lib/useTechnicals";

const H = 3_600_000;
const D = 86_400_000;

beforeEach(() => {
  resetBrowser();
  clearTechnicalsMemo();
  server.setCandles("BTCUSDT", "1h", compactSeries(1000, { intervalMs: H, base: 100 }));
  server.setCandles("BTCUSDT", "4h", compactSeries(1000, { intervalMs: 4 * H, base: 100 }));
  server.setCandles("BTCUSDT", "1d", compactSeries(1200, { intervalMs: D, base: 100 }));
});
after(closeBrowser);

test("ratings, counts, 26 rows and the pivot table render for the chart's timeframe", async () => {
  const view = render(<TechnicalsView symbol="BTCUSDT" defaultTimeframe="1h" />);
  await settle(8);
  const root = view.getByTestId("technicals-view");
  assert.equal(within(root).getByRole("button", { name: "1h" }).getAttribute("aria-pressed"), "true");
  const groups = view.getByTestId("technicals-groups");
  for (const label of ["Oscillators rating", "Summary rating", "Moving averages rating"]) {
    assert.ok(within(groups).getByLabelText(label));
  }
  assert.match(view.getByTestId("technicals-summary").textContent ?? "",
    /^(Strong Sell|Sell|Neutral|Buy|Strong Buy)$/);
  const tables = within(root).getAllByRole("table");
  const osc = tables.find((t) => /Oscillators/.test(t.querySelector("caption")?.textContent ?? ""))!;
  const ma = tables.find((t) => /Moving averages/.test(t.querySelector("caption")?.textContent ?? ""))!;
  assert.equal(within(osc).getAllByRole("rowheader").length, 11);
  assert.equal(within(ma).getAllByRole("rowheader").length, 15);
  assert.ok(within(ma).getByText("Simple Moving Average (200)"));
  assert.ok(within(osc).getByText("Ultimate Oscillator (7, 14, 28)"));
  // 1h → weekly pivots (documented Auto), from a completed week.
  assert.match(view.getByTestId("pivot-basis").textContent ?? "", /^Weekly pivots from the last completed weekly bar/);
  assert.ok(within(root).getByRole("columnheader", { name: "Camarilla" }));
  assert.ok(within(root).getByRole("columnheader", { name: "DM" }));
  assert.match(view.getByTestId("technicals-asof").textContent ?? "", /^Closed 1h bar/);
  assert.ok(server.callsTo("interval=1h").length >= 1);
  assert.ok(server.callsTo("interval=1W").length >= 1, "pivot period loaded");
});

test("switching timeframe loads that timeframe once; returning reuses it", async () => {
  const view = render(<TechnicalsView symbol="BTCUSDT" defaultTimeframe="1h" />);
  await settle(8);
  const before1h = server.callsTo("interval=1h&").length;
  fireEvent.click(view.getByRole("button", { name: "4h" }));
  await settle(8);
  assert.ok(server.callsTo("interval=4h&").length >= 1);
  assert.match(view.getByTestId("technicals-asof").textContent ?? "", /4h bar/);
  fireEvent.click(view.getByRole("button", { name: "1h" }));
  await settle(8);
  assert.equal(server.callsTo("interval=1h&").length, before1h, "no refetch on return");
  assert.match(view.getByTestId("technicals-asof").textContent ?? "", /1h bar/);
});

test("the forming bar is opt-in and labelled as a preview", async () => {
  const view = render(<TechnicalsView symbol="BTCUSDT" defaultTimeframe="1h" />);
  await settle(8);
  const box = screen.getByRole("checkbox", { name: /Forming bar/ });
  fireEvent.click(box);
  await settle();
  assert.match(view.getByTestId("technicals-asof").textContent ?? "", /^Forming \(preview\) 1h bar/);
});

test("too little history withholds the summary instead of calling it neutral", async () => {
  server.setCandles("BTCUSDT", "1h", compactSeries(120, { intervalMs: H, base: 100 }));
  const view = render(<TechnicalsView symbol="BTCUSDT" defaultTimeframe="1h" />);
  await settle(8);
  assert.equal(view.getByTestId("technicals-summary").textContent, "Withheld");
  assert.match(view.getByTestId("technicals-view").textContent ?? "", /needs at least 200/);
});

test("R25 wide workspace: three gauges (summary centre), counts that add up, side-by-side tables, pivots below, method collapsed", async () => {
  const view = render(<TechnicalsView symbol="BTCUSDT" defaultTimeframe="1h" variant="wide" />);
  await settle(8);
  const root = view.getByTestId("technicals-view");
  const gauges = [...root.querySelectorAll<HTMLElement>("[data-rating-gauge]")];
  assert.deepEqual(gauges.map((g) => g.getAttribute("data-rating-gauge")), ["Oscillators", "Summary", "Moving averages"]);
  const n = (g: HTMLElement, k: string) => Number(within(g).getByText(k, { selector: "dt" }).nextElementSibling!.textContent);
  for (const k of ["sell", "neutral", "buy"]) {
    assert.equal(n(gauges[1]!, k), n(gauges[0]!, k) + n(gauges[2]!, k), `summary ${k} = oscillators + moving averages`);
  }
  assert.match(gauges[1]!.querySelector("svg")!.getAttribute("aria-label") ?? "", /^Summary: (Strong Sell|Sell|Neutral|Buy|Strong Buy), score -?\d\.\d\d on −1 to \+1$/);
  assert.ok(gauges[1]!.querySelector("[data-gauge-needle]"), "a complete rating has a needle");
  // Tables: Name · Settings · Value · Action; 11 + 15 rows; settings split out of the name.
  const osc = within(root).getByRole("region", { name: "Oscillators" });
  const ma = within(root).getByRole("region", { name: "Moving averages" });
  assert.deepEqual(within(osc).getAllByRole("columnheader").map((h) => h.textContent), ["Name", "Settings", "Value", "Action"]);
  assert.equal(within(osc).getAllByRole("rowheader").length, 11);
  assert.equal(within(ma).getAllByRole("rowheader").length, 15);
  const rsi = within(osc).getByRole("rowheader", { name: "Relative Strength Index" }).closest("tr")!;
  assert.equal(rsi.querySelectorAll("td")[0]!.textContent, "14");
  // Pivots come after both tables, as their own section.
  const pivots = within(root).getByRole("region", { name: "Pivot points" });
  assert.ok(ma.compareDocumentPosition(pivots) & Node.DOCUMENT_POSITION_FOLLOWING);
  assert.ok(within(pivots).getByRole("columnheader", { name: "DeMark" }));
  // Method: collapsed, one essential qualification visible.
  const method = view.getByTestId("technicals-method") as HTMLDetailsElement;
  assert.equal(method.open, false);
  assert.match(root.querySelector("[data-technicals-qualification]")!.textContent ?? "", /mean of the two groups/);
});
