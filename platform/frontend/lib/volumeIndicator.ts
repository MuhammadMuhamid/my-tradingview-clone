/**
 * R24c (owner round 3): the chart's `Volume` indicator, as TradingView has it.
 *
 * Volume is not part of every chart. It is an indicator the user adds — from
 * the Indicators dialog, like any other — and it draws as columns at the foot
 * of the price pane on their own hidden scale, with ONE legend row
 * (`Vol · BTC 1.64K`) carrying the usual eye / settings / remove. Its state is
 * the pane's chart settings (`volume*` keys in `lib/chartSettings`), so it is
 * saved, defaulted and migrated with everything else the pane draws; the
 * columns themselves are the chart's existing canonical volume histogram, which
 * already knows when a bar has no honest volume (Renko, Range, P&F …).
 *
 * This module is the vocabulary the chart, the pane and the workspace share:
 * the legend key, the row's title, the number format and the colour helpers.
 */
import { canonicalDisplayParts, displayTicker, volumeIsTickCount } from "@/lib/instrument";

/** The legend / object-tree key. Not a study key: no study list owns it. */
export const VOLUME_INSTANCE_ID = "chart:volume";

/** The catalogue entry whose `Add` turns this on (the built-in `Volume`). */
export const VOLUME_CATALOGUE_ID = "volume";

export function isVolumeInstance(key: string): boolean {
  return key === VOLUME_INSTANCE_ID;
}

const QUOTES = ["USDT", "USDC", "FDUSD", "BUSD", "TUSD", "USD", "EUR", "GBP", "BTC", "ETH", "BNB", "TRY"];

/**
 * The legend row's title: `Vol · BTC` for a crypto market (volume is counted
 * in the base asset), `Vol` for a stock or ETF, `Tick vol` where the venue's
 * bar volume is a count of price updates (OANDA FX and metals).
 */
export function volumeLegendTitle(symbol: string): string {
  if (volumeIsTickCount(symbol)) return "Tick vol";
  const parts = canonicalDisplayParts(symbol);
  if (parts) {
    return parts.type === "stock" || parts.type === "etf" || parts.type === "index"
      ? "Vol" : `Vol · ${parts.base}`;
  }
  const ticker = displayTicker(symbol);
  const quote = QUOTES.find((q) => ticker.length > q.length && ticker.endsWith(q));
  return quote ? `Vol · ${ticker.slice(0, -quote.length)}` : "Vol";
}

/** What the row's tooltip says it counts. */
export function volumeLegendNote(symbol: string): string {
  return volumeIsTickCount(symbol)
    ? "Tick volume: this market reports how many price updates each bar had, not traded volume."
    : "Traded volume per bar, as the venue reports it.";
}

/** `1.64K`, `40.06M`, `2.1B` — the reference's compact volume form. */
export function formatVolume(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "∅";
  const abs = Math.abs(value);
  const units: [number, string][] = [[1e12, "T"], [1e9, "B"], [1e6, "M"], [1e3, "K"]];
  for (const [size, suffix] of units) {
    if (abs >= size) return `${(value / size).toFixed(2)}${suffix}`;
  }
  return abs >= 100 ? value.toFixed(0) : String(Math.round(value * 100) / 100);
}

/** `#rrggbb[aa]` → `rgba(r, g, b, a)`; anything else is returned as it is. */
export function rgbaOf(hex: string): string {
  const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})?$/i.exec(hex);
  if (!m) return hex;
  const a = m[4] === undefined ? 1 : parseInt(m[4], 16) / 255;
  return `rgba(${parseInt(m[1]!, 16)}, ${parseInt(m[2]!, 16)}, ${parseInt(m[3]!, 16)}, ${Math.round(a * 1000) / 1000})`;
}

/** The colour without its alpha — what the legend's NUMBER is printed in. */
export function opaqueOf(hex: string): string {
  return /^#[0-9a-f]{8}$/i.test(hex) ? hex.slice(0, 7) : hex;
}

/** Simple moving average of `values` over `length`, NaN until the window fills. */
export function volumeSma(values: readonly number[], length: number): number[] {
  const n = Math.max(1, Math.round(length));
  const out = new Array<number>(values.length).fill(NaN);
  let sum = 0;
  for (let i = 0; i < values.length; i++) {
    sum += values[i]!;
    if (i >= n) sum -= values[i - n]!;
    if (i >= n - 1) out[i] = sum / n;
  }
  return out;
}
