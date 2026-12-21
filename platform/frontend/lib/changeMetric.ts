/**
 * R25 C2: the ONE definition of a percentage change in Trading Scene.
 *
 * ── Methodology ─────────────────────────────────────────────────────────────
 *
 * Two periods exist, and every surface names which one it shows:
 *
 * - `1D` — DAY CHANGE: the listing's last price against the PREVIOUS DAILY
 *   CLOSE, the day being the UTC calendar day (00:00–24:00 UTC, the boundary
 *   of every crypto venue's own `1d` candle and of TradingView's crypto daily
 *   session). Shown by the browser-tab title and the status line's `1D`
 *   figure. Taken from the loaded bars of the SAME listing the chart draws —
 *   never another venue's feed.
 * - `24h` — ROLLING 24 HOURS: last price against the venue's own 24-hour
 *   ticker open (`open24h` / `@miniTicker o`). Shown by the watchlist `Chg` /
 *   `Chg%` columns, the watchlist details and the status line's `24h` figure.
 *
 * Both are `(last − base) / base × 100`, by `percentChange` below. A chart
 * bar's own change (the legend's `+107.76 (+0.23%)`) is a third, per-bar
 * figure and is not a day change.
 *
 * Verified 2026-12-21 09:36 UTC against Coinbase BTC-USDT's public REST data:
 * previous-day close 46,354.72 (its `1d`, `1h` and `15m` 23:15 bars all
 * agree), last trade 45,358.26 → −2.15 %, exactly the reference's figure. The
 * −1.83 % Trading Scene showed came from a zero-volume bucket whose price was
 * not a trade (46,229.58). Coinbase prices a no-trade row at the previous
 * bar's OPEN; the server now serves such rows at the last CLOSE (backend
 * `normalizeEmptyIntervalPrices`, R25 data-3), and `previousDayClose` here
 * still guards against an untraded base.
 *
 * Known limit: equities' "day" should be the exchange session (16:00 New
 * York close), not the UTC day; bars of such listings use the UTC day here.
 */
import type { Candle } from "./types";
import { isCalendarResolution, resolutionMs, type Resolution } from "./resolution";

const DAY_MS = 86_400_000;

/** The two change periods a surface may show; its label is the value itself. */
export type ChangeBasis = "1D" | "24h";

export const CHANGE_BASIS_HINT: Readonly<Record<ChangeBasis, string>> = {
  "1D": "Change since the previous UTC day's close (00:00 UTC day, the venue's daily candle)",
  "24h": "Change over the last 24 hours, from the venue's rolling 24h ticker",
};

/** `(last − base) / base × 100`, or null where it is not a number. */
export function percentChange(last: number | null | undefined, base: number | null | undefined): number | null {
  if (last === null || last === undefined || base === null || base === undefined) return null;
  if (!Number.isFinite(last) || !Number.isFinite(base) || base === 0) return null;
  return ((last - base) / base) * 100;
}

/** `+1.23%` / `−1.83%` / `0.00%` — two decimals, a true minus sign, no `−0.00%`. */
export function formatSignedPercent(pct: number): string {
  const rounded = Math.abs(pct) < 0.005 ? 0 : pct;
  return rounded > 0 ? `+${rounded.toFixed(2)}%` : rounded < 0 ? `−${Math.abs(rounded).toFixed(2)}%` : "0.00%";
}

/**
 * The previous UTC day's close from loaded bars, or null where that is not
 * "the previous day's close" (calendar bars, intervals over a day, a window
 * holding a single day).
 *
 * The close of the newest bar of that day IN WHICH SOMETHING TRADED: a
 * zero-volume bar prints no price of its own, and a venue (Coinbase) has been
 * seen to fill one with a price that was not the last trade. Where no bar of
 * that day reports volume (a feed without volumes) its newest bar is used.
 */
export function previousDayClose(candles: readonly Candle[], interval: Resolution): number | null {
  if (candles.length < 2 || isCalendarResolution(interval)) return null;
  let step: number;
  try { step = resolutionMs(interval); } catch { return null; }
  if (step > DAY_MS) return null;
  const today = Math.floor(candles[candles.length - 1]!.openTime / DAY_MS);
  let fallback: number | null = null;
  let previousDay: number | null = null;
  for (let i = candles.length - 2; i >= 0; i -= 1) {
    const bar = candles[i]!;
    const day = Math.floor(bar.openTime / DAY_MS);
    if (day >= today) continue;
    if (previousDay === null) previousDay = day;
    if (day !== previousDay) break;
    if (!Number.isFinite(bar.close) || bar.close === 0) continue;
    if (fallback === null) fallback = bar.close;
    if (Number.isFinite(bar.volume) && bar.volume > 0) return bar.close;
  }
  return fallback;
}
