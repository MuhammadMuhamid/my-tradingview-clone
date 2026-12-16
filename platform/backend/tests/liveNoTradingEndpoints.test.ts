/**
 * LIVE-01 safety: the live-data code never constructs a trading endpoint.
 *
 * The OANDA practice token is also a demo TRADING token, and Alpaca paper keys
 * can place paper orders. This code must use them only for market data:
 *  - statically, no new live-data module names an order/trade/position/
 *    transaction path, a live (fxtrade) host, or Alpaca's trading API host;
 *  - at run time, every URL the OANDA client and stream request, and every
 *    Alpaca stream URL, is a market-data URL on the allowlist.
 */
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import path from "node:path";
import { ALPACA_IEX_STREAM_URL } from "../src/market/alpacaStream";
import {
  createOandaPricingUpstream, createOandaV20Http, OANDA_PRACTICE_REST_ORIGIN, OANDA_PRACTICE_STREAM_ORIGIN, oandaReadUrl,
} from "../src/market/oandaV20";

const LIVE_MODULES = ["src/market/liveRelay.ts", "src/market/alpacaStream.ts", "src/market/oandaV20.ts",
  "src/api/routes/marketLive.ts"];

const TRADING_PATH = /\/(?:v\d\/)?(?:orders|trades|positions|transactions|openTrades|openPositions)\b/i;
const FORBIDDEN_HOST = /(?:api|stream)-fxtrade\.oanda\.com|paper-api\.alpaca\.markets|(?<!data\.)api\.alpaca\.markets/i;

/** String literals and template literals only: prose in comments may name what is forbidden. */
function literals(source: string): string[] {
  const out: string[] = [];
  const pattern = /"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`/g;
  const withoutComments = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
  for (const match of withoutComments.matchAll(pattern)) out.push(match[0]);
  return out;
}

test("no live-data module contains a trading path or a trading/live host", () => {
  for (const file of LIVE_MODULES) {
    const source = fs.readFileSync(path.join(__dirname, "..", file), "utf8");
    for (const literal of literals(source)) {
      assert.doesNotMatch(literal, TRADING_PATH, `${file}: ${literal}`);
      assert.doesNotMatch(literal, FORBIDDEN_HOST, `${file}: ${literal}`);
    }
  }
});

function allowed(url: URL): boolean {
  if (url.origin === OANDA_PRACTICE_REST_ORIGIN) return /^\/v3\/instruments\/[A-Z0-9]+_[A-Z0-9]+\/candles$/.test(url.pathname)
    || /^\/v3\/accounts\/[\d-]+\/pricing$/.test(url.pathname)
    // DATA-06: the account's instrument list (read-only metadata: which pairs/metals it may price).
    || /^\/v3\/accounts\/[\d-]+\/instruments$/.test(url.pathname);
  if (url.origin === OANDA_PRACTICE_STREAM_ORIGIN) return /^\/v3\/accounts\/[\d-]+\/pricing\/stream$/.test(url.pathname);
  return url.href === ALPACA_IEX_STREAM_URL;
}

test("every URL the live-data clients request is a market-data URL", async () => {
  const requested: URL[] = [];
  const fetchImpl = (async (input: string | URL | Request) => {
    requested.push(new URL(String(input instanceof Request ? input.url : input)));
    const url = new URL(String(input));
    const body = url.pathname.endsWith("/candles") ? { candles: [] }
      : url.pathname.endsWith("/instruments") ? { instruments: [] } : { prices: [] };
    return new Response(url.pathname.endsWith("/stream") ? "" : JSON.stringify(body), { status: 200 });
  }) as typeof fetch;
  const credentials = { token: "fixture", accountId: "101-004-1234567-001" };
  const client = createOandaV20Http({ ...credentials, fetchImpl });
  await client.candles("EUR_USD", "1m", Date.UTC(2026, 11, 14), Date.UTC(2026, 11, 14, 1));
  await client.candles("USD_JPY", "1d", Date.UTC(2026, 0, 1), Date.UTC(2026, 11, 1), { basis: "bid" });
  await client.pricing(["EUR_USD", "GBP_USD"]);
  await client.instruments!();
  const upstream = createOandaPricingUpstream({ ...credentials, fetchImpl });
  await new Promise<void>((resolve) => {
    const connection = upstream.open(["EUR_USD"], { onReady: () => {}, onTick: () => {}, onAlive: () => {},
      onFailure: () => {}, onClose: () => { connection.close(); resolve(); } });
  });
  assert.ok(requested.length >= 5);
  for (const url of requested) {
    assert.ok(allowed(url), `not a market-data URL: ${url.href}`);
    assert.doesNotMatch(url.pathname, TRADING_PATH);
  }
  assert.equal(new URL(ALPACA_IEX_STREAM_URL).host, "stream.data.alpaca.markets");
});

test("the only OANDA URL builder cannot be bent into a trading path", () => {
  const evil = ["EUR_USD/../../accounts/1/orders", "orders", "EUR_USD?x=/orders"];
  for (const instrument of evil) {
    assert.throws(() => oandaReadUrl({ kind: "candles", instrument, granularity: "M1", price: "M", from: 0, count: 1 }));
  }
  assert.throws(() => oandaReadUrl({ kind: "pricing_stream", accountId: "101-004-1234567-001/orders", instruments: ["EUR_USD"] }));
  assert.throws(() => oandaReadUrl({ kind: "pricing", accountId: "101-004-1234567-001", instruments: ["EUR_USD", "x/trades"] }));
});
