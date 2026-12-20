/**
 * R23 S4: "Download chart data…" — the focused chart's loaded bars as a
 * labelled CSV.
 *
 * The row used to write `time,open,high,low,close,volume` and nothing else, to
 * a file named after the ticker: no venue, no interval, no time zone, no range
 * and no word about the holes in it. A file of numbers whose instrument and
 * bar size are only in the file NAME is one rename away from being the wrong
 * data in someone's spreadsheet.
 *
 * What it writes:
 *   - a `#` header naming the instrument (ticker, venue, type and the exact
 *     canonical id), the interval, the time zone (UTC, ISO-8601), the actual
 *     first/last bar, the bar count, the units of every column, how volume is
 *     measured on this market, whether the series is split-adjusted, and the
 *     gaps found;
 *   - one row per LOADED bar, exactly as the chart holds it. Nothing is filled,
 *     interpolated or re-sampled; a missing bar stays missing and is counted.
 *     The bar still forming is marked `complete=false`.
 *
 * It does NOT write indicator values: a study's output is recomputed from the
 * bars on screen with warm-up that depends on how much history is loaded, so
 * an exported column could disagree with the chart near its left edge. The
 * header says so instead of shipping numbers that are only usually right.
 *
 * During Replay it writes what Replay shows — the bars up to the replay
 * cursor — never the bars Replay is hiding.
 */
import {
  canonicalDisplayParts, displayTicker, instrumentTypeLabel, isSessionMarketId, volumeIsTickCount,
} from "./instrument";
import { describeResolution, isCalendarResolution, resolutionMs, type Resolution } from "./resolution";
import type { Candle } from "./types";

export interface ChartDataExportInput {
  symbol: string;
  interval: Resolution;
  candles: readonly Pick<Candle, "openTime" | "closeTime" | "open" | "high" | "low" | "close" | "volume">[];
  /** OWNER17 CH-01: the stock/ETF series drawn, when it is not the raw one. */
  adjustment?: string | null;
  replay?: boolean;
  /** Now, in ms — injected for tests. */
  now?: number;
}

export interface ChartDataExport {
  filename: string;
  csv: string;
  rows: number;
  gaps: number;
}

const iso = (ms: number): string => new Date(ms).toISOString();

/** Places where the next loaded bar opens more than one interval after the previous one. */
export function countGaps(openTimes: readonly number[], stepMs: number): { gaps: number; missingBars: number } {
  let gaps = 0;
  let missingBars = 0;
  for (let i = 1; i < openTimes.length; i += 1) {
    const delta = openTimes[i]! - openTimes[i - 1]!;
    if (delta > stepMs) {
      gaps += 1;
      missingBars += Math.round(delta / stepMs) - 1;
    }
  }
  return { gaps, missingBars };
}

/** The CSV, or null when there are no bars to export. */
export function buildChartDataExport(input: ChartDataExportInput): ChartDataExport | null {
  const bars = input.candles;
  if (bars.length === 0) return null;
  const parts = canonicalDisplayParts(input.symbol);
  const ticker = displayTicker(input.symbol);
  const quote = parts?.quote ?? null;
  const ticks = volumeIsTickCount(input.symbol);
  const now = input.now ?? Date.now();
  const first = bars[0]!;
  const last = bars[bars.length - 1]!;

  let gapLine: string;
  let gapCount = 0;
  if (isCalendarResolution(input.interval)) {
    gapLine = "not checked (calendar bars have no fixed length)";
  } else {
    const { gaps, missingBars } = countGaps(bars.map((b) => b.openTime), resolutionMs(input.interval));
    gapCount = gaps;
    gapLine = gaps === 0
      ? "none — every loaded bar follows the previous one by exactly one interval"
      : `${gaps} (${missingBars} bar${missingBars === 1 ? "" : "s"} absent from the loaded history; nothing was filled in)`;
    if (gaps > 0 && isSessionMarketId(input.symbol)) {
      gapLine += " — this market closes, so most are sessions, nights and weekends";
    }
  }

  const header = [
    "# Trading Scene chart data export",
    `# Instrument: ${ticker}${parts ? ` · ${parts.venue} · ${instrumentTypeLabel(parts.type)}` : ""}`,
    `# Instrument id: ${input.symbol}`,
    `# Interval: ${input.interval} (${describeResolution(input.interval)})`,
    "# Time zone: UTC; time and close_time are ISO-8601 bar open and close",
    `# Range: ${iso(first.openTime)} to ${iso(last.openTime)} (bar open times), ${bars.length} bar${bars.length === 1 ? "" : "s"} loaded`,
    `# Prices: ${quote ? `in ${quote}` : "in the instrument's quote currency"}, as the venue reported them${
      input.adjustment ? `; series: ${input.adjustment}` : ""}`,
    `# Volume: ${ticks ? "number of price updates in the bar (this market reports no traded volume)"
      : parts ? `traded quantity in ${parts.base}` : "traded quantity in the base asset"}`,
    `# Gaps: ${gapLine}`,
    "# complete=false marks the bar still forming when the file was made",
    ...(input.replay ? ["# Replay: only the bars up to the replay cursor are included"] : []),
    "# Indicator values are not included: they are recomputed on the chart from the loaded history",
    "# Personal copy of market data shown to this account; the data provider's terms apply to any reuse",
  ];
  const rows = bars.map((b) => [
    iso(b.openTime), iso(b.closeTime), b.open, b.high, b.low, b.close, b.volume, b.closeTime > now ? "false" : "true",
  ].join(","));
  const safe = (s: string): string => s.replace(/[^A-Za-z0-9_-]+/g, "_");
  const day = (ms: number): string => iso(ms).slice(0, 10);
  return {
    filename: `${safe(ticker)}_${safe(parts?.venue ?? "")}_${safe(input.interval)}_${day(first.openTime)}_${day(last.openTime)}.csv`
      .replace(/__+/g, "_"),
    csv: [...header, "time,close_time,open,high,low,close,volume,complete", ...rows].join("\n") + "\n",
    rows: bars.length,
    gaps: gapCount,
  };
}
