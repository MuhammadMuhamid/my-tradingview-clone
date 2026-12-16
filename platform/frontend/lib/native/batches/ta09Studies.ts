"use client";
/**
 * TA-09: candlestick patterns, one study per pattern as TradingView lists
 * them, in the "Candlestick patterns" category. The recognition is
 * `lib/ta/batches/ta09` (TA-Lib's definitions, checked bar-for-bar against
 * TA-Lib's CDL* output in `tests/ta09ReferenceVectors.test.ts`).
 *
 * Each study marks the bar that completes its pattern with a small label —
 * below the bar for a bullish reading, above it for a bearish or neutral one —
 * drawn by the same layer as Pine's `label.new`. The Style tab's rows set the
 * label colours and switch a direction off.
 */
import type { Candle } from "@/lib/types";
import type { PineDrawings } from "@/lib/api";
import type { NativeInput, NativeStudyDef, PlotDef } from "@/lib/native/registry";
import { AMBER, DOWN, UP, num } from "@/lib/native/shared";
import * as cdl from "@/lib/ta/batches/ta09";

/** How a pattern's TA-Lib value is read: its sign, or always one way. */
type Polarity = "signed" | "bull" | "bear" | "neutral";

interface PatternSpec {
  id: string;
  name: string;
  /** The label's text: short, as a chart full of patterns needs. */
  code: string;
  talib: string;
  aliases: readonly string[];
  description: string;
  polarity: Polarity;
  /** TA-Lib's lookback: the first bar that can complete the pattern. */
  lookback: number;
  /** TA-Lib's default `penetration`, for the patterns that have one. */
  penetration?: number;
  fn: (bars: cdl.Ohlc, penetration?: number) => number[];
}

const P = (
  id: string, name: string, code: string, talib: string, polarity: Polarity, lookback: number,
  fn: PatternSpec["fn"], description: string, aliases: readonly string[] = [], penetration?: number,
): PatternSpec => ({ id, name, code, talib, polarity, lookback, fn, description, aliases, penetration });

