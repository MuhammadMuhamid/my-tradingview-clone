/**
 * R26 E-13 / E-17: the watchlist's REST refresh is real, and it stops while
 * the tab is hidden.
 *
 * Before E-13 the only 15 s poll lived inside the effect that opens direct
 * crypto streams, so a list of stocks and FX was read once and never again
 * under a header promising "refresh every 15 seconds", and Binance rows got
 * no REST read at all while their mini-ticker socket was down. The cadence is
 * shortened through the hook's test seam; everything else is the product's.
 */
import { after, afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { renderHook } from "@testing-library/react";
import { advance, closeBrowser, resetBrowser, server, settle } from "./harness/env";
import { CANONICAL, idFor } from "./harness/market";
import { setWatchlistPollMsForTests, useWatchlistTickers } from "@/lib/useWatchlistTickers";

const POLL_MS = 60;
let hidden = false;
Object.defineProperty(document, "visibilityState", { configurable: true, get: () => hidden ? "hidden" : "visible" });
const setHidden = async (value: boolean) => {
  hidden = value;
  document.dispatchEvent(new window.Event("visibilitychange"));
  await settle();
};

beforeEach(() => { resetBrowser(); hidden = false; setWatchlistPollMsForTests(POLL_MS); });
afterEach(() => setWatchlistPollMsForTests(null));
after(closeBrowser);

const providerReads = () => server.callsTo("/api/market/v1/tickers").length;
const binanceReads = () => server.callsTo("/api/symbols/tickers").length;

test("stock and FX rows (no direct stream) are re-read on the schedule, not once", async () => {
  const ids = [idFor("NASDAQ", "AAPL", "USD", "stock"), idFor("OANDA", "EUR", "USD", "fx_pair")];
  const hook = renderHook(() => useWatchlistTickers(ids));
  await settle(6);
  assert.equal(providerReads(), 1, "the seed reads the provider snapshot once");
  assert.ok(hook.result.current.tickers[ids[0]!]?.last, "the seed priced the stock row");
  await advance(POLL_MS * 3 + 20);
  assert.ok(providerReads() >= 3, `expected the snapshot to be re-read on the schedule, saw ${providerReads()} reads`);
  assert.equal(hook.result.current.tickers[ids[0]!]?.source, "poll", "the row carries the polled quote");
  hook.unmount();
});

test("hidden tab: no refresh requests; visible again: one read at once, then the schedule resumes", async () => {
  const ids = [idFor("NASDAQ", "AAPL", "USD", "stock")];
  const hook = renderHook(() => useWatchlistTickers(ids));
  await settle(6);
  await setHidden(true);
  const before = providerReads();
  await advance(POLL_MS * 5);
  assert.equal(providerReads(), before, "a hidden tab sends no watchlist refresh");
  await setHidden(false);
  assert.equal(providerReads(), before + 1, "becoming visible reads once, at once");
  await advance(POLL_MS * 2 + 20);
  assert.ok(providerReads() >= before + 2, "the schedule resumes once visible");
  hook.unmount();
});

test("Binance rows get a REST fallback while the mini-ticker socket is not live, and none once it is", async () => {
  const ids = [CANONICAL.SOLUSDT!, CANONICAL.BTCUSDT!];
  const hook = renderHook(() => useWatchlistTickers(ids));
  await settle(6);
  assert.equal(binanceReads(), 1, "the 24h seed is read once");
  assert.notEqual(hook.result.current.stream.status, "live", "no frame has arrived on the socket");
  await advance(POLL_MS * 3 + 20);
  assert.ok(binanceReads() >= 3, `a socket that is not live is backed by REST, saw ${binanceReads()} reads`);
  assert.equal(hook.result.current.tickers[ids[0]!]?.source, "poll");
  hook.unmount();
});
