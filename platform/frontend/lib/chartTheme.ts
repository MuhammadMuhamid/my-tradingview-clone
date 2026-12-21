/**
 * One source of truth for how every lightweight-charts instance in the
 * workspace is themed.
 *
 * The price chart, each indicator pane, the split view's second chart and the
 * strategy tester's equity curve each called `createChart` with their own
 * hand-copied colour literals. They had already drifted — the equity curve
 * painted an opaque background while the panes were transparent, and the grid
 * was a different weight in each — so a change to the surface hierarchy had to
 * be made in four places and was in practice made in one.
 *
 * R23 S1: the canvas paints from the SAME role tokens as the chrome around
 * it (`app/globals.css`, contract §2). Every colour below is read off the
 * document at render time — plot, grid, crosshair, scale text, borders, the
 * gain/loss semantics — and a theme change re-applies them. The `CHART_*`
 * literals are only the fallbacks for a render with no document (SSR, a unit
 * test) and equal the dark tokens; `tests/designTokens.test.ts` holds them
 * equal so the fallback cannot become a second palette. A colour the user
 * chose in Chart settings always wins over these defaults.
 */
import { ColorType, CrosshairMode, LineStyle, type DeepPartial, type ChartOptions, type IChartApi } from "lightweight-charts";

export const CHART_SURFACE = "#000000";
/**
 * R25 (3A): ONE grid. The default canvas, every indicator pane, the split
 * view's second chart and the tester's equity curve all draw this colour in
 * this style (`--ts-chart-grid`; `--ts-chart-black-grid` is now only an alias
 * of it). Before R25 the main chart drew `#141414` dotted 1-on-1-off while the
 * other canvases drew `#181818` solid. The reference measures 48-grey dots at
 * 1 on / 3 off (average ink 12); lightweight-charts has no 1/3 pattern, so the
 * grid is its SparseDotted (1 on / 4 off) at #3b3b3b — the same average ink
 * (11.8), each dot distinct rather than fused into a dim line.
 */
export const CHART_GRID = "#3b3b3b";
export const CHART_BORDER = "#222222";
export const CHART_TEXT = "#b8b8b8";
export const CHART_TEXT_STRONG = "#dbdbdb";

/**
 * The chart speaks the UI's voice, not a terminal's.
 *
 * This was `ui-monospace, SFMono-Regular, Menlo, monospace` at 11px, and it
 * put the entire pane legend, the OHLC row, every indicator value and every
 * axis label into a typewriter face — twenty-four monospaced elements on the
 * default chart. TradingView has exactly zero anywhere in its chart UI and
 * draws the same content in the platform UI sans at 13-16px, which is why a
 * side-by-side reads as two different classes of product before a single
 * colour is compared.
 *
 * Monospace earns its place on code — the Pine editor keeps it. It does not
 * earn its place on prose ("Built from 1m bars loaded for this range"), on
 * indicator names, or on a price. Where numbers genuinely need to line up in a
 * column, `font-variant-numeric: tabular-nums` on the proportional face does
 * that job without changing what the product sounds like; `body` sets
 * `font-feature-settings: "tnum" 1` globally and `.tabular` is the opt-in for
 * anything that needs it locally.
 *
 * Kept in sync with `--ts-font-ui` in `app/globals.css`, which is the same
 * stack for everything a class can reach. A canvas cannot read a custom
 * property, so this literal is the canvas's copy.
 */
export const CHART_FONT =
  '-apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, Roboto, "Helvetica Neue", Arial, sans-serif';

/*
 * The chart's semantic colours — the same values as the Tailwind tokens `up`,
 * `down`, `accent` and `warn`, held here because a canvas cannot read a class.
 * Every series, marker and histogram reads these rather than its own literal,
 * so the product's meaning of green, red, blue and amber is decided once.
 */
