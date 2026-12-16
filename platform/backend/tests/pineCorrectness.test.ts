/**
 * PINE-04 correctness layer: compilation is not success.
 *
 * Every script in tests/pineCorrectness/scripts runs on 600 real BTCUSDT 4h
 * bars (tests/fixtures/pineCorrectness-btcusdt-4h.json) and its plot values
 * and closed-trade list (entry/exit bar, price, qty, profit, commission,
 * entry/exit id) are compared bar by bar with tests/pineCorrectness/expected.json.
 * That file is produced by tests/pineCorrectness/reference.py, an independent
 * Python implementation of the same scripts (Pine reference indicator
 * definitions, cross-checked against TA-Lib, and TradingView's documented
 * broker emulator). Regenerate it with the campaign ORACLE venv:
 *   <venv>/bin/python -I tests/pineCorrectness/reference.py
 *
 * Each script is PASS (exact within 1e-9 relative), MISMATCH or REFUSED (a
 * line-numbered Pine error). The table is printed; every script must PASS.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { Bars } from "../src/engine/mtf";
import { Broker } from "../src/engine/broker";
import { PineInterpreter, PineRuntimeError } from "../src/pine/interpreter";
import { PineSyntaxError } from "../src/pine/lexer";

const DIR = join(__dirname, "pineCorrectness");
const fixture = JSON.parse(readFileSync(join(__dirname, "fixtures/pineCorrectness-btcusdt-4h.json"), "utf8")) as {
  tickSize: number; rows: [number, number, number, number, number, number][];
};
const expected = JSON.parse(readFileSync(join(DIR, "expected.json"), "utf8")) as Record<string, {
  plots: Record<string, (number | null)[]>;
  trades?: (number | string | null)[][];
}>;

const rows = fixture.rows;
const BARS: Bars = {
  symbol: "BTCUSDT", interval: "4h",
  time: rows.map((r) => r[0]),
  open: rows.map((r) => r[1]), high: rows.map((r) => r[2]), low: rows.map((r) => r[3]),
  close: rows.map((r) => r[4]), volume: rows.map((r) => r[5]),
  closeTime: rows.map((r) => r[0] + 4 * 3_600_000 - 1), length: rows.length,
};

/** UTC-day bars folded from the chart bars; the incomplete last day is dropped (the route feeds completed bars only). */
function daily(b: Bars): Bars {
  const out: Bars = { symbol: b.symbol, interval: "1d", time: [], open: [], high: [], low: [], close: [], volume: [], closeTime: [], length: 0 };
  let cur = NaN;
  for (let i = 0; i < b.length; i++) {
    const d = Math.floor(b.time[i]! / 86_400_000);
    if (d !== cur) {
      cur = d;
      out.time.push(d * 86_400_000); out.open.push(b.open[i]!); out.high.push(b.high[i]!); out.low.push(b.low[i]!);
      out.close.push(b.close[i]!); out.volume.push(b.volume[i]!); out.closeTime.push(b.closeTime[i]!);
    } else {
      const k = out.time.length - 1;
      out.high[k] = Math.max(out.high[k]!, b.high[i]!); out.low[k] = Math.min(out.low[k]!, b.low[i]!);
      out.close[k] = b.close[i]!; out.volume[k]! += b.volume[i]!; out.closeTime[k] = b.closeTime[i]!;
    }
  }
  for (const k of ["time", "open", "high", "low", "close", "volume", "closeTime"] as const) out[k].pop();
  out.length = out.time.length;
  return out;
}
const DAILY = daily(BARS);

function close(a: number | null | undefined, b: number | null | undefined): boolean {
  if (a === null || a === undefined || Number.isNaN(a)) return b === null || b === undefined;
  if (b === null || b === undefined) return false;
  return Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a), Math.abs(b));
}

interface Verdict { name: string; status: "PASS" | "MISMATCH" | "REFUSED"; detail: string }

