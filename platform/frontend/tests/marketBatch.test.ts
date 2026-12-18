/**
 * BATCH-01: the market list of a several-markets backtest or search, and how
 * each market's own job is read. Nothing is dropped without being said, and
 * a refusal that would refuse every later market stops the batch.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { ApiError } from "@/lib/api";
import {
  MAX_BATCH_MARKETS, SAVED_BATCH_CEILING, addMarkets, addedNote, bestSetting, mixedCurrencyNote, parseSavedSearchBatch,
  quoteCurrency, refusalText, searchEnded, stopsBatch,
} from "@/lib/marketBatch";

const COINBASE = "instrument:v1:COINBASE:spot:BTC:USD:USD:spot";
const OANDA_JPY = "instrument:v1:OANDA:fx_pair:USD:JPY:JPY:cash";

test("adding keeps order, drops duplicates and stops at the cap, saying what it left out", () => {
  const r = addMarkets(["A"], ["B", "A", "B", " ", "C"], 3);
  assert.deepEqual(r.list, ["A", "B", "C"]);
  assert.deepEqual(r.duplicates, ["A", "B"]);
  assert.deepEqual(r.overCap, []);
  const full = addMarkets(r.list, ["D", "E"], 3);
  assert.deepEqual(full.list, ["A", "B", "C"]);
  assert.deepEqual(full.overCap, ["D", "E"]);
  assert.match(addedNote(full, 3)!, /^2 not added: a batch holds at most 3 markets \(D, E\)\./);
  assert.equal(addedNote({ duplicates: [], overCap: [] }), null);
  assert.equal(MAX_BATCH_MARKETS, 20);
  const many = addMarkets([], Array.from({ length: 25 }, (_, i) => `M${i}`));
  assert.equal(many.list.length, 20);
  assert.equal(many.overCap.length, 5);
});

test("markets in different quote currencies are said not to start with the same money", () => {
  assert.equal(quoteCurrency(COINBASE), "USD");
  assert.equal(quoteCurrency("SOLUSDT"), "USD", "dollar stablecoins read as dollars");
  assert.equal(quoteCurrency(OANDA_JPY), "JPY");
  assert.equal(mixedCurrencyNote([COINBASE, "SOLUSDT"]), null);
  assert.match(mixedCurrencyNote([COINBASE, OANDA_JPY])!, /priced in USD, JPY\. .*do not start with the same money\./);
});

test("a 4xx is the market's own sentence; 409 and 429 stop the batch, other refusals do not", () => {
  const refused = new ApiError(400, "No 1h prices for this market in the chosen dates.");
  assert.equal(refusalText(refused, "queue the backtest"), "No 1h prices for this market in the chosen dates.");
  assert.match(refusalText(new ApiError(500, "boom"), "queue the backtest"), /^Could not queue the backtest\./);
  assert.equal(stopsBatch(refused), false);
  assert.equal(stopsBatch(new ApiError(409, "You already have a search running.")), true);
  assert.equal(stopsBatch(new ApiError(429, "busy")), true);
  assert.equal(stopsBatch(new Error("network")), false);
});

test("a search has ended only when nothing is running or waiting; its best setting is rank 1", () => {
  const progress = { total: 2, done: 1, failed: 0, cancelled: 0, interrupted: 0, running: 1, waiting: 0, finished: 1 };
  const run = (status: string) => ({ status }) as never;
  assert.equal(searchEnded({ run: run("running"), progress }), false);
  assert.equal(searchEnded({ run: run("done"), progress }), false, "a combination still running");
  assert.equal(searchEnded({ run: run("cancelled"), progress: { ...progress, running: 0 } }), true);
  const row = (rank: number | null) => ({ rank, backtestId: String(rank), settings: {},
    inSample: { netPct: 1, worstDropPct: 1, trades: 1, profitFactor: 1 }, outOfSample: { netPct: 1, trades: 1 },
    score: 1, infinite: false, unscored: null, fewTrades: false });
  assert.equal(bestSetting({ rows: [row(null), row(2), row(1)] })?.backtestId, "1");
  assert.equal(bestSetting({ rows: [row(null)] }), null);
});

test("OWNER17:CMP-04: a batch saved under a raised limit comes back; one past every tier's ceiling does not", () => {
  const rows = (n: number) => ({ rows: Array.from({ length: n }, (_, i) => ({ symbol: `M${i}USDT`, state: "waiting", runId: null, note: null })) });
  assert.equal(SAVED_BATCH_CEILING, 100);
  assert.equal(parseSavedSearchBatch(rows(40))?.rows.length, 40, "40 markets: an administrator raised the batch limit");
  assert.equal(parseSavedSearchBatch(rows(SAVED_BATCH_CEILING + 1)), null);
  assert.equal(addMarkets([], Array.from({ length: 45 }, (_, i) => `M${i}`), 40).list.length, 40, "the account's cap, when stated");
});
