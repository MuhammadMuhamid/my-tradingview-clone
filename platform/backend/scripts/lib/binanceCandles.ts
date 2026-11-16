/**
 * Closed Binance spot candles for research scripts, from the public
 * market-data API, cached on disk. No database, no credentials.
 */
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import type { Bars } from "../../src/engine/mtf";
import { INTERVAL_MS, type Interval } from "../../src/types/market";

const API = "https://data-api.binance.vision";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function getJson(url: string): Promise<unknown> {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(url);
    if (res.ok) return res.json();
    if (attempt >= 4 || (res.status !== 429 && res.status < 500)) {
      throw new Error(`${res.status} ${res.statusText} for ${url.replace(API, "")}`);
    }
    await sleep(1000 * 2 ** attempt);
  }
}

type Kline = [number, string, string, string, string, string, number];

export async function klines(symbol: string, interval: Interval, from: number, to: number, cacheDir: string): Promise<Bars> {
  const file = join(cacheDir, `${encodeURIComponent(symbol)}_${interval}_${from}_${to}.json`);
  let rows: Kline[];
  if (existsSync(file)) {
    rows = JSON.parse(readFileSync(file, "utf8")) as Kline[];
  } else {
    rows = [];
    let cursor = from;
    while (cursor < to) {
      const url = `${API}/api/v3/klines?symbol=${encodeURIComponent(symbol)}&interval=${interval}` +
        `&startTime=${cursor}&endTime=${to}&limit=1000`;
      const page = (await getJson(url)) as Kline[];
      if (page.length === 0) break;
      rows.push(...page);
      cursor = page[page.length - 1]![0] + INTERVAL_MS[interval];
      if (page.length < 1000) break;
    }
    writeFileSync(file, JSON.stringify(rows));
  }
  // Only closed candles: a still-forming bar would be a lookahead.
  const now = Date.now();
  rows = rows.filter((k) => k[6] < now);
  const n = rows.length;
  const bars: Bars = {
    symbol, interval, length: n,
    time: rows.map((k) => k[0]), open: rows.map((k) => +k[1]), high: rows.map((k) => +k[2]),
    low: rows.map((k) => +k[3]), close: rows.map((k) => +k[4]), volume: rows.map((k) => +k[5]),
    closeTime: rows.map((k) => k[6]),
  };
  for (let i = 1; i < n; i++) {
    const step = bars.time[i]! - bars.time[i - 1]!;
    if (step !== INTERVAL_MS[interval]) {
      console.warn(`  ${symbol} ${interval}: gap of ${step / INTERVAL_MS[interval]} bars at ${new Date(bars.time[i]!).toISOString()}`);
    }
  }
  return bars;
}

export async function tickSizes(symbols: string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  const info = (await getJson(`${API}/api/v3/exchangeInfo?symbols=${encodeURIComponent(JSON.stringify(symbols))}`)) as {
    symbols: { symbol: string; filters: { filterType: string; tickSize?: string }[] }[];
  };
  for (const s of info.symbols) {
    const f = s.filters.find((x) => x.filterType === "PRICE_FILTER");
    if (f?.tickSize) out.set(s.symbol, Number(f.tickSize));
  }
  return out;
}

