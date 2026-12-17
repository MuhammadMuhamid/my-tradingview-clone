import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  canonicalCandleSemantics, canonicalDisplayParts, displaySymbol, instrumentTypeLabel,
  isEquityInstrumentId, storedSymbol,
} from "../lib/instrument";
import { heldWindow } from "../lib/useCandleHistory";
import type { Candle } from "../lib/types";

const ROOT = path.resolve(__dirname, "..");
const read = (relative: string) => fs.readFileSync(path.join(ROOT, relative), "utf8");
const aapl = "instrument:v1:NASDAQ:stock:AAPL:USD:USD:cash";
const spy = "instrument:v1:ARCA:etf:SPY:USD:USD:cash";

test("canonical stock and ETF identities preserve venue and product collisions", () => {
  assert.deepEqual(canonicalDisplayParts(aapl), {
    venue: "NASDAQ", type: "stock", base: "AAPL", quote: "USD", settlement: "USD",
    series: "cash", expiry: null,
  });
  assert.equal(isEquityInstrumentId(aapl), true);
  assert.equal(isEquityInstrumentId(spy), true);
  assert.equal(storedSymbol(aapl), aapl);
  assert.equal(displaySymbol(aapl), "NASDAQ:AAPL/USD · STOCK");
  assert.equal(displaySymbol(spy), "ARCA:SPY/USD · ETF");
  assert.equal(instrumentTypeLabel("etf"), "ETF");
  assert.notEqual(displaySymbol(aapl), displaySymbol("instrument:v1:NYSE:stock:AAPL:USD:USD:cash"));
  assert.equal(isEquityInstrumentId("instrument:v1:NASDAQ:stock:AAPL:USD:USD:spot"), false);
});

test("equity chart requests are explicitly regular-session, with the adjustment always stated (raw by default)", () => {
  const source = read("lib/api.ts");
  /*
   * OWNER17 CH-01: the adjustment is the pane's choice now (raw or adjusted),
   * but it is still always SENT — never left to a server default — and both
   * depth and range requests still default to raw when a caller says nothing.
   */
  const contract = "session=regular&adjustment=${adjustment}${canonicalCandleSemantics";
  assert.equal(source.split(contract).length - 1, 2,
    "both depth and range requests must preserve the same study-safe boundary");
  assert.equal(source.split('adjustment: EquityAdjustment = "raw"').length - 1, 2,
    "a caller that names no adjustment still asks for raw");
  assert.equal(canonicalCandleSemantics(aapl), "&purpose=chart");
  assert.equal(canonicalCandleSemantics(aapl, "backtest"), "&purpose=backtest");
  assert.match(source, /equityInstrument:.*EquityInstrumentResponse/s);
});

test("closed equity sessions do not trigger crypto-style 24/7 tail repair", () => {
  const old = Date.parse("2026-03-06T20:59:00.000Z");
  const bar: Candle = { symbol: aapl, interval: "1m", openTime: old,
    closeTime: old + 59_999, open: 100, high: 101, low: 99, close: 100, volume: 10 };
  assert.equal(heldWindow([bar], { symbol: aapl, interval: "1m", bars: 1000 },
    Date.parse("2026-03-09T12:00:00.000Z")).stale, false);
  // DATA-06 widened the rule from stocks/ETFs to every session market (FX, OANDA metals).
  assert.match(read("lib/useCandleHistory.ts"), /if \(isSessionMarketId\(symbol\)\) return data;/);
});

test("workstation identity makes venue, session, feed delay and adjustment legible", () => {
  const identity = read("components/tv/EquityIdentity.tsx");
  const legend = read("components/tv/PaneLegend.tsx");
  for (const semantic of ["Regular · 09:30–16:00 ET", "holidays/early closes", "RAW · execution-compatible",
    "Feed entitlement", "Declared delay", "Historical embargo", "Explicit split/dividend events",
    "Extended-hours bars are excluded", "Adjusted history is analysis-only", "never assumed"]) {
    assert.match(identity, new RegExp(semantic.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  }
  // OWNER17 CH-01 review L6: a group, not a live region, since it now holds the series control.
  assert.match(identity, /role="group" aria-label="Equity market-data semantics"/);
  assert.doesNotMatch(identity, /role="status"/);
  assert.match(identity, /aria-label="Equity market-data semantics"/);
  assert.match(identity, /max-sm:fixed max-sm:left-3 max-sm:right-3/);
  assert.match(legend, /<EquityIdentity symbol=\{symbol\}/);
});

test("search and watchlists carry stock and ETF category without collapsing canonical ids", () => {
  /*
   * TVP8 R4: the dialog's claims moved into `lib/symbolSearch` as tables.
   * These used to grep `["stock", "STOCK"]` out of the JSX — the uppercase
   * type tabs the repaired dialog does not have, because the reference's row
   * grammar says the product type in three quiet lowercase words instead.
   * The capability being asserted is unchanged: stocks and ETFs are offered,
   * and an equity row still carries its feed and delay.
   */
  const search = read("lib/symbolSearch.ts");
  const watchlist = read("components/tv/Watchlist.tsx");
  assert.match(search, /stock: "Stock"/);
  assert.match(search, /etf: "ETF"/);
  assert.match(search, /id: "stocks"[\s\S]*?type: "stock"/);
  assert.match(search, /id: "funds"[\s\S]*?type: "etf"/);
  // OWNER17 CH-01: the session and feed are the instrument's; raw/adjusted is the pane's, said on its legend.
  assert.match(search, /`REG · \$\{row\.equity\.marketData\.defaultFeed\.toUpperCase\(\)\}`/);
  assert.doesNotMatch(search, /REG · RAW ·/);
  // X-08: a declared delay is never printed as a measured "0s delay".
  assert.doesNotMatch(search, /feedDelaySeconds\}s delay/);
  assert.doesNotMatch(read("components/tv/EquityIdentity.tsx"), /feedDelaySeconds\}s delay/);
  assert.match(watchlist, /"us_equity" as const/);
  assert.match(watchlist, /canonicalDisplayParts\(s\)/);
});

test("equity alert controls open the dialog; the server answers whether the alert can be evaluated (OWNER17 AL-01)", () => {
  const page = read("app/chart/page.tsx");
  assert.match(page, /alertCapability\(symbol\)/);
  assert.doesNotMatch(read("lib/workstation.ts"), /reason: supported \? null : "Alerts are unavailable/);
  assert.match(page, /onOpenAutomation=\{openAutomation\}/);
});
