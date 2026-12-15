/**
 * str.format / str.tostring formatting.
 *
 * Reference vectors come from two places, cited per test:
 *  - the Pine v5/v6 reference entry for `str.format`, whose examples list the
 *    exact strings TradingView returns;
 *  - Java's MessageFormat / DecimalFormat documentation (Pine's formatter is
 *    modelled on them): HALF_EVEN rounding, `#`/`0` digits, grouping size,
 *    `;` negative subpattern, `'` quoting.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { formatDecimal, formatMintick, formatVolume, messageFormat } from "../src/pine/format";
import { PineInterpreter } from "../src/pine/interpreter";
import { Broker } from "../src/engine/broker";
import type { Bars } from "../src/engine/mtf";

test("str.format: the Pine reference's own examples", () => {
  // Pine reference, str.format, "EXAMPLES" block.
  assert.equal(messageFormat("{0,number,#.#}", [1.34]), "1.3");
  assert.equal(messageFormat("{0,number,integer}", [1.34]), "1");
  assert.equal(messageFormat("{0,number,currency}", [1.34]), "$1.34");
  assert.equal(messageFormat("{0,number,percent}", [0.5]), "50%");
  assert.equal(messageFormat("Number {0} is not {1} to {2}", [1, "equal", 4]), "Number 1 is not equal to 4");
  assert.equal(messageFormat("{0} != {0, number, #.#}", [1.34]), "1.34 != 1.3");
  assert.equal(
    messageFormat("{0, number, integer} is equal to 1, but {1, number, integer} is equal to 2", [1.34, 1.75]),
    "1 is equal to 1, but 2 is equal to 2",
  );
});

test("str.format: default number style is #,##0.### (grouped, ≤3 decimals)", () => {
  // Java MessageFormat: a bare {n} with a Number uses NumberFormat.getInstance().
  assert.equal(messageFormat("{0}", [1234567.891]), "1,234,567.891");
  assert.equal(messageFormat("{0}", [0.12345]), "0.123");
  assert.equal(messageFormat("{0}", [-2.5]), "-2.5");
  assert.equal(messageFormat("{0}", [NaN]), "NaN");
  assert.equal(messageFormat("{0} {1}", [true, "x"]), "true x");
});

test("str.format: quoting, missing args and errors", () => {
  // MessageFormat: '' is one quote; text inside '…' is literal, braces included.
  assert.equal(messageFormat("it''s {0}", [1]), "it's 1");
  assert.equal(messageFormat("'{0}' is {0}", [7]), "{0} is 7");
  // A reference to an argument that was not supplied stays visible.
  assert.equal(messageFormat("{0} and {3}", [1]), "1 and {3}");
  assert.throws(() => messageFormat("{0", [1]), /unmatched/);
  assert.throws(() => messageFormat("{x}", [1]), /not a valid argument/);
  assert.throws(() => messageFormat("{0,date}", [1]), /not supported/);
});

test("DecimalFormat patterns: digits, grouping, HALF_EVEN, negative subpattern", () => {
  assert.equal(formatDecimal(3.14159, "#.##"), "3.14");
  assert.equal(formatDecimal(3.1, "#.##"), "3.1");      // # is optional
  assert.equal(formatDecimal(3.1, "0.00"), "3.10");     // 0 is mandatory
  assert.equal(formatDecimal(7, "000"), "007");
  assert.equal(formatDecimal(1234567, "#,##0"), "1,234,567");
  assert.equal(formatDecimal(1234567, "#,####"), "123,4567"); // grouping = digits after last comma
  // HALF_EVEN on the exact binary value: 0.125 is an exact tie → even (0.12);
  // 0.375 is an exact tie → 0.38; 1.005 is really 1.00499… → 1.
  assert.equal(formatDecimal(0.125, "0.00"), "0.12");
  assert.equal(formatDecimal(0.375, "0.00"), "0.38");
  assert.equal(formatDecimal(1.005, "#.##"), "1");
  assert.equal(formatDecimal(2.5, "#"), "2");
  assert.equal(formatDecimal(3.5, "#"), "4");
  assert.equal(formatDecimal(-1.5, "#.#;(#.#)"), "(1.5)");
  assert.equal(formatDecimal(0.256, "#.#%"), "25.6%");
  assert.equal(formatDecimal(5, "'#'#"), "#5");
  // Engine choices documented in format.ts: a leading 0 is kept, and a value
  // that rounds to zero has no sign.
  assert.equal(formatDecimal(0.5, "#.##"), "0.5");
  assert.equal(formatDecimal(-0.001, "#.##"), "0");
  assert.equal(formatDecimal(1e22, "#"), "10000000000000000000000");
  assert.throws(() => formatDecimal(1, "0.0E0"), /scientific/);
});

test("format.mintick and format.volume helpers", () => {
  assert.equal(formatMintick(1.23456, 0.01), "1.23");
  assert.equal(formatMintick(1.235, 0.005), "1.235");
  assert.equal(formatMintick(1.2, 0.01), "1.20");
  assert.equal(formatMintick(100.4, 0.5), "100.5");
  assert.equal(formatMintick(0.000012345, 1e-8), "0.00001235");
  assert.equal(formatMintick(-0.001, 0.01), "0.00");
  assert.equal(formatVolume(1234), "1.234K");
  assert.equal(formatVolume(2_500_000), "2.5M");
  assert.equal(formatVolume(999), "999");
});

function bars(n: number): Bars {
  const time: number[] = [], closeTime: number[] = [], o: number[] = [], h: number[] = [],
    l: number[] = [], c: number[] = [], v: number[] = [];
  for (let i = 0; i < n; i++) {
    time.push(1_700_000_000_000 + i * 60_000); closeTime.push(1_700_000_000_000 + (i + 1) * 60_000 - 1);
    o.push(100); h.push(101); l.push(99); c.push(100.123456); v.push(1500);
  }
  return { symbol: "TESTUSDT", interval: "1m", time, open: o, high: h, low: l, close: c, volume: v, closeTime, length: n };
}

function labelTexts(src: string, broker?: Broker): string[] {
  const b = bars(2);
  const out = new PineInterpreter(src).run({ bars: b, startIdx: 0, endIdx: 1, broker });
  return out.drawings.labels.map((x) => x.text);
}

test("interpreter: str.format and str.tostring reach the formatter", () => {
  const texts = labelTexts(`//@version=5
indicator("fmt", overlay=true)
if barstate.islast
    label.new(bar_index, close, str.format("{0} / {1,number,#.##} / {2}", close, close, "ok"))
    label.new(bar_index, close, str.tostring(close))
    label.new(bar_index, close, str.tostring(close, "#.#"))
    label.new(bar_index, close, str.tostring(1/3))
    label.new(bar_index, close, str.tostring(close, format.mintick))
    label.new(bar_index, close, str.tostring(volume, format.volume))
    label.new(bar_index, close, str.tostring(true))
`);
  assert.deepEqual(texts, [
    "100.123 / 100.12 / ok",
    "100.123456",          // default format #.########## (Pine reference, str.tostring)
    "100.1",
    "0.3333333333",
    "100.123456",          // no broker → tick unknown → default format
    "1.5K",
    "true",
  ]);
});

test("interpreter: format.mintick uses the strategy's tick size", () => {
  const broker = new Broker({ initialCapital: 1000, commissionPct: 0, slippageTicks: 0, tickSize: 0.01, qtyCash: 100 });
  const texts = labelTexts(`//@version=5
strategy("fmt")
if barstate.islast
    label.new(bar_index, close, str.tostring(close, format.mintick))
`, broker);
  assert.deepEqual(texts, ["100.12"]);
});

test("interpreter: an unsupported format is a line-numbered error, not a silent echo", () => {
  assert.throws(
    () => labelTexts(`//@version=5
indicator("fmt")
label.new(bar_index, close, str.format("{0,date,short}", time))
`),
    (err: Error & { line?: number }) => /not supported/.test(err.message) && err.line === 3,
  );
});

test("str.tostring: large values print their shortest digits, not the binary expansion (review P1)", () => {
  // Java DigitList starts from Double.toString; the exact value only breaks ties.
  assert.equal(formatDecimal(12345678.9, "#.##########"), "12345678.9");
  assert.equal(formatDecimal(98765432.1, "#.##########"), "98765432.1");
  assert.equal(messageFormat("{0,number,#.##########}", [1234567.89]), "1234567.89");
  // minFrac still pads when the shortest form is shorter.
  assert.equal(formatDecimal(12345678.9, "0.000"), "12345678.900");
  // A real HALF_EVEN tie is still decided on the exact value.
  assert.equal(formatDecimal(0.125, "0.00"), "0.12");
  assert.equal(formatDecimal(0.375, "0.00"), "0.38");
});
