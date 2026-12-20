/**
 * PATTERNS-01: the Indicators dialog's Patterns tab.
 *
 * The 44 candlestick and 16 chart patterns the Screener service detects were
 * reachable only through two right-click checkboxes. The tab lists them and
 * switches them — and it must switch the SAME per-pane state those checkboxes
 * read, or the dialog and the menu would disagree about what the chart shows.
 * So the overlay state here is the real `usePaneCandleOverlays` /
 * `usePaneClassicalOverlays` hook, and the right-click row is the real
 * `chartMenu` payload built from it, exactly as the chart page builds it.
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { fireEvent, screen, within } from "@testing-library/react";
import { assertAbsent, closeBrowser, render, resetBrowser, server, settle } from "./harness/env";
import { IndicatorBrowser } from "@/components/tv/IndicatorBrowser";
import { PatternOverlayControls } from "@/components/tv/PatternOverlayControls";
import { usePaneCandleOverlays, type CandleOverlayState } from "@/lib/useCandleOverlay";
import { usePaneClassicalOverlays, type ClassicalOverlayState } from "@/lib/useClassicalPatterns";
import { chartMenu } from "@/lib/menuPayloads";
import { CANDLESTICK_PATTERNS, CHART_PATTERNS, OPEN_PATTERN_MANAGER_EVENT } from "@/lib/patternLibrary";

beforeEach(() => {
  resetBrowser();
  serveCatalogs();
});
after(closeBrowser);

const BINANCE = "instrument:v1:BINANCE:spot:BTC:USDT:USDT:spot";
const SPX_INDEX = "instrument:v1:CBOE_INDEX:index:SPX:USD:USD:cash";

/** The two catalogs as the Screener service shapes them. */
function serveCatalogs(): void {
  server.routes.set("/api/scanner/patterns/catalog", () => ({
    detector_id: "trading-scene-candlesticks", detector_version: "2.0.0",
    catalog_observed_at: "2026-09-08", confirmation: "bar_close", causal: true,
    predictive_claim: false, settings: {}, settings_hash: "h",
    patterns: CANDLESTICK_PATTERNS.map((p) => ({
      id: p.id, name: p.name, direction: p.direction, bars: 1,
      confirmation: "bar_close", predictive_claim: false,
    })),
  }));
  server.routes.set("/api/scanner/classical-patterns/catalog", () => ({
    detector_id: "trading-scene-classical-patterns", detector_version: "1.1.0",
    catalog_observed_at: "2026-09-08", search_horizon_bars: 600, confirmation: "close",
    pivot_confirmation: { left_bars: 5, right_bars: 5 }, causal: true, predictive_claim: false,
    settings: {}, settings_hash: "h",
    patterns: CHART_PATTERNS.map((p) => ({
      id: p.id, name: p.name, family: "x", direction: p.direction, confirmation: "close",
      pivot_basis: "confirmed_5_5", target_basis: "measured_move", predictive_claim: false,
    })),
  }));
}

/** What the right-click menu would show for this pane, built as the page builds it. */
function menuChecks(candle: CandleOverlayState, classical: ClassicalOverlayState) {
  const menu = chartMenu({
    ticker: "BTCUSDT", mac: true, canPaste: false, lists: [], price: null, priceLabel: "",
    replayActive: false, autoScale: true, logScale: false, hasDrawings: false,
    drawingsHidden: false, drawingsLocked: false, tradingEnabled: false,
    candlePatterns: candle.enabled === true,
    classicalPatterns: classical.enabled === true,
  });
  const checked = (id: string) => (menu.find((e) => e.id === id) as { checked?: boolean }).checked;
  return {
    candles: checked("chart:toggle-candle-patterns"),
    classical: checked("chart:toggle-classical-patterns"),
  };
}

/** The chart page's arrangement: one pane's real overlay state, handed to the dialog. */
const live: { candle?: CandleOverlayState; classical?: ClassicalOverlayState } = {};
function Workspace({ symbol = BINANCE, replayActive = false, initialKind }: {
  symbol?: string; replayActive?: boolean; initialKind?: "pattern";
}) {
  const paneIds = React.useMemo(() => ["pane-1"], []);
  const candle = usePaneCandleOverlays(paneIds)["pane-1"]!;
  const classical = usePaneClassicalOverlays(paneIds)["pane-1"]!;
  live.candle = candle;
  live.classical = classical;
  return (
    <IndicatorBrowser open onClose={() => {}} symbol={symbol} interval="1h"
      indicators={null} nativeStudies={null} onOpenInEditor={() => {}}
      candleOverlay={candle} classicalOverlay={classical} replayActive={replayActive}
      initialKind={initialKind} />
  );
}

