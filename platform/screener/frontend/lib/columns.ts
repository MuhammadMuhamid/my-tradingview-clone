import type { IndicatorKey, ScreenerRow } from "./types";

export type CellKind =
  | "number" | "signed" | "int" | "category" | "bool" | "text" | "price" | "adaptive";

/** Which strategy slot a column reads from. `null` = not timeframe-scoped. */
export type Slot = "4h" | "1h" | "15m" | "5m" | "1m" | null;

export interface ColumnSpec {
  id: string;
  group: string;
  /** Slot this column's value came from — drives the staleness and hover stamp. */
  slot: Slot;
  /** Only for columns still reading the single-timeframe `indicators` block. */
  indicator: IndicatorKey | null;
  header: string;
  title?: string;
  kind: CellKind;
  digits?: number;
  /** |value| at which the diverging colour saturates. Ignored when colorMode is "sign". */
  saturateAt?: number;
  /** "magnitude" scales colour by size; "sign" colours by side of zero only. */
  colorMode?: "magnitude" | "sign";
  hiddenByDefault?: boolean;
  /**
   * Optional band within a group, toggled on its own from the group header.
   * Used for the "Cross" bars-since columns, which double the width of RSI and
   * MACD and are only wanted when you are hunting fresh crossovers.
   */
  subgroup?: string;
  accessor: (row: ScreenerRow) => unknown;
  /**
   * Optional label rendered before the value in the same cell.
   *
   * The sortable value stays numeric — sorting a "R1 +0.34" string would order
   * by first letter, which is meaningless. The label is presentation only.
   */
  labelAccessor?: (row: ScreenerRow) => unknown;
  /** Colour for the label: "pos" green, "neg" red. Used by MSB's Bull/Bear. */
  labelTone?: (row: ScreenerRow) => "pos" | "neg" | null;
}

/** Read `row.pivots[anchor][field]`. */
const pv = (anchor: string, field: string) =>
  (row: ScreenerRow): unknown => {
    const block = row.pivots?.[anchor];
    if (!block || typeof block !== "object") return null;
    return (block as Record<string, unknown>)[field] ?? null;
  };

/** Read `row.mtf[slot].msb[key][field]` — one zigzag length's MSB block. */
const mz = (slot: Exclude<Slot, null>, key: string, field: string) =>
  (row: ScreenerRow): unknown => {
    const msb = row.mtf?.[slot]?.msb as Record<string, Record<string, unknown>> | undefined;
    return msb?.[key]?.[field] ?? null;
  };

/** The three MSB columns: timeframe and zigzag length. */
const MSB_COLUMNS: [Exclude<Slot, null>, number][] = [
  ["15m", 15],
  ["15m", 9],
  ["5m", 20],
];

/** Read `row.mtf[slot][indicator][field]`. */
const m = (slot: Exclude<Slot, null>, indicator: string, field: string) =>
  (row: ScreenerRow): unknown => {
    const block = row.mtf?.[slot]?.[indicator];
    if (!block || typeof block !== "object") return null;
    return (block as Record<string, unknown>)[field] ?? null;
  };

const ind = (row: ScreenerRow, key: IndicatorKey, field: string): unknown =>
  row.indicators[key]?.[field] ?? null;

export const GROUPS = [
  "Symbol", "Rank", "EMA", "MSB", "RSI", "MACD", "Candles", "Supertrend", "S&R", "Pivots", "BB", "Fib",
] as const;
export type GroupName = (typeof GROUPS)[number];

/**
 * Groups whose timeframe is fixed by the strategy config rather than chosen per
 * group. The old per-group selector cannot express "1h and 15m and 5m at once",
 * which is the whole point of the new layout, so those groups no longer carry
 * one — the three slots are set once, in the toolbar.
 */
export const GROUP_INDICATOR: Partial<Record<GroupName, IndicatorKey>> = {
  Candles: "candles",
};

