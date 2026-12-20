/**
 * R23 S4: "Download chart data…" writes a labelled file of the loaded bars —
 * instrument and venue, interval, UTC timestamps, the actual range, units, and
 * the gaps it found — and fills nothing in. The row used to write bare
 * `time,open,high,low,close,volume` with the instrument only in the file name.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildChartDataExport, countGaps } from "../lib/chartDataExport";

const H = 3_600_000;
const T0 = Date.UTC(2026, 11, 1, 0, 0, 0);
const bar = (openTime: number, close = 100) =>
  ({ openTime, closeTime: openTime + H - 1, open: 99, high: 101, low: 98, close, volume: 12.5 });
const COINBASE_SOL = "instrument:v1:COINBASE:spot:SOL:USD:USD:spot";

test("the header names the instrument, venue, interval, zone, range, units and gaps", () => {
  const bars = [bar(T0), bar(T0 + H), bar(T0 + 4 * H), bar(T0 + 5 * H)];
  const file = buildChartDataExport({ symbol: COINBASE_SOL, interval: "1h", candles: bars, now: T0 + 100 * H })!;
  assert.ok(file);
  assert.match(file.csv, /^# Instrument: SOLUSD · COINBASE · SPOT$/m);
  assert.match(file.csv, /^# Instrument id: instrument:v1:COINBASE:spot:SOL:USD:USD:spot$/m);
  assert.match(file.csv, /^# Interval: 1h /m);
  assert.match(file.csv, /^# Time zone: UTC/m);
  assert.match(file.csv, /^# Range: 2026-12-01T00:00:00.000Z to 2026-12-01T05:00:00.000Z \(bar open times\), 4 bars loaded$/m);
  assert.match(file.csv, /^# Prices: in USD/m);
  assert.match(file.csv, /^# Volume: traded quantity in SOL$/m);
  assert.match(file.csv, /^# Gaps: 1 \(2 bars absent from the loaded history; nothing was filled in\)$/m);
  assert.match(file.csv, /^# Indicator values are not included/m);
  assert.equal(file.gaps, 1);
  assert.equal(file.filename, "SOLUSD_COINBASE_1h_2026-12-01_2026-12-01.csv");
});

test("one row per loaded bar, nothing invented, the forming bar marked", () => {
  const bars = [bar(T0), bar(T0 + H), bar(T0 + 2 * H, 105)];
  const file = buildChartDataExport({ symbol: COINBASE_SOL, interval: "1h", candles: bars, now: T0 + 2 * H + 10 })!;
  const rows = file.csv.trim().split("\n").filter((l) => !l.startsWith("#"));
  assert.equal(rows[0], "time,close_time,open,high,low,close,volume,complete");
  assert.equal(rows.length, 1 + bars.length, "rows were added or dropped");
  assert.equal(rows[3], "2026-12-01T02:00:00.000Z,2026-12-01T02:59:59.999Z,99,101,98,105,12.5,false");
  assert.match(rows[1]!, /,true$/);
});

test("FX volume is named as a tick count, and session markets explain their gaps", () => {
  const eurusd = "instrument:v1:OANDA:fx_pair:EUR:USD:USD:cash";
  const file = buildChartDataExport({ symbol: eurusd, interval: "1h", candles: [bar(T0), bar(T0 + 3 * H)], now: T0 })!;
  assert.match(file.csv, /^# Volume: number of price updates in the bar/m);
  assert.match(file.csv, /this market closes/);
});

test("nothing loaded is no file, and calendar bars are not gap-checked", () => {
  assert.equal(buildChartDataExport({ symbol: COINBASE_SOL, interval: "1h", candles: [] }), null);
  const month = buildChartDataExport({ symbol: COINBASE_SOL, interval: "1M", candles: [bar(T0)], now: T0 })!;
  assert.match(month.csv, /^# Gaps: not checked/m);
  assert.deepEqual(countGaps([0, 10, 20, 50], 10), { gaps: 1, missingBars: 2 });
});

test("during Replay the file says it holds only the bars up to the cursor", () => {
  const file = buildChartDataExport({ symbol: COINBASE_SOL, interval: "1h", candles: [bar(T0)], replay: true, now: T0 })!;
  assert.match(file.csv, /^# Replay: only the bars up to the replay cursor/m);
});
