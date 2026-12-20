/**
 * R21 item 4: the curated cross-venue identity mapping groups ONLY the venue
 * codes it lists, each with its source — never by ticker, name or quote, and
 * never a wrapped, leveraged or derivative instrument.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  UNDERLYING_IDENTITY_ENTRIES, UNDERLYING_IDENTITY_VERSION, exportUnderlying, underlyingOf,
} from "../src/shariah/underlyingIdentity";
import { refusalFor } from "../src/shariah/crossVenueAdoption";

test("only the listed venue codes are mapped; a matching ticker alone is not identity", () => {
  assert.equal(underlyingOf("BINANCE", "BTC")?.id, "BTC");
  assert.equal(underlyingOf("COINBASE", "BTC")?.id, "BTC");
  assert.equal(underlyingOf("KRAKEN", "XBT")?.id, "BTC", "Kraken's own code for Bitcoin, mapped by Kraken's metadata");
  assert.equal(underlyingOf("KRAKEN", "BTC"), null, "Kraken's catalogue does not use BTC; the ticker alone is not mapped");
  assert.equal(underlyingOf("BYBIT", "BTC"), null, "same ticker on an unmapped venue");
  assert.equal(underlyingOf("OKX", "ETH"), null);
  for (const code of ["WBTC", "CBBTC", "BTCB", "BTC3L", "BTCUP", "WETH", "STETH", "CBETH", "ETHUP", "MSOL", "JITOSOL"]) {
    for (const venue of ["BINANCE", "COINBASE", "KRAKEN"]) assert.equal(underlyingOf(venue, code), null, `${venue} ${code}`);
  }
  assert.equal(underlyingOf("COINBASE", "BTC", "perpetual"), null, "a derivative is never mapped");
  assert.equal(underlyingOf("BINANCE", "BTC", "future"), null);
});

test("every entry is a native asset with one sourced listing per venue", () => {
  assert.deepEqual(UNDERLYING_IDENTITY_ENTRIES.map((e) => e.id), ["BTC", "ETH", "SOL"]);
  for (const e of UNDERLYING_IDENTITY_ENTRIES) {
    assert.equal(new Set(e.listings.map((l) => l.venueId)).size, e.listings.length);
    for (const l of e.listings) {
      assert.match(l.evidence.url, /^https:\/\//);
      assert.match(l.evidence.date, /^\d{4}-\d{2}-\d{2}$/);
      assert.ok(l.evidence.document.length > 0 && l.evidence.publisher.length > 0 && l.evidence.statement.length > 0);
    }
  }
});

test("export: a mapped subject names its verified underlying and sources; an unmapped one is unchanged", () => {
  const cb = exportUnderlying("COINBASE", "BTC")!;
  const kr = exportUnderlying("KRAKEN", "XBT")!;
  assert.equal(cb.id, kr.id);
  assert.equal(cb.mappingVersion, UNDERLYING_IDENTITY_VERSION);
  assert.ok(cb.sources.some((s) => s.venueId === "KRAKEN" && s.baseAsset === "XBT" && /kraken\.com/.test(s.url)));
  assert.match(cb.statement, /never applies to a derivative, leveraged, wrapped or bridged product/);
  assert.equal(exportUnderlying("COINBASE", "WBTC"), undefined);
  assert.equal(exportUnderlying("KRAKEN", "BTC"), undefined);
});

test("adoption targets: derivatives, unmapped and malformed ids are refused with the reason", () => {
  assert.equal(refusalFor("instrument:v1:KRAKEN:spot:XBT:USD:USD:spot"), null);
  assert.match(refusalFor("instrument:v1:BINANCE:perpetual:BTC:USDT:USDT:perpetual")!, /not spot ownership.*excluded by type/s);
  assert.match(refusalFor("instrument:v1:COINBASE:spot:WBTC:USD:USD:spot")!, /not in the verified identity mapping/);
  assert.match(refusalFor("instrument:v1:BYBIT:spot:BTC:USDT:USDT:spot")!, /never treated as the same asset/);
  assert.equal(refusalFor("BTCUSDT"), "Not a listing id.");
  assert.match(refusalFor("instrument:v1:BINANCE:spot:BTC:USDC:USDC:spot")!, /Only Binance Spot USDT/);
});
