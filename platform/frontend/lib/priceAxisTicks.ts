/**
 * R25 C3 (chart-finish review): the price axis's own tick labels.
 *
 * lightweight-charts 4 gives every price label one weight and, on a
 * logarithmic scale, chooses marks that fall apart on a low-priced asset (one
 * label over 800px on DOGE) or read as noise on a high one (43,825 / 43,645 /
 * 43,475 on BTC). The reference prints a 1-2-5 ("nice") sequence at the
 * instrument's precision and sets the ROUND values — the multiples of five
 * steps — in a heavier weight, so the eye finds 47,000 and 47,500 first.
 *
 * So for the Regular and Logarithmic modes the main chart's labels and its
 * horizontal grid are drawn here, from one tick list, and the library's own
 * labels and horizontal grid stand down (`PriceTicksPrimitive`); the
 * percentage modes keep the library's, whose labels are relative values this
 * file does not know how to state. Ticks are computed from the visible price
 * range each frame — the same input the library's own marks use — so a pan
 * moves them no more than it moved the library's.
 */
import type {
  IChartApiBase, ISeriesApi, ISeriesPrimitive, ISeriesPrimitivePaneRenderer,
  ISeriesPrimitivePaneView, SeriesAttachedParameter, SeriesType, Time,
} from "lightweight-charts";
import type { CanvasRenderingTarget2D } from "fancy-canvas";

export interface PriceTick { value: number; major: boolean }

/**
 * R25 owner C2: label density, CSS px. The reference's BTC axis (owner
 * screenshot 03) prints a 250 step ≈33 px apart where this axis, with a ≥36 px
 * floor, fell to 500 steps ≈62 px apart. Labels are now never closer than
 * `PRICE_LABEL_MIN_GAP_PX` (≈2 label heights at the 11–12 px scale font) and,
 * of the two nice steps either side of the floor, the one nearer
 * `PRICE_LABEL_TARGET_GAP_PX` wins — so the spacing stays 22–48 px instead of
 * jumping between 36 and 90 with the 1-2-2.5-5 sequence.
 */
export const PRICE_LABEL_MIN_GAP_PX = 22;
export const PRICE_LABEL_TARGET_GAP_PX = 36;
/** R25 owner 0713 #2: the target rose 32 → 36 (owner 03: 250 steps, bold 500s); a looser step is never taken past this. */
export const PRICE_LABEL_MAX_GAP_PX = 48;

/** The 1-2-2.5-5 step at or above `raw`, and how many steps make a "round" (major) value. */
export function niceStep(raw: number): { step: number; majorEvery: number } {
  if (!(raw > 0) || !Number.isFinite(raw)) return { step: 1, majorEvery: 5 };
  const mag = 10 ** Math.floor(Math.log10(raw));
  // R25 owner C2: a 2.5 step's round value is every 2nd (250 → 500, 47,500 / 48,000), as on the reference.
  for (const [base, every] of [[1, 5], [2, 5], [2.5, 2], [5, 2], [10, 5]] as const) {
    if (base * mag >= raw * (1 - 1e-9)) return { step: base * mag, majorEvery: every };
  }
  return { step: 10 * mag, majorEvery: 5 };
}

/** Round off float noise at the step's own decimal places. */
function clean(value: number, step: number): number {
  const decimals = Math.max(0, Math.ceil(-Math.log10(step)) + 2);
  return Number(value.toFixed(Math.min(12, decimals)));
}

/**
 * Linear ticks over [low, high] for an axis `heightPx` tall: a nice step that
 * leaves at least `minGapPx` between labels.
 */
export function linearTicks(
  low: number, high: number, heightPx: number, minGapPx = PRICE_LABEL_MIN_GAP_PX,
): PriceTick[] {
  if (!(high > low) || !(heightPx > 0)) return [];
  const pxPerUnit = heightPx / (high - low);
  const count = Math.max(1, Math.floor(heightPx / minGapPx));
  const dense = niceStep((high - low) / count);
  const loose = niceStep(dense.step * 1.000001);
  const off = (step: number): number => Math.abs(Math.log((step * pxPerUnit) / PRICE_LABEL_TARGET_GAP_PX));
  // The looser step only when the dense one is too tight, or nearer the target without passing the ceiling.
  const denseFits = dense.step * pxPerUnit >= minGapPx;
  const looseFits = loose.step * pxPerUnit <= PRICE_LABEL_MAX_GAP_PX;
  const { step, majorEvery } = denseFits && (!looseFits || off(dense.step) <= off(loose.step)) ? dense : loose;
  const out: PriceTick[] = [];
  const first = Math.ceil(low / step);
  for (let i = first; i * step <= high + step * 1e-9 && out.length < 200; i += 1) {
    const value = clean(i * step, step);
    out.push({ value, major: Math.abs(i % majorEvery) === 0 });
  }
  return out;
}

