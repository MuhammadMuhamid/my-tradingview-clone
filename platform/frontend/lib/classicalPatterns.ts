/** View models and exact time/price geometry for the canonical P3 detector. */
import type { ChartMarker } from "@/components/CandleChart";
import type { ChartOverlay } from "@/lib/chartSeries";
import type { Candle } from "@/lib/types";

export type ClassicalDirection = "bull" | "bear" | "both";
export type ClassicalFormation = "emerging" | "formed";
export type ClassicalState = ClassicalFormation;
export type ClassicalStatus = "awaiting" | "reached" | "failed" | "indefinable";

export interface ClassicalCatalogItem {
  id: string;
  name: string;
  family: string;
  direction: ClassicalDirection;
  confirmation: "close";
  pivot_basis: `confirmed_${number}_${number}`;
  target_basis: "measured_move";
  predictive_claim: false;
}

export interface ClassicalAnchor {
  index: number;
  open_time: number;
  price: number;
  kind: "high" | "low";
  confirmed_at_index: number;
  confirmed_at: number;
}

export interface BoundaryPoint { index: number; open_time: number; price: number }
export interface ClassicalBoundary { start: BoundaryPoint; end: BoundaryPoint }
export interface ClassicalEvent {
  index: number; open_time: number; confirmed_at: number; price?: number;
}

export interface ClassicalOccurrence extends ClassicalCatalogItem {
  occurrence_id: string;
  anchors: ClassicalAnchor[];
  start_index: number;
  end_index: number;
  detected_at_index: number;
  detected_open_time: number;
  detected_at: number;
  state: ClassicalState;
  formation: ClassicalFormation;
  status: ClassicalStatus;
  breakout: (ClassicalEvent & {
    direction: "bull" | "bear"; price: number;
    first_known_at_index: number; first_known_at: number;
  }) | null;
  invalidation: { price: number | null; basis: string; triggered: ClassicalEvent | null };
  target: ({ price: number; direction: "bull" | "bear"; basis: string; reached: ClassicalEvent | null }) | null;
  prospective_targets: Array<{ price: number; direction: "bull" | "bear"; basis: string }>;
  ambiguity: (ClassicalEvent & {
    basis: string; target_price: number; invalidation_price: number;
  }) | null;
  boundaries: { upper: ClassicalBoundary | null; lower: ClassicalBoundary | null };
  quality: Record<string, number> & { score: number };
  detector_id: string;
  detector_version: string;
  settings_hash: string;
}

export interface ClassicalCatalog {
  detector_id: string;
  detector_version: string;
  catalog_observed_at: string;
  search_horizon_bars: number;
  confirmation: "close";
  pivot_confirmation: { left_bars: number; right_bars: number };
  causal: true;
  predictive_claim: false;
  settings: Record<string, unknown>;
  settings_hash: string;
  patterns: ClassicalCatalogItem[];
}

export interface ClassicalAnalysis extends Omit<ClassicalCatalog, "patterns"> {
  catalog_size: number;
  input_end_open_time: number | null;
  patterns: ClassicalOccurrence[];
  source: {
    venue: string; market_type: string; symbol: string; timeframe: string;
    ohlc: string; as_of: number; closed_bars_analyzed: number; forming_bars_excluded: number;
    /** R20-01: "contiguous" (24x7) or "session" bars; session breaks spanned, never filled. */
    bars?: "contiguous" | "session"; session_gaps?: number;
  };
}

const STATUS_COLOR: Record<ClassicalStatus, string> = {
  awaiting: "#38bdf8", reached: "#34d399", failed: "#fb7185", indefinable: "#fbbf24",
};

function exactTimes(candles: readonly Candle[]): Set<number> {
  return new Set(candles.map((bar) => bar.openTime));
}

function lineData(boundary: ClassicalBoundary, known: ReadonlySet<number>) {
  const points = [boundary.start, boundary.end]
    .filter((point) => known.has(point.open_time))
    .map((point) => ({ time: Math.floor(point.open_time / 1000), value: point.price }));
  return points.length === 2 && points[0]!.time < points[1]!.time ? points : [];
}

