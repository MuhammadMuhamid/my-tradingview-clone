/**
 * OWNER17:CMP-06 test and simulation support: a SYNTHETIC FIXTURE market in
 * the Binance candle store, so a backtest's data half reads only the local
 * database (never a provider). The symbol `SIMUSDT` is invented; every bar is
 * the deterministic `synthetic()` series of `nativeSynthetic.ts`. Never market
 * data.
 */
import { MODULES } from "../../src/engine/nativeRun";
import type { maRrV9Module } from "../../src/engine/strategies/ma_rr_v9";
import { INTERVAL_MS, type Candle, type Interval } from "../../src/types/market";
import { BASE, H, synthetic } from "./nativeSynthetic";

export const SIM_SYMBOL = "SIMUSDT";
export const SIM_STRATEGY = "srtrend_v10";
// srtrend_v10 has no btcEnable (that is ma_rr_v9's BTC filter); the route now refuses an unknown setting.
export const SIM_PARAMS = { qty_cash: 100 } as const;
export const SIM_TIMEFRAME: Interval = "1h";
/** The run's window: 400 hourly bars, well after the series starts. */
export const SIM_START_MS = BASE + 3000 * H;
export const SIM_END_MS = BASE + 3400 * H;

/** Every candle the fixture run reads (each feed, warm-up included), with a margin. */
export function simCandles(key = SIM_STRATEGY, params: Record<string, unknown> = SIM_PARAMS, endMs = SIM_END_MS): Candle[] {
  const module = MODULES[key] as typeof maRrV9Module;
  const resolved = module.resolveParams(params as never);
  const out: Candle[] = [];
  for (const need of module.requiredFeeds(resolved, SIM_TIMEFRAME)) {
    const step = INTERVAL_MS[need.interval];
    const from = Math.max(BASE, Math.floor((SIM_START_MS - module.warmupMs(need) - 10 * step) / step) * step);
    for (let t = from; t + step <= endMs + step; t += step) out.push(synthetic(need.symbol ?? SIM_SYMBOL, need.interval, t));
  }
  return out;
}

type Sql = (text: string, params?: unknown[]) => Promise<unknown>;

/** Register SIMUSDT with its filters and store its fixture candles. */
export async function seedSimMarket(sql: Sql): Promise<void> {
  const symbols = await import("../../src/repositories/symbols");
  const candles = await import("../../src/repositories/candles");
  if (!(await symbols.getSymbol(SIM_SYMBOL))) await symbols.addSymbol(SIM_SYMBOL, "SIM", "USDT");
  await symbols.updateSymbolFilters(SIM_SYMBOL, { priceTick: 0.01, qtyStep: 0, minNotional: 0 });
  await sql("SELECT 1");
  await candles.upsertCandles(simCandles());
}

/** The body of POST /api/backtests for the fixture run. */
export const simBacktestBody = (over: Record<string, unknown> = {}) => ({
  strategyKey: SIM_STRATEGY, symbol: SIM_SYMBOL, timeframe: SIM_TIMEFRAME,
  startTime: new Date(SIM_START_MS).toISOString(), endTime: new Date(SIM_END_MS).toISOString(),
  params: { ...SIM_PARAMS }, initialCapital: 1000, commissionPct: 0.1, slippageTicks: 2, ...over,
});