/** Slots the EMA 200 column covers, coarsest first. 1m was dropped. */
const SLOTS = ["4h", "1h", "15m", "5m"] as const;

/** Slots for RSI(50) against its 50-length smoothing MA. */
const RSI_MA_SLOTS = ["1h", "15m", "5m"] as const;

/** Slots for the Bollinger Band and Auto Fib proximity columns. */
const BAND_SLOTS = ["4h", "1h", "15m"] as const;

/** Slots the S&R support/resistance distance covers. */
const SR_SLOTS = ["4h", "1h", "15m", "5m"] as const;

/** Slots the RSI(50) value covers. 1m was dropped — too noisy to read. */
const RSI_SLOTS = ["4h", "1h", "15m", "5m"] as const;

/** Slots the MACD line and its crossover read cover. */
const MACD_SLOTS = ["4h", "1h", "15m"] as const;

/** Slots the RSI-vs-its-own-EMA trend read covers. */
const RSI_TREND_SLOTS = ["4h", "1h", "15m"] as const;

/**
 * Slots the Supertrend direction covers.
 */
const ST_SLOTS = ["4h", "1h", "15m", "5m"] as const;

/** Name of the band holding the bars-since-cross columns. */
export const CROSS_SUBGROUP = "Cross";

/** Pivot anchor periods, with the label shown in the column header. */
const PIVOT_ANCHORS: [string, string][] = [
  ["Daily", "D"],
];

/**
 * The composite-rank column, present only while criteria are selected.
 *
 * Kept out of COLUMNS because its value is not a property of a row — it depends
 * on every other row in the table, and on which criteria are active. The
 * accessor here is a placeholder; ScreenerTable substitutes one bound to the
 * computed scores.
 */
export const RANK_COLUMN: ColumnSpec = {
  id: "rank", group: "Rank", slot: null, indicator: null, header: "Rank",
  title: "Average percentile across the columns you selected, 0–100. "
       + "An ordering of current indicator state — not a probability, and not a forecast.",
  kind: "number", digits: 0, accessor: () => null,
};

