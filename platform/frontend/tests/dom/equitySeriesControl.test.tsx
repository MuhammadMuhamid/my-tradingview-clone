/**
 * OWNER17 CH-01, mounted: the stock legend names its price series and offers
 * the choice in place — one control, the shared `Dropdown`, the selected row
 * on the neutral chip — and a crypto or FX legend has no such control.
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { fireEvent } from "@testing-library/react";
import { assertAbsent, closeBrowser, render, resetBrowser, server, settle } from "./harness/env";
import { EquityIdentity } from "@/components/tv/EquityIdentity";
import type { EquityAdjustment } from "@/lib/equityAdjustment";

const AAPL = "instrument:v1:NASDAQ:stock:AAPL:USD:USD:cash";
const BTC = "instrument:v1:BINANCE:spot:BTC:USDT:USDT:spot";
const EURUSD = "instrument:v1:OANDA:fx_pair:EUR:USD:USD:cash";

beforeEach(() => {
  resetBrowser();
  server.routes.set(`/api/market/v1/instrument/${encodeURIComponent(AAPL)}`, () => ({
    providerId: "alpaca-us-equities", providerSymbol: "AAPL", instrument: { equity: {
      primaryListing: { mic: "XNAS" },
      marketData: { defaultFeed: "iex", feedCoverage: "single_venue", feedEntitlement: "Alpaca Basic",
        feedDelaySeconds: 0, historicalEmbargoSeconds: 900 },
      borrow: { shortable: true, status: "easy_to_borrow" } } } }));
});
after(closeBrowser);

test("the stock legend names its series and changes it from the one control", async () => {
  const chosen: EquityAdjustment[] = [];
  const view = render(<EquityIdentity symbol={AAPL} dense={false} scope="p1" adjustment="split"
    onAdjustment={(next) => chosen.push(next)} />);
  await settle();
  const root = view.container.querySelector<HTMLElement>("[data-equity-series]")!;
  assert.equal(root.getAttribute("data-equity-series"), "split");
  const control = view.container.querySelector<HTMLButtonElement>('button[aria-label="Price series"]')!;
  assert.ok(control, "the series is a control, not a label");
  assert.equal(control.textContent, "Split-adjusted");
  assert.match(control.title, /Split-adjusted · IEX/);
  assert.match(root.textContent ?? "", /NASDAQ·REG·Split-adjusted·IEX · single exchange/);
  assert.equal(view.container.querySelectorAll('button[aria-haspopup="listbox"]').length, 1, "one control");

  fireEvent.click(control);
  await settle();
  const listbox = view.baseElement.querySelector<HTMLElement>('[role="listbox"][aria-label="Price series"]')!;
  assert.ok(listbox.classList.contains("tvc-menu"), "the shared menu grammar");
  const options = [...listbox.querySelectorAll<HTMLElement>('[role="option"]')];
  assert.deepEqual(options.map((o) => o.textContent), ["Raw", "Split-adjusted", "Dividend-adjusted", "Split + dividend adjusted"]);
  const selected = options.filter((o) => o.getAttribute("aria-selected") === "true");
  assert.deepEqual(selected.map((o) => o.textContent), ["Split-adjusted"]);
  // Selection is the neutral chip (`.tvc-menu-row[aria-selected]`), never an accent fill.
  for (const option of options) assert.doesNotMatch(option.className, /accent/);
  assert.match(options[0]!.title, /what orders and alerts use/);

  fireEvent.click(options[0]!);
  assert.deepEqual(chosen, ["raw"]);
});

test("the details state the series the chart draws and what strategy tests read", async () => {
  const view = render(<EquityIdentity symbol={AAPL} dense={false} adjustment="raw" onAdjustment={() => {}} />);
  await settle();
  fireEvent.click(view.container.querySelector<HTMLButtonElement>('button[aria-expanded][title*="adjustment details"]')!);
  const details = view.container.querySelector<HTMLElement>('section[aria-label="STOCK market details"]')!;
  assert.match(details.textContent ?? "", /AdjustmentRAW · execution-compatible/);
  assert.match(details.textContent ?? "", /Strategy tests readSplit-adjusted · regular session/);
  assert.match(details.textContent ?? "", /a step with no reported action stays in the series/);
  const control = view.container.querySelector<HTMLButtonElement>('button[aria-label="Price series"]')!;
  assert.match(control.title, /Strategy tests read split-adjusted bars/);
});

test("a small pane keeps the series name even when it drops the venue and feed", async () => {
  const view = render(<EquityIdentity symbol={AAPL} dense adjustment="split" onAdjustment={() => {}} />);
  await settle();
  assertAbsent(view.container.querySelector('[aria-label="Equity market-data semantics"]'), "the full status line");
  assert.equal(view.container.querySelector('button[aria-label="Price series"]')?.textContent, "Split-adjusted");
});

test("crypto and FX legends have no series control", async () => {
  for (const symbol of [BTC, EURUSD]) {
    const view = render(<EquityIdentity symbol={symbol} dense={false} adjustment="split" onAdjustment={() => {}} />);
    await settle();
    assertAbsent(view.container.querySelector('button[aria-label="Price series"]'), `${symbol} series control`);
    assertAbsent(view.container.querySelector("[data-equity-identity]"), `${symbol} equity identity`);
    view.unmount();
  }
});

test("review M2: drawings placed on another series are said beside the control, with that series one click away", async () => {
  const chosen: EquityAdjustment[] = [];
  const view = render(<EquityIdentity symbol={AAPL} dense={false} adjustment="split"
    onAdjustment={(next) => chosen.push(next)} drawingMismatch={{ series: "raw", count: 3 }} />);
  await settle();
  const note = view.container.querySelector<HTMLElement>("[data-drawing-series-note]")!;
  assert.ok(note, "the note is drawn");
  assert.match(note.textContent ?? "", /3 drawings were placed on raw prices/);
  assert.match(note.title, /drawings are not rescaled/);
  const back = [...note.querySelectorAll("button")].find((b) => b.textContent === "Show Raw")!;
  fireEvent.click(back);
  assert.deepEqual(chosen, ["raw"]);
  // Review L6: the status line holding the control is a group, not a live region.
  assert.equal(view.container.querySelector('[aria-label="Equity market-data semantics"]')?.getAttribute("role"), "group");
  assertAbsent(view.container.querySelector('[role="status"] button[aria-label="Price series"]'), "a control inside a live region");
});

test("review M2: no note when the drawings are on the series the pane draws", async () => {
  const view = render(<EquityIdentity symbol={AAPL} dense={false} adjustment="raw" onAdjustment={() => {}} drawingMismatch={null} />);
  await settle();
  assertAbsent(view.container.querySelector("[data-drawing-series-note]"), "drawing series note");
});
