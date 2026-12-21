/**
 * R22-03: the browser tab's title.
 *
 * On the chart it names the ACTIVE pane's instrument with its last-known price
 * and that price's change since the previous UTC day's last close — the same
 * basis as the chart's own "Previous day close" line, taken from the loaded
 * bars, so no extra feed is opened for it. R25 C2: that `1D` methodology and
 * its formula are `lib/changeMetric`'s. Anything not known is omitted
 * rather than guessed: no price before the bars arrive, no change on weekly
 * or monthly bars (their previous bar is not "the previous day") or when the
 * window holds no earlier day. A price that is not current says so (`delayed`,
 * `closed`); during Replay the replayed price is never shown as current.
 * Other pages carry their page name. Nothing personal is ever put in a title.
 */
import { useEffect, useRef, useState } from "react";
import { fmtPrice } from "./format";
import { formatSignedPercent, percentChange, previousDayClose } from "./changeMetric";

/** R25 C2: the baseline lives in the shared change module; re-exported for existing callers. */
export { previousDayClose };

export const APP_TITLE = "Trading Scene";

/** The page's own title: `Screener · Trading Scene`, or the product name alone. */
export function pageTitle(name: string | null | undefined): string {
  const clean = name?.trim();
  return clean ? `${clean} · ${APP_TITLE}` : APP_TITLE;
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
  // R25 C2: the `1D` day change of `lib/changeMetric` — the status line's `1D` figure.
  const pct = percentChange(input.last, input.previousClose);
  if (pct !== null) {
    const text = formatSignedPercent(pct);
    parts.push(text.startsWith("+") ? `▲ ${text}` : text.startsWith("−") ? `▼ ${text}` : text);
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
 *
 * R25 C5 (owner 07:13, evidence 04): a BACKGROUND tab is exactly where the
 * title is the only thing the user sees, and it is where browsers throttle
 * timers (Chrome: ≥1 s, then one wake-up a minute after five minutes hidden).
 * The trailing write was a timer, so a hidden tab could keep an old price in
 * its title while the chart's data moved on, and the tab coming back to the
 * front showed it until the timer finally ran. Now: while the document is
 * hidden a changed title is written at once (no timer to starve — writing a
 * title is cheap and nothing on screen can flicker), and a visibility change
 * in either direction writes the newest title immediately.
 */
export function useDocumentTitle(title: string | null, throttleMs = TITLE_THROTTLE_MS): void {
  const lastWrite = useRef(0);
  const timer = useRef<number | null>(null);
  const wrote = useRef<string | null>(null);
  const wanted = useRef<string | null>(title);
  wanted.current = title;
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
    if (wait <= 0 || document.hidden) write();
    else timer.current = window.setTimeout(write, wait);
  }, [title, throttleMs]);
  useEffect(() => {
    if (typeof document === "undefined") return;
    const flush = (): void => {
      const next = wanted.current;
      if (next === null) return;
      if (timer.current !== null) { window.clearTimeout(timer.current); timer.current = null; }
      lastWrite.current = Date.now();
      wrote.current = next;
      if (document.title !== next) document.title = next;
    };
    document.addEventListener("visibilitychange", flush);
    return () => document.removeEventListener("visibilitychange", flush);
  }, []);
  useEffect(() => () => {
    if (timer.current !== null) window.clearTimeout(timer.current);
    // Only a title this hook left in place: another pane may have written since.
    if (wrote.current !== null && typeof document !== "undefined" && document.title === wrote.current) {
      document.title = APP_TITLE;
    }
  }, []);
}

/**
 * R25 C5: the forming bar's latest price, as the CHART drew it.
 *
 * On a stream the chart writes the forming candle straight into its series
 * (one tick every second or two) and only hands the page a new bar at each
 * bar boundary — re-rendering the whole pane per tick would be the cost. The
 * title read the page's copy, so on a Binance-streamed 30m chart it kept the
 * first price of the current bar for up to thirty minutes while the price
 * scale moved on (owner evidence 04: tab 45,147.70, chart 45,044.92 — the
 * former is a price inside that very bar). The chart now publishes each
 * applied tick here and only the title subscribes; nothing else re-renders.
 */
export interface LivePriceTick {
  symbol: string;
  interval: string;
  openTime: number;
  close: number;
}

export interface LivePriceChannel {
  publish(tick: LivePriceTick): void;
  subscribe(listener: (tick: LivePriceTick) => void): () => void;
  latest(): LivePriceTick | null;
}

export function createLivePriceChannel(): LivePriceChannel {
  let last: LivePriceTick | null = null;
  const listeners = new Set<(tick: LivePriceTick) => void>();
  return {
    publish(tick) {
      if (!Number.isFinite(tick.close)) return;
      last = tick;
      for (const listener of listeners) listener(tick);
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    latest: () => last,
  };
}

/**
 * The price the title prints: the chart's own newest tick when it belongs to
 * the bars on screen (same instrument and interval, and not older than the
 * newest loaded bar), else the newest loaded bar's close. Never another
 * feed's figure, never a tick from the previous symbol or interval.
 */
export function titleLastPrice(
  last: { openTime: number; close: number } | null | undefined,
  tick: LivePriceTick | null,
  dataset: { symbol: string },
): number | null {
  const base = last && Number.isFinite(last.close) ? last.close : null;
  if (!tick || !last) return base;
  if (tick.symbol.toUpperCase() !== dataset.symbol.toUpperCase()) return base;
  if (tick.openTime < last.openTime) return base;
  return tick.close;
}

/** Subscribes to a pane's live price channel; re-renders only its caller. */
export function useLivePriceTick(channel: LivePriceChannel | null): LivePriceTick | null {
  const [tick, setTick] = useState<LivePriceTick | null>(() => channel?.latest() ?? null);
  useEffect(() => {
    if (!channel) { setTick(null); return; }
    setTick(channel.latest());
    return channel.subscribe(setTick);
  }, [channel]);
  return tick;
}