/** The default candle pair: `--ts-candle-up` / `--ts-candle-down`. */
export const CHART_UP = "#089981";
export const CHART_DOWN = "#f23645";
export const CHART_ACCENT = "#4f8ef5";
/** R24 (owner round 3): the default line / area / baseline / high-low series colour is TradingView's #2962FF — a data colour, not the UI accent. */
export const CHART_SERIES = "#2962ff";
export const CHART_CAUTION = "#e6b23a";
/** A series with no direction yet (an empty volume histogram, a muted line). */
export const CHART_MUTED = "#3a3a3a";
export const CHART_CROSSHAIR = "#9b9b9b";
export const CHART_LABEL_BG = "#2d2d2d";

function cssToken(name: string, fallback: string): string {
  if (typeof document === "undefined") return fallback;
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback;
}

/*
 * The same read, memoised, for the paint paths.
 *
 * `getComputedStyle` is a style recalculation, and the drawing layer asks for
 * the surface once per anchor handle per frame — on a chart with thirty marks
 * that is a recalc per handle at 60fps. The cache is cleared by the same theme
 * event every other canvas listens to, and never filled before there is a
 * document to read, so an SSR fallback cannot poison it.
 */
const tokenCache = new Map<string, string>();
if (typeof window !== "undefined") {
  window.addEventListener("trading-scene-theme", () => tokenCache.clear());
}

function cachedToken(name: string, fallback: string): string {
  if (typeof document === "undefined") return fallback;
  const hit = tokenCache.get(name);
  if (hit !== undefined) return hit;
  const value = cssToken(name, fallback);
  tokenCache.set(name, value);
  return value;
}

/**
 * The volume histogram's two colours.
 *
 * These were the literals `#1c3a30` and `#3a1c24` — picked by eye against the
 * dark surface and, being literals on a canvas, unreachable by the theme. In
 * light mode they painted very nearly black bars across a white chart, which
 * is the one thing a volume histogram must never do: it sits UNDER the price
 * series and has to recede.
 *
 * They are now derived rather than chosen, from two things that are already
 * true:
 *
 *   - the direction colour is the user's own `upColor` / `downColor` chart
 *     setting, so recolouring the candles recolours the volume beneath them
 *     instead of leaving it on a palette the user never picked;
 *   - the mix is toward the chart surface, so the same rule produces a sunk
 *     teal on black and a pale one on white with nothing theme-specific in
 *     the code.
 *
 * The rule and the light weight are measured, not invented. Sampling the live
 * TradingView canvas in light mode (BINANCE:BTCUSDT, `getImageData` over the
 * volume band) returns rgb(131,204,192) as the dominant bar colour, which is
 * exactly their up colour `#089981` at 0.5 over white — and `#089981` is
 * already this product's measured `--ts-positive` for light. The dark weight
 * is 0.28 because that reproduces the previous hand-picked `#1c3a30` to
 * within a shade (`#184030`) while putting both directions on one footing;
 * the old pair did not, being 0.25 on the green and 0.19 on the red.
 */
export const CHART_VOLUME_ALPHA_DARK = 0.28;

/**
 * `#abc` and `#aabbcc` are the same colour, and both reach this file.
 *
 * The tokens are AUTHORED six-digit in `app/globals.css`, but what
 * `getComputedStyle` hands back is whatever survived the CSS pipeline, and
 * that shortens `#ffffff` to `#fff`. A six-digit-only guard here does not
 * throw — it returns the colour unmixed, which in light mode means a full
 * strength volume bar and looks like the bug this was written to fix.
 */