/**
 * R20-01: an anchor path as line series the chart library can draw.
 *
 * A line series needs strictly ascending times. The detector's zig-zag may
 * legitimately use ONE outside bar as two consecutive anchors — its high and
 * its low (owner crash, Coinbase BTC/USDT 4h, a Double Top whose first peak
 * and trough are both the 11 Sep 2026 12:00 bar). That step is vertical: it is
 * the bar's own high-to-low range, which the candle already draws. The path is
 * therefore split at that bar into separate runs — no time is invented, no
 * anchor moved or dropped from the result, nothing reordered — and a run of a
 * single point (nothing to draw) is left out.
 */
export function ascendingRuns<T extends { time: number }>(points: readonly T[]): T[][] {
  const runs: T[][] = [];
  let run: T[] = [];
  for (const point of points) {
    if (run.length > 0 && point.time <= run[run.length - 1]!.time) {
      runs.push(run);
      run = [];
    }
    run.push(point);
  }
  runs.push(run);
  return runs.filter((item) => item.length >= 2);
}

/** Draw only server-returned points that exactly belong to this source window. */
export function classicalOverlays(
  analysis: ClassicalAnalysis | null,
  candles: readonly Candle[],
  selected: ReadonlySet<string> | null,
  showTargets: boolean,
): ChartOverlay[] {
  if (!analysis || candles.length === 0) return [];
  const known = exactTimes(candles);
  const last = candles[candles.length - 1]!.openTime;
  const overlays: ChartOverlay[] = [];
  for (const pattern of analysis.patterns) {
    if (selected && !selected.has(pattern.id)) continue;
    const color = STATUS_COLOR[pattern.status];
    const anchors = pattern.anchors
      .filter((anchor) => known.has(anchor.open_time))
      .map((anchor) => ({ time: Math.floor(anchor.open_time / 1000), value: anchor.price }));
    ascendingRuns(anchors).forEach((run, part) => overlays.push({
      id: part === 0 ? `classical:${pattern.occurrence_id}:price`
        : `classical:${pattern.occurrence_id}:price:${part + 1}`,
      title: `${pattern.name} · ${pattern.status}`,
      color, width: 2, paneId: "price", data: run,
    }));
    for (const [side, boundary] of Object.entries(pattern.boundaries)) {
      if (!boundary) continue;
      const data = lineData(boundary, known);
      if (data.length === 2) overlays.push({
        id: `classical:${pattern.occurrence_id}:${side}`,
        title: `${pattern.name} ${side}`,
        color, width: 1, lineStyle: pattern.formation === "emerging" ? "dotted" : "solid",
        paneId: "price", data,
      });
    }
    // Targets are price levels, possibly far from the candles: drawn, but
    // never allowed to stretch the price scale's auto-fit (CHART-01).
    if (showTargets && pattern.target && pattern.breakout
      && known.has(pattern.breakout.open_time) && pattern.breakout.open_time < last) {
      overlays.push({
        id: `classical:${pattern.occurrence_id}:target`,
        title: `Target ${pattern.target.direction === "bull" ? "↑" : "↓"} · ${pattern.name} · ${pattern.status}`,
        color, width: 1, lineStyle: "dashed", paneId: "price", autoscale: "exclude",
        data: [
          { time: Math.floor(pattern.breakout.open_time / 1000), value: pattern.target.price },
          { time: Math.floor(last / 1000), value: pattern.target.price },
        ],
      });
    }
    if (showTargets && !pattern.breakout) {
      for (const target of pattern.prospective_targets) {
        if (pattern.detected_open_time >= last || !known.has(pattern.detected_open_time)) continue;
        overlays.push({
          id: `classical:${pattern.occurrence_id}:target-${target.direction}`,
          title: `Prospective target ${target.direction === "bull" ? "↑" : "↓"} · ${pattern.name}`,
          color, width: 1, lineStyle: "dashed", paneId: "price", autoscale: "exclude",
          data: [
            { time: Math.floor(pattern.detected_open_time / 1000), value: target.price },
            { time: Math.floor(last / 1000), value: target.price },
          ],
        });
      }
    }
  }
  return overlays;
}