export const CANDLE_PATTERNS: readonly PatternSpec[] = [
  P("cdl_doji", "Doji", "D", "CDLDOJI", "neutral", 10, cdl.cdlDoji,
    "Open and close almost equal: indecision."),
  P("cdl_doji_star", "Doji Star", "DS", "CDLDOJISTAR", "signed", 11, cdl.cdlDojiStar,
    "A doji gapping away from a long candle: a warning the move may reverse.", ["bullish doji star", "bearish doji star"]),
  P("cdl_dragonfly_doji", "Dragonfly Doji", "DD", "CDLDRAGONFLYDOJI", "bull", 10, cdl.cdlDragonflyDoji,
    "A doji at the top of a long lower shadow: sellers pushed and were rejected."),
  P("cdl_gravestone_doji", "Gravestone Doji", "GD", "CDLGRAVESTONEDOJI", "bear", 10, cdl.cdlGravestoneDoji,
    "A doji at the bottom of a long upper shadow: buyers pushed and were rejected."),
  P("cdl_long_legged_doji", "Long-Legged Doji", "LLD", "CDLLONGLEGGEDDOJI", "neutral", 10, cdl.cdlLongLeggedDoji,
    "A doji with long shadows: wide swings that went nowhere.", ["long legged doji"]),
  P("cdl_hammer", "Hammer", "H", "CDLHAMMER", "bull", 11, cdl.cdlHammer,
    "A small body on a long lower shadow, at the lows: a possible bottom.", ["bullish hammer"]),
  P("cdl_hanging_man", "Hanging Man", "HM", "CDLHANGINGMAN", "bear", 11, cdl.cdlHangingMan,
    "The hammer shape at the highs: a possible top."),
  P("cdl_inverted_hammer", "Inverted Hammer", "IH", "CDLINVERTEDHAMMER", "bull", 11, cdl.cdlInvertedHammer,
    "A small body under a long upper shadow, gapping down: a possible bottom."),
  P("cdl_shooting_star", "Shooting Star", "SS", "CDLSHOOTINGSTAR", "bear", 11, cdl.cdlShootingStar,
    "A small body under a long upper shadow, gapping up: a possible top."),
  P("cdl_engulfing", "Engulfing", "E", "CDLENGULFING", "signed", 2, cdl.cdlEngulfing,
    "A body that engulfs the previous opposite one: bullish when white engulfs black, bearish the other way.",
    ["bullish engulfing", "bearish engulfing", "engulfing pattern"]),
  P("cdl_harami", "Harami", "Ha", "CDLHARAMI", "signed", 11, cdl.cdlHarami,
    "A small body inside the previous long one: the move is stalling.", ["bullish harami", "bearish harami"]),
  P("cdl_harami_cross", "Harami Cross", "HC", "CDLHARAMICROSS", "signed", 11, cdl.cdlHaramiCross,
    "A doji inside the previous long body: a stronger stall than a harami."),
  P("cdl_piercing", "Piercing Line", "P", "CDLPIERCING", "bull", 11, cdl.cdlPiercing,
    "After a long black candle, a white one opens below its low and closes above its midpoint.", ["piercing pattern"]),
  P("cdl_dark_cloud_cover", "Dark Cloud Cover", "DC", "CDLDARKCLOUDCOVER", "bear", 11, cdl.cdlDarkCloudCover,
    "After a long white candle, a black one opens above its high and closes deep into its body.", [], 0.5),
  P("cdl_morning_star", "Morning Star", "MS", "CDLMORNINGSTAR", "bull", 12, cdl.cdlMorningStar,
    "Long black, a small star gapping lower, then a white candle closing well into the first: a bottom.", [], 0.3),
  P("cdl_evening_star", "Evening Star", "ES", "CDLEVENINGSTAR", "bear", 12, cdl.cdlEveningStar,
    "Long white, a small star gapping higher, then a black candle closing well into the first: a top.", [], 0.3),
  P("cdl_morning_doji_star", "Morning Doji Star", "MDS", "CDLMORNINGDOJISTAR", "bull", 12, cdl.cdlMorningDojiStar,
    "A morning star whose star is a doji.", [], 0.3),
  P("cdl_evening_doji_star", "Evening Doji Star", "EDS", "CDLEVENINGDOJISTAR", "bear", 12, cdl.cdlEveningDojiStar,
    "An evening star whose star is a doji.", [], 0.3),
  P("cdl_three_white_soldiers", "Three White Soldiers", "3WS", "CDL3WHITESOLDIERS", "bull", 12, cdl.cdlThreeWhiteSoldiers,
    "Three rising white candles, each opening in the last and closing near its high.", ["3 white soldiers"]),
  P("cdl_three_black_crows", "Three Black Crows", "3BC", "CDL3BLACKCROWS", "bear", 13, cdl.cdlThreeBlackCrows,
    "After a white candle, three falling black ones, each opening in the last and closing near its low.",
    ["3 black crows"]),
  P("cdl_three_inside", "Three Inside Up/Down", "3I", "CDL3INSIDE", "signed", 12, cdl.cdlThreeInside,
    "A harami confirmed by a close beyond the first candle's open.", ["three inside up", "three inside down"]),
  P("cdl_three_outside", "Three Outside Up/Down", "3O", "CDL3OUTSIDE", "signed", 3, cdl.cdlThreeOutside,
    "An engulfing confirmed by a further close in its direction.", ["three outside up", "three outside down"]),
  P("cdl_marubozu", "Marubozu", "M", "CDLMARUBOZU", "signed", 10, cdl.cdlMarubozu,
    "A long body with almost no shadows: one side in control from open to close.", ["marubozu white", "marubozu black"]),
  P("cdl_spinning_top", "Spinning Top", "ST", "CDLSPINNINGTOP", "neutral", 10, cdl.cdlSpinningTop,
    "A small body between longer shadows: indecision.", ["spinning top white", "spinning top black"]),
  P("cdl_kicking", "Kicking", "K", "CDLKICKING", "signed", 11, cdl.cdlKicking,
    "Two opposite marubozu with a gap between them: the second sets the direction.", ["kicker"]),
  P("cdl_abandoned_baby", "Abandoned Baby", "AB", "CDLABANDONEDBABY", "signed", 12, cdl.cdlAbandonedBaby,
    "A doji isolated by gaps on both sides between two opposite long candles: a sharp reversal.", [], 0.3),
  P("cdl_tristar", "Tri-Star", "TS", "CDLTRISTAR", "signed", 12, cdl.cdlTriStar,
    "Three dojis, the middle one gapping away: a rare reversal.", ["tristar", "tri star"]),
  P("cdl_three_methods", "Rising/Falling Three Methods", "3M", "CDLRISEFALL3METHODS", "signed", 14, cdl.cdlRiseFallThreeMethods,
    "A long candle, three small ones held inside it against the trend, then a long one resuming it: continuation.",
    ["rising three methods", "falling three methods"]),
  P("cdl_tasuki_gap", "Tasuki Gap", "TG", "CDLTASUKIGAP", "signed", 7, cdl.cdlTasukiGap,
    "A gap in the trend's direction that the next, opposite candle fails to close: continuation.",
    ["upside tasuki gap", "downside tasuki gap"]),
  P("cdl_belt_hold", "Belt-hold", "BH", "CDLBELTHOLD", "signed", 10, cdl.cdlBeltHold,
    "A long candle opening on its extreme: white from its low, black from its high.", ["belt hold"]),
  P("cdl_three_line_strike", "Three-Line Strike", "3LS", "CDL3LINESTRIKE", "signed", 8, cdl.cdlThreeLineStrike,
    "Three stepping candles, then one opposite candle wiping them out.", ["three line strike"]),
  P("cdl_on_neck", "On-Neck", "ON", "CDLONNECK", "bear", 11, cdl.cdlOnNeck,
    "After a long black candle, a white one closing only back at its low: the fall should continue.", ["on neck"]),
];

