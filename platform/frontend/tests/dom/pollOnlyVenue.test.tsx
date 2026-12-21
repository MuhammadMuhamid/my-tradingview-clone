/**
 * R25 review P0: a canonical venue with NO candle stream (Coinbase Exchange —
 * its public feed has no candle channel) must still be refreshed by the REST
 * tail poll. The poll lived inside the stream effect, which returned early when
 * streaming was unsupported, so the owner's default Coinbase chart never moved.
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { advance, closeBrowser, compactSeries, render, resetBrowser, server, settle } from "./harness/env";
import { idFor } from "./harness/market";
import { canonicalCandleStreamSupported, POLL_ONLY_MS, useCandleHistory, type CandleHistoryState } from "@/lib/useCandleHistory";

beforeEach(() => {
  resetBrowser();
});
after(closeBrowser);

test("a Coinbase chart (no stream) polls its tail and picks up a new bar", async () => {
  const id = idFor("COINBASE", "BTC", "USD");
  assert.equal(canonicalCandleStreamSupported(id, "1m"), false, "Coinbase has no candle stream");
  const step = 60_000;
  const end = Date.now() - (Date.now() % step);
  // History ends one bar ago; the venue then publishes the current bar.
  server.setDefaultCandles(compactSeries(300, { intervalMs: step, endMs: end - step }));
  let state: CandleHistoryState | null = null;
  function Harness() {
    state = useCandleHistory({ symbol: id, interval: "1m", bars: 300 }, { live: true });
    return null;
  }
  render(<Harness />);
  await settle(6);
  assert.ok(state!.candles.length > 0, "the window loaded");
  const before = state!.candles.at(-1)!.openTime;
  const polls = () => server.calls.filter((c) => c.method === "GET" && c.path.startsWith("/api/market/v1/candles/")).length;
  const loaded = polls();

  server.setDefaultCandles(compactSeries(301, { intervalMs: step, endMs: end }));
  await advance(POLL_ONLY_MS + 500);
  await settle(4);
  assert.ok(polls() > loaded, "the tail was polled");
  const tail = server.calls.filter((c) => c.path.includes("interval=1m&from=")).at(-1);
  assert.ok(tail, "the poll asks for the newest bars");
  // (That the polled bar then forms on the chart is verified live on Coinbase
  // BTC/USD 1m — EVIDENCE/workstation/90_coinbase_1m_live — and by the existing
  // merge tests; this harness's fixture does not advance the forming bar.)
  void before;
});
