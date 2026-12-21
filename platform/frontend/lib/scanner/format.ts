/** Formatting and direction colour. Colour never carries meaning on its own. */

/**
 * SCREENER-ONLY number cell: untyped input, >= 1000 shown with no decimals,
 * otherwise `toFixed(digits)` (no grouping below 1000). Intentionally different
 * from `fmtNum` in `lib/format.ts` (fixed decimals + grouping at every
 * magnitude) — outside `components/scanner/` and `app/screener/` use that one.
 * Do not merge the two; tests/scannerFormat.test.ts pins this behaviour.
 */
export function fmtNum(value: unknown, digits = 2): string {
  if (value === null || value === undefined || typeof value !== "number") return "—";
  if (!Number.isFinite(value)) return "—";
  if (Math.abs(value) >= 1000) return value.toLocaleString(undefined, { maximumFractionDigits: 0 });
  return value.toFixed(digits);
}

/**
 * SCREENER-ONLY price: 1 / 3 / 5 / 8 decimals by magnitude (>=1000 / >=1 /
 * >=0.01 / below), tuned for the table's dense columns. Intentionally different
 * from `fmtPrice` in `lib/format.ts` (2/4/6+ decimals, the chart legend's rule).
 */
export function fmtPrice(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "—";
  // Crypto spans nine orders of magnitude; fixed decimals would be useless.
  const digits = value >= 1000 ? 1 : value >= 1 ? 3 : value >= 0.01 ? 5 : 8;
  return value.toLocaleString(undefined, {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
}

/**
 * Signed value with a digit count chosen from its own magnitude.
 *
 * A MACD line is ~400 on BTC and ~0.00001 on a sub-cent coin. One fixed decimal
 * count renders one of those as noise and the other as "0.00", so the column has
 * to adapt per cell.
 */
export function fmtAdaptive(value: unknown): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "—";
  const sign = value > 0 ? "+" : value < 0 ? "−" : "";
  const abs = Math.abs(value);
  if (abs === 0) return "0";
  if (abs >= 100) return sign + abs.toFixed(0);
  if (abs >= 1) return sign + abs.toFixed(2);
  if (abs >= 0.01) return sign + abs.toFixed(4);
  return sign + abs.toExponential(1);
}

export function fmtSigned(value: unknown, digits = 2): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "—";
  return `${value > 0 ? "+" : ""}${value.toFixed(digits)}`;
}

export function fmtTime(ms: number | null | undefined): string {
  if (!ms) return "—";
  return new Date(ms).toISOString().replace("T", " ").slice(0, 16) + "Z";
}

export function fmtAge(ms: number | null | undefined): string {
  if (!ms) return "—";
  const secs = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (secs < 60) return `${secs}s ago`;
  if (secs < 3600) return `${Math.round(secs / 60)}m ago`;
  return `${Math.round(secs / 3600)}h ago`;
}

/**
 * R22-04: an unsigned magnitude (traded value) in compact form — "214.17M",
 * never "+214167312". Two decimals at every scale so the column aligns; the
 * precise value is `fmtRawValue`, carried on the cell's hover and to screen
 * readers.
 */
export function fmtCompact(value: unknown): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "—";
  const abs = Math.abs(value);
  // Judged on the ROUNDED value, so 999,999.999 reads 1.00M rather than 1000.00K.
  for (const [scale, suffix] of [[1e12, "T"], [1e9, "B"], [1e6, "M"], [1e3, "K"]] as const) {
    if (Number((abs / scale).toFixed(2)) >= 1) return `${value < 0 ? "-" : ""}${(abs / scale).toFixed(2)}${suffix}`;
  }
  return value.toFixed(2);
}

/** The precise value behind a compact one: grouped digits, no sign added. */
export function fmtRawValue(value: unknown): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "—";
  return value.toLocaleString("en-US", { maximumFractionDigits: 8 });
}

/*
 * R22-04 (owner: "overly loud table"): colour is the DIRECTION of a signed
 * value, as text in the product's own up/down tokens. The solid red/green
 * cell fills (magnitude-scaled or by sign) and the fills on states such as
 * oversold or trending are gone: the number or word is always the content,
 * and a state is not a direction.
 */
export function directionClass(value: unknown): string {
  if (typeof value !== "number" || !Number.isFinite(value) || value === 0) return "";
  return value > 0 ? "text-up" : "text-down";
}

/** A categorical value is coloured only when it IS a direction (bull/bear). */
export function categoryClass(value: unknown): string {
  return value === "bull" ? "text-up" : value === "bear" ? "text-down" : "";
}

export const DIRECTION_LABEL: Record<string, string> = {
  bull: "Bull",
  bear: "Bear",
  none: "—",
  mixed: "Mixed",
  ranging: "Ranging",
  transitional: "Transitional",
  trending: "Trending",
  oversold: "Oversold",
  neutral: "Neutral",
  overbought: "Overbought",
};
