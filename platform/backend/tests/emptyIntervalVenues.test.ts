/**
 * R25 empty-intervals-2: which venues' ranged candle answers carry flat
 * zero-volume FILLER bars for no-trade intervals. Each fixture row is copied
 * from the venue's public endpoint on a thin pair (2026-12-21; probe and
 * output in C/R25/EVIDENCE/workstation/venues/), mapped to o/h/l/c/v the way
 * its adapter maps it.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { isEmptyIntervalFiller } from "../src/data/resolution";
import { EMPTY_INTERVAL_FILLER_PROVIDERS } from "../src/api/routes/marketCatalog";

const ohlcv = (o: string, h: string, l: string, c: string, v: string) =>
  ({ open: Number(o), high: Number(h), low: Number(l), close: Number(c), volume: Number(v) });

test("Coinbase: ranged answers carry filler (SOL-USDT 12-20 18:15, v=0 at 60.05)", () => {
  // Coinbase rows are [time, low, high, open, close, volume].
  const r = [1797790500, 60.05, 60.05, 60.05, 60.05, 0];
  assert.equal(isEmptyIntervalFiller(ohlcv(String(r[3]), String(r[2]), String(r[1]), String(r[4]), String(r[5]))), true);
  assert.ok(EMPTY_INTERVAL_FILLER_PROVIDERS.has("coinbase-spot"));
});

test("Kraken: OHLC rows with count 0 are filler (SOLGBP 5m)", () => {
  // [time, open, high, low, close, vwap, volume, count]
  const r = [1797760200, "46.74", "46.74", "46.74", "46.74", "0.00", "0.00000000", 0] as const;
  assert.equal(r[7], 0, "Kraken's own trade count says nothing traded");
  assert.equal(isEmptyIntervalFiller(ohlcv(r[1], r[2], r[3], r[4], r[6])), true);
  assert.ok(EMPTY_INTERVAL_FILLER_PROVIDERS.has("kraken-spot"));
});

test("OKX: history-candles rows with zero volume and one price are filler (ZRX-USDT 5m)", () => {
  // [ts, o, h, l, c, vol, volCcy, volCcyQuote, confirm]
  const r = ["1797846600000", "0.0616", "0.0616", "0.0616", "0.0616", "0", "0", "0", "0"] as const;
  assert.equal(isEmptyIntervalFiller(ohlcv(r[1], r[2], r[3], r[4], r[5])), true);
  assert.ok(EMPTY_INTERVAL_FILLER_PROVIDERS.has("okx-spot"));
});

test("Binance.US: klines with 0 trades are filler (SOLBTC 5m)", () => {
  // [openTime, o, h, l, c, volume, closeTime, quoteVolume, trades, ...]
  const r = [1797825300000, "0.00129370", "0.00129370", "0.00129370", "0.00129370", "0.00000000", 1797825599999, "0.00000000", 0] as const;
  assert.equal(r[8], 0, "the venue's own trade count says nothing traded");
  assert.equal(isEmptyIntervalFiller(ohlcv(r[1], r[2], r[3], r[4], r[5])), true);
  assert.ok(EMPTY_INTERVAL_FILLER_PROVIDERS.has("binanceus-spot"));
});

test("Gate.io: zero-volume rows carry a price RANGE (dust rounded to 0) — not filler, venue not enabled", () => {
  // [t, quoteVolume, close, high, low, open, baseVolume, closed]
  const r = ["1797759900", "0.00000000", "59.70", "59.77", "59.68", "59.76", "0.00000000", "true"] as const;
  assert.equal(isEmptyIntervalFiller(ohlcv(r[5], r[3], r[4], r[2], r[6])), false);
  assert.equal(EMPTY_INTERVAL_FILLER_PROVIDERS.has("gateio-spot"), false);
});

test("Unverified venues (Bybit 403 and KuCoin geo-refused from here) are not enabled", () => {
  for (const id of ["bybit-spot", "kucoin-spot", "hyperliquid-spot"]) assert.equal(EMPTY_INTERVAL_FILLER_PROVIDERS.has(id), false, id);
});
