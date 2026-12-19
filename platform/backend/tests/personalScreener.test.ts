/**
 * R20-02: the Screener over an account's own list — which markets are scored,
 * how their bars are read, and that scans are bounded and not repeated.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  PERSONAL_SCREENER_LIMIT, PERSONAL_SCREENER_MIN_REFRESH_MS, PERSONAL_SCREENER_TTL_MS,
  PersonalScanCache, personalUniverse, scanPersonal, type PersonalItem, type PersonalScan,
} from "../src/scanner/personal";

const KRAKEN = "instrument:v1:KRAKEN:spot:ETH:USD:USD:spot";
const AAPL = "instrument:v1:NASDAQ:stock:AAPL:USD:USD:cash";
const EURUSD = "instrument:v1:OANDA:fx_pair:EUR:USD:USD:cash";
const SPX = "instrument:v1:CBOE_INDEX:index:SPX:USD:USD:cash";
const ES = "instrument:v1:CME:future:ES:USD:USD:dated-20270319";

test("the universe keeps list order, names what it leaves out, and is bounded", () => {
  const { items, skipped } = personalUniverse([KRAKEN, "BTCUSDT", AAPL, SPX, ES, "not a market", EURUSD, KRAKEN.toLowerCase()]);
  assert.deepEqual(items.map((i) => [i.id, i.ticker, i.volume, i.session]), [
    [KRAKEN, "ETHUSD", true, false],
    ["instrument:v1:BINANCE:spot:BTC:USDT:USDT:spot", "BTCUSDT", true, false],
    [AAPL, "AAPL", true, true],
    [EURUSD, "EURUSD", false, true],
  ]);
  assert.equal(items[0]!.venueLabel, "Kraken");
  assert.deepEqual(skipped, [
    { symbol: SPX, reason: "Index charts are not scored by the Screener." },
    { symbol: ES, reason: "Futures contracts are not scored by the Screener." },
    { symbol: "not a market", reason: "Not a market the Screener can identify." },
  ]);
  const many = Array.from({ length: PERSONAL_SCREENER_LIMIT + 2 }, (_, n) => `instrument:v1:KRAKEN:spot:C${n}:USD:USD:spot`);
  const bounded = personalUniverse(many);
  assert.equal(bounded.items.length, PERSONAL_SCREENER_LIMIT);
  assert.equal(bounded.skipped.length, 2);
  assert.match(bounded.skipped[0]!.reason, /Over the 30-market limit/);
});

test("a scan reads each market's bars a few at a time and scores them in one call", async () => {
  const { items } = personalUniverse([KRAKEN, AAPL, EURUSD]);
  let active = 0;
  let peak = 0;
  const reads: string[] = [];
  let body: { as_of: number; items: Array<Record<string, unknown>> } | null = null;
  const scan = await scanPersonal(items, [{ symbol: SPX, reason: "x" }], {
    requirements: async () => ({ timeframes: ["1h", "15m", "5m"], bars: 1800 }),
    candles: async (item: PersonalItem, tf: string, bars: number) => {
      active++; peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 2));
      active--;
      reads.push(`${item.ticker}:${tf}:${bars}`);
      return item.ticker === "EURUSD" && tf === "5m" ? { failure: "Needs your connection" }
        : { bars: [[1, 1, 2, 0.5, 1.5, 10]], fetchedAt: 42 };
    },
    session: async (item: PersonalItem) => ({ open: item.ticker !== "AAPL", ...(item.ticker === "AAPL" ? { reason: "Market closed" } : {}) }),
    rows: async (sent) => {
      body = sent as typeof body;
      return { timeframes: ["1h", "15m", "5m"], rows: body!.items.map((i) => ({ symbol: i.key, market: { venue: (i.market as { venue: string }).venue } })) };
    },
    now: () => 1_000,
  });
  assert.equal(reads.length, 9);
  assert.ok(peak <= 4, `peak concurrency ${peak}`);
  assert.equal(body!.as_of, 1_000);
  const fx = body!.items[2]!;
  assert.deepEqual(fx.market, { venue: "OANDA", market_type: "fx_pair", symbol: "EURUSD", label: "OANDA OTC FX", omits_empty_bars: true });
  assert.equal(fx.volume, false);
  assert.deepEqual((fx.series as Record<string, unknown>)["5m"], { failure: "Needs your connection", fetched_at: null });
  assert.deepEqual((fx.series as Record<string, unknown>)["1h"], { bars: [[1, 1, 2, 0.5, 1.5, 10]], fetched_at: 42 });
  // Crypto has no session calendar to ask; the stock's closed session travels with its row.
  assert.equal((scan.rows[0]!.market as Record<string, unknown>).session, undefined);
  assert.deepEqual((scan.rows[1]!.market as Record<string, unknown>).session, { open: false, reason: "Market closed" });
  assert.deepEqual(scan.skipped, [{ symbol: SPX, reason: "x" }]);
});

test("an empty list asks the screener nothing", async () => {
  const scan = await scanPersonal([], [], {
    requirements: async () => { throw new Error("asked"); }, candles: async () => { throw new Error("asked"); },
    session: async () => null, rows: async () => { throw new Error("asked"); }, now: () => 7,
  });
  assert.deepEqual(scan, { computedAt: 7, timeframes: [], rows: [], skipped: [] });
});

test("one scan per account in flight; a recent one is reused; a changed list or a later refresh scans again", async () => {
  let now = 0;
  const cache = new PersonalScanCache(() => now);
  let runs = 0;
  let release!: () => void;
  const run = () => { runs++; return new Promise<PersonalScan>((resolve) => { release = () => resolve({ computedAt: now, timeframes: [], rows: [], skipped: [] }); }); };
  const first = cache.get("a", "list:1", false, run);
  now = PERSONAL_SCREENER_MIN_REFRESH_MS * 3;          // still running: joined, even on refresh
  const joined = cache.get("a", "list:1", true, run);
  assert.equal(runs, 1);
  release();
  await first; await joined;
  assert.equal(cache.get("a", "list:1", false, run) === first, true, "a recent scan is reused");
  assert.equal(cache.get("a", "list:1", true, run) === first, true, "a refresh right after a scan gets that scan");
  assert.equal(runs, 1);
  const other = cache.get("b", "list:1", false, run);       // another account never shares A's scan
  assert.equal(runs, 2); release(); await other;
  const edited = cache.get("a", "list:2", false, run);      // the list changed
  assert.equal(runs, 3); release(); await edited;
  now += PERSONAL_SCREENER_TTL_MS + 1;
  const later = cache.get("a", "list:2", false, run);
  assert.equal(runs, 4); release(); await later;
  now += PERSONAL_SCREENER_MIN_REFRESH_MS + 1;
  const refreshed = cache.get("a", "list:2", true, run);
  assert.equal(runs, 5); release(); await refreshed;
});

test("review M3: another list asked for while a scan runs waits for it — never two scans at once for one account", async () => {
  const cache = new PersonalScanCache(() => 0);
  let running = 0, peak = 0, runs = 0;
  const releases: Array<() => void> = [];
  const run = () => { runs++; running++; peak = Math.max(peak, running);
    return new Promise<PersonalScan>((resolve) => { releases.push(() => { running--; resolve({ computedAt: 0, timeframes: [], rows: [], skipped: [] }); }); }); };
  const a = cache.get("u", "list:A", false, run);
  const b = cache.get("u", "list:B", false, run);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(runs, 1, "list B did not start while list A was scanning");
  releases.shift()!(); await a;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(runs, 2);
  releases.shift()!(); await b;
  assert.equal(peak, 1);
});

test("review L4: a scan with a failed read is reused only for the short refresh window", async () => {
  let now = 0;
  const cache = new PersonalScanCache(() => now);
  let runs = 0;
  const failed = { computedAt: 0, timeframes: ["5m"], skipped: [],
    rows: [{ symbol: "k", series: { "5m": { failure: { reason: "the fetch failed" } } } }] } as unknown as PersonalScan;
  await cache.get("u", "k", false, async () => { runs++; return failed; });
  await new Promise((resolve) => setImmediate(resolve));
  now = PERSONAL_SCREENER_MIN_REFRESH_MS + 1;
  await cache.get("u", "k", false, async () => { runs++; return failed; });
  assert.equal(runs, 2, "the failed reads were tried again before the full TTL");
});

test("a failed scan is not kept", async () => {
  const cache = new PersonalScanCache(() => 0);
  let runs = 0;
  await assert.rejects(cache.get("a", "k", false, async () => { runs++; throw new Error("down"); }));
  await new Promise((resolve) => setImmediate(resolve));
  await cache.get("a", "k", false, async () => { runs++; return { computedAt: 0, timeframes: [], rows: [], skipped: [] }; });
  assert.equal(runs, 2);
});