function expand(hex: string): string | null {
  const value = hex.trim();
  if (/^#[0-9a-f]{6}$/i.test(value)) return value;
  if (/^#[0-9a-f]{3}$/i.test(value)) {
    return `#${value.slice(1).split("").map((c) => c + c).join("")}`;
  }
  return null;
}

function channel(hex: string, at: number): number {
  return parseInt(hex.slice(at, at + 2), 16);
}

/** `color` sunk toward `surface`; `alpha` is how much of `color` survives. */
export function mixToward(color: string, surface: string, alpha: number): string {
  const from = expand(color);
  const to = expand(surface);
  if (from === null || to === null) return color;
  const weight = Math.max(0, Math.min(1, alpha));
  const mixed = [1, 3, 5].map((at) => {
    const value = channel(to, at) + (channel(from, at) - channel(to, at)) * weight;
    return Math.round(value).toString(16).padStart(2, "0");
  });
  return `#${mixed.join("")}`;
}

/**
 * The volume colour pair for the current theme and the current chart colours.
 *
 * Resolved once per data pass rather than once per bar: a full series is ten
 * thousand candles and `getComputedStyle` is not free.
 */
export function volumePalette(up: string, down: string, ground = ""): (open: number, close: number) => string {
  // The ground the bars are painted on: a solid canvas colour when one is drawn, else the surface.
  const surface = expand(ground) ?? cssToken("--ts-surface", CHART_SURFACE);
  const alpha = Number(cssToken("--ts-chart-volume-alpha", String(CHART_VOLUME_ALPHA_DARK)));
  const weight = Number.isFinite(alpha) ? alpha : CHART_VOLUME_ALPHA_DARK;
  const upBar = mixToward(up, surface, weight);
  const downBar = mixToward(down, surface, weight);
  return (open, close) => (close >= open ? upBar : downBar);
}

/** `#rrggbb` at `alpha`, as the `rgba()` a canvas fill takes; anything else is returned as it is. */
export function withAlpha(color: string, alpha: number): string {
  const hex = expand(color);
  if (hex === null) return color;
  return `rgba(${channel(hex, 1)},${channel(hex, 3)},${channel(hex, 5)},${alpha})`;
}

/**
 * R25 series adapter: a Baseline chart's lines and fills from ONE up/down
 * pair (the chart's own colours), so it can never disagree with the candles.
 */
export function baselineColors(up: string, down: string): {
  topLineColor: string; topFillColor1: string; topFillColor2: string;
  bottomLineColor: string; bottomFillColor1: string; bottomFillColor2: string;
} {
  return {
    topLineColor: up, topFillColor1: withAlpha(up, 0.28), topFillColor2: withAlpha(up, 0.05),
    bottomLineColor: down, bottomFillColor1: withAlpha(down, 0.05), bottomFillColor2: withAlpha(down, 0.28),
  };
}

/** R25 series adapter: an Area chart's fill is its own line colour fading toward the plot. */
export function areaFill(line: string): { topColor: string; bottomColor: string } {
  return { topColor: withAlpha(line, 0.28), bottomColor: withAlpha(line, 0.02) };
}

/** The neutral a histogram falls back to before any direction is known. */
export function chartMuted(): string {
  return cssToken("--ts-chart-muted", CHART_MUTED);
}

/*
 * ── What a canvas has to ask for, because it cannot wear a class ───────────
 *
 * TVP8 round two: the light theme had never been rendered in this campaign,
 * and rendering it found eight canvas literals that were only ever correct on
 * black — every anchor handle filled `#0f0f0f`, a pin's head dot, a watermark
 * at `rgba(255,255,255,0.06)`, the footprint cells' white numerals, and the
 * position tool's entry rule, TP and SL in the DARK theme's greys and hues. On
 * white the handles are ink blots; the watermark and the numerals are
 * invisible, so the watermark setting appeared to do nothing at all.
 *
 * `baseChartOptions` already reads its colours from the tokens. These are the
 * same idea for the things drawn by hand rather than by the library.
 */

/**
 * The pane's own ground.
 *
 * What a handle's interior, or any punched-out hole in a mark, should be
 * filled with so the coloured ring around it reads as a ring rather than as a
 * disc with a rim.
 */
export function chartSurface(): string {
  return cachedToken("--ts-surface", CHART_SURFACE);
}

/** Text drawn directly onto the canvas, at full strength. */
export function chartInk(): string {
  return cachedToken("--ts-ink", CHART_TEXT_STRONG);
}

/** A secondary rule or label on the canvas — a position tool's entry line. */
export function chartInkMuted(): string {
  return cachedToken("--ts-ink-muted", CHART_TEXT);
}

/**
 * What GREEN and RED mean on this canvas, in this theme.
 *
 * Not `CHART_UP` / `CHART_DOWN`: those are the DEFAULT CANDLE colours, which
 * the user can change in chart settings, and a measurement tool reading +2.4%
 * should not turn purple because somebody recoloured their candles. These are
 * the theme's own semantics — `#2ebd85` on black, `#089981` on white, the
 * second being both the reference's light-theme green and 3.57:1 against it
 * where the dark value manages 2.40:1.
 */
export function chartPositive(): string {
  return cachedToken("--ts-positive", CHART_UP);
}

export function chartNegative(): string {
  return cachedToken("--ts-negative", CHART_DOWN);
}

/** Caution on a canvas: an open position's entry, a level that is neither gain nor loss yet. */
export function chartCaution(): string {
  return cachedToken("--ts-caution", CHART_CAUTION);
}

/** The action accent on a canvas: a report's own series (equity, realized P&L). */
export function chartAccent(): string {
  return cachedToken("--ts-accent", CHART_ACCENT);
}

/**
 * Ink for text sitting on a chip of `background`.
 *
 * The drawing layer's little labels — a measurement's `+2.4% · 3h`, a position
 * tool's `R:R 2.10` — paint a chip in the DRAWING's colour and write on it,
 * and that colour is the user's, not the theme's. The text was the literal
 * `#0f0f0f`, which is right on a bright chip and a smear on a dark one: on
 * navy, on the position tool's own `--ts-ink-muted` grey, on any of the eight
 * swatches below the middle of the palette.
 *
 * Chosen rather than declared, because there is nothing to declare it from —
 * and chosen by MEASURING both candidates rather than by thresholding the
 * chip's lightness. The first version of this did threshold, at luma 0.5, and
 * it got `#089981` wrong: that colour sits at 0.47, so the rule picked white
 * (3.57:1) over black (5.37:1). A threshold is a guess at the answer to a
 * question that can simply be asked.
 */
export function readableOn(background: string): string {
  const hex = expand(background);
  if (hex === null) return CHART_TEXT_STRONG;
  const dark = "#0f0f0f", light = "#ffffff";
  return contrast(dark, hex) >= contrast(light, hex) ? dark : light;
}

/** WCAG 2.x relative luminance — the gamma-corrected one, not the raw mean. */
function relativeLuminance(hex: string): number {
  const channelLight = (value: number): number => {
    const c = value / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channelLight(channel(hex, 1))
    + 0.7152 * channelLight(channel(hex, 3))
    + 0.0722 * channelLight(channel(hex, 5));
}

/** WCAG contrast ratio between two opaque six-digit colours, 1 to 21. */
export function contrast(a: string, b: string): number {
  const first = expand(a), second = expand(b);
  if (first === null || second === null) return 1;
  const l1 = relativeLuminance(first), l2 = relativeLuminance(second);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

/**
 * The instrument name behind the bars.
 *
 * Ink at 6%, not white at 6%: on a light chart the second is the background.
 * The token is authored `R G B` precisely so a canvas can take an alpha of it.
 */
export function chartWatermarkColor(alpha = 0.06): string {
  const rgb = cachedToken("--ts-ink-rgb", "219 219 219").replace(/\s+/g, ", ");
  return `rgba(${rgb}, ${alpha})`;
}

/** The theme's own grid colour, read now (`--ts-chart-grid`). */
export function chartGridColor(): string {
  return cssToken("--ts-chart-grid", CHART_GRID);
}

/**
 * The grid's dash pattern for a stored grid style.
 *
 * R25: `dotted` on a GRID is the sparse dot (`LineStyle.SparseDotted`, 1 on /
 * 4 off); 1-on-1-off dots fuse into a dim solid line on a 2x display, which
 * is the "barely visible grid" the owner measured. Lines that are not the grid
 * (crosshair, price lines, drawings) keep the library's ordinary patterns.
 */
export function chartGridLineStyle(style: "solid" | "dotted" | "dashed"): LineStyle {
  return style === "solid" ? LineStyle.Solid
    : style === "dotted" ? LineStyle.SparseDotted : LineStyle.Dashed;
}

/** The default grid style every canvas starts from (the `dotted` of `DEFAULT_CHART_SETTINGS`). */
export const CHART_GRID_STYLE = LineStyle.SparseDotted;

/** R20-10: the near-black canvas's fallbacks; the tokens are `--ts-plot` / `--ts-chart-grid`. */
export const CHART_BLACK_GROUND = "#000000";
/** R25: no longer a second grid — the near-black canvas draws the one theme grid. */
export const CHART_BLACK_GRID = CHART_GRID;

/**
 * R25: the `Graphite` canvas — a charcoal ground with a solid grid — as its
 * own token pair. Since R24 made `--ts-surface` black, "graphite" drew the
 * same black as Near-black and differed only by a 4-grey grid step: a choice
 * that changed nothing visible.
 */
export const CHART_GRAPHITE_GROUND = "#131313";
export const CHART_GRAPHITE_GRID = "#232323";

/**
 * R23 A1: how strongly a MEASUREMENT fills its area — the ruler and the
 * price/date ranges — and how strongly a Fibonacci retracement fills its
 * alternate bands. The colour audit found the reference's ruler and Fibonacci
 * regions at about 20% of their hue over black and over white alike (D12–D19
 * against L07–L17); ours were 14% and 7%/3%, which read as no fill at all on
 * the near-black plot. Alpha of the drawing's own colour, so it composites on
 * either theme's plot without a second palette.
 */
export const MEASURE_FILL_ALPHA = 0.2;
export const FIB_BAND_FILL_ALPHA: readonly [number, number] = [0.14, 0.07];

/**
 * The near-black canvas's ground and grid, or null where it does not apply.
 *
 * Dark theme only: on the light theme the option changes nothing, so a user
 * who chose it and switches theme keeps the light canvas they had.
 */
export function nearBlackCanvas(): { ground: string; grid: string } | null {
  if (typeof document === "undefined" || document.documentElement.dataset.theme === "light") return null;
  return {
    ground: cssToken("--ts-plot", CHART_BLACK_GROUND),
    grid: cssToken("--ts-chart-grid", CHART_GRID),
  };
}

/** The graphite canvas's ground and grid in the current theme: charcoal on dark, a soft grey sheet on light. */
export function graphiteCanvas(): { ground: string; grid: string } {
  return {
    ground: cssToken("--ts-chart-graphite-ground", CHART_GRAPHITE_GROUND),
    grid: cssToken("--ts-chart-graphite-grid", CHART_GRAPHITE_GRID),
  };
}

/**
 * Width reserved for the price axis in every pane.
 *
 * Without it each pane sizes its own axis to its own longest label, so the
 * price chart's axis started at one x and the oscillator's at another: the
 * plot areas below one another were different widths and the same bar sat at
 * two different horizontal positions down the stack. TradingView aligns them,
 * and it is the single change that makes a multi-pane layout read as one
 * chart rather than three stacked ones.
 */
export const PRICE_AXIS_WIDTH = 48;

/**
 * R25 C3: the price axis is as wide as its LABELS, not a fixed 76px.
 *
 * lightweight-charts sizes an axis as its widest tick label plus border, tick
 * and inner/outer padding (≈ 21px at the 12px scale font). Every pane of one
 * chart is then given the SAME minimum — the widest label the main series
 * can print — so the plots stay aligned without reserving room for a
 * countdown row or for a BTC-sized price on a SOL chart.
 */
export const PRICE_AXIS_LABEL_PADDING = 21;
let measureCanvas: HTMLCanvasElement | null = null;
export function priceAxisWidthFor(labels: readonly string[], fontSize: number): number {
  if (typeof document === "undefined") return PRICE_AXIS_WIDTH;
  measureCanvas ??= document.createElement("canvas");
  const ctx = measureCanvas.getContext("2d");
  if (!ctx) return PRICE_AXIS_WIDTH;
  ctx.font = `${fontSize}px ${CHART_FONT}`;
  const widest = Math.max(0, ...labels.map((label) => ctx.measureText(label).width));
  const width = Math.ceil(widest + PRICE_AXIS_LABEL_PADDING);
  return Math.max(PRICE_AXIS_WIDTH, width + (width % 2));
}

/**
 * Base options shared by every chart.
 *
 * `attributionLogo: false` is deliberate and must stay: lightweight-charts 4.2
 * paints a TradingView wordmark into the corner of every pane by default. This
 * product is not TradingView and does not carry its identity — with three
 * indicator panes and an equity curve on screen the default put five of them
 * on one page.
 */
export function baseChartOptions(): DeepPartial<ChartOptions> {
  const text = cssToken("--ts-ink-muted", CHART_TEXT);
  const grid = cssToken("--ts-chart-grid", CHART_GRID);
  const border = cssToken("--ts-line", CHART_BORDER);
  const crosshair = cssToken("--ts-chart-crosshair", CHART_CROSSHAIR);
  const label = cssToken("--ts-chart-label", CHART_LABEL_BG);
  return {
    layout: {
      background: { type: ColorType.Solid, color: "rgba(0,0,0,0)" },
      textColor: text,
      fontFamily: CHART_FONT,
      fontSize: 12,
      attributionLogo: false,
    },
    grid: {
      vertLines: { color: grid, style: CHART_GRID_STYLE },
      horzLines: { color: grid, style: CHART_GRID_STYLE },
    },
    crosshair: {
      mode: CrosshairMode.Normal,
      vertLine: {
        color: crosshair, width: 1, style: LineStyle.LargeDashed,
        labelBackgroundColor: label,
      },
      horzLine: {
        color: crosshair, width: 1, style: LineStyle.LargeDashed,
        labelBackgroundColor: label,
      },
    },
    /*
     * R24c (owner round 3: "borders still aren't perfectly black like
     * TradingView"): measured at 2048×1058 the reference draws NO hairline
     * between the plot and either axis — pure 0,0,0 across the seam. The
     * scales' borders are off unless the user picks a `Scales / Lines` colour
     * (CandleChart turns them back on with it).
     */
    leftPriceScale: { borderColor: border, borderVisible: false },
    rightPriceScale: {
      borderColor: border,
      borderVisible: false,
      minimumWidth: PRICE_AXIS_WIDTH,
    },
    timeScale: {
      borderColor: border,
      borderVisible: false,
      timeVisible: true,
      secondsVisible: false,
    },
    autoSize: true,
  };
}

/** Apply semantic canvas tokens immediately whenever the root theme changes. */
export function subscribeChartTheme(chart: IChartApi): () => void {
  /*
   * Colours only: a theme change must not reset a grid STYLE the chart's own
   * settings chose (a user's solid grid stayed sparse-dotted until the next
   * settings edit).
   */
  const apply = (): void => {
    const options = baseChartOptions();
    if (options.grid?.vertLines) delete options.grid.vertLines.style;
    if (options.grid?.horzLines) delete options.grid.horzLines.style;
    // …nor the measured axis width (R25 C3) the chart set from its own labels.
    if (options.rightPriceScale) delete options.rightPriceScale.minimumWidth;
    // …nor the seconds a sub-minute chart turned on for its time axis.
    if (options.timeScale) delete options.timeScale.secondsVisible;
    chart.applyOptions(options);
  };
  window.addEventListener("trading-scene-theme", apply);
  return () => window.removeEventListener("trading-scene-theme", apply);
}
