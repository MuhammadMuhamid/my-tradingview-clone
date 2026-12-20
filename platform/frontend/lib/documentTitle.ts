/**
 * R22-03: the browser tab's title.
 *
 * On the chart it names the ACTIVE pane's instrument with its last-known price
 * and that price's change since the previous UTC day's last close — the same
 * basis as the chart's own "Previous day close" line, taken from the loaded
 * bars, so no extra feed is opened for it. Anything not known is omitted
 * rather than guessed: no price before the bars arrive, no change on weekly
 * or monthly bars (their previous bar is not "the previous day") or when the
 * window holds no earlier day. A price that is not current says so (`delayed`,
 * `closed`); during Replay the replayed price is never shown as current.
 * Other pages carry their page name. Nothing personal is ever put in a title.
 */
import { useEffect, useRef } from "react";
import type { Candle } from "./types";
import { isCalendarResolution, resolutionMs, type Resolution } from "./resolution";
import { fmtPrice } from "./format";

export const APP_TITLE = "Trading Scene";
const DAY_MS = 86_400_000;

/** The page's own title: `Screener · Trading Scene`, or the product name alone. */
export function pageTitle(name: string | null | undefined): string {
  const clean = name?.trim();
  return clean ? `${clean} · ${APP_TITLE}` : APP_TITLE;
}

/**
 * The close of the newest loaded bar from an EARLIER UTC day than the newest
 * bar, or null where that is not "the previous day's close" (calendar bars,
 * intervals over a day, a window holding a single day).
 */
export function previousDayClose(candles: readonly Candle[], interval: Resolution): number | null {
  if (candles.length < 2 || isCalendarResolution(interval)) return null;
  let step: number;
  try { step = resolutionMs(interval); } catch { return null; }
  if (step > DAY_MS) return null;
  const day = Math.floor(candles[candles.length - 1]!.openTime / DAY_MS);
  for (let i = candles.length - 2; i >= 0; i -= 1) {
    if (Math.floor(candles[i]!.openTime / DAY_MS) < day) {
      const close = candles[i]!.close;
      return Number.isFinite(close) && close !== 0 ? close : null;
    }
  }
  return null;
}

/** How current the last-known price is. */
export type TitlePriceState = "live" | "delayed" | "closed" | "replay";

export function chartTabTitle(input: {
  ticker: string;
  last: number | null;
  previousClose: number | null;
  state: TitlePriceState;
  format?: (price: number) => string;
}): string {
  const ticker = input.ticker.trim();
  if (!ticker) return APP_TITLE;
  // Replay draws history; its "last" bar is not the market now.
  if (input.state === "replay") return `${ticker} · Replay · ${APP_TITLE}`;
  if (input.last === null || !Number.isFinite(input.last)) return `${ticker} · ${APP_TITLE}`;
  const format = input.format ?? fmtPrice;
  const parts = [ticker, format(input.last)];
  if (input.previousClose !== null && Number.isFinite(input.previousClose) && input.previousClose !== 0) {
    const pct = ((input.last - input.previousClose) / input.previousClose) * 100;
    const rounded = Math.abs(pct) < 0.005 ? 0 : pct;
    parts.push(rounded > 0 ? `▲ +${rounded.toFixed(2)}%` : rounded < 0 ? `▼ −${Math.abs(rounded).toFixed(2)}%`
      : "0.00%");
  }
  const note = input.state === "delayed" ? " · delayed" : input.state === "closed" ? " · closed" : "";
  return `${parts.join(" ")}${note} · ${APP_TITLE}`;
}

/** Minimum time between two title writes; the last value always lands. */
export const TITLE_THROTTLE_MS = 2000;

/**
 * Writes `title` to the document, at most once per `TITLE_THROTTLE_MS` (a
 * trailing write delivers the newest value). `null` leaves the title to
 * someone else — an inactive pane. On unmount a title this hook wrote is put
 * back to the product name, so a page that does not set one is not left
 * wearing the chart's price.
 */
export function useDocumentTitle(title: string | null, throttleMs = TITLE_THROTTLE_MS): void {
  const lastWrite = useRef(0);
  const timer = useRef<number | null>(null);
  const wrote = useRef<string | null>(null);
  useEffect(() => {
    // Cleared first: a pane that has just gone inactive must not land a pending
    // write over the newly active pane's title.
    if (timer.current !== null) { window.clearTimeout(timer.current); timer.current = null; }
    if (title === null || typeof document === "undefined") return;
    const write = (): void => {
      timer.current = null;
      lastWrite.current = Date.now();
      wrote.current = title;
      if (document.title !== title) document.title = title;
    };
    const wait = lastWrite.current + throttleMs - Date.now();
    if (wait <= 0) write();
    else timer.current = window.setTimeout(write, wait);
  }, [title, throttleMs]);
  useEffect(() => () => {
    if (timer.current !== null) window.clearTimeout(timer.current);
    // Only a title this hook left in place: another pane may have written since.
    if (wrote.current !== null && typeof document !== "undefined" && document.title === wrote.current) {
      document.title = APP_TITLE;
    }
  }, []);
}
