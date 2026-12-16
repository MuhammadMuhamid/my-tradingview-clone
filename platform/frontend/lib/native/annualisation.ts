"use client";
/**
 * How many bars of this chart make a year — for the studies that say
 * "annualised" (Sharpe, Sortino, Rogers–Satchell, Parkinson, Garman–Klass,
 * Yang–Zhang).
 *
 * REVIEW-TA-07 F2: those studies used 365 on every timeframe, which is right
 * only for daily crypto bars. On a 4h chart that understates by √6 and on 1m by
 * √1440. A year of bars depends on the timeframe AND on how long the market
 * trades: crypto 24 h × 365 days, a US stock's regular session 6.5 h × 252
 * days, FX 24 h × 260 weekdays, CME-style futures ~23 h × 252 days.
 *
 * The asset class is read from the bar's symbol with the same parser the rest
 * of the product uses (`lib/instrument`). A legacy bare symbol is Binance spot.
 *
 * Historical Volatility (`hv`) is deliberately NOT changed: it follows the
 * TradingView reference's own convention (365, or 365/7 on weekly bars) so it
 * can be read against that reference.
 */
import { canonicalDisplayParts } from "@/lib/instrument";
import { resolutionMs } from "@/lib/resolution";
import type { Resolution } from "@/lib/resolution";

export interface TradingCalendar {
  /** Sessions per year. */
  days: number;
  /** Trading hours per session. */
  hours: number;
}

const CRYPTO: TradingCalendar = { days: 365, hours: 24 };
const US_STOCK: TradingCalendar = { days: 252, hours: 6.5 };
const FX: TradingCalendar = { days: 260, hours: 24 };
const FUTURES: TradingCalendar = { days: 252, hours: 23 };

const EXCHANGE_FUTURES = new Set(["CME", "NYMEX", "COMEX", "CBOT"]);

/** The trading calendar of a symbol, from its canonical instrument id. */
export function tradingCalendar(symbol: string | undefined): TradingCalendar {
  const parts = canonicalDisplayParts(symbol ?? "");
  if (!parts) return CRYPTO;
  switch (parts.type) {
    case "stock":
    case "etf":
    case "index":
      return US_STOCK;
    case "fx_pair":
      return FX;
    case "continuous_future":
    case "commodity":
      return FUTURES;
    case "future":
      return EXCHANGE_FUTURES.has(parts.venue) ? FUTURES : CRYPTO;
    default:
      return CRYPTO;
  }
}

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/**
 * Bars per year at this resolution on this symbol's calendar.
 *
 * Intraday: bars per session × sessions per year, with a part-bar counted as a
 * bar (a 6.5 h session has seven 1 h bars). Daily and multi-day: sessions per
 * year ÷ days per bar. Weekly and longer: 52 weeks ÷ weeks per bar.
 */
export function periodsPerYear(interval: Resolution, symbol: string | undefined): number {
  let ms: number;
  try { ms = resolutionMs(interval); } catch { return CRYPTO.days; }
  const cal = tradingCalendar(symbol);
  if (ms >= 7 * DAY) return 52 / (ms / (7 * DAY));
  if (ms >= DAY) return cal.days / (ms / DAY);
  return cal.days * Math.ceil((cal.hours * HOUR) / ms - 1e-9);
}

/**
 * The `annualFactor` a study should use: the user's own number when they set
 * one, otherwise (0, the default) the chart's periods per year.
 */
export function annualFactorFor(
  setting: number, interval: Resolution, symbol: string | undefined
): number {
  return setting > 0 ? setting : periodsPerYear(interval, symbol);
}
