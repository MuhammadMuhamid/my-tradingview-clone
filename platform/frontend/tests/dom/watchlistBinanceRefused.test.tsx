/**
 * DATA-06: where Binance refuses this location (HTTP 451 upstream, a typed
 * 422 from this app's server), the watchlist's Binance rows say why they have
 * no quote, the browser never opens the Binance mini-ticker socket that can
 * only fail, no other venue's price is put on a Binance row, and a first-run
 * default list is created on a venue that answers (Coinbase), naming it.
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { closeBrowser, compactSeries, FakeSocket, resetBrowser, server, settle } from "./harness/env";
import { mountChart } from "./harness/chart";
import { CANONICAL } from "./harness/market";
import { cleanup } from "@testing-library/react";
import { resetInstrumentStatsCache } from "@/lib/useInstrumentStats";
import { binanceRefusal, binanceSeedTickers } from "@/lib/useWatchlistTickers";

const REASON = "Binance is not available from this location";

beforeEach(() => {
  resetBrowser();
  resetInstrumentStatsCache();
  server.setCandles("SOLUSDT", "15m", compactSeries(300));
});
after(closeBrowser);

const miniTickerSockets = () => FakeSocket.opened.filter((socket) => /miniTicker/i.test(socket.url));

test("Binance rows on a refused installation: reason on the row and in the header, no mini-ticker socket, no substitute price", async () => {
  server.legacyTickerRefusal = REASON;
  server.seedWatchlist([CANONICAL.SOLUSDT!, CANONICAL.BTCUSDT!]);
  const chart = await mountChart();
  await settle(8);
  const row = chart.container.querySelector<HTMLElement>(`[data-watchlist-row="${CANONICAL.BTCUSDT}"]`);
  assert.ok(row, "the Binance BTC row is listed");
  const button = row.querySelector<HTMLElement>("button");
  assert.match(button?.getAttribute("title") ?? "", /no quote: Binance is not available from this location/);
  const cellEl = row.querySelector<HTMLElement>('[data-col="last"]');
  assert.equal((cellEl?.textContent ?? "").trim(), "Unavailable here",
    "no price from another venue is put on a Binance row; the row says why in product words");
  assert.equal(cellEl?.getAttribute("data-quote-unavailable"), "true");
  assert.equal(cellEl?.getAttribute("title"), REASON, "the API reason is secondary (tooltip)");
  assert.match(cellEl?.getAttribute("aria-label") ?? "", /No quote here\. Binance is not available from this location/);
  assert.doesNotMatch(row.textContent ?? "", /not available from this location/, "provider string is not primary row copy");
  assert.equal(miniTickerSockets().length, 0,
    `the Binance mini-ticker socket can only fail here and must not open: ${FakeSocket.opened.map((s) => s.url).join(", ")}`);
  assert.match(chart.container.textContent ?? "", /some quotes unavailable/);
});

test("Binance reachable: the rows seed and the mini-ticker socket opens as before", async () => {
  server.seedWatchlist([CANONICAL.SOLUSDT!, CANONICAL.BTCUSDT!]);
  const chart = await mountChart();
  await settle(8);
  const row = chart.container.querySelector<HTMLElement>(`[data-watchlist-row="${CANONICAL.BTCUSDT}"]`);
  assert.notEqual((row?.querySelector<HTMLElement>('[data-col="last"]')?.textContent ?? "").trim(), "—");
  assert.equal(miniTickerSockets().length, 1, "one combined Binance mini-ticker socket");
});

test("first run on a refused installation: the default list is created on Coinbase, only with pairs Coinbase answers", async () => {
  server.legacyTickerRefusal = REASON;
  const chart = await mountChart();
  await settle(12);
  const lists = [...server.watchlists.values()];
  assert.equal(lists.length, 1, "one default list");
  assert.deepEqual(lists[0]!.symbols, ["instrument:v1:COINBASE:spot:BTC:USD:USD:spot"],
    "BTC on Coinbase (the fixture has no Coinbase SOL); never a Binance id that cannot quote");
  assert.ok(chart.container.querySelector(`[data-watchlist-row="instrument:v1:COINBASE:spot:BTC:USD:USD:spot"]`));
});

test("an empty list on a refused installation offers starter pairs on Coinbase, never Binance pairs that cannot quote", async () => {
  server.legacyTickerRefusal = REASON;
  server.seedWatchlist([]);
  const chart = await mountChart();
  await settle(12);
  const text = chart.container.textContent ?? "";
  assert.match(text, /most liquid Coinbase spot pairs/);
  const chips = [...chart.container.querySelectorAll<HTMLButtonElement>('button[aria-label^="Add "][aria-label$="to this watchlist"]')];
  assert.deepEqual(chips.map((b) => b.getAttribute("aria-label")), ["Add BTC (Coinbase) to this watchlist"],
    "only the pair Coinbase answers for in the fixture");
  chips[0]!.click();
  await settle(8);
  const lists = [...server.watchlists.values()];
  assert.deepEqual(lists[0]!.symbols, ["instrument:v1:COINBASE:spot:BTC:USD:USD:spot"]);
});

test("OWNER17 console: a refusal already given on this page is not asked for again", async () => {
  server.legacyTickerRefusal = REASON;
  server.seedWatchlist([CANONICAL.SOLUSDT!, CANONICAL.BTCUSDT!]);
  await mountChart();
  await settle(8);
  assert.equal(server.callsTo("/api/symbols/tickers").length, 1, "the first seed asks once");
  cleanup();
  // The watchlist mounts again on this page (navigation, a remount): the rows
  // still say why they have no quote, from the remembered refusal, without a request.
  const chart = await mountChart();
  await settle(8);
  assert.equal(server.callsTo("/api/symbols/tickers").length, 1,
    "no second refused request (each is a red console line and another upstream call)");
  const row = chart.container.querySelector<HTMLElement>(`[data-watchlist-row="${CANONICAL.BTCUSDT}"]`);
  assert.match(row?.querySelector("button")?.getAttribute("title") ?? "", /no quote: Binance is not available from this location/);
  assert.equal((row?.querySelector<HTMLElement>('[data-col="last"]')?.textContent ?? "").trim(), "Unavailable here");
  assert.equal(miniTickerSockets().length, 0);
  assert.match(chart.container.textContent ?? "", /some quotes unavailable/);
});

test("Binance reachable: every seed is requested, nothing is remembered", async () => {
  server.seedWatchlist([CANONICAL.SOLUSDT!, CANONICAL.BTCUSDT!]);
  await mountChart();
  await settle(8);
  const first = server.callsTo("/api/symbols/tickers").length;
  assert.ok(first >= 1);
  cleanup();
  await mountChart();
  await settle(8);
  assert.ok(server.callsTo("/api/symbols/tickers").length > first, "a remount seeds again as before");
});

test("OWNER17 console: seeds started together on a refused installation send ONE request, and both learn the refusal", async () => {
  server.legacyTickerRefusal = REASON;
  const both = await Promise.allSettled([binanceSeedTickers(["BTCUSDT"]), binanceSeedTickers(["ETHUSDT"])]);
  assert.equal(server.callsTo("/api/symbols/tickers").length, 1, "the second waits for the first instead of asking");
  for (const outcome of both) {
    assert.equal(outcome.status, "rejected");
    assert.equal(binanceRefusal((outcome as PromiseRejectedResult).reason), REASON);
  }
});

test("Binance reachable: seeds started together each ask for their own symbols and both answer", async () => {
  const both = await Promise.all([binanceSeedTickers(["BTCUSDT"]), binanceSeedTickers(["SOLUSDT"])]);
  assert.equal(server.callsTo("/api/symbols/tickers").length, 2);
  assert.ok(both.every((rows) => Array.isArray(rows)));
});
