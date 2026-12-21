/* eslint-disable @typescript-eslint/no-explicit-any -- test/probe code reading untyped JSON bodies and engine outputs */
/**
 * REVIEW-PINEXS-01 MED-1 (reviewer repro, kept as a permanent test): end-to-end declaration -> loader -> run for another
 * symbol requested at the chart's timeframe SPELLED DIFFERENTLY ("60" on a 1h
 * chart, "D" on a 1d chart, "240" on a 4h chart). The lane's tests hand-key
 * symbolFeeds and so never exercise the declaration/loader/run key agreement.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { PineInterpreter } from "../src/pine/interpreter";
import { loadSecurityFeeds } from "../src/pine/securitySymbols";

const H = 3_600_000;
const T0 = Date.UTC(2026, 0, 5);
const STEP: Record<string, number> = { "1h": H, "4h": 4 * H, "1d": 24 * H };

function bars(symbol: string, interval: string, n: number, f: (k: number) => number) {
  const s = STEP[interval]!;
  const b: any = { symbol, interval, time: [], open: [], high: [], low: [], close: [], volume: [], closeTime: [], length: n };
  for (let k = 0; k < n; k++) {
    const v = f(k);
    b.time.push(T0 + k * s); b.open.push(v); b.high.push(v); b.low.push(v); b.close.push(v); b.volume.push(1);
    b.closeTime.push(T0 + (k + 1) * s - 1);
  }
  return b;
}

async function endToEnd(tf: string, chartItv: string) {
  const src = `//@version=5\nindicator("x")\nplot(request.security("BINANCE:ETHUSDT", "${tf}", close), "v")`;
  const { meta, errors } = PineInterpreter.compile(src);
  assert.deepEqual(errors, []);
  const n = 10;
  const chart = bars("BTCUSDT", chartItv, n, (k) => 100 + k);
  const feeds = await loadSecurityFeeds({} as any, meta.securitySymbols, {
    chartSymbol: "BTCUSDT", chartVenue: "BINANCE", chartInterval: chartItv, fromMs: T0, startMs: T0,
    endMs: T0 + n * STEP[chartItv]! - 1, mode: "indicator",
    store: {
      has: async () => true,
      read: async (ticker: string, interval: string) => {
        const e = bars(ticker, interval, n, (k) => 2000 + k);
        return e.time.map((t: number, i: number) => ({ symbol: ticker, interval, openTime: t, closeTime: e.closeTime[i],
          open: e.close[i], high: e.close[i], low: e.close[i], close: e.close[i], volume: 1 }));
      },
    },
  });
  let out: any, err: any;
  try {
    out = new PineInterpreter(src).run({ bars: chart, startIdx: 0, endIdx: n - 1, symbolFeeds: feeds });
  } catch (e) { err = e; }
  return { meta, feedKeys: Object.keys(feeds), out, err };
}

for (const [tf, itv] of [["60", "1h"], ["D", "1d"], ["240", "4h"], ["1h", "1h"], ["", "1h"]] as const) {
  test(`request.security("BINANCE:ETHUSDT", "${tf}", close) on a ${itv} chart reads ETH's same-time bars`, async () => {
    const r = await endToEnd(tf, itv);
    const errs = r.err ? [String(r.err.message ?? r.err)] : (r.out?.errors ?? []).map((e: any) => e.message);
    assert.deepEqual(errs, [], `declared ${JSON.stringify(r.meta.securitySymbols)}; feeds ${JSON.stringify(r.feedKeys)}`);
    const v = r.out.plots.find((p: any) => p.title === "v").data;
    assert.deepEqual(v, Array.from({ length: 10 }, (_, k) => 2000 + k));
  });
}

test("gaps_on / lookahead_on on another symbol are refused, never treated as off", async () => {
  for (const extra of ["gaps = barmerge.gaps_on", "lookahead = barmerge.lookahead_on"]) {
    const src = `//@version=5\nindicator("x")\nplot(request.security("BINANCE:ETHUSDT", "", close, ${extra}), "v")`;
    const { errors } = PineInterpreter.compile(src);
    let runErr = "";
    if (errors.length === 0) {
      try {
        const chart = bars("BTCUSDT", "1h", 5, (k) => 100 + k);
        const out = new PineInterpreter(src).run({ bars: chart, startIdx: 0, endIdx: 4,
          symbolFeeds: { "BINANCE:ETHUSDT|": bars("ETHUSDT", "1h", 5, (k) => 2000 + k) } });
        runErr = ((out as { errors?: { message: string }[] }).errors ?? []).map((e: any) => e.message).join(";");
      } catch (e: any) { runErr = e.message; }
    }
    const all = errors.map((e: any) => e.message).join(";") + runErr;
    assert.match(all, /supports only barmerge/, extra);
  }
});