export const COLUMNS: ColumnSpec[] = [
  // --- Symbol (sticky) ---------------------------------------------
  { id: "symbol", group: "Symbol", slot: null, indicator: null, header: "Symbol",
    kind: "text", accessor: (r) => r.symbol },
  { id: "price", group: "Symbol", slot: null, indicator: null, header: "Price",
    kind: "price", accessor: (r) => r.price },
  { id: "change_24h", group: "Symbol", slot: null, indicator: null, header: "24h %",
    title: "Change over the last 24 hours of closed bars",
    kind: "signed", digits: 2, saturateAt: 8, accessor: (r) => r.change_24h_pct },

  // --- EMA: the 200 on every slot --------------------------------------
  // The 200 is the line the strategy actually gates on. The 21/50/100 ladder
  // and its Stack columns were removed.
  ...SLOTS.map<ColumnSpec>((slot) => ({
    id: `ema_${slot}_200`, group: "EMA", slot, indicator: null,
    header: `${slot} 200%`,
    title: `Signed distance from the ${slot} 200 EMA, in percent. Negative = price below.`,
    kind: "signed", digits: 2, saturateAt: 4,
    accessor: m(slot, "ema", "dist_pct_200"),
  })),

  // --- Market Structure Break (EmreKb MSB-OB, fib factor 0.33) -----
  // The label is the current structure and how many closed candles ago it
  // broke: "Bull (12)" = a bullish MSB 12 candles ago. The number is how far price
  // is from the level the *opposite* MSB is measured against, in percent:
  // positive = still room, small = near a break, negative = price is already
  // past the level and the break is waiting for the zigzag to confirm a swing.
  // Sort ascending to put the nearest breaks first.
  ...MSB_COLUMNS.map<ColumnSpec>(([slot, len]) => ({
    id: `msb_${slot}_zz${len}`, group: "MSB", slot, indicator: null,
    header: `${slot} zz${len}`,
    title: `${slot} market structure, zigzag length ${len}. Label: Bull/Bear and candles `
         + `since that MSB. Number: % distance to the opposite break level — small `
         + `means near a break, negative means price is already past it, waiting `
         + `for the swing to confirm.`,
    kind: "number", digits: 2,
    accessor: mz(slot, `zz${len}`, "dist_to_break_pct"),
    labelAccessor: (r) => {
      const state = mz(slot, `zz${len}`, "market")(r);
      if (state !== "bull" && state !== "bear") return null;
      const bars = mz(slot, `zz${len}`, "bars_since_msb")(r);
      // Parenthesised so the candle count does not read as a second number
      // next to the distance: "Bull (39) 3.09".
      return `${state === "bull" ? "Bull" : "Bear"} (${typeof bars === "number" ? bars : "—"})`;
    },
    labelTone: (r) => {
      const state = mz(slot, `zz${len}`, "market")(r);
      return state === "bull" ? "pos" : state === "bear" ? "neg" : null;
    },
  })),
  ...MSB_COLUMNS.map<ColumnSpec>(([slot, len]) => ({
    id: `msb_state_${slot}_zz${len}`, group: "MSB", slot, indicator: null,
    header: `${slot} zz${len} St`, title: `${slot} zz${len} market structure.`,
    kind: "category", hiddenByDefault: true,
    accessor: mz(slot, `zz${len}`, "market"),
  })),
  ...MSB_COLUMNS.map<ColumnSpec>(([slot, len]) => ({
    id: `msb_bars_${slot}_zz${len}`, group: "MSB", slot, indicator: null,
    header: `${slot} zz${len} bars`,
    title: `Closed candles since the last ${slot} zz${len} market structure break.`,
    kind: "int", hiddenByDefault: true,
    accessor: mz(slot, `zz${len}`, "bars_since_msb"),
  })),

  // --- RSI(50), per timeframe ---------------------------------------
  // The state column (oversold / neutral / overbought) is gone. On RSI(50) it
  // read "neutral" in almost every row — 30 and 70 are RSI(14) thresholds, and
  // a 50-length RSI reaches them rarely enough that the column carried no
  // information. The number itself is still there, and 50 is the level the
  // strategy gates on.
  ...RSI_SLOTS.map<ColumnSpec>((slot) => ({
    id: `rsi_${slot}`, group: "RSI", slot, indicator: null, header: `${slot} RSI`,
    title: `RSI(50) on ${slot}. Length 50, matching the strategy — not the 14 used elsewhere.`,
    kind: "number", digits: 1, accessor: m(slot, "rsi", "rsi"),
  })),

  // RSI(50) against a 50-length EMA drawn on the RSI series itself — the
  // "Smoothing MA: EMA, MA length 50" setting on the RSI pane. The number is
  // how many closed candles the RSI has been above its MA since it crossed up,
  // counting the cross candle, so a cross on the latest bar reads 1. 0 means
  // the RSI is below the MA.
  ...RSI_MA_SLOTS.map<ColumnSpec>((slot) => ({
    id: `rsi_ma_${slot}`, group: "RSI", slot, indicator: null,
    header: `${slot} vs MA`,
    title: `Candles the ${slot} RSI(50) has been above its 50 EMA since crossing up. `
         + `1 = crossed on the latest closed candle. 0 = RSI is below the MA.`,
    kind: "int", accessor: m(slot, "rsi", "bars_above_ma"),
  })),

  // RSI(50) against a 21 EMA drawn on the RSI series itself — the yellow line
  // on the pane, not an EMA of price. The Trend column was removed; the EMA21
  // value (under More columns) and the bars since the last cross remain.
  ...RSI_TREND_SLOTS.map<ColumnSpec>((slot) => ({
    id: `rsi_ema_${slot}`, group: "RSI", slot, indicator: null,
    header: `${slot} EMA21`,
    title: `The 21 EMA of the ${slot} RSI series.`,
    kind: "number", digits: 1, hiddenByDefault: true,
    accessor: m(slot, "rsi", "rsi_ema"),
  })),
  ...RSI_TREND_SLOTS.map<ColumnSpec>((slot) => ({
    id: `rsi_cross_${slot}`, group: "RSI", slot, indicator: null,
    subgroup: CROSS_SUBGROUP, header: `${slot} Cross`,
    title: `Closed bars since the ${slot} RSI last crossed its 21 EMA.`,
    kind: "int", accessor: m(slot, "rsi", "bars_since_ema_cross"),
  })),

  // --- MACD line, per timeframe --------------------------------------
  // Shown as a percent of price. The raw line is a difference of two EMAs and so
  // carries the price's units — about 366 on BTC and 0.00064 on a sub-cent coin.
  // No decimal setting renders both readably, and comparing them is meaningless
  // anyway. Dividing by price keeps the sign and the shape and makes every coin
  // land in the same legible range. The raw value stays a click away under
  // "More columns", and is on the cell's hover text.
  ...MACD_SLOTS.map<ColumnSpec>((slot) => ({
    id: `macd_${slot}`, group: "MACD", slot, indicator: null, header: `${slot} MACD%`,
    title: `MACD line on ${slot}, as a percent of price. Positive means the line `
         + `is above zero. Normalised so the column is readable and comparable `
         + `across coins — the raw line is in price units.`,
    kind: "signed", digits: 3, colorMode: "sign", hiddenByDefault: true,
    accessor: m(slot, "macd", "macd_pct"),
  })),
  ...MACD_SLOTS.map<ColumnSpec>((slot) => ({
    id: `macd_raw_${slot}`, group: "MACD", slot, indicator: null,
    header: `${slot} raw`,
    title: `Raw MACD line on ${slot}, in price units.`,
    kind: "adaptive", colorMode: "sign", hiddenByDefault: true,
    accessor: m(slot, "macd", "macd"),
  })),

  // The 4h MACD state: bull while the MACD line is above its signal line,
  // bear while it is below. The MACD section shows only this and the three
  // Cross columns; the MACD% values are under "More columns".
  { id: "macd_trend_4h", group: "MACD", slot: "4h", indicator: null,
    header: "4h Trend",
    title: "4h MACD: bull while the MACD line is above the signal line, bear while "
         + "it is below. It flips on the crossover.",
    kind: "category", accessor: m("4h", "macd", "cross_state") },

  // "Cross" is how many closed bars ago the MACD line and its signal last
  // swapped sides, so 0 is a cross on this bar and a large number is an old,
  // settled trend.
  ...MACD_SLOTS.map<ColumnSpec>((slot) => ({
    id: `macd_cross_${slot}`, group: "MACD", slot, indicator: null,
    subgroup: CROSS_SUBGROUP, header: `${slot} Cross`,
    title: `Closed bars since the ${slot} MACD line last crossed its signal `
         + `line. 0 means it crossed on the most recent closed bar.`,
    kind: "int", accessor: m(slot, "macd", "bars_since_cross"),
  })),

  // --- Candles (unchanged; reads its own configured timeframe) -------
  { id: "candles_top", group: "Candles", slot: null, indicator: "candles", header: "Pattern",
    title: "Most recent pattern within the lookback. Expand the row for the full list.",
    kind: "text", accessor: (r) => ind(r, "candles", "top_pattern") },
  { id: "candles_bias", group: "Candles", slot: null, indicator: "candles", header: "Bias",
    title: "Conflicting patterns on the same bar cancel to none — never a majority vote.",
    kind: "category", accessor: (r) => ind(r, "candles", "net_bias") },

  // --- Supertrend, per timeframe -------------------------------------
  ...ST_SLOTS.map<ColumnSpec>((slot) => ({
    id: `st_${slot}`, group: "Supertrend", slot, indicator: null, header: slot,
    title: `Supertrend direction on ${slot}.`,
    kind: "category",
    accessor: (r) => {
      const dir = m(slot, "supertrend", "direction")(r);
      return typeof dir === "number" ? (dir === 1 ? "bull" : "bear") : null;
    },
  })),
  ...ST_SLOTS.map<ColumnSpec>((slot) => ({
    id: `st_bars_${slot}`, group: "Supertrend", slot, indicator: null,
    header: `${slot} bars`, title: `Bars since the ${slot} Supertrend last flipped.`,
    kind: "int", hiddenByDefault: true,
    accessor: m(slot, "supertrend", "bars_since_flip"),
  })),

  // --- S&R: distance to the support zone, per timeframe --------------
  ...SR_SLOTS.map<ColumnSpec>((slot) => ({
    id: `sr_sup_${slot}`, group: "S&R", slot, indicator: null, header: `${slot} Sup%`,
    title: `How far price sits above the nearest ${slot} support zone, in percent. `
         + `Smaller is closer. Blank when no surviving support sits below price.`,
    kind: "number", digits: 2,
    accessor: m(slot, "sr", "dist_to_support_pct"),
  })),
  ...SR_SLOTS.map<ColumnSpec>((slot) => ({
    id: `sr_res_${slot}`, group: "S&R", slot, indicator: null, header: `${slot} Res%`,
    title: `Distance to the nearest ${slot} resistance zone, in percent.`,
    kind: "number", digits: 2, hiddenByDefault: true,
    accessor: m(slot, "sr", "dist_to_resistance_pct"),
  })),

  // --- Pivot Points Standard (Fibonacci), by anchor period -----------
  // Anchored to calendar periods, not to a chart timeframe. Only the Daily set
  // is shown; 4h and Weekly were removed.
  ...PIVOT_ANCHORS.map<ColumnSpec>(([anchor, label]) => ({
    id: `pivot_${anchor}`, group: "Pivots", slot: null, indicator: null,
    header: `${label}`,
    title: `Nearest ${label} Fibonacci pivot level and how far price sits from it, `
         + `in percent. Positive means price is above the level. Levels come from `
         + `the previous completed ${label} period, so they do not move during the `
         + `current one. Sorts by distance, not by level name.`,
    kind: "signed", digits: 2, saturateAt: 2,
    accessor: pv(anchor, "nearest_dist_pct"),
    labelAccessor: pv(anchor, "nearest"),
  })),
  ...PIVOT_ANCHORS.map<ColumnSpec>(([anchor, label]) => ({
    id: `pivot_p_${anchor}`, group: "Pivots", slot: null, indicator: null,
    header: `${label} →P %`,
    title: `Distance from the ${label} central pivot (P), in percent.`,
    kind: "signed", digits: 2, saturateAt: 3, hiddenByDefault: true,
    accessor: (r) => {
      const levels = r.pivots?.[anchor]?.levels as Record<string, number> | undefined;
      const pp = levels?.P;
      return typeof pp === "number" && r.price ? ((r.price - pp) / pp) * 100 : null;
    },
  })),

  // --- Bollinger Bands (20, SMA, close, 2.0) -------------------------
  // The nearer band and the signed distance from the close to it, in percent.
  // Same sign convention as the pivots: positive means the close is above the
  // band. So "Up −0.3" is just under the upper band, "Up +0.4" has broken
  // through it, "Low +0.2" is just above the lower band.
  ...BAND_SLOTS.map<ColumnSpec>((slot) => ({
    id: `bb_${slot}`, group: "BB", slot, indicator: null, header: slot,
    title: `Nearer ${slot} Bollinger Band (20, 2.0) and how far the close is from `
         + `it, in percent. Positive = close above that band. Sorts by distance.`,
    kind: "signed", digits: 2, saturateAt: 2,
    accessor: m(slot, "bb", "nearest_dist_pct"),
    labelAccessor: m(slot, "bb", "nearest"),
  })),
  ...BAND_SLOTS.map<ColumnSpec>((slot) => ({
    id: `bb_pctb_${slot}`, group: "BB", slot, indicator: null, header: `${slot} %B`,
    title: `${slot} %B: 0 at the lower band, 1 at the upper. Above 1 or below 0 is `
         + `outside the bands.`,
    kind: "number", digits: 2, hiddenByDefault: true,
    accessor: m(slot, "bb", "pct_b"),
  })),

  // --- Auto Fib Retracement (Deviation 3, Depth 30) -------------------
  // Levels hang off the last zigzag leg: 0 on the latest pivot, 1 on the one
  // before. The cell shows the nearest of the seven ticked levels and the signed
  // distance from the close to it.
  ...BAND_SLOTS.map<ColumnSpec>((slot) => ({
    id: `fib_${slot}`, group: "Fib", slot, indicator: null, header: slot,
    title: `Nearest ${slot} auto-fib level (0 / 0.236 / 0.382 / 0.5 / 0.618 / 0.786 / 1) `
         + `and how far the close is from it, in percent. Positive = close above `
         + `the level. Sorts by distance, not by level.`,
    kind: "signed", digits: 2, saturateAt: 2,
    accessor: m(slot, "autofib", "nearest_dist_pct"),
    labelAccessor: m(slot, "autofib", "nearest"),
  })),
  ...BAND_SLOTS.map<ColumnSpec>((slot) => ({
    id: `fib_retr_${slot}`, group: "Fib", slot, indicator: null, header: `${slot} Retr`,
    title: `Where the close sits on the ${slot} fib scale: 0 at the latest pivot, `
         + `1 at the one before, 0.5 halfway back.`,
    kind: "number", digits: 2, hiddenByDefault: true,
    accessor: m(slot, "autofib", "retracement"),
  })),
  ...BAND_SLOTS.map<ColumnSpec>((slot) => ({
    id: `fib_leg_${slot}`, group: "Fib", slot, indicator: null, header: `${slot} Leg`,
    title: `Direction of the ${slot} leg the levels are drawn on: up ended at a `
         + `high, down at a low.`,
    kind: "category", hiddenByDefault: true,
    accessor: m(slot, "autofib", "leg"),
  })),
];