/**
 * Logarithmic ticks: 1-2-5 mantissas per decade, the finest set whose labels
 * keep `minGapPx` apart at their real coordinates (`toY`). A range under one
 * decade (BTC over a few days) is effectively linear, and gets the linear
 * nice sequence, thinned to the same gap where log spacing squeezes it.
 */
export function logTicks(
  low: number, high: number, heightPx: number, toY: (price: number) => number | null,
  minGapPx = PRICE_LABEL_MIN_GAP_PX,
): PriceTick[] {
  if (!(low > 0) || !(high > low) || !(heightPx > 0)) return [];
  const keepGap = (ticks: PriceTick[]): PriceTick[] => {
    const kept: PriceTick[] = [];
    // Majors first in priority: walk them in, then fill minors where room remains.
    const ordered = [...ticks].sort((a, b) => Number(b.major) - Number(a.major));
    const ys = new Map<PriceTick, number>();
    for (const t of ordered) {
      const y = toY(t.value);
      if (y === null) continue;
      if ([...ys.values()].some((other) => Math.abs(other - y) < minGapPx)) continue;
      ys.set(t, y);
    }
    for (const t of ticks) if (ys.has(t)) kept.push(t);
    return kept;
  };
  if (high / low < 10) {
    /*
     * Under a decade the scale is near-linear: ONE regular nice step, the
     * smallest whose tightest pair (at the top, where log compresses) still
     * keeps the gap — never a greedy thinning, which left 46,400 / 46,000 /
     * 45,400 irregular.
     */
    let raw = (high - low) / Math.max(1, Math.floor(heightPx / minGapPx));
    for (let attempt = 0; attempt < 24; attempt += 1) {
      const { step, majorEvery } = niceStep(raw);
      const ticks: PriceTick[] = [];
      for (let i = Math.ceil(low / step); i * step <= high + step * 1e-9 && ticks.length < 200; i += 1) {
        ticks.push({ value: clean(i * step, step), major: Math.abs(i % majorEvery) === 0 });
      }
      const ys = ticks.map((t) => toY(t.value));
      let tightest = Infinity;
      for (let i = 1; i < ys.length; i += 1) {
        const a = ys[i - 1], b = ys[i];
        if (a !== null && a !== undefined && b !== null && b !== undefined) tightest = Math.min(tightest, Math.abs(a - b));
      }
      if (tightest >= minGapPx * 0.85 || ticks.length <= 2) return ticks;
      raw = step * 1.01;
    }
    return [];
  }
  const sets = [[1], [1, 2, 5], [1, 2, 3, 5], [1, 1.5, 2, 3, 4, 5, 6, 8]];
  let best: PriceTick[] = [];
  for (const mantissas of sets) {
    const ticks: PriceTick[] = [];
    for (let d = Math.floor(Math.log10(low)); d <= Math.ceil(Math.log10(high)); d += 1) {
      for (const m of mantissas) {
        const value = clean(m * 10 ** d, 10 ** d);
        if (value >= low && value <= high) ticks.push({ value, major: m === 1 });
      }
    }
    const kept = keepGap(ticks);
    if (kept.length < ticks.length && best.length > 0) break;
    best = kept;
  }
  return best;
}

export interface PriceTicksStyle {
  /** Label colour (the scale text role, or the user's own). */
  text: string;
  fontSize: number;
  fontFamily: string;
  /** Horizontal grid: drawn here when the library's is handed over. */
  grid: { visible: boolean; color: string; style: "solid" | "dotted" | "dashed" };
  format: (price: number) => string;
  mode: "linear" | "log";
  /** The last price, whose plate owns that row — no tick label is drawn under it. */
  lastPrice: () => number | null;
  /** Rows the last-price plate has (2 with the countdown); the rows below the price are its too. */
  plateRows?: () => number;
}

const LABEL_X = 10;

/**
 * Whether a tick label at `y` would sit under the last-price plate at `lastY`:
 * one label height (+ 4 px air) around the price row, plus one plate row
 * (`platePlan`'s 1 + 2·2.5/12 font heights) for each row below it.
 */
export function plateCovers(lastY: number, y: number, fontSize: number, rows: number): boolean {
  const reach = fontSize + 4;
  const below = Math.max(0, rows - 1) * fontSize * (1 + 5 / 12);
  return y > lastY - reach && y < lastY + reach + below;
}

/**
 * Draws the tick labels on the price axis and the matching horizontal grid in
 * the pane. Attach to the main series; `setStyle` on any change.
 */
