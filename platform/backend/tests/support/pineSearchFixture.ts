/**
 * OWNER17:CMP-10 test support: the PINEOPT-01 fixture (pineOptimizerDb) for
 * the compute tests — a Coinbase market served by SYNTHETIC FIXTURE candles
 * behind the real adapter and registry (a triangle wave, 100 → 110 → 100; ETH
 * is BTC + 1000), the moving-average cross script, and a device token row.
 * Never market data; nothing reaches a network.
 */
import { createOfficialSpotAdapter, OFFICIAL_SPOT_DEFINITIONS } from "../../src/market/officialSpotAdapters";
import { ProviderRegistry } from "../../src/market/registry";
import { INTERVAL_MS, type Candle } from "../../src/types/market";

export const COINBASE_BTC = "instrument:v1:COINBASE:spot:BTC:USD:USD:spot";
export const H = INTERVAL_MS["1h"];
export const BASE = Date.UTC(2026, 5, 1);

export const MA_CROSS = `//@version=5
strategy("MA cross", overlay=true, initial_capital=10000, default_qty_type=strategy.cash, default_qty_value=1000, commission_type=strategy.commission.percent, commission_value=0.2)
fastLen = input.int(1, "Fast length", minval=1, maxval=50)
slowLen = input.int(3, "Slow length", minval=2, maxval=100)
src = input.source(close, "Source")
f = ta.sma(src, fastLen)
s = ta.sma(src, slowLen)
if ta.crossover(f, s)
    strategy.entry("L", strategy.long)
if ta.crossunder(f, s)
    strategy.close("L")
plot(f)
`;

/** The same cross, signalled from another symbol and a higher timeframe (shared feeds in one request). */
export const MA_CROSS_SECURITY = MA_CROSS.replace('src = input.source(close, "Source")',
  'src = request.security("ETHUSD", timeframe.period, close) - 1000\nhtf = request.security(syminfo.tickerid, "4h", close)\nplot(htf)');

const closeAt = (i: number) => { const m = ((i % 20) + 20) % 20; return 100 + (m <= 10 ? m : 20 - m); };

export function coinbaseFixtureRegistry(): ProviderRegistry {
  const registry = new ProviderRegistry();
  const definition = OFFICIAL_SPOT_DEFINITIONS.find((d) => d.id === "coinbase-spot")!;
  registry.register(createOfficialSpotAdapter(definition, {
    list: async () => [{ symbol: "BTC-USD", base: "BTC", quote: "USD", active: true, priceTick: 0.01, quantityLot: 0.00000001 },
      { symbol: "ETH-USD", base: "ETH", quote: "USD", active: true, priceTick: 0.01, quantityLot: 0.00000001 }],
    candles: async (providerSymbol, interval, startMs, endMs) => {
      const step = INTERVAL_MS[interval];
      const rows: Candle[] = [];
      for (let ts = Math.max(BASE, Math.ceil(startMs / step) * step); ts <= endMs; ts += step) {
        const i = (ts - BASE) / H;
        const shift = providerSymbol === "ETH-USD" ? 1000 : 0;
        const close = closeAt(i) + shift;
        const open = i === 0 ? close : closeAt(i - 1) + shift;
        rows.push({ symbol: providerSymbol, interval, openTime: ts, closeTime: ts + step - 1,
          open, high: Math.max(open, close) + 0.5, low: Math.min(open, close) - 0.5, close, volume: 10 });
      }
      return rows;
    },
    tickers: async () => [],
  }));
  return registry;
}

/** A Pine search request over the fixture window (2 × 2 settings). */
export const pineSearchBody = (pineScriptId: string, over: Record<string, unknown> = {}) => ({
  pineScriptId, symbol: COINBASE_BTC, timeframe: "1h",
  startTime: new Date(BASE + 2015 * H).toISOString(), endTime: new Date(BASE + 2215 * H).toISOString(),
  varied: [{ key: "fastLen", values: [1, 2] }, { key: "slowLen", values: [3, 5] }],
  budget: 10, objective: { metric: "netPct", minTrades: 0 }, commissionPct: 0, slippageTicks: 0, ...over,
});

type Sql = <T>(text: string, params?: unknown[]) => Promise<{ rows: T[] }>;

/** A computer of this account: a real `compute:device` token row, as enrolment makes one. */
export async function deviceFor(sql: Sql, userId: string, name: string) {
  const aiTokens = await import("../../src/repositories/aiTokens");
  const { AI_TOKEN_TTL_MS, COMPUTE_DEVICE_SCOPE, MAX_COMPUTE_DEVICES, hashAiToken, newAiToken } = await import("../../src/security/aiTokens");
  const created = await aiTokens.createToken(userId, { name, tokenHash: hashAiToken(newAiToken()), scopes: [COMPUTE_DEVICE_SCOPE],
    ttlMs: AI_TOKEN_TTL_MS, maxActive: MAX_COMPUTE_DEVICES });
  if (!created || created === "full") throw new Error("no device token");
  const { rows: [u] } = await sql<{ session_version: number }>("SELECT session_version FROM users WHERE id = $1", [userId]);
  return { id: created.id, userId, name, sessionVersion: u!.session_version };
}
