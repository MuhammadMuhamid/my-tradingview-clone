/**
 * R25 reliability — does the API thread stay responsive while many 10,000-bar chart
 * histories load at once (the preview froze for 3.5 min under reviewers' charts)?
 * Polls /health every 200 ms while firing concurrent `GET /api/market/v1/candles/:id?limit=10000`
 * reads (real public providers), and prints the health latency distribution and the
 * candle requests' outcomes. Run against YOUR OWN backend only:
 *   node --import tsx scripts/load_candles_health.ts http://127.0.0.1:4116 [waves=2]
 */
const base = process.argv[2] ?? "http://127.0.0.1:4116";
const WAVES = Number(process.argv[3] ?? 2);
const ids = ["COINBASE:spot:BTC:USD:USD:spot", "COINBASE:spot:ETH:USD:USD:spot", "COINBASE:spot:SOL:USD:USD:spot",
  "COINBASE:spot:ADA:USD:USD:spot", "COINBASE:spot:XRP:USD:USD:spot", "OKX:spot:BTC:USDT:USDT:spot",
  "BINANCE_US:spot:BTC:USDT:USDT:spot", "BINANCE_US:spot:XLM:USDT:USDT:spot"].map((s) => `instrument:v1:${s}`);
const intervals = ["5m", "15m", "1h", "4h"];

async function main(): Promise<void> {
  const health: number[] = [];
  let polling = true;
  const poller = (async () => {
    while (polling) {
      const t = performance.now();
      try { await fetch(`${base}/health`, { signal: AbortSignal.timeout(60_000) }); } catch { /* counted by time */ }
      health.push(performance.now() - t);
      await new Promise((r) => setTimeout(r, 200));
    }
  })();
  const outcomes: Record<string, number> = {};
  const times: number[] = [];
  for (let w = 0; w < WAVES; w++) {
    await Promise.all(ids.flatMap((id) => intervals.map(async (iv) => {
      const t = performance.now();
      try {
        const r = await fetch(`${base}/api/market/v1/candles/${encodeURIComponent(id)}?interval=${iv}&limit=10000&format=compact&session=regular`,
          { signal: AbortSignal.timeout(300_000) });
        const body = await r.text();
        outcomes[`${r.status}`] = (outcomes[`${r.status}`] ?? 0) + 1;
        void body;
      } catch (e) { outcomes[(e as Error).name] = (outcomes[(e as Error).name] ?? 0) + 1; }
      times.push(performance.now() - t);
    })));
  }
  polling = false;
  await poller;
  const s = [...health].sort((a, b) => a - b);
  const q = (p: number) => Math.round(s[Math.min(s.length - 1, Math.floor(p * s.length))]!);
  const ts = [...times].sort((a, b) => a - b);
  console.log(JSON.stringify({ healthPolls: s.length, healthP50: q(0.5), healthP95: q(0.95), healthMax: Math.round(s[s.length - 1]!),
    over1s: s.filter((x) => x > 1000).length, candleRequests: times.length, outcomes,
    candleP50: Math.round(ts[Math.floor(ts.length / 2)]!), candleMax: Math.round(ts[ts.length - 1]!) }));
}
void main();

export {}; // R25 lead: module scope (scripts tsconfig compiles all scripts together)
