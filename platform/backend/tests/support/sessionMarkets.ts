/**
 * RESBT-02 fixtures: the real Alpaca and OANDA adapters over deterministic,
 * in-memory dependencies (no network). Shared by the session-market tests.
 */
import { createAlpacaUsEquityAdapter, type AlpacaEquityDependencies, type NormalizedAlpacaAsset } from "../../src/market/alpacaEquitiesAdapter";
import { configuredOandaPracticeAdapter, type OandaCandle, type OandaHttp } from "../../src/market/oandaV20";
import { oandaFxPracticeAdapter } from "../../src/market/officialTraditionalAdapters";
import { oandaFxSessionOpen } from "../../src/market/traditionalMarkets";
import { openDuring } from "../../src/engine/marketSource";
import { newYorkInstant } from "../../src/market/liveRelay";
import type { BidAskBar, MarketCalendarDay } from "../../src/market/provider";
import { ProviderRegistry } from "../../src/market/registry";
import { INTERVAL_MS, type Candle, type Interval } from "../../src/types/market";

const MIN = 60_000;
const H = INTERVAL_MS["1h"];
/** "Now" for every fixture: after the last fixture bar. */
export const NOW = Date.parse("2026-02-15T00:00:00Z");

// ── Alpaca fixture ──────────────────────────────────────────────────────────

const HOLIDAYS = new Set(["2025-09-01", "2025-11-27", "2025-12-25", "2026-01-01", "2026-01-19"]);
const EARLY = new Set(["2025-11-28", "2025-12-24"]);

export function tradingDays(): MarketCalendarDay[] {
  const out: MarketCalendarDay[] = [];
  for (let t = Date.UTC(2025, 7, 1); t <= Date.UTC(2026, 1, 13); t += 86_400_000) {
    const date = new Date(t).toISOString().slice(0, 10);
    const weekday = new Date(t).getUTCDay();
    if (weekday === 0 || weekday === 6 || HOLIDAYS.has(date)) continue;
    out.push({ date, open: new Date(newYorkInstant(date, 9) + 30 * MIN).toISOString(),
      close: new Date(newYorkInstant(date, EARLY.has(date) ? 13 : 16)).toISOString() });
  }
  return out;
}

export function price(t: number, base = 200): number {
  const i = t / (15 * MIN);
  return base + 8 * Math.sin(i / 40) + 3 * Math.sin(i / 7);
}

export function equityDeps(options: { missing?: (t: number) => boolean; base?: number } = {}): AlpacaEquityDependencies {
  const days = tradingDays();
  const assets: NormalizedAlpacaAsset[] = [
    { symbol: "AAPL", name: "Apple", exchange: "NASDAQ", securityType: "stock", classificationSource: "fixture",
      status: "active", tradable: true, fractionable: true },
    { symbol: "WHL", name: "Whole Co", exchange: "NYSE", securityType: "stock", classificationSource: "fixture",
      status: "active", tradable: true, fractionable: false },
    { symbol: "SPY", name: "SPDR S&P 500 ETF", exchange: "ARCA", securityType: "etf", classificationSource: "fixture",
      status: "active", tradable: true, fractionable: true },
  ];
  return {
    list: async () => assets,
    calendar: async (startDate, endDate) => days.filter((d) => d.date >= startDate && d.date <= endDate),
    corporateActions: async () => [],
    tickers: async () => [],
    bars: async (symbol, interval, startMs, endMs) => {
      const step = INTERVAL_MS[interval];
      const rows: Candle[] = [];
      for (const day of days) {
        if (interval === "1d") {
          const t = newYorkInstant(day.date, 0);
          if (t >= startMs && t <= endMs) {
            const c = price(t, options.base);
            rows.push({ symbol, interval, openTime: t, closeTime: t + step - 1, open: c, high: c + 2, low: c - 2, close: c, volume: 1 });
          }
          continue;
        }
        for (let t = Date.parse(day.open); t < Date.parse(day.close); t += step) {
          if (t < startMs || t > endMs || options.missing?.(t)) continue;
          const c = price(t, options.base);
          rows.push({ symbol, interval, openTime: t, closeTime: t + step - 1,
            open: c - 0.05, high: c + 0.4, low: c - 0.4, close: c, volume: 100 });
        }
      }
      return rows;
    },
  };
}

export function equityRegistry(deps = equityDeps()): ProviderRegistry {
  const registry = new ProviderRegistry();
  registry.register(createAlpacaUsEquityAdapter(deps));
  return registry;
}

// ── OANDA fixture ───────────────────────────────────────────────────────────

const STEP: Partial<Record<Interval, number>> = { "1m": MIN, "5m": 5 * MIN, "15m": 15 * MIN, "1h": H, "1d": 24 * H };

export function fxMid(t: number): number {
  const i = t / H;
  return 1.08 + 0.01 * Math.sin(i / 30) + 0.003 * Math.sin(i / 5);
}

