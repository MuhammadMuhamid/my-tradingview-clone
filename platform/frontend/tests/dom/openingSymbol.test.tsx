/**
 * JOURNEYS-C: a new browser opens on the account's own chart symbol, or on a
 * market that works from this server, not on a Binance pair Binance refuses.
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { fireEvent } from "@testing-library/react";
import { advance, closeBrowser, compactSeries, FakeSocket, resetBrowser, server, settle } from "./harness/env";
import { mountChart } from "./harness/chart";
import { CANONICAL, idFor } from "./harness/market";
import { createWorkspace, WORKSPACE_STORAGE_KEY } from "@/lib/workspace";
import { WORKING_FIRST_RUN_SYMBOL } from "@/lib/openingSymbol";

const COINBASE_BTC = idFor("COINBASE", "BTC", "USD");
const REFUSED = { provider: "binance-spot", label: "Binance Spot", host: "api.binance.com", state: "refused_here",
  sentence: "Binance refuses market-data requests from this server's location.", detail: null, checkedAt: "2026-12-15T00:00:00Z" };
const REACHABLE = { ...REFUSED, state: "reachable", sentence: null };

beforeEach(() => {
  resetBrowser();
  server.setCandles("SOLUSDT", "15m", compactSeries(300));
  server.seedWatchlist([CANONICAL.SOLUSDT!, CANONICAL.BTCUSDT!]);
});
after(closeBrowser);

const openSymbol = (): string => {
  const stored = JSON.parse(window.localStorage.getItem(WORKSPACE_STORAGE_KEY) ?? "null") as
    { panes: { id: string; symbol: string }[]; activePaneId: string } | null;
  return stored?.panes.find((p) => p.id === stored.activePaneId)?.symbol ?? "";
};
const puts = () => server.calls.filter((c) => c.method === "PUT" && c.path === "/api/chart-state/symbol");

test("a first session opens on the symbol this account last opened elsewhere", async () => {
  server.routes.set("GET /api/chart-state/symbol", () => ({ symbol: COINBASE_BTC }));
  server.routes.set("GET /api/optimizer/runs/data-source", () => REFUSED);
  await mountChart();
  await settle(6);
  assert.equal(openSymbol(), COINBASE_BTC);
  await advance(1700);
  assert.equal(puts().length, 0, "restoring the saved symbol is not a new choice to save");
});

test("with nothing saved and Binance refused here, the first session opens on a market that works", async () => {
  server.routes.set("GET /api/chart-state/symbol", () => ({ symbol: null }));
  server.routes.set("GET /api/optimizer/runs/data-source", () => REFUSED);
  await mountChart();
  await settle(6);
  assert.equal(openSymbol(), WORKING_FIRST_RUN_SYMBOL);
  assert.match(WORKING_FIRST_RUN_SYMBOL, /:COINBASE:spot:BTC:USD:/);
});

test("where Binance answers, the built-in default stays and is not saved as a choice", async () => {
  server.routes.set("GET /api/chart-state/symbol", () => ({ symbol: null }));
  server.routes.set("GET /api/optimizer/runs/data-source", () => REACHABLE);
  await mountChart();
  await settle(6);
  assert.ok(["SOLUSDT", CANONICAL.SOLUSDT].includes(openSymbol()), openSymbol());
  await advance(1700);
  assert.equal(puts().length, 0);
});

test("this browser's own workspace wins, and a symbol the reader opens is saved for the account", async () => {
  window.localStorage.setItem(WORKSPACE_STORAGE_KEY, JSON.stringify(createWorkspace({ symbol: "SOLUSDT", interval: "15m" })));
  let reads = 0;
  server.routes.set("GET /api/chart-state/symbol", () => { reads += 1; return { symbol: COINBASE_BTC }; });
  server.routes.set("PUT /api/chart-state/symbol", (body) => body as object);
  const chart = await mountChart();
  await settle(6);
  assert.equal(reads, 0, "a browser that holds a workspace does not ask");
  const before = openSymbol();
  assert.ok(before === "SOLUSDT" || before === CANONICAL.SOLUSDT, before);
  await advance(1700);
  assert.equal(puts().length, 0, "opening the stored workspace is not a new choice");
  const row = chart.container.querySelector<HTMLElement>(`[data-watchlist-row="${CANONICAL.BTCUSDT}"]`);
  assert.ok(row, "no watchlist row to click");
  fireEvent.click(row.querySelector("button")!);
  await settle(4);
  await advance(1700);
  assert.deepEqual(puts().map((c) => (c.body as { symbol: string }).symbol), [openSymbol()]);
  assert.notEqual(openSymbol(), before);
});

test("UX-03: with Binance refused here, a first session never asks for SOLUSDT on its way to the working market", async () => {
  // DATA-06 saw the default's Binance request and socket fire on first paint,
  // before the opening symbol arrived, and fail.
  server.routes.set("GET /api/chart-state/symbol", () => ({ symbol: null }));
  server.routes.set("GET /api/optimizer/runs/data-source", () => REFUSED);
  await mountChart();
  await settle(8);
  assert.equal(openSymbol(), WORKING_FIRST_RUN_SYMBOL);
  // Prices only: the watchlist seeded above legitimately asks for its own SOLUSDT quote.
  const prices = server.calls.filter((c) => /candles|klines/i.test(c.path)
    && /SOLUSDT|:BINANCE:spot:SOL:/.test(decodeURIComponent(c.path)));
  assert.deepEqual(prices.map((c) => `${c.method} ${c.path}`), [], "the refused default's prices were still requested");
  assert.ok(server.calls.some((c) => /candles/i.test(c.path) && /COINBASE/.test(decodeURIComponent(c.path))),
    "the working market's prices were never asked for");
  const sockets = FakeSocket.opened.map((s) => s.url).filter((u) => /solusdt@kline|kline.*solusdt/i.test(u));
  assert.deepEqual(sockets, [], "a Binance socket was opened for the default");
});

test("UX-03: a returning browser draws its own workspace at once, without waiting on the opening reads", async () => {
  window.localStorage.setItem(WORKSPACE_STORAGE_KEY, JSON.stringify(createWorkspace({ symbol: "SOLUSDT", interval: "15m" })));
  server.routes.set("GET /api/chart-state/symbol", () => new Promise(() => {}));
  const chart = await mountChart();
  await settle(4);
  assert.equal(chart.container.querySelector("[data-opening-symbol]"), null, "a stored workspace waited for the server");
});
