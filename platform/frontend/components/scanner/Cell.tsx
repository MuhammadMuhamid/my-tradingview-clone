"use client";

import { isNumericKind, rowQuote, type ColumnSpec } from "@/lib/scanner/columns";
import {
  DIRECTION_LABEL,
  categoryClass,
  directionClass,
  fmtAdaptive,
  fmtCompact,
  fmtNum,
  fmtPrice,
  fmtRawValue,
  fmtSigned,
  fmtTime,
} from "@/lib/scanner/format";
import { seriesStaleWords } from "@/lib/scanner/freshness";
import type { ScreenerRow, SeriesInfo } from "@/lib/scanner/types";
import { usePriceTick } from "@/lib/instrumentTick";
import { autoPriceDigits, fmtPriceAt } from "@/lib/format";

interface Props {
  spec: ColumnSpec;
  row: ScreenerRow;
  /** The series this column's value came from — the indicator's own timeframe. */
  series?: SeriesInfo;
  /** R25 mobile: a column a phone drops in the purpose views (Symbol, Price, 24h % and Shariah stay). */
  phoneLow?: boolean;
}

/**
 * One table cell.
 *
 * Rules that live here: colour is only the direction of a signed value, as
 * text (R22-04 — no cell fills); numbers are right-aligned and text is
 * left-aligned; an unsigned magnitude is compact with its precise value on the
 * hover and to screen readers; and every cell exposes the close time of the bar
 * its value came from, with stale cells visibly greyed rather than hidden.
 */
export function Cell({ spec, row, series, phoneLow = false }: Props) {
  const tick = usePriceTick(spec.kind === "price" ? row.market?.instrument_id ?? row.symbol : null);
  const phone = phoneLow ? " max-sm:hidden" : "";
  const err = spec.indicator ? row.errors[spec.indicator] : undefined;
  if (err) {
    return (
      <td className={`num text-ink-muted${phone}`} title={err}>
        Error
      </td>
    );
  }

  const value = spec.accessor(row);
  const stale = series?.stale ?? false;

  let text: string;
  let tone = "";
  /** R22-04: the precise value behind a compact one, for the hover and screen readers. */
  let precise: string | null = null;
  const unit = spec.kind === "compact" || spec.kind === "price" ? rowQuote(row) : null;

  switch (spec.kind) {
    case "price":
      // R25 final review: the instrument's own tick when it is known (the chart
      // read 45,156.13 where this column read 45,156.1), else the magnitude rule.
      text = typeof value === "number" && tick
        ? fmtPriceAt(value, autoPriceDigits(tick))
        : fmtPrice(typeof value === "number" ? value : null);
      break;
    case "signed":
      text = fmtSigned(value, spec.digits ?? 2);
      tone = directionClass(value);
      break;
    case "adaptive":
      // Price-scaled series (MACD, VFI) whose magnitude is not comparable
      // between coins: digits chosen per value, colour from the sign only.
      text = fmtAdaptive(value);
      tone = spec.colorMode === "sign" ? directionClass(value) : "";
      break;
    case "compact":
      // An unsigned magnitude (24h traded value): never a sign, never a colour.
      text = fmtCompact(value);
      precise = typeof value === "number" && Number.isFinite(value)
        ? `${fmtRawValue(value)}${unit ? ` ${unit}` : ""}` : null;
      break;
    case "number":
      text = fmtNum(value, spec.digits ?? 2);
      break;
    case "int":
      text = typeof value === "number" ? String(value) : "—";
      break;
    case "bool":
      text = value === true ? "yes" : value === false ? "no" : "—";
      break;
    case "category":
      text = typeof value === "string" ? (DIRECTION_LABEL[value] ?? value) : "—";
      tone = categoryClass(value);
      break;
    default:
      text = typeof value === "string" && value ? value : "—";
  }

  // For a normalised column, the underlying raw value belongs on the hover so
  // the number is never simply unavailable.
  const raw =
    spec.id.startsWith("macd_") && !spec.id.startsWith("macd_raw_") && spec.slot
      ? (row.mtf?.[spec.slot]?.macd as Record<string, unknown> | undefined)?.macd
      : undefined;

  const title = [
    `${spec.header}${spec.title ? ` — ${spec.title}` : ""}`,
    precise ? `Exact: ${precise}` : null,
    spec.kind === "price" && unit && typeof value === "number" ? `Price in ${unit}` : null,
    spec.id === "shariah" && row.shariah_reason ? row.shariah_reason : null,
    typeof raw === "number" ? `raw MACD line ${fmtAdaptive(raw)}` : null,
    series ? `timeframe ${series.timeframe}` : null,
    series ? `source bar closed ${fmtTime(series.last_close_ts)}` : null,
    stale && series ? seriesStaleWords(series) : null,
  ]
    .filter(Boolean)
    .join("\n");

  const align = isNumericKind(spec.kind) ? "num" : "text-left";
  return (
    <td className={`${align} ${tone} ${stale ? "stale" : ""}${phone}`.replace(/\s+/g, " ").trim()} title={title}>
      {precise ? <><span aria-hidden="true">{text}</span><span className="sr-only">{precise}</span></> : text}
      {unit && text !== "—" && <span className="ml-1 text-[11px] text-ink-faint">{unit}</span>}
    </td>
  );
}