/** Half-spread: 0.6 pip normally, 3 pips in the hour after the 17:00 New York roll. */
export function fxHalf(t: number): number {
  const ny = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "2-digit", hourCycle: "h23" })
    .format(new Date(t));
  return Number(ny) === 17 ? 0.0003 : 0.00006;
}

// ── OANDA gold (RESBT-03) ───────────────────────────────────────────────────

const NY_PARTS = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", weekday: "short", hour: "2-digit",
  minute: "2-digit", hourCycle: "h23" });
/**
 * OANDA's published metals hours, written out here independently of the
 * catalog's `OANDA_METALS_SESSIONS`: Sunday 18:00 to Friday 17:00 New York,
 * closed 17:00–18:00 every weekday.
 */
export function metalsOpenAt(t: number): boolean {
  const parts = Object.fromEntries(NY_PARTS.formatToParts(new Date(t)).map((p) => [p.type, p.value]));
  const minute = Number(parts.hour) * 60 + Number(parts.minute);
  switch (parts.weekday) {
    case "Sat": return false;
    case "Sun": return minute >= 18 * 60;
    case "Fri": return minute < 17 * 60;
    default: return minute < 17 * 60 || minute >= 18 * 60;
  }
}

export function goldMid(t: number): number {
  const i = t / H;
  return 2650 + 20 * Math.sin(i / 30) + 6 * Math.sin(i / 5);
}

/** Half-spread: 15 cents normally, 50 cents in the hour after the 18:00 New York reopen. */
export function goldHalf(t: number): number {
  const ny = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "2-digit", hourCycle: "h23" })
    .format(new Date(t));
  return Number(ny) === 18 ? 0.5 : 0.15;
}

const isMetal = (instrument: string) => instrument.startsWith("XAU_");

function fxOpenSlots(interval: Interval, startMs: number, endMs: number, missing?: (t: number) => boolean,
  open: (t: number) => boolean = oandaFxSessionOpen): number[] {
  const step = STEP[interval]!;
  const out: number[] = [];
  for (let t = Math.ceil(startMs / step) * step; t <= endMs; t += step) {
    if (!openDuring(t, t + step, open) || missing?.(t)) continue;
    out.push(t);
  }
  return out;
}

export function fxHttp(options: { missing?: (t: number) => boolean; noBidAsk?: boolean; reads?: string[];
  /** RESBT-03: the account also lists XAU_USD (a METAL, as OANDA's instrument list reports gold). */
  metals?: boolean;
  /** RESBT-04: serve bars up to this instant instead of `NOW` (a fixture dated after February 2026). */
  now?: number } = {}): OandaHttp {
  const until = options.now ?? NOW;
  const http: OandaHttp = {
    candles: async (instrument, interval, startMs, endMs) => {
      options.reads?.push(`mid ${interval}`);
      const metal = isMetal(instrument);
      return fxOpenSlots(interval, startMs, Math.min(endMs, until), options.missing, metal ? metalsOpenAt : undefined)
        .map((t): OandaCandle => {
          if (metal) {
            const g = goldMid(t);
            return { symbol: instrument, interval, openTime: t, closeTime: t + STEP[interval]! - 1,
              open: g - 0.4, high: g + 1.5, low: g - 1.5, close: g, volume: 40, complete: true };
          }
          const c = fxMid(t);
          return { symbol: instrument, interval, openTime: t, closeTime: t + STEP[interval]! - 1,
            open: c - 0.0002, high: c + 0.0008, low: c - 0.0008, close: c, volume: 50, complete: true };
        });
    },
    pricing: async () => [],
    ...(options.metals ? { instruments: async () => [{ name: "XAU_USD", type: "METAL", pipLocation: -2, displayPrecision: 3 }] } : {}),
  };
  if (!options.noBidAsk) {
    http.bidAsk = async (instrument, interval, startMs, endMs): Promise<BidAskBar[]> => {
      options.reads?.push(`bidask ${interval}`);
      const metal = isMetal(instrument);
      return fxOpenSlots(interval, startMs, Math.min(endMs, until), options.missing, metal ? metalsOpenAt : undefined).map((t) => {
        if (metal) {
          const mid = goldMid(t) - 0.4; const half = goldHalf(t);
          return { openTime: t, bidOpen: mid - half, askOpen: mid + half, bidClose: goldMid(t) - half, askClose: goldMid(t) + half };
        }
        const mid = fxMid(t) - 0.0002; const half = fxHalf(t);
        return { openTime: t, bidOpen: mid - half, askOpen: mid + half, bidClose: fxMid(t) - half, askClose: fxMid(t) + half };
      });
    };
  }
  return http;
}

export function fxRegistry(http: OandaHttp | null = fxHttp()): ProviderRegistry {
  const registry = new ProviderRegistry();
  registry.register(http ? configuredOandaPracticeAdapter(oandaFxPracticeAdapter, http) : oandaFxPracticeAdapter);
  return registry;
}