export function classicalMarkers(
  analysis: ClassicalAnalysis | null, selected: ReadonlySet<string> | null,
): ChartMarker[] {
  if (!analysis) return [];
  return analysis.patterns.flatMap((pattern) => {
    if (selected && !selected.has(pattern.id)) return [];
    const event = pattern.breakout ?? { open_time: pattern.detected_open_time };
    return [{
      category: "event" as const,
      id: `classical:${pattern.occurrence_id}`,
      time: Math.floor(event.open_time / 1000),
      position: (pattern.breakout?.direction ?? pattern.direction) === "bear"
        ? "aboveBar" as const : "belowBar" as const,
      color: STATUS_COLOR[pattern.status],
      text: `${pattern.name} · ${pattern.status} · ${(pattern.quality.score * 100).toFixed(0)}% geometry`,
      shape: pattern.breakout
        ? (pattern.breakout.direction === "bull" ? "arrowUp" as const : "arrowDown" as const)
        : "circle" as const,
    }];
  });
}

export function classicalNotice(
  analysis: ClassicalAnalysis | null, loading: boolean, error: string | null, symbol: string,
): string {
  if (loading) return `Scanning the last 600 completed ${symbol} bars for classical patterns…`;
  if (error) return `Classical pattern analysis unavailable: ${error}`;
  if (!analysis) return "Classical pattern analysis has not run.";
  if (!analysis.patterns.length) return `No qualifying classical pattern in the loaded completed ${symbol} bars.`;
  const awaiting = analysis.patterns.filter((item) => item.status === "awaiting").length;
  return `${analysis.patterns.length} formed classical patterns; ${awaiting} awaiting resolution. Targets are measured geometry, not forecasts.`;
}

export const classicalExportJson = (analysis: ClassicalAnalysis): string =>
  `${JSON.stringify(analysis, null, 2)}\n`;

function csv(value: unknown): string {
  return `"${String(value ?? "").replaceAll('"', '""')}"`;
}

/** Portable one-row-per-occurrence Research export with causal timestamps. */
export function classicalExportCsv(analysis: ClassicalAnalysis): string {
  const header = [
    "venue", "market_type", "symbol", "timeframe", "occurrence_id", "pattern_id",
    "pattern_name", "family", "direction", "formation", "status", "detected_at",
    "breakout_bar_open_time", "breakout_event_confirmed_at", "breakout_first_known_at",
    "breakout_direction", "target_price", "target_reached_bar_open_time",
    "target_reached_confirmed_at", "invalidation_price", "invalidated_bar_open_time",
    "invalidated_confirmed_at", "ambiguity_bar_open_time", "ambiguity_confirmed_at",
    "quality_score", "quality_json", "anchors_json",
    "detector_id", "detector_version", "settings_hash", "settings_json", "ohlc_provenance",
    "predictive_claim",
  ];
  const rows = analysis.patterns.map((pattern) => [
    analysis.source.venue, analysis.source.market_type, analysis.source.symbol,
    analysis.source.timeframe, pattern.occurrence_id, pattern.id, pattern.name, pattern.family,
    pattern.direction, pattern.formation, pattern.status, pattern.detected_at,
    pattern.breakout?.open_time, pattern.breakout?.confirmed_at, pattern.breakout?.first_known_at,
    pattern.breakout?.direction, pattern.target?.price, pattern.target?.reached?.open_time,
    pattern.target?.reached?.confirmed_at, pattern.invalidation.price,
    pattern.invalidation.triggered?.open_time, pattern.invalidation.triggered?.confirmed_at,
    pattern.ambiguity?.open_time, pattern.ambiguity?.confirmed_at, pattern.quality.score,
    JSON.stringify(pattern.quality), JSON.stringify(pattern.anchors), pattern.detector_id,
    pattern.detector_version, pattern.settings_hash, JSON.stringify(analysis.settings),
    analysis.source.ohlc, false,
  ]);
  return [header, ...rows].map((row) => row.map(csv).join(",")).join("\n") + "\n";
}
