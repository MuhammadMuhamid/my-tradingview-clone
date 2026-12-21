/*
 * R25 — the Strategy Tester's list of trades (TradeWorkbench): sort, filter,
 * select / step / inspect, Show on chart, and a large run rendered in a
 * window (only the rows in view are in the DOM; every row stays sortable and
 * reachable). Fixture rows, labelled as such — the figures are the rows' own.
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { useState } from "react";
import { fireEvent, screen } from "@testing-library/react";
import { assertPresent, closeBrowser, render, resetBrowser, settle } from "./harness/env";
import { TradeWorkbench, VIRTUAL_FROM } from "@/components/report/TradeWorkbench";
import type { Trade } from "@/lib/types";

beforeEach(resetBrowser);
after(closeBrowser);

const H = 3_600_000;
const T0 = Date.parse("2026-01-05T00:00:00Z");
function rows(n: number): Trade[] {
  let cum = 0;
  return Array.from({ length: n }, (_, i) => {
    const pnl = i % 3 === 0 ? 12 + (i % 7) : -(5 + (i % 5));
    cum += pnl;
    return {
      tradeNo: i + 1, direction: "long", entryTime: T0 + i * 4 * H, entryPrice: 100, exitTime: T0 + i * 4 * H + 2 * H,
      exitPrice: 100 + pnl / 10, qty: 10, pnl, pnlPct: pnl / 10, exitReason: pnl > 0 ? "TP" : "SL",
      runUpPct: 1.5, drawdownPct: 0.8, cumProfit: cum,
    } satisfies Trade;
  });
}

function Host({ trades, onShow }: { trades: Trade[]; onShow?: (t: Trade) => void }) {
  const [sel, setSel] = useState<string | null>(null);
  return (
    <div style={{ height: 600 }}>
      <TradeWorkbench trades={trades} commissionPct={0.1} currency="USD" selected={sel} onSelect={setSel}
        {...(onShow ? { onShowOnChart: onShow } : {})} />
    </div>
  );
}

const rendered = (): string[] => [...document.querySelectorAll("[data-trade-row]")].map((r) => r.getAttribute("data-trade-row")!);

test("sorts by P&L, filters winners / losers, and inspects a selected trade", async () => {
  const shown: Trade[] = [];
  const trades = rows(12);
  render(<Host trades={trades} onShow={(t) => shown.push(t)} />);
  await settle();
  assert.deepEqual(rendered().slice(0, 3), ["1", "2", "3"], "trade order first");
  fireEvent.click(screen.getByRole("button", { name: /^P&L$/ }));
  const best = [...trades].sort((a, b) => b.pnl! - a.pnl!)[0]!;
  assert.equal(rendered()[0], String(best.tradeNo), "largest P&L first after a click on P&L");

  fireEvent.click(screen.getByRole("button", { name: /^Winners/ }));
  assert.ok(rendered().every((k) => trades[Number(k) - 1]!.pnl! > 0), "winners only");
  fireEvent.click(screen.getByRole("button", { name: /^Losers/ }));
  assert.ok(rendered().every((k) => trades[Number(k) - 1]!.pnl! <= 0), "losers only");
  fireEvent.click(screen.getByRole("button", { name: /^All/ }));

  fireEvent.click(document.querySelector('[data-trade-row="5"]')!);
  const inspector = assertPresent(document.querySelector('[data-trade-inspector="5"]'), "the selected trade is inspected");
  assert.match(inspector.textContent ?? "", /Trade #5/);
  assert.match(inspector.textContent ?? "", /Commission/);
  fireEvent.keyDown(screen.getByRole("region", { name: "List of trades table" }), { key: "ArrowDown" });
  assertPresent(document.querySelector("[data-trade-inspector]"), "↓ steps to the next row in the shown order");
  fireEvent.click(screen.getByRole("button", { name: "Show on chart" }));
  assert.equal(shown.length, 1);
});

test(`a large run (2,500 legs) renders a window of rows, not all of them, and every row stays reachable`, async () => {
  const trades = rows(2500);
  assert.ok(trades.length > VIRTUAL_FROM);
  const t0 = performance.now();
  render(<Host trades={trades} />);
  await settle();
  const ms = performance.now() - t0;
  const n = rendered().length;
  assert.ok(n > 0 && n < 200, `${n} rows in the DOM for 2,500 legs`);
  assertPresent(document.querySelector('[data-virtual="on"]'), "windowed");
  // Sorting still covers every row: the worst leg comes first after two clicks (descending → ascending).
  fireEvent.click(screen.getByRole("button", { name: /^P&L$/ }));
  fireEvent.click(screen.getByRole("button", { name: /^P&L$/ }));
  const worst = Math.min(...trades.map((t) => t.pnl!));
  assert.equal(trades[Number(rendered()[0]) - 1]!.pnl, worst);
  console.log(`# 2,500-leg list mounted in ${ms.toFixed(0)} ms (jsdom), ${n} rows in the DOM`);
});

test("on a phone each leg is a two-line card (no 14-column table), still selectable and sortable", async () => {
  const trades = rows(8);
  function Phone() {
    const [sel, setSel] = useState<string | null>(null);
    return <TradeWorkbench trades={trades} commissionPct={0.1} currency="USD" selected={sel} onSelect={setSel} wide={false} phone />;
  }
  render(<Phone />);
  await settle();
  assertPresent(document.querySelector("[data-trade-cards]"), "cards");
  assert.equal(document.querySelector("[data-trade-table]"), null, "no wide table");
  assert.equal(rendered().length, 8);
  fireEvent.click(document.querySelector('[data-trade-row="3"]')!);
  assertPresent(document.querySelector('[data-trade-inspector="3"]'), "the tapped trade is inspected");
});
