/**
 * R25 perf — the U.S.-equity history path's CPU on the API thread (no provider, no DB).
 *
 * A 10,000-bar 4h AAPL chart reads ~4.5 years of 15m source bars (all IEX sessions) and
 * classifies/folds each one against the exchange calendar. SYNTHETIC fixture: a weekday
 * calendar with real DST offsets (09:30-16:00 New York), 15m bars 04:00-20:00 ET each day.
 * Prints CPU ms per step and a digest of every output so before/after are proven identical.
 *   node --no-maglev --import tsx scripts/bench_equity_session.ts [years=4.5]
 */
import { createHash } from "node:crypto";
import { expectedEquityBars, filterEquitySessionBars, foldRegularSessionBars, validateMarketCalendar } from "../src/market/usEquities";
import type { Candle } from "../src/types/market";
import type { MarketCalendarDay } from "../src/market/provider";

const YEARS = Number(process.argv[2] ?? 4.5);
const end = Date.UTC(2026, 11, 18);
const start = end - Math.round(YEARS * 365) * 86_400_000;
const nyOffsetH = (ms: number) => {
  const s = new Date(ms).toLocaleString("en-US", { timeZone: "America/New_York", hour12: false, hour: "2-digit" });
  return (new Date(ms).getUTCHours() - Number(s) + 24) % 24;
};
const days: MarketCalendarDay[] = [];
for (let d = start; d <= end; d += 86_400_000) {
  const wd = new Date(d).getUTCDay();
  if (wd === 0 || wd === 6) continue;
  const off = nyOffsetH(d + 15 * 3_600_000);
  const open = d + (9.5 + off) * 3_600_000, close = d + (16 + off) * 3_600_000;
  days.push({ date: new Date(d).toISOString().slice(0, 10), open: new Date(open).toISOString(), close: new Date(close).toISOString() });
}
const cal = validateMarketCalendar(days);
const bars: Candle[] = [];
let px = 150;
for (const day of cal) {
  const open = Date.parse(day.open);
  for (let t = open - 5.5 * 3_600_000; t < open + 10.5 * 3_600_000; t += 900_000) {
    const o = px; px = Math.max(1, px * (1 + Math.sin(t / 7e6) * 0.001));
    bars.push({ symbol: "AAPL", interval: "15m", openTime: t, closeTime: t + 899_999, open: o, high: Math.max(o, px) + 0.1,
      low: Math.min(o, px) - 0.1, close: px, volume: 1000 + (t / 900_000) % 97 });
  }
}
const h = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex").slice(0, 16);
const cpu = (f: () => unknown): [number, unknown] => { const c = process.cpuUsage(); const r = f(); const u = process.cpuUsage(c); return [Math.round((u.user + u.system) / 1000), r]; };
const [tFilter, kept] = cpu(() => filterEquitySessionBars(bars, "all", cal, "15m"));
const [tFold, folded] = cpu(() => foldRegularSessionBars(kept as Candle[], "4h", 4 * 3_600_000, 900_000, cal, end + 86_400_000));
const [tExp, expected] = cpu(() => expectedEquityBars(cal, "15m", start, end, "all"));
console.log(JSON.stringify({ days: cal.length, sourceBars: bars.length, filterMs: tFilter, foldMs: tFold, expectedMs: tExp,
  totalMs: tFilter + tFold + tExp, kept: (kept as Candle[]).length, folded: (folded as Candle[]).length, expected,
  digest: h([kept, folded, expected]) }));