const PLOT_BULL: PlotDef = { id: "bullish", title: "Bullish", style: "line", color: UP, drawingOnly: true };
const PLOT_BEAR: PlotDef = { id: "bearish", title: "Bearish", style: "line", color: DOWN, drawingOnly: true };
const PLOT_NEUTRAL: PlotDef = { id: "pattern", title: "Pattern", style: "line", color: AMBER, drawingOnly: true };

function plotsFor(polarity: Polarity): PlotDef[] {
  if (polarity === "signed") return [PLOT_BULL, PLOT_BEAR];
  if (polarity === "bull") return [PLOT_BULL];
  if (polarity === "bear") return [PLOT_BEAR];
  return [PLOT_NEUTRAL];
}

const ohlc = (candles: readonly Candle[]): cdl.Ohlc => ({
  open: candles.map((c) => c.open), high: candles.map((c) => c.high),
  low: candles.map((c) => c.low), close: candles.map((c) => c.close),
});

function patternStudy(spec: PatternSpec): NativeStudyDef {
  const inputs: NativeInput[] = spec.penetration === undefined ? [] : [{
    kind: "number", key: "penetration", title: "Penetration", defval: spec.penetration,
    min: 0, max: 1, step: 0.01, integer: false,
    tooltip: "How far back into the first candle's body the last one must close, as a fraction of that body "
      + `(TA-Lib's default ${spec.penetration}).`,
  }];
  return {
    id: spec.id,
    name: spec.name,
    aliases: [...spec.aliases, spec.talib, "candlestick", "candlestick pattern", "candle pattern"],
    category: "patterns",
    overlay: true,
    description: spec.description,
    inputs,
    plots: plotsFor(spec.polarity),
    precision: null,
    warmup: () => spec.lookback,
    markers: true,
    compute: ({ candles, params, styles }) => {
      const values = spec.fn(ohlc(candles), spec.penetration === undefined ? undefined : num(params, "penetration", spec.penetration));
      const drawings: PineDrawings = { lines: [], boxes: [], labels: [], tables: [] };
      for (let i = 0; i < values.length; i++) {
        const v = values[i]!;
        if (v === 0) continue;
        const bullish = spec.polarity === "bull" || (spec.polarity === "signed" && v > 0);
        const plotId = spec.polarity === "neutral" ? "pattern" : bullish ? "bullish" : "bearish";
        const look = styles?.[plotId];
        if (look && !look.visible) continue;
        const c = candles[i]!;
        drawings.labels.push({
          x: Math.floor(c.openTime / 1000),
          y: bullish ? c.low : c.high,
          text: spec.code,
          color: look?.color ?? plotsFor(spec.polarity).find((p) => p.id === plotId)!.color,
          textColor: "#ffffff",
          style: bullish ? "style_label_up" : "style_label_down",
          size: "small",
          yloc: bullish ? "belowbar" : "abovebar",
        });
      }
      // No label cap: the study is bounded, so the chart computes it over the
      // visible bars plus its lookback, and the marks are those bars' own.
      return { plots: {}, drawings };
    },
  };
}

export const CANDLE_PATTERN_STUDIES: readonly NativeStudyDef[] = CANDLE_PATTERNS.map(patternStudy);

export const TA09_STUDIES: readonly NativeStudyDef[] = [...CANDLE_PATTERN_STUDIES];
