/**
 * General-purpose number: always exactly `digits` decimals, locale grouping
 * at every magnitude ("12,345.00"). Use this everywhere except the screener.
 *
 * NOT the same function as `fmtNum`/`fmtPrice` in `lib/scanner/format.ts`
 * (screener cells: >= 1000 drops decimals, price digits 1/3/5/8 by magnitude).
 * The two differ on purpose and are pinned by separate tests; do not merge them.
 */
export function fmtNum(n: number | null | undefined, digits = 2): string {
  if (n === null || n === undefined || Number.isNaN(n)) return "—";
  return n.toLocaleString(undefined, { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

export function fmtPct(n: number | null | undefined, digits = 2): string {
  if (n === null || n === undefined || Number.isNaN(n)) return "—";
  const s = n >= 0 ? "+" : "";
  return `${s}${n.toFixed(digits)}%`;
}

/**
 * An asset QUANTITY or balance.
 *
 * Unlike a price, a balance must not be rounded to a fixed width: showing
 * "0.00" beside a real holding of 0.0004 BTC tells the operator they have
 * nothing. Trailing zeros are dropped so the number reads as the amount it is,
 * and up to eight decimals are kept because that is Binance's own precision.
 */
export function fmtQty(n: number | null | undefined): string {
  if (n === null || n === undefined || Number.isNaN(n)) return "—";
  if (n === 0) return "0";
  const fixed = n.toFixed(8).replace(/0+$/, "").replace(/\.$/, "");
  return fixed === "" || fixed === "-" ? "0" : fixed;
}

/**
 * Price with adaptive precision (`magnitudePriceDigits`: 2/4/6+ decimals) —
 * the chart legend's rule. Use this for prices outside the screener; where the
 * instrument's tick is known prefer `fmtPriceAt`. The screener has its own,
 * intentionally different `fmtPrice` in `lib/scanner/format.ts`.
 */
export function fmtPrice(n: number | null | undefined): string {
  if (n === null || n === undefined || Number.isNaN(n)) return "—";
  const digits = magnitudePriceDigits(n);
  return n.toLocaleString(undefined, { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

/**
 * Adaptive precision by magnitude (more decimals for small prices) — the legend's
 * rule. R20: also the chart axis's when the instrument publishes no tick (OANDA FX
 * at 1.0665 read "1.07" on every axis row while the legend said 1.0665).
 */
export function magnitudePriceDigits(n: number): number {
  const abs = Math.abs(n);
  // R23 A4: below a cent, keep four significant digits (0.00001234, not 0.000012).
  if (abs > 0 && abs < 0.01) return Math.min(10, Math.ceil(-Math.log10(abs) - 1e-9) + 3);
  return abs >= 100 ? 2 : abs >= 1 ? 4 : 6;
}

/**
 * The decimals an INSTRUMENT is priced to, from its tick size.
 *
 * Extracted so the chart's series `priceFormat` and the price axis's own
 * formatter cannot disagree about how many decimals one instrument has. They
 * did: the axis formatter was `fmtPrice`, which reads the magnitude of each
 * NUMBER it is handed, so a scale spanning 60 to 170 printed `170.00` four
 * rows above `90.0000` — two precisions on one axis, on the same instrument.
 *
 * A price's decimals are a property of the instrument, not of the individual
 * number, which is why this takes the tick and nothing else.
 */
export function autoPriceDigits(tick: number | null | undefined): number {
  if (!tick || tick <= 0) return 2;
  return Math.max(0, Math.min(10, Math.ceil(-Math.log10(tick) - 1e-9)));
}

/**
 * A price at an EXPLICIT precision, grouped the way every other price in the
 * product is grouped.
 *
 * `fmtPrice` chooses the decimals; this is told them. Used where one scale
 * must label every value the same way regardless of magnitude.
 */
export function fmtPriceAt(n: number | null | undefined, digits: number): string {
  if (n === null || n === undefined || Number.isNaN(n)) return "—";
  const d = Math.max(0, Math.min(20, Math.trunc(digits)));
  return n.toLocaleString(undefined, { minimumFractionDigits: d, maximumFractionDigits: d });
}

/**
 * A price DELTA, at the precision of the price it was taken from.
 *
 * `fmtPrice` picks its decimals from the magnitude of the number it is given,
 * which is right for a price and wrong for the difference between two: a
 * 102.31 close moving by seven thousandths was printed in the chart legend as
 * "−0.006980", six decimals of noise beside a two-decimal price. The delta is
 * shown the way the reference chart headers show it — same precision as the
 * price, and always signed.
 */
export function fmtPriceDelta(
  delta: number | null | undefined, reference: number,
  /** A spread is a magnitude, not a movement, so it is shown unsigned. */
  signed = true,
  /** R23 A4: the instrument's digits, when known — the delta is shown to the price's own precision. */
  fixedDigits?: number,
): string {
  if (delta === null || delta === undefined || Number.isNaN(delta)) return "—";
  const abs = Math.abs(reference);
  const digits = fixedDigits ?? (abs >= 100 ? 2 : abs >= 1 ? 4 : 6);
  const sign = !signed ? "" : delta >= 0 ? "+" : "−";
  return `${sign}${Math.abs(delta).toLocaleString(undefined, {
    minimumFractionDigits: digits, maximumFractionDigits: digits,
  })}`;
}

/**
 * A moment something HAPPENED, in the reader's own zone.
 *
 * This is the product's established behaviour for events — a fill, an alert
 * firing, a journal row — and it is the right one: "when did this happen to
 * me" is a question answered in the reader's day, not the exchange's. It is
 * deliberately NOT the same authority as the chart axis, which is UTC
 * (`lib/chartClock`), so every surface that prints one of these beside a
 * chart time labels which zone it is showing. See `LOCAL_TIME_NOTE`.
 */
export function fmtDateTime(ms: number | string | null | undefined): string {
  if (ms === null || ms === undefined) return "—";
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleString(undefined, {
    year: "numeric", month: "short", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hour12: false,
  });
}

/** Names the zone `fmtDateTime` and friends actually use, for a nearby label. */
export const LOCAL_TIME_NOTE = "Times are shown in your local timezone.";

/**
 * A DATE that came from a UTC boundary, printed in UTC.
 *
 * This formatter exists for one job: the start and end of a backtest window.
 * Those are UTC midnights — a user who enters 2026-06-01 has the run evaluated
 * from `2026-06-01T00:00:00Z` — and rendering them with the reader's zone
 * printed the WRONG DAY everywhere west of UTC, because 00:00Z is the previous
 * evening in New York. A researcher read "May 31 → Aug 31" off a result whose
 * stored and evaluated window was 1 Jun → 1 Sep, in a product that states on
 * its own chart that its times are UTC.
 *
 * A date with no time of day has no meaningful local rendering; it is a label
 * for a boundary, so it is printed in the zone that boundary is defined in.
 * Every call site says "UTC" beside it — see `UTC_DATE_NOTE`.
 */
export function fmtDate(ms: number | string | null | undefined): string {
  if (ms === null || ms === undefined) return "—";
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleDateString(undefined, {
    year: "numeric", month: "short", day: "2-digit", timeZone: "UTC",
  });
}

/** Names the zone `fmtDate` uses, for a nearby label. */
/**
 * A RECORD's instant, printed in UTC and saying so: "2026-09-02 08:15 UTC".
 *
 * For timestamps that are provenance rather than events in the reader's day —
 * when a decision was published, a snapshot frozen, a source retrieved. These
 * are cited and compared across people, so they print the same everywhere and
 * name their zone, as the result page's run settings do. `toLocaleString()`
 * printed them in the browser's zone and 12-hour clock with no zone at all.
 */
export function fmtUtcStamp(ms: number | string | null | undefined): string {
  if (ms === null || ms === undefined || ms === "") return "—";
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return "—";
  return `${d.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

export const UTC_DATE_NOTE =
  "Backtest windows are UTC, matching the exchange bar timestamps the run evaluated.";

export function fmtAgo(ms: number | string): string {
  const t = typeof ms === "string" ? new Date(ms).getTime() : ms;
  const diff = Date.now() - t;
  const s = Math.floor(diff / 1000);
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.floor(h / 24)}d ago`;
}

export const signClass = (n: number | null | undefined): string =>
  n === null || n === undefined || Number.isNaN(n) ? "text-ink-muted" : n >= 0 ? "text-up" : "text-down";

/**
 * A QUOTE, at the instrument's own tick precision and at a stable width.
 *
 * ── TVP8 R7b-04: two prices for one instrument, in one row ─────────────────
 *
 * The watchlist formatted every number with a magnitude heuristic that also
 * dropped trailing zeros. Three things followed, all of them visible in the
 * reviewer's capture beside a chart axis reading `77,728.80`:
 *
 *   · the precision came from the NUMBER, not from the instrument, so `Last`
 *     and `Chg` in the same row were shown to different precisions —
 *     `XRP 1.387 / 0.0367`, `DOGE 0.0842 / 0.00053`;
 *   · the reference is flat: `77,762.76`, `0.1401`, `0.01177`, `0.2382` are
 *     each the venue's own tick, 2 / 4 / 5 / 4 places;
 *   · and because trailing zeros were dropped, DOGE flipped between `0.08421`
 *     and `0.0842` from one tick to the next, so the column's right edge
 *     jittered on every frame.
 *
 * So: the decimals are the INSTRUMENT's (`decimalsForStep` of its price tick,
 * which `lib/priceTick.ts` already resolves from the symbols table), and
 * `minimumFractionDigits === maximumFractionDigits` always, so a value never
 * changes width between ticks. Where no tick is known — a catalogue row still
 * in flight, a venue that does not publish one — the old magnitude heuristic
 * decides the count, but the width is still pinned.
 */
export function formatQuote(value: number | null | undefined, tick: number | null): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  const digits = quoteDigits(value, tick);
  return value.toLocaleString(undefined, {
    minimumFractionDigits: digits, maximumFractionDigits: digits,
  });
}

/** How many decimals `formatQuote` will use — exported so a row can format its
 *  change to the same precision as its last price, which is what TV does. */
export function quoteDigits(value: number, tick: number | null): number {
  if (tick !== null && Number.isFinite(tick) && tick > 0) {
    // The same derivation the order ticket and the price axis use, so one
    // instrument cannot be priced to two precisions on one screen.
    const text = tick.toPrecision(12).replace(/0+$/, "");
    const dot = text.indexOf(".");
    return dot < 0 ? 0 : Math.min(8, text.length - dot - 1);
  }
  const abs = Math.abs(value);
  return abs >= 1000 ? 1 : abs >= 100 ? 2 : abs >= 1 ? 3 : abs >= 0.01 ? 5 : 7;
}

/**
 * How many trailing characters of `next` differ from `previous`.
 *
 * TVP8 R7b-17: the reference paints the digits that moved on the last tick in
 * the direction colour — `77,762.7`**`6`** — which is how a reader sees WHICH
 * of twenty rows just changed without watching all twenty. Zero when the two
 * strings are identical, so a row that did not tick is never flashed.
 */
export function changedSuffix(previous: string, next: string): number {
  if (previous === next) return 0;
  const shared = Math.min(previous.length, next.length);
  let i = 0;
  while (i < shared && previous[i] === next[i]) i += 1;
  return next.length - i;
}