export class PriceTicksPrimitive implements ISeriesPrimitive<Time> {
  private series: ISeriesApi<SeriesType> | null = null;
  private chart: IChartApiBase<Time> | null = null;
  private requestUpdate: (() => void) | null = null;
  private style: PriceTicksStyle | null = null;
  private readonly axisViewsList: readonly ISeriesPrimitivePaneView[];
  private readonly paneViewsList: readonly ISeriesPrimitivePaneView[];

  constructor() {
    const axisRenderer: ISeriesPrimitivePaneRenderer = { draw: (t) => this.paintAxis(t) };
    const gridRenderer: ISeriesPrimitivePaneRenderer = {
      draw: () => {},
      drawBackground: (t: CanvasRenderingTarget2D) => this.paintGrid(t),
    };
    this.axisViewsList = [{ zOrder: () => "bottom", renderer: () => axisRenderer }];
    this.paneViewsList = [{ zOrder: () => "bottom", renderer: () => gridRenderer }];
  }

  attached(param: SeriesAttachedParameter<Time, SeriesType>): void {
    this.series = param.series;
    this.chart = param.chart;
    this.requestUpdate = param.requestUpdate;
  }

  detached(): void { this.series = null; this.chart = null; this.requestUpdate = null; }

  setStyle(style: PriceTicksStyle | null): void {
    this.style = style;
    this.requestUpdate?.();
  }

  priceAxisPaneViews(): readonly ISeriesPrimitivePaneView[] { return this.axisViewsList; }
  paneViews(): readonly ISeriesPrimitivePaneView[] { return this.paneViewsList; }

  /** The ticks for an axis `height` CSS px tall, from the visible price range. */
  ticks(height: number): PriceTick[] {
    const series = this.series;
    const style = this.style;
    if (!series || !style || height <= 0) return [];
    const top = series.coordinateToPrice(0);
    const bottom = series.coordinateToPrice(height);
    if (top === null || bottom === null) return [];
    const high = Math.max(top, bottom), low = Math.min(top, bottom);
    const toY = (price: number): number | null => series.priceToCoordinate(price);
    return style.mode === "log" ? logTicks(low, high, height, toY) : linearTicks(low, high, height);
  }

  private paintAxis(target: CanvasRenderingTarget2D): void {
    const series = this.series, style = this.style;
    if (!series || !style) return;
    target.useMediaCoordinateSpace(({ context, mediaSize }) => {
      const last = style.lastPrice();
      const lastY = last === null ? null : series.priceToCoordinate(last);
      context.textAlign = "left";
      context.textBaseline = "middle";
      for (const tick of this.ticks(mediaSize.height)) {
        const y = series.priceToCoordinate(tick.value);
        if (y === null || y < style.fontSize / 2 || y > mediaSize.height - style.fontSize / 2) continue;
        // The last-price plate owns its row; a tick under it would read through the plate's edges.
        if (lastY !== null && plateCovers(lastY, y, style.fontSize, style.plateRows?.() ?? 1)) continue;
        // R25 owner C2: round values at 700 (the reference's 48,000 / 47,500 read clearly heavier than 600 did).
        context.font = `${tick.major ? 700 : 400} ${style.fontSize}px ${style.fontFamily}`;
        context.fillStyle = style.text;
        context.fillText(style.format(tick.value), LABEL_X, y);
      }
    });
  }

  private paintGrid(target: CanvasRenderingTarget2D): void {
    const series = this.series, style = this.style;
    if (!series || !style || !style.grid.visible) return;
    target.useBitmapCoordinateSpace(({ context, bitmapSize, verticalPixelRatio, horizontalPixelRatio }) => {
      const height = bitmapSize.height / verticalPixelRatio;
      const lineWidth = Math.max(1, Math.floor(horizontalPixelRatio));
      context.save();
      context.strokeStyle = style.grid.color;
      context.lineWidth = lineWidth;
      // The library's own dash patterns: SparseDotted [w, 4w] for `dotted`, Dashed [2w, 2w].
      context.setLineDash(style.grid.style === "dotted" ? [lineWidth, 4 * lineWidth]
        : style.grid.style === "dashed" ? [2 * lineWidth, 2 * lineWidth] : []);
      context.beginPath();
      for (const tick of this.ticks(height)) {
        const y = series.priceToCoordinate(tick.value);
        if (y === null) continue;
        const py = Math.round(y * verticalPixelRatio) + (lineWidth % 2 ? 0.5 : 0);
        context.moveTo(0, py);
        context.lineTo(bitmapSize.width, py);
      }
      context.stroke();
      context.restore();
    });
  }
}