export function checkScript(name: string): Verdict {
  const source = readFileSync(join(DIR, "scripts", `${name}.pine`), "utf8");
  const want = expected[name];
  if (!want) return { name, status: "MISMATCH", detail: "no expected output" };
  const isStrategy = /^\s*strategy\(/m.test(source);
  // Platform defaults; the scripts declare their own properties, which win.
  const broker = isStrategy
    ? new Broker({ initialCapital: 10_000, commissionPct: 0.1, slippageTicks: 0, tickSize: fixture.tickSize, qtyCash: 930 })
    : undefined;
  let out;
  try {
    // Feeds for request.security, as the route loads them (same symbol).
    const htf = Object.fromEntries(PineInterpreter.compile(source).meta.securityTimeframes
      .filter((tf) => tf === "D" || tf === "1D").map((tf) => [tf, DAILY]));
    out = new PineInterpreter(source).run({
      bars: BARS, startIdx: 0, endIdx: BARS.length - 1, broker, tickSize: fixture.tickSize, timeBudgetMs: 60_000, htf,
    });
  } catch (err) {
    if (err instanceof PineRuntimeError || err instanceof PineSyntaxError) {
      return { name, status: "REFUSED", detail: `line ${(err as PineRuntimeError).line}: ${err.message}` };
    }
    throw err;
  }
  const plots = new Map(out.plots.map((p) => [p.title, p.data]));
  for (const [title, values] of Object.entries(want.plots)) {
    const got = plots.get(title);
    if (!got) return { name, status: "MISMATCH", detail: `plot '${title}' missing` };
    for (let i = 0; i < values.length; i++) {
      if (!close(got[i] as number | null, values[i])) {
        return { name, status: "MISMATCH", detail: `plot '${title}' bar ${i}: got ${got[i]} want ${values[i]}` };
      }
    }
  }
  if (want.trades) {
    const got = out.strategy?.closed ?? [];
    const n = Math.max(got.length, want.trades.length);
    for (let k = 0; k < n; k++) {
      const g = got[k];
      const w = want.trades[k];
      if (!g || !w) {
        return { name, status: "MISMATCH", detail: `trade count: got ${got.length} want ${want.trades.length}; first missing #${k} ${JSON.stringify(g ? [g.entryBar, g.exitBar] : w)}` };
      }
      const row = [g.entryBar, g.exitBar, g.entryPrice, g.exitPrice, g.qty, g.pnl, g.commission, g.entryId, g.exitId];
      const fields = ["entryBar", "exitBar", "entryPrice", "exitPrice", "qty", "pnl", "commission", "entryId", "exitId"];
      for (let f = 0; f < row.length; f++) {
        const ok = typeof w[f] === "string" ? row[f] === w[f] : close(row[f] as number, w[f] as number);
        if (!ok) {
          return { name, status: "MISMATCH", detail: `trade #${k} ${fields[f]}: got ${row[f]} want ${w[f]} (got ${JSON.stringify(row)} want ${JSON.stringify(w)})` };
        }
      }
    }
  }
  const trades = want.trades ? `, ${want.trades.length} trades` : "";
  return { name, status: "PASS", detail: `${Object.keys(want.plots).length} plots × ${BARS.length} bars${trades}` };
}

const names = readdirSync(join(DIR, "scripts")).filter((f) => f.endsWith(".pine")).map((f) => f.slice(0, -5)).sort();

test("correctness corpus: every script matches the independent reference", () => {
  const verdicts = names.map(checkScript);
  const table = verdicts.map((v) => `${v.status.padEnd(8)} ${v.name.padEnd(34)} ${v.detail}`).join("\n");
  const tally = (p: (v: Verdict) => boolean): string => `${verdicts.filter((v) => p(v) && v.status === "PASS").length}/${verdicts.filter(p).length}`;
  console.log(`${table}\nindicators ${tally((v) => !v.name.startsWith("s"))} exact, strategies ${tally((v) => v.name.startsWith("s"))} exact`);
  assert.ok(names.length >= 25, "at least 25 scripts");
  assert.deepEqual(verdicts.filter((v) => v.status !== "PASS"), []);
});
