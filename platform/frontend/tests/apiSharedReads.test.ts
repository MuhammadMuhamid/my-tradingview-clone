/**
 * R25 perf: identical GETs in flight together share one request (`lib/api.ts`
 * `sharedGet`). Measured duplicates: a 2×2 grid read tickers/stream/ma-alert
 * events four times per instant; every chart load read watchlists, symbols and
 * its pane state twice. These pin the sharing AND the isolation it must keep.
 */
import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { api, ApiError } from "../lib/api";

const realFetch = globalThis.fetch;
const g = globalThis as unknown as { window?: unknown };
let hadWindow = false;
beforeEach(() => { hadWindow = "window" in g; if (!hadWindow) g.window = {}; });
afterEach(() => { globalThis.fetch = realFetch; if (!hadWindow) delete g.window; });

interface Call { url: string; signal: AbortSignal | null | undefined; release: (res: Response) => void }

function stubFetch(): Call[] {
  const calls: Call[] = [];
  globalThis.fetch = ((url: string, init?: RequestInit) => new Promise<Response>((resolve, reject) => {
    const signal = init?.signal;
    signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
    calls.push({ url: String(url), signal, release: resolve });
  })) as typeof fetch;
  return calls;
}
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const tick = () => new Promise((r) => setTimeout(r, 0));

test("concurrent identical GETs make one request; each caller gets its own copy", async () => {
  const calls = stubFetch();
  const a = api.marketTickers(["X"]);
  const b = api.marketTickers(["X"]);
  await tick();
  assert.equal(calls.length, 1);
  calls[0]!.release(json({ tickers: [{ last: 1 }] }));
  const [ra, rb] = await Promise.all([a, b]);
  assert.deepEqual(ra, rb);
  assert.notEqual(ra, rb, "callers must not share one mutable object");
});

test("a GET that starts after the response arrived goes to the server again (no caching)", async () => {
  const calls = stubFetch();
  const first = api.marketTickers(["X"]);
  await tick();
  calls[0]!.release(json({ n: 1 }));
  await first;
  const second = api.marketTickers(["X"]);
  await tick();
  assert.equal(calls.length, 2);
  calls[1]!.release(json({ n: 2 }));
  assert.deepEqual(await second, { n: 2 });
});

test("different paths are never joined", async () => {
  const calls = stubFetch();
  void api.marketTickers(["X"]).catch(() => {});
  void api.marketTickers(["Y"]).catch(() => {});
  await tick();
  assert.equal(calls.length, 2);
  for (const c of calls) c.release(json({}));
});

test("one caller aborting does not cancel the other; all aborting cancels the request", async () => {
  const calls = stubFetch();
  const c1 = new AbortController();
  const c2 = new AbortController();
  const a = api.marketTickers(["X"], c1.signal);
  const b = api.marketTickers(["X"], c2.signal);
  await tick();
  assert.equal(calls.length, 1);
  c1.abort();
  await assert.rejects(a, (e: Error) => e.name === "AbortError");
  assert.equal(calls[0]!.signal?.aborted, false, "the other caller still wants it");
  calls[0]!.release(json({ ok: true }));
  assert.deepEqual(await b, { ok: true });

  const c3 = new AbortController();
  const c4 = new AbortController();
  const x = api.marketTickers(["Z"], c3.signal);
  const y = api.marketTickers(["Z"], c4.signal);
  await tick();
  c3.abort(); c4.abort();
  await assert.rejects(x, (e: Error) => e.name === "AbortError");
  await assert.rejects(y, (e: Error) => e.name === "AbortError");
  assert.equal(calls[1]!.signal?.aborted, true, "nobody wants it any more");
  // A new caller after everyone aborted starts a fresh request.
  const z = api.marketTickers(["Z"]);
  await tick();
  assert.equal(calls.length, 3);
  calls[2]!.release(json({ fresh: true }));
  assert.deepEqual(await z, { fresh: true });
});

test("an already-aborted signal is refused without a request", async () => {
  const calls = stubFetch();
  const c = new AbortController(); c.abort();
  await assert.rejects(api.marketTickers(["X"], c.signal), (e: Error) => e.name === "AbortError");
  assert.equal(calls.length, 0);
});

test("a failure reaches every caller as the same typed error", async () => {
  const calls = stubFetch();
  const a = api.marketTickers(["X"]);
  const b = api.marketTickers(["X"]);
  await tick();
  calls[0]!.release(json({ error: "provider down" }, 502));
  await assert.rejects(a, (e: unknown) => e instanceof ApiError && e.status === 502);
  await assert.rejects(b, (e: unknown) => e instanceof ApiError && e.status === 502);
});

test("a read started after a write never joins a read started before it", async () => {
  const calls = stubFetch();
  const before = api.listWatchlists();
  const joined = api.listWatchlists();
  await tick();
  assert.equal(calls.filter((c) => c.url === "/api/watchlists").length, 1, "two reads before the write share one");
  void api.upsertWatchlist({ name: "New", symbols: [] }).catch(() => {});
  await tick();
  const after = api.listWatchlists();
  await tick();
  assert.equal(calls.filter((c) => c.url === "/api/watchlists" && c.signal !== undefined).length, 2,
    "the read after the write is its own request");
  for (const c of calls) c.release(json([]));
  await Promise.all([before, joined, after]);
});

test("only the measured reference reads are shared; other GETs keep their own request", async () => {
  const calls = stubFetch();
  void api.listBacktests().catch(() => {});
  void api.listBacktests().catch(() => {});
  await tick(); await tick();
  assert.equal(calls.filter((c) => c.url.startsWith("/api/backtests")).length, 2);
  for (const c of calls) c.release(json([]));
});

test("writes and history reads are never joined", async () => {
  const calls = stubFetch();
  void api.candles("instrument:v1:COINBASE:spot:BTC:USD:USD:spot", "15m", 100).catch(() => {});
  void api.candles("instrument:v1:COINBASE:spot:BTC:USD:USD:spot", "15m", 100).catch(() => {});
  await tick(); await tick();
  assert.equal(calls.filter((c) => c.url.includes("/candles/")).length, 2);
  for (const c of calls) c.release(json({ t: [], o: [], h: [], l: [], c: [], v: [] }));
});
