/**
 * R26 E-15: the details block never shows one symbol's daily figures under
 * another.
 *
 * Select BTC, then ETH: until ETH's daily bars arrive the hook used to return
 * BTC's, and if ETH's read failed it kept them for good (the catch preserved
 * `current.bars`). The ETH read is HELD so the in-between state is observed,
 * not raced; the failure is a real 500 from the fixture server.
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { renderHook } from "@testing-library/react";
import { closeBrowser, compactSeries, resetBrowser, server, settle } from "./harness/env";
import { resetInstrumentStatsCache, useInstrumentStats } from "@/lib/useInstrumentStats";

const DAY = 86_400_000;
beforeEach(() => {
  resetBrowser();
  resetInstrumentStatsCache();
  server.setCandles("BTCUSDT", "1d", compactSeries(400, { intervalMs: DAY, base: 70_000 }));
  server.setCandles("ETHUSDT", "1d", compactSeries(400, { intervalMs: DAY, base: 2_500 }));
});
after(closeBrowser);

test("a newly selected symbol shows no figures until its own bars arrive", async () => {
  const hook = renderHook(({ symbol }) => useInstrumentStats(symbol), { initialProps: { symbol: "BTCUSDT" } });
  await settle(6);
  const btc = hook.result.current.bars;
  assert.ok(btc && btc.length > 0, "BTC's daily bars were read");
  const release = server.hold("/api/symbols/ETHUSDT/candles");
  hook.rerender({ symbol: "ETHUSDT" });
  await settle(4);
  assert.equal(hook.result.current.bars, null, "ETH must not show BTC's bars while its own read is in flight");
  release();
  await settle(6);
  assert.ok(hook.result.current.bars && hook.result.current.bars !== btc, "ETH's own bars replace the empty state");
  hook.unmount();
});

test("a failed read for the new symbol shows the reason, never the previous symbol's figures", async () => {
  const hook = renderHook(({ symbol }) => useInstrumentStats(symbol), { initialProps: { symbol: "BTCUSDT" } });
  await settle(6);
  assert.ok(hook.result.current.bars, "BTC's daily bars were read");
  server.routes.set("/api/symbols/ETHUSDT/candles", () => new Response(JSON.stringify({ error: "boom" }),
    { status: 500, headers: { "content-type": "application/json" } }));
  hook.rerender({ symbol: "ETHUSDT" });
  await settle(8);
  assert.equal(hook.result.current.bars, null, "no BTC figures under ETH after ETH's read failed");
  assert.match(hook.result.current.unavailable ?? "", /could not be read/);
  hook.unmount();
});
