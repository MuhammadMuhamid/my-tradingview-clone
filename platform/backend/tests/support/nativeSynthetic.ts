/**
 * OWNER17:CMP-02 test support. SYNTHETIC FIXTURE data only: deterministic
 * generated bars, never market data, never a network read.
 */
import { MODULES, nativeEngineIdentity, type NativeSimulationInput } from "../../src/engine/nativeRun";
import type { Bars } from "../../src/engine/mtf";
import type { maRrV9Module } from "../../src/engine/strategies/ma_rr_v9";
import { INTERVAL_MS, type Candle, type Interval } from "../../src/types/market";

export const H = INTERVAL_MS["1h"];
export const BASE = Date.UTC(2026, 5, 1);

/** A deterministic hash in [0, 1): the same "noise" on every run and every machine. */
const hash = (x: number) => { const s = Math.sin(x * 12.9898) * 43758.5453; return s - Math.floor(s); };

/** SYNTHETIC FIXTURE: deterministic swings plus deterministic noise, so the strategies trade. */
export function synthetic(symbol: string, interval: Interval, openTime: number): Candle {
  const i = (openTime - BASE) / H;
  const close = 100 + 10 * Math.sin(i / 25) + 3 * Math.sin(i / 3.7) + 1.5 * (hash(i) - 0.5) + i * 0.01;
  const open = close - 0.8 * (hash(i + 0.5) - 0.5);
  return { symbol, interval, openTime, closeTime: openTime + INTERVAL_MS[interval] - 1, open,
    high: Math.max(open, close) + 0.6 * hash(i + 0.25), low: Math.min(open, close) - 0.6 * hash(i + 0.75),
    close, volume: 10 + 50 * hash(i + 0.33) };
}

/** SYNTHETIC FIXTURE: every feed `key` reads, `n` chart bars of `tf`, built in memory. */
export function syntheticInput(key: string, tf: Interval, n: number, params: Record<string, unknown> = {}): NativeSimulationInput {
  const module = MODULES[key] as typeof maRrV9Module;
  const resolved = module.resolveParams(params as never);
  const startMs = BASE + 2000 * H;
  const endMs = startMs + n * INTERVAL_MS[tf];
  const feeds: Bars[] = module.requiredFeeds(resolved, tf).map((need) => {
    const symbol = need.symbol ?? "SYNTHUSD";
    const step = INTERVAL_MS[need.interval];
    const from = Math.ceil((startMs - module.warmupMs(need)) / step) * step;
    const b: Bars = { symbol, interval: need.interval, time: [], open: [], high: [], low: [], close: [], volume: [],
      closeTime: [], length: 0 };
    for (let t = from; t <= endMs; t += step) {
      const c = synthetic(symbol, need.interval, t);
      b.time.push(c.openTime); b.open.push(c.open); b.high.push(c.high); b.low.push(c.low);
      b.close.push(c.close); b.volume.push(c.volume); b.closeTime.push(c.closeTime);
    }
    b.length = b.time.length;
    return b;
  });
  return {
    strategyKey: key,
    row: { symbol: "SYNTHUSD", timeframe: tf, params: params as never, initialCapital: 1000, commissionPct: 0.1,
      slippageTicks: 2, holdoutFraction: 0.2 },
    feeds, magnifierInterval: null, startMs, endMs, tickSize: 0.01, qtyStep: 0, minNotional: 0,
    entryQtyStep: null, halfSpread: null, entryUnit: "unit", minHoldoutBars: 0, engine: nativeEngineIdentity(),
  };
}