/**
 * Groups collapsed on load.
 *
 * Open on load: Symbol, EMA, MSB, RSI and S&R. The rest are one click away in their own group header. A
 * collapsed group's columns stay defined, so a sort applied to one of them keeps
 * working while it is hidden.
 */
export const DEFAULT_COLLAPSED_GROUPS: string[] = [
  "MACD", "Candles", "Supertrend", "Pivots", "BB", "Fib",
];

/**
 * Bands collapsed on load, as `"<group>/<subgroup>"`.
 *
 * RSI's Cross band starts folded. MACD's starts open: with the MACD% values
 * moved under "More columns", 4h Trend and the three Cross columns are what the
 * MACD section is for.
 */
export const DEFAULT_COLLAPSED_SUBGROUPS: string[] = [
  `RSI/${CROSS_SUBGROUP}`,
];

/** The bands present in a group, in column order. */
export function subgroupsOf(group: string): string[] {
  const seen: string[] = [];
  for (const spec of COLUMNS) {
    if (spec.group === group && spec.subgroup && !seen.includes(spec.subgroup)) {
      seen.push(spec.subgroup);
    }
  }
  return seen;
}

export const CATEGORY_OPTIONS: Record<string, string[]> = {
  ...Object.fromEntries(ST_SLOTS.map((slot) => [`st_${slot}`, ["bull", "bear"]])),
  ...Object.fromEntries(BAND_SLOTS.map((slot) => [`fib_leg_${slot}`, ["up", "down"]])),
  macd_trend_4h: ["bull", "bear"],
  ...Object.fromEntries(MSB_COLUMNS.map(([slot, len]) => [`msb_state_${slot}_zz${len}`, ["bull", "bear"]])),
  candles_bias: ["bull", "bear", "none"],
};
