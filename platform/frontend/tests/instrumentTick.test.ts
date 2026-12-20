/**
 * R23 A4: one instrument, one precision — legend, axis, title, ticket, list.
 *
 * The chart resolved its tick from the Binance symbols table only, so a
 * Coinbase SOL/USDT pane (tick 0.01, published by the venue's catalogue and
 * returned by `/api/market/v1/instrument/<id>`) fell back to the magnitude
 * rule and read `59.9900` on the axis, the legend and the tab title.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createTickStore, tickFromInstrument } from "../lib/instrumentTick";
import { fmtPriceDelta, magnitudePriceDigits } from "../lib/format";

const COINBASE_SOL = "instrument:v1:COINBASE:spot:SOL:USDT:USDT:spot";
const BINANCE_SOL = "instrument:v1:BINANCE:spot:SOL:USDT:USDT:spot";
const precisionBody = (tick: number | null) => ({
  instrument: { precision: { priceTick: tick === null
    ? { state: "unknown", reason: "not published" } : { state: "known", value: tick } } },
});

test("the venue's published tick is read from the canonical instrument", () => {
  assert.equal(tickFromInstrument(precisionBody(0.01)), 0.01);
  assert.equal(tickFromInstrument(precisionBody(null)), null);
  assert.equal(tickFromInstrument({}), null);
  assert.equal(tickFromInstrument(precisionBody(-1)), null);
});

test("a canonical listing resolves through the instrument endpoint, once", async () => {
  const calls: string[] = [];
  const store = createTickStore({
    listSymbols: async () => { calls.push("list"); return []; },
    instrument: async (id) => { calls.push(id); return precisionBody(0.01); },
  });
  assert.equal(store.get(COINBASE_SOL), undefined, "unknown until loaded");
  assert.equal(await store.load(COINBASE_SOL), 0.01);
  assert.equal(await store.load(COINBASE_SOL), 0.01);
  assert.equal(store.get(COINBASE_SOL), 0.01);
  assert.deepEqual(calls, [COINBASE_SOL], "cached: one request per instrument");
});

test("a legacy Binance ticker uses its symbols row, else that row's canonical listing", async () => {
  const store = createTickStore({
    listSymbols: async () => [
      { symbol: "BTCUSDT", canonicalId: null, priceTick: 0.01 },
      { symbol: "SOLUSDT", canonicalId: BINANCE_SOL, priceTick: null },
    ],
    instrument: async (id) => (id === BINANCE_SOL ? precisionBody(0.01) : precisionBody(null)),
  });
  assert.equal(await store.load("BTCUSDT"), 0.01);
  assert.equal(await store.load("SOLUSDT"), 0.01);
  assert.equal(await store.load("XYZUSDT"), null);
});

test("a failed read is not remembered as 'no tick': the next load asks again", async () => {
  let fail = true;
  const store = createTickStore({
    listSymbols: async () => [],
    instrument: async () => { if (fail) throw new Error("503"); return precisionBody(0.001); },
  });
  assert.equal(await store.load(COINBASE_SOL), null);
  assert.equal(store.get(COINBASE_SOL), undefined);
  fail = false;
  assert.equal(await store.load(COINBASE_SOL), 0.001);
});

test("listeners hear about a resolved tick", async () => {
  const store = createTickStore({ listSymbols: async () => [], instrument: async () => precisionBody(0.5) });
  let heard = 0;
  const off = store.subscribe(() => { heard += 1; });
  await store.load(COINBASE_SOL);
  off();
  assert.equal(heard, 1);
});

test("tiny prices keep significant digits without a tick; deltas follow the price's digits", () => {
  assert.equal(magnitudePriceDigits(59.99), 4, "unchanged where no tick is known");
  assert.equal(magnitudePriceDigits(0.5), 6);
  assert.equal(magnitudePriceDigits(0.00001234), 8, "a sub-cent price is not flattened to 0.000012");
  assert.equal(magnitudePriceDigits(0.000000012345), 10);
  assert.equal(fmtPriceDelta(0.07, 59.99, true, 2), "+0.07");
  assert.equal(fmtPriceDelta(-0.07, 59.99), "−0.0700", "without digits: the old magnitude rule");
});

test("R23 G1: the page tick store reads the catalogue with refusal=body, and a refusal body resolves to no tick", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../lib/instrumentTick.ts", import.meta.url), "utf8");
  assert.match(src, /instrument: \(id\) => api\.instrumentCatalogRow\(id\)/);
  const apiSrc = readFileSync(new URL("../lib/api.ts", import.meta.url), "utf8");
  assert.match(apiSrc, /\/api\/market\/v1\/instrument\/\$\{encodeURIComponent\(instrument\)\}\?refusal=body/);
  assert.equal(tickFromInstrument({ unavailable: { kind: "restricted_location", reason: "Binance is not available from this location" } }), null);
});

test("R23 G1: a canonical listing whose venue refuses the catalogue keeps its symbols-table tick (Kagi / P&F / Range)", async () => {
  // Before R23 A4 the pane resolved a canonical id through the symbols table's
  // own canonicalId row. A4 sent canonical ids to the catalogue only, so a
  // refused venue (Binance from this host answers 200 {unavailable}) lost the
  // tick it had locally and Kagi / Point & Figure / Range said "tick size is
  // not known" (fibScaleConflict E1 kagi). Exact canonicalId only: a Coinbase
  // listing never borrows Binance's SOLUSDT row.
  const store = createTickStore({
    listSymbols: async () => [{ symbol: "SOLUSDT", canonicalId: BINANCE_SOL, priceTick: 0.01 }],
    instrument: async () => ({ unavailable: { kind: "restricted_location", reason: "refused" } }),
  });
  assert.equal(await store.load(BINANCE_SOL), 0.01);
  assert.equal(await store.load(COINBASE_SOL), null, "no borrowing by base/quote across venues");
  const failing = createTickStore({
    listSymbols: async () => [{ symbol: "SOLUSDT", canonicalId: BINANCE_SOL, priceTick: 0.01 }],
    instrument: async () => { throw new Error("503"); },
  });
  assert.equal(await failing.load(BINANCE_SOL), 0.01, "a failed catalogue read falls back to the local row");
  assert.equal(await failing.load(COINBASE_SOL), null);
  assert.equal(failing.get(COINBASE_SOL), undefined, "…and with no local row the failure is still not remembered");
});

test("R23 G1: the venue's published catalogue tick still wins over the symbols table", async () => {
  const store = createTickStore({
    listSymbols: async () => [{ symbol: "SOLUSDT", canonicalId: BINANCE_SOL, priceTick: 0.1 }],
    instrument: async () => precisionBody(0.01),
  });
  assert.equal(await store.load(BINANCE_SOL), 0.01);
});