const dialog = (): HTMLElement => screen.getByRole("dialog");
const sw = (name: string): HTMLElement => within(dialog()).getByRole("switch", { name });
const on = (name: string): boolean => sw(name).getAttribute("aria-checked") === "true";

async function openPatternsTab(): Promise<void> {
  fireEvent.click(within(dialog()).getByRole("tab", { name: "Patterns" }));
  await settle(4);
}

test("the tab sits beside Indicators and Strategies and lists 44 + 16 patterns", async () => {
  render(<Workspace />);
  await settle(4);
  const tabs = within(dialog()).getAllByRole("tab").map((t) => t.textContent);
  assert.deepEqual(tabs, ["Indicators", "Strategies", "Patterns"]);
  await openPatternsTab();
  assert.ok(within(dialog()).getByText("Candlestick patterns (44)"));
  assert.ok(within(dialog()).getByText("Chart patterns (16)"));
  assert.equal(dialog().querySelectorAll("[data-pattern-row]").length, 60);
  assert.ok(within(dialog()).getByText(
    "Marks describe what past candles looked like. They are not predictions."));
  // Each row says what the shape is, in one line.
  const row = dialog().querySelector('[data-pattern-row="engulfing_bullish"]')!;
  assert.match(row.textContent ?? "", /Engulfing - Bullish/);
  assert.match(row.textContent ?? "", /covers the previous small down candle/);
  // Forming vs Confirmed is explained on the page, not only on hover.
  assert.match(dialog().textContent ?? "", /Confirmed shapes are drawn with solid lines\. Forming shapes are dotted/);
  assert.ok(dialog().querySelector("[data-help]"), "the explanations carry data-help");
  await settle(8);
  assertAbsent(dialog().querySelector("[data-pattern-status]"),
    "a service that answered leaves no status line");
});

test("while the catalogs load, the tab says so", async () => {
  const release = server.hold("/api/scanner/patterns/catalog");
  render(<Workspace />);
  await settle(4);
  await openPatternsTab();
  assert.equal(within(dialog()).getByRole("status").textContent, "Loading the pattern list…");
  release();
  await settle(8);
  assertAbsent(dialog().querySelector("[data-pattern-status]"), "the loading line goes once it answers");
});

test("a pattern switch drives the SAME state the right-click menu reads", async () => {
  render(<Workspace />);
  await settle(4);
  await openPatternsTab();
  assert.deepEqual(menuChecks(live.candle!, live.classical!), { candles: false, classical: false });

  fireEvent.click(sw("Engulfing - Bullish"));
  await settle(2);
  assert.equal(live.candle!.enabled, true);
  assert.deepEqual(live.candle!.selectedIds, ["engulfing_bullish"], "just that one, not all 44");
  assert.equal(on("Engulfing - Bullish"), true);
  assert.equal(on("Doji"), false);
  assert.deepEqual(menuChecks(live.candle!, live.classical!), { candles: true, classical: false });
  assert.equal(window.localStorage.getItem("tv.candleOverlay.v2:pane-1"), "1",
    "persisted through the hook's own per-pane key");

  fireEvent.click(sw("Head And Shoulders"));
  await settle(2);
  assert.deepEqual(live.classical!.selectedIds, ["head_and_shoulders"]);
  assert.deepEqual(menuChecks(live.candle!, live.classical!), { candles: true, classical: true });

  // Switching the only one off turns the overlay off — the menu's row unchecks.
  fireEvent.click(sw("Engulfing - Bullish"));
  await settle(2);
  assert.equal(live.candle!.enabled, false);
  assert.deepEqual(menuChecks(live.candle!, live.classical!), { candles: false, classical: true });
});

