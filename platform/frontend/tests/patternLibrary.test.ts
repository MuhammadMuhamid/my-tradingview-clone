/**
 * PATTERNS-01: the pattern library the Indicators dialog, the command palette
 * and the Screener links read.
 *
 * The library holds names, descriptions and search words for patterns the
 * Screener service detects; it detects nothing itself. So the first thing to
 * hold is that it cannot drift from the two Python catalogs it describes —
 * they are read here, from source, and compared id by id and name by name.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  patternBarsNote,
  CANDLESTICK_PATTERNS, CHART_PATTERNS, isGroupOn, isPatternOn, parsePatternChartLink,
  patternBlockReason, patternSource, patternChartQuery, patternEntries, searchPatterns, setCandlePatternOn,
  setGroupOn, setPatternOn, type CandleSwitchState, type PatternEntry,
} from "../lib/patternLibrary";
import { buildCommands, rankCommands, runCommand, type CommandHandlers } from "../lib/commandPalette";
import { CATEGORY_OPTIONS } from "../lib/scanner/columns";
import { patternProvenance } from "../lib/scanner/api";

const SCREENER = path.join(__dirname, "..", "..", "screener", "backend", "app", "indicators");
const py = (file: string): string => fs.readFileSync(path.join(SCREENER, file), "utf8");

/** `("id", "Name", …)` rows of a Python `_ROWS` table. */
function pythonRows(source: string): { id: string; name: string }[] {
  const table = /_ROWS = [([]([\s\S]*?)\n[\])]/.exec(source);
  assert.ok(table, "the Python catalog table was not found");
  return [...table[1]!.matchAll(/\(\s*"([a-z0-9_]+)",\s*"([^"]+)"/g)]
    .map((m) => ({ id: m[1]!, name: m[2]! }));
}

test("the library is exactly the detectors' catalogs: 44 candlestick and 16 chart patterns", () => {
  const candles = pythonRows(py("candles.py"));
  const classical = pythonRows(py("classical.py"));
  assert.equal(candles.length, 44);
  assert.equal(classical.length, 16);
  assert.deepEqual(CANDLESTICK_PATTERNS.map((p) => ({ id: p.id, name: p.name })), candles);
  assert.deepEqual(CHART_PATTERNS.map((p) => ({ id: p.id, name: p.name })), classical);
});

test("every pattern has a one-line description that makes no forecast", () => {
  for (const p of [...CANDLESTICK_PATTERNS, ...CHART_PATTERNS]) {
    assert.ok(p.description.length > 10, `${p.id} has no description`);
    assert.doesNotMatch(p.description, /\n/, `${p.id}: one line`);
    assert.doesNotMatch(p.description, /\b(will|expect|signal|predict|likely|probab)/i,
      `${p.id} describes a shape, not what happens next`);
  }
});

test("the live catalog's names and order win; descriptions are merged in", () => {
  const live = [{ id: "doji", name: "Doji (live)", direction: "none" }, { id: "new_one", name: "New", direction: "bull" }];
  const merged = patternEntries("candles", live);
  assert.deepEqual(merged.map((p) => p.name), ["Doji (live)", "New"]);
  assert.match(merged[0]!.description, /almost no body/);
  assert.equal(merged[1]!.description, "");
  assert.equal(patternEntries("classical", null).length, 16, "no answer: this build's own copy");
});

const ids = (list: PatternEntry[]): string[] => list.map((p) => p.id);
const all = [...CANDLESTICK_PATTERNS, ...CHART_PATTERNS];

test("search finds patterns by name and the words people type", () => {
  assert.deepEqual(ids(searchPatterns(all, "engulfing")), ["engulfing_bearish", "engulfing_bullish"]);
  assert.equal(ids(searchPatterns(all, "bullish engulfing"))[0], "engulfing_bullish");
  assert.deepEqual(ids(searchPatterns(all, "head and shoulders")),
    ["head_and_shoulders", "inverse_head_and_shoulders"]);
  assert.deepEqual(ids(searchPatterns(all, "h&s")), ["head_and_shoulders", "inverse_head_and_shoulders"]);
  assert.ok(ids(searchPatterns(all, "hammer")).includes("hammer_bullish"));
  assert.ok(ids(searchPatterns(all, "hammer")).includes("inverted_hammer_bullish"));
  const doji = ids(searchPatterns(all, "doji"));
  assert.equal(doji[0], "doji");
  assert.ok(doji.includes("dragonfly_doji_bullish") && doji.includes("gravestone_doji_bearish"));
  assert.equal(ids(searchPatterns(all, "double top"))[0], "double_top");
  assert.equal(ids(searchPatterns(all, "w pattern"))[0], "double_bottom", "an alias phrase ranks first");
  assert.deepEqual(searchPatterns(all, ""), []);
  assert.deepEqual(searchPatterns(all, "zzzz"), []);
});

/** A fake of the per-pane state, recording what an entry point did to it. */
function fakeState(start: Partial<CandleSwitchState> = {}) {
  const state: CandleSwitchState = {
    enabled: false, selectedIds: null, direction: "both",
    setEnabled: (next) => { state.enabled = next; },
    setSelectedIds: (next) => { state.selectedIds = next; },
    setDirection: (next) => { state.direction = next; },
    ...start,
  };
  return state;
}
const ALL_IDS = CANDLESTICK_PATTERNS.map((p) => p.id);
const entry = (id: string) => CANDLESTICK_PATTERNS.find((p) => p.id === id)!;

test("one switch on, from off: the overlay shows just that pattern", () => {
  const s = fakeState();
  setPatternOn(s, ALL_IDS, "engulfing_bullish", true);
  assert.equal(s.enabled, true);
  assert.deepEqual(s.selectedIds, ["engulfing_bullish"]);
  assert.equal(isPatternOn(s, "engulfing_bullish"), true);
  assert.equal(isPatternOn(s, "doji"), false);
  assert.equal(isGroupOn(s), false);
  setPatternOn(s, ALL_IDS, "doji", true);
  assert.deepEqual(s.selectedIds, ["engulfing_bullish", "doji"]);
});

test("switching the last one off turns the overlay off and resets to all", () => {
  const s = fakeState({ enabled: true, selectedIds: ["doji"] });
  setPatternOn(s, ALL_IDS, "doji", false);
  assert.equal(s.enabled, false);
  assert.equal(s.selectedIds, null);
});

test("one off while all are shown keeps the other 43", () => {
  const s = fakeState({ enabled: true, selectedIds: null });
  setPatternOn(s, ALL_IDS, "doji", false);
  assert.equal(s.enabled, true);
  assert.equal(s.selectedIds!.length, 43);
  assert.equal(isPatternOn(s, "doji"), false);
});

test("Show all is the whole catalog, exactly what the right-click row switches on", () => {
  const s = fakeState({ enabled: true, selectedIds: ["doji"] });
  setGroupOn(s, true);
  assert.equal(s.enabled, true);
  assert.equal(s.selectedIds, null);
  assert.equal(isGroupOn(s), true);
  setGroupOn(s, false);
  assert.equal(s.enabled, false);
});

test("a bearish pattern switched on is let through a bullish-only direction filter", () => {
  const s = fakeState({ direction: "bull" });
  setCandlePatternOn(s, ALL_IDS, entry("engulfing_bearish"), true);
  assert.equal(s.direction, "both");
  const t = fakeState({ direction: "bull" });
  setCandlePatternOn(t, ALL_IDS, entry("hammer_bullish"), true);
  assert.equal(t.direction, "bull", "a pattern the filter already lets through leaves it alone");
});

test("the reason a chart cannot show patterns is said in words", () => {
  assert.equal(patternBlockReason("instrument:v1:BINANCE:spot:BTC:USDT:USDT:spot", false), null);
  assert.equal(patternBlockReason("BTCUSDT", false), null);
  assert.equal(patternBlockReason("BTCUSDT", true), "Patterns are not shown during Bar Replay.");
  // R20-01 (owner): every compatible chart runs patterns — any crypto venue, perpetuals, stocks, ETFs, FX, metals.
  for (const id of [
    "instrument:v1:COINBASE:spot:BTC:USD:USD:spot", "instrument:v1:KRAKEN:spot:ETH:USD:USD:spot",
    "instrument:v1:BYBIT:spot:BTC:USDT:USDT:spot", "instrument:v1:BINANCE:perpetual:BTC:USDT:USDT:perpetual",
    "instrument:v1:OANDA:fx_pair:EUR:USD:USD:cash", "instrument:v1:OANDA:commodity:XAU:USD:USD:cash",
    "instrument:v1:NASDAQ:stock:AAPL:USD:USD:cash", "instrument:v1:ARCA:etf:SPY:USD:USD:cash",
  ]) assert.equal(patternBlockReason(id, false), null, id);
  assert.equal(patternBlockReason("instrument:v1:CBOE_INDEX:index:SPX:USD:USD:cash", false),
    "Patterns are not yet available on index charts. They run on crypto, stock, ETF, FX and metals charts.");
});

test("pattern requests carry the chart's own venue and type, never Binance for Coinbase bars", () => {
  assert.equal(patternSource("instrument:v1:COINBASE:spot:BTC:USD:USD:spot"), "COINBASE:BTCUSD");
  assert.equal(patternSource("instrument:v1:KRAKEN:spot:ETH:USD:USD:spot"), "KRAKEN:ETHUSD");
  assert.equal(patternSource("instrument:v1:BINANCE:spot:BTC:USDT:USDT:spot"), "BTCUSDT");
  assert.equal(patternSource("BTCUSDT"), "BTCUSDT");
  assert.equal(patternSource("instrument:v1:BYBIT:spot:BTC:USDT:USDT:spot"), "BYBIT:BTCUSDT");
  // A perpetual is never cached or sent as its spot pair.
  assert.equal(patternSource("instrument:v1:COINBASE:perpetual:BTC:USD:USD:perpetual"), "COINBASE:BTCUSD:perpetual");
  assert.equal(patternSource("instrument:v1:NASDAQ:stock:AAPL:USD:USD:cash"), "NASDAQ:AAPL:stock");
  assert.equal(patternSource("instrument:v1:OANDA:fx_pair:EUR:USD:USD:cash"), "OANDA:EURUSD:fx_pair");
  assert.equal(patternSource("instrument:v1:CBOE_INDEX:index:SPX:USD:USD:cash"), null);
  assert.deepEqual(patternProvenance("COINBASE:BTCUSD"), { venue: "COINBASE", market_type: "spot", symbol: "BTCUSD" });
  assert.deepEqual(patternProvenance("BTCUSDT"), { venue: "BINANCE", market_type: "spot", symbol: "BTCUSDT" });
  assert.deepEqual(patternProvenance("NASDAQ:AAPL:stock"), { venue: "NASDAQ", market_type: "stock", symbol: "AAPL" });
  assert.deepEqual(patternProvenance("COINBASE:BTCUSD:perpetual"), { venue: "COINBASE", market_type: "perpetual", symbol: "BTCUSD" });
});

test("a Screener link carries timeframe, overlay, pattern and bar — and reads back", () => {
  const query = patternChartQuery({ timeframe: "1h", kind: "candles", patternId: "engulfing_bullish", at: 1_767_225_600_000 });
  assert.equal(query, "&interval=1h&patterns=candles&pattern=engulfing_bullish&at=1767225600000");
  assert.deepEqual(parsePatternChartLink(`?source=scanner&symbol=BTCUSDT${query}`), {
    interval: "1h", kind: "candles", patternId: "engulfing_bullish", at: 1_767_225_600_000, occurrenceId: null, through: null,
  });
  assert.equal(patternChartQuery({ timeframe: "15m" }), "&interval=15m");
  assert.deepEqual(parsePatternChartLink("?source=scanner&symbol=BTCUSDT&interval=15m"),
    { interval: "15m", kind: null, patternId: null, at: null, occurrenceId: null, through: null });
});

test("a timeframe the chart does not store identically carries nothing", () => {
  assert.equal(patternChartQuery({ timeframe: "1w", kind: "classical", patternId: "double_top" }), "");
  assert.equal(patternChartQuery({ timeframe: "3d" }), "");
  assert.equal(parsePatternChartLink("?source=scanner&symbol=BTCUSDT&interval=1w"), null);
});

test("malformed link parts are ignored, never guessed", () => {
  assert.equal(parsePatternChartLink("?symbol=BTCUSDT&interval=1h"), null, "not a Screener link");
  const link = parsePatternChartLink(
    "?source=scanner&symbol=BTCUSDT&interval=1h&patterns=classical&pattern=not_a_pattern&at=-4");
  assert.deepEqual(link, { interval: "1h", kind: "classical", patternId: null, at: null, occurrenceId: null, through: null });
  assert.equal(parsePatternChartLink("?source=scanner&interval=1h&patterns=oops&pattern=doji")!.patternId, null);
});

test("the Screener status filter offers what the detector returns", () => {
  const statuses = [...py("classical.py").matchAll(/\bstatus = "([a-z]+)"/g)].map((m) => m[1]!);
  assert.deepEqual([...new Set(statuses)].sort(), ["awaiting", "failed", "indefinable", "reached"]);
  assert.deepEqual([...CATEGORY_OPTIONS.classical_status!].sort(), [...new Set(statuses)].sort(),
    "`developing` is never returned; `indefinable` is");
});

test("the command palette finds patterns by name and alias", () => {
  const commands = buildCommands([], true);
  const patterns = commands.filter((c) => c.kind === "pattern");
  assert.equal(patterns.length, 60);
  assert.equal(new Set(commands.map((c) => c.id)).size, commands.length);
  const top = (q: string) => rankCommands(commands, q)[0]!;
  assert.equal(top("head and shoulders").id, "pattern:classical:head_and_shoulders");
  assert.equal(top("double top").id, "pattern:classical:double_top");
  assert.ok(rankCommands(commands, "bullish engulfing").some((c) => c.id === "pattern:candles:engulfing_bullish"));
  assert.ok(rankCommands(commands, "engulfing").some((c) => c.id === "pattern:candles:engulfing_bearish"));
  assert.ok(rankCommands(commands, "hammer").some((c) => c.id === "pattern:candles:hammer_bullish"));
});

test("a palette pattern switches the pattern on, or opens Indicators where it lives", () => {
  const command = buildCommands([], true).find((c) => c.id === "pattern:candles:engulfing_bullish")!;
  const calls: string[] = [];
  const base: CommandHandlers = {
    drawing: () => calls.push("drawing"), indicator: () => calls.push("indicator"),
    chartType: () => calls.push("chartType"), action: (a) => calls.push(`action:${a}`),
  };
  runCommand(command, { ...base, pattern: (kind, id) => calls.push(`pattern:${kind}:${id}`) });
  runCommand(command, base);
  assert.deepEqual(calls, ["pattern:candles:engulfing_bullish", "action:indicators"]);
});

test("R20-01 review: a session market's pattern panel says what bars were read", () => {
  assert.equal(patternBarsNote(undefined), null);
  assert.equal(patternBarsNote({ bars: "contiguous", session_gaps: 0 }), null);
  assert.equal(patternBarsNote({ bars: "session", session_gaps: 0 }), "Session market: these bars have no breaks.");
  assert.match(patternBarsNote({ bars: "session", session_gaps: 1 })!, /^Session market: 1 break between bars \(market closures, or hours with no trades\)/);
  assert.match(patternBarsNote({ bars: "session", session_gaps: 1200 })!, /1,200 breaks/);
});
