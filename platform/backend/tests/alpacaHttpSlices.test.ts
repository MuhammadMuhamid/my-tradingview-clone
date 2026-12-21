/**
 * R25 perf — a long Alpaca bar read in parallel time slices returns exactly the bars,
 * in exactly the order, of the one sequential page chain; and takes fewer round trips.
 * A FAKE Alpaca (no network): 15m bars 04:00–20:00 ET every weekday, pages of 10,000,
 * `start`/`end` inclusive, `next_page_token` — as the official /v2/stocks/{s}/bars.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createAlpacaHttpDependencies } from "../src/market/alpacaEquitiesHttp";

const STEP = 900_000;
function fakeAlpaca(latencyMs: number) {
  let calls = 0, inFlight = 0, maxInFlight = 0;
  const all: number[] = [];
  const startAll = Date.UTC(2022, 0, 3), endAll = Date.UTC(2026, 6, 1);
  for (let d = startAll; d < endAll; d += 86_400_000) {
    const wd = new Date(d).getUTCDay();
    if (wd === 0 || wd === 6) continue;
    for (let t = d + 8 * 3_600_000; t < d + 24 * 3_600_000; t += STEP) all.push(t);
  }
  const fetchImpl = (async (url: URL) => {
    calls += 1; inFlight += 1; maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise((r) => setTimeout(r, latencyMs));
    inFlight -= 1;
    const q = url.searchParams;
    const s = Date.parse(q.get("start")!), e = Date.parse(q.get("end")!);
    const from = q.get("page_token") ? Number(q.get("page_token")) : 0;
    const inRange = all.filter((t) => t >= s && t <= e);
    const page = inRange.slice(from, from + Number(q.get("limit")));
    const next = from + page.length < inRange.length ? String(from + page.length) : null;
    const bars = page.map((t) => ({ t: new Date(t).toISOString(), o: 1 + (t % 7), h: 9, l: 0.5, c: 2 + (t % 5), v: t % 1000 }));
    return new Response(JSON.stringify({ bars, next_page_token: next }), { status: 200 });
  }) as unknown as typeof fetch;
  return { fetchImpl, stats: () => ({ calls, maxInFlight }) };
}

const deps = (slices: number, latencyMs: number) => {
  const fake = fakeAlpaca(latencyMs);
  return { fake, http: createAlpacaHttpDependencies({ apiKey: "k", apiSecret: "s", classifications: [], fetchImpl: fake.fetchImpl, barSlices: slices }) };
};

test("time slices return the same bars in the same order as one page chain, faster", async () => {
  const start = Date.UTC(2022, 0, 3), end = Date.UTC(2026, 5, 30, 12, 34, 56, 789);
  const one = deps(1, 40), four = deps(4, 40);
  let t = performance.now();
  const a = await one.http.bars("AAPL", "15m", start, end, "iex");
  const sequentialMs = performance.now() - t;
  t = performance.now();
  const b = await four.http.bars("AAPL", "15m", start, end, "iex");
  const slicedMs = performance.now() - t;
  assert.ok(a.length > 70_000, `fixture has ${a.length} bars`);
  assert.deepEqual(b, a, "identical bars, identical order");
  assert.ok(four.fake.stats().maxInFlight > 1, "slices were read at once");
  assert.ok(slicedMs < sequentialMs * 0.6, `sliced ${slicedMs.toFixed(0)} ms vs sequential ${sequentialMs.toFixed(0)} ms`);
});

test("a short read is one request, as before; boundaries never duplicate or drop a bar", async () => {
  const { fake, http } = deps(4, 0);
  const short = await http.bars("AAPL", "15m", Date.UTC(2024, 0, 2), Date.UTC(2024, 1, 2), "iex");
  assert.equal(fake.stats().calls, 1);
  assert.ok(short.length > 0);
  // A window whose slice boundaries fall exactly on bar stamps.
  const s = Date.UTC(2023, 0, 2, 8), e = s + 4 * 10_000 * STEP * 2;
  const x = await deps(1, 0).http.bars("AAPL", "15m", s, e, "iex");
  const y = await deps(4, 0).http.bars("AAPL", "15m", s, e, "iex");
  assert.deepEqual(y.map((r) => r.openTime), x.map((r) => r.openTime));
  assert.equal(new Set(y.map((r) => r.openTime)).size, y.length);
});

test("R26-C7: Alpaca requests carrying the key headers never follow a redirect", async () => {
  const inits: RequestInit[] = [];
  const fetchImpl = (async (_url: URL, init: RequestInit) => {
    inits.push(init);
    return new Response(JSON.stringify({ bars: [], next_page_token: null }), { status: 200 });
  }) as unknown as typeof fetch;
  const http = createAlpacaHttpDependencies({ apiKey: "k", apiSecret: "s", classifications: [], fetchImpl, barSlices: 1 });
  await http.bars("AAPL", "15m", Date.UTC(2024, 0, 2), Date.UTC(2024, 0, 3), "iex");
  assert.ok(inits.length > 0);
  for (const init of inits) assert.equal(init.redirect, "error");
});
