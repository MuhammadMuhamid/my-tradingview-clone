/* eslint-disable @typescript-eslint/no-explicit-any -- test/probe code reading untyped JSON bodies and engine outputs */
/**
 * R25 — research flows end to end against YOUR OWN backend (default http://127.0.0.1:4116, AUTH disabled test env):
 * backtest → done → trades; settings search (grid) → progress → ranked rows + holdout; cancel of a search;
 * stress windows → run → settle. Real public market data (Binance). Prints one JSON line per flow.
 *   node --import tsx scripts/e2e_research_flows.ts [base]
 */
const base = process.argv[2] ?? "http://127.0.0.1:4116";
const H = { "content-type": "application/json", origin: base };
const j = async (method: string, path: string, body?: unknown) => {
  // No content-type on a bodiless POST (Fastify refuses an empty JSON body).
  const r = await fetch(base + path, { method, headers: body ? H : { origin: base }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const text = await r.text();
  let json: unknown; try { json = JSON.parse(text); } catch { json = text; }
  return { status: r.status, json: json as Record<string, any> };
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const W = { symbol: "BTCUSDT", timeframe: "15m", startTime: "2026-08-01T00:00:00.000Z", endTime: "2026-11-01T00:00:00.000Z" };
const KEY = "msb_sr";
/** Default sizing (qty_cash 1,000) equals the default capital, so every fee-inclusive entry is skipped (stated in noEntryReason): size below it. */
const SIZE = { qty_cash: 500 };
const out = (flow: string, o: Record<string, unknown>) => console.log(JSON.stringify({ flow, ...o }));

async function backtest() {
  const t0 = Date.now();
  const c = await j("POST", "/api/backtests", { strategyKey: KEY, ...W, params: SIZE });
  // (trades are read below)
  if (c.status !== 201) return out("backtest", { ok: false, status: c.status, body: c.json });
  let row = c.json;
  for (let i = 0; i < 300 && !["done", "error"].includes(row.status); i++) { await sleep(1000); row = (await j("GET", `/api/backtests/${c.json.id}`)).json; }
  const trades = await j("GET", `/api/backtests/${c.json.id}/trades`);
  out("backtest", { ok: row.status === "done", status: row.status, error: row.error ?? null, ms: Date.now() - t0,
    trades: Array.isArray(trades.json) ? trades.json.length : trades.status, metricsTrades: row.metrics?.totalTrades,
    netPct: row.metrics?.netProfitPct, equityPoints: row.equityCurve?.length, reproducible: row.readTruth ?? row.engineCurrency ?? null });
  return c.json.id as string;
}

async function search(cancelAfterMs?: number) {
  const t0 = Date.now();
  const body = cancelAfterMs
    ? { strategyKey: KEY, ...W, baseParams: SIZE, varied: [{ key: "tp1_pct_below", values: [1, 1.5, 2, 2.5, 3] }, { key: "ema_fast", values: [30, 40, 50, 60] }, { key: "arm_bars", values: [6, 8] }], budget: 40 }
    : { strategyKey: KEY, ...W, baseParams: SIZE, varied: [{ key: "tp1_pct_below", values: [1.5, 2, 2.5] }, { key: "ema_fast", values: [40, 50] }], budget: 6 };
  const pre = await j("POST", "/api/optimizer/runs/preview", body);
  const c = await j("POST", "/api/optimizer/runs", body);
  if (c.status !== 201) return out(cancelAfterMs ? "search-cancel" : "search", { ok: false, preview: pre.status, status: c.status, body: c.json });
  const id = c.json.run.id;
  let d: Record<string, any> = {};
  const seen: number[] = [];
  for (let i = 0; i < 600; i++) {
    d = (await j("GET", `/api/optimizer/runs/${id}`)).json;
    seen.push(d.progress?.finished ?? -1);
    if (cancelAfterMs && Date.now() - t0 > cancelAfterMs && d.run?.status === "running") {
      const k = await j("POST", `/api/optimizer/runs/${id}/cancel`);
      for (let x = 0; x < 60; x++) { await sleep(1000); d = (await j("GET", `/api/optimizer/runs/${id}`)).json; if (d.run?.status !== "running") break; }
      return out("search-cancel", { ok: d.run?.status !== "running", cancelStatus: k.status, stopping: k.json.stopping, runStatus: d.run?.status, progress: d.progress, ms: Date.now() - t0 });
    }
    if (d.run?.status !== "running") break;
    await sleep(1000);
  }
  const list = await j("GET", "/api/optimizer/runs");
  const listed = (list.json.runs ?? []).find((r: any) => r.id === id);
  out("search", { ok: d.run?.status === "done", status: d.run?.status, total: d.progress?.total, finished: d.progress?.finished,
    progressMonotonic: seen.every((v, i) => i === 0 || v >= seen[i - 1]!), rows: d.rows?.length, rank1: d.rows?.[0]?.settings,
    rank1Score: d.rows?.[0]?.score, holdout: d.holdout, datasetConsistent: d.dataset?.consistent, engineConsistent: d.engine?.consistent,
    listBest: listed?.best?.score ?? null, listMatchesDetail: listed?.best?.backtestId === d.rows?.[0]?.backtestId, ms: Date.now() - t0 });
  return { id, rank1: d.rows?.[0] };
}

async function stress() {
  const t0 = Date.now();
  const disc = { benchmarkSymbol: "BTCUSDT", benchmarkInterval: "1h", startTime: "2026-03-01T00:00:00.000Z",
    endTime: "2026-11-01T00:00:00.000Z", topN: 3, lengthBars: 240, method: "worst_return" };
  const w = await j("POST", "/api/stress/windows", disc);
  const c = await j("POST", "/api/stress/runs", { ...disc, strategyKey: KEY, symbol: "BTCUSDT", timeframe: "15m", params: SIZE });
  if (c.status !== 201) return out("stress", { ok: false, windowsStatus: w.status, windows: w.json.windows?.length, status: c.status, body: JSON.stringify(c.json).slice(0, 300) });
  let r = c.json;
  for (let i = 0; i < 300 && r.status === "running"; i++) { await sleep(1000); r = (await j("GET", `/api/stress/runs/${c.json.id}`)).json; }
  out("stress", { ok: r.status === "done", status: r.status, discovered: w.json.windows?.length, windows: r.windows?.length,
    windowStates: (r.windows ?? []).map((x: any) => x.status ?? x.backtest?.status), ms: Date.now() - t0 });
}

(async () => {
  await backtest();
  const s = await search();
  await search(4000);
  await stress();
  // Same settings as the search's rank-1 combination, as an ordinary backtest: same headline?
  if (s && s.rank1) {
    const c = await j("POST", "/api/backtests", { strategyKey: KEY, ...W, params: { ...SIZE, ...s.rank1.settings } });
    let row = c.json;
    for (let i = 0; i < 300 && !["done", "error"].includes(row.status); i++) { await sleep(1000); row = (await j("GET", `/api/backtests/${c.json.id}`)).json; }
    const combo = (await j("GET", `/api/backtests/${s.rank1.backtestId}`)).json;
    out("consistency", { ok: row.metrics?.netProfitPct === combo.metrics?.netProfitPct && row.metrics?.totalTrades === combo.metrics?.totalTrades,
      single: { net: row.metrics?.netProfitPct, trades: row.metrics?.totalTrades }, combination: { net: combo.metrics?.netProfitPct, trades: combo.metrics?.totalTrades } });
  }
})();

export {}; // R25 lead: module scope (scripts tsconfig compiles all scripts together)