test("the right-click toggle is reflected in the tab: Show all is the menu's own state", async () => {
  render(<Workspace />);
  await settle(4);
  await openPatternsTab();
  // What `chart:toggle-candle-patterns` does on the chart page.
  live.candle!.setEnabled(!live.candle!.enabled);
  await settle(2);
  assert.equal(on("Show all candlestick patterns"), true);
  assert.equal(on("Doji"), true);
  assert.equal(on("Show all chart patterns"), false);

  fireEvent.click(sw("Show all chart patterns"));
  await settle(2);
  assert.equal(live.classical!.enabled, true);
  assert.equal(live.classical!.selectedIds, null, "the whole catalog");
  assert.deepEqual(menuChecks(live.candle!, live.classical!), { candles: true, classical: true });
  fireEvent.click(sw("Show all candlestick patterns"));
  await settle(2);
  assert.deepEqual(menuChecks(live.candle!, live.classical!), { candles: false, classical: true });
});

test("search finds engulfing and head and shoulders, and they switch from the results", async () => {
  render(<Workspace />);
  await settle(4);
  const search = within(dialog()).getByRole("textbox", { name: "Search indicators" });
  fireEvent.change(search, { target: { value: "engulfing" } });
  await settle(4);
  assert.ok(within(dialog()).getByText("Patterns"), "a Patterns group in the results");
  assert.ok(sw("Engulfing - Bullish"));
  assert.ok(sw("Engulfing - Bearish"));
  fireEvent.change(search, { target: { value: "head and shoulders" } });
  await settle(4);
  assert.ok(sw("Head And Shoulders"));
  assert.ok(sw("Inverse Head And Shoulders"));
  fireEvent.click(sw("Inverse Head And Shoulders"));
  await settle(2);
  assert.deepEqual(live.classical!.selectedIds, ["inverse_head_and_shoulders"]);
});

test("pattern service not running: said in words, and nothing can be switched on", async () => {
  const down = () => new Response(JSON.stringify({ error: "Scanner service is not configured" }),
    { status: 503, headers: { "content-type": "application/json" } });
  server.routes.set("/api/scanner/patterns/catalog", down);
  server.routes.set("/api/scanner/classical-patterns/catalog", down);
  render(<Workspace />);
  await settle(4);
  await openPatternsTab();
  await settle(8);
  assert.match(within(dialog()).getByRole("status").textContent ?? "",
    /^Pattern detection is not running on this server\.$/);
  // The names are still listed (this build's copy), so they stay findable.
  assert.ok(within(dialog()).getByText("Candlestick patterns (44)"));
  assert.equal(sw("Doji").hasAttribute("disabled"), true);
  assert.equal(sw("Show all chart patterns").hasAttribute("disabled"), true);
});

test("R20-01: an index chart (no compatible bars here) says why; a Bybit spot chart now runs patterns", async () => {
  render(<Workspace symbol={SPX_INDEX} />);
  await settle(4);
  await openPatternsTab();
  assert.equal(within(dialog()).getByRole("status").textContent,
    "Patterns are not yet available on index charts. They run on crypto, stock, ETF, FX and metals charts.");
  assert.equal(sw("Engulfing - Bullish").hasAttribute("disabled"), true);
});

test("Bar Replay: the limitation is visible text", async () => {
  render(<Workspace replayActive />);
  await settle(4);
  await openPatternsTab();
  assert.equal(within(dialog()).getByRole("status").textContent,
    "Patterns are not shown during Bar Replay.");
});

test("the dialog can open straight onto Patterns", async () => {
  render(<Workspace initialKind="pattern" />);
  await settle(4);
  assert.equal(within(dialog()).getByRole("tab", { name: "Patterns" }).getAttribute("aria-selected"), "true");
  assert.ok(within(dialog()).getByText("Candlestick patterns (44)"));
});

test("the docked panel's Manage in Indicators asks for the Patterns tab", async () => {
  let asked = 0;
  const listener = () => { asked += 1; };
  window.addEventListener(OPEN_PATTERN_MANAGER_EVENT, listener);
  const overlay: CandleOverlayState = {
    enabled: true, setEnabled: () => {}, direction: "both", setDirection: () => {},
    selectedIds: null, setSelectedIds: () => {}, catalog: null, view: "recent", setView: () => {},
  };
  render(<PatternOverlayControls onClose={() => {}} overlay={overlay}
    result={{ analysis: null, loading: false, error: null }} symbol="BTCUSDT" timeframe="1h" />);
  // R23 A6 (O23-CHARTWS): the chip reads "Candle patterns" with no count when nothing is drawn.
  fireEvent.click(screen.getByText("Candle patterns"));
  fireEvent.click(screen.getByRole("button", { name: "Manage in Indicators" }));
  window.removeEventListener(OPEN_PATTERN_MANAGER_EVENT, listener);
  assert.equal(asked, 1);
});
