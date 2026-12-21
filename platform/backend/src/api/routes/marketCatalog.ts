import type { FastifyInstance } from "fastify";
import {
  ASSET_CLASSES, MARKET_CONTRACT_VERSION, effectiveListingStatus, type CanonicalInstrument, type SessionModel,
} from "../../market/model";
import { providerRegistry } from "../../market/providers";
import { venueRegistry } from "../../market/venues";
import { INTERVAL_MS, type Candle, type Interval } from "../../types/market";
import { observationFreshness } from "../../market/provider";
import type { ProviderRegistry } from "../../market/registry";
import { CandleRangeTooLargeError, ProviderUnavailableError } from "../../market/retry";
import {
  calendarPeriod, calendarWireFields, EVERY_DAY, foldBars, isEmptyIntervalFiller, parseResolution, shortOfSourceBars, tradingDaysFromDates, UTC_CALENDAR, weekdayTradingDays,
  type CalendarConvention, type ResolutionPlan, type TradingDays,
} from "../../data/resolution";
import { resolveSpotStreamRequest, type SpotStreamKind } from "../../market/spotStreams";
import {
  assertEquityPricePurpose, chartAdjustmentAnchor, dividendOutsideWindowMessage, equityCalendarDate, EquitySemanticError, foldRegularSessionBars, incompleteSplitMessage, needsSessionAnchoredBuckets,
} from "../../market/usEquities";
import type { EquityAdjustmentMode, EquityBarSet, EquitySessionMode, MarketDataProviderAdapter } from "../../market/provider";
import {
  assertTraditionalResearchSemantics, TraditionalMarketSemanticError, weeklySessionOverlaps,
} from "../../market/traditionalMarkets";
import { SCREENER_FIELDS, screenerFieldsFor, workstationCategory, type WorkstationCategory } from "../../market/workstation";
import { admitHistoryRequest, MAX_HISTORY_BARS } from "../historyAdmission";
import { liveStreamDescriptor } from "./marketLive";

function safeError(error: unknown): string {
  return error instanceof Error && error.message ? error.message.slice(0, 200) : "provider unavailable";
}

function canonicalVenue(canonicalId: string): string | null {
  const match = /^instrument:v1:([A-Z][A-Z0-9_]{1,23}):/i.exec(canonicalId);
  return match?.[1] ?? null;
}

/** The provider listing a canonical id resolves to. */
export interface ResolvedCanonical { providerId: string; providerSymbol: string; instrument: CanonicalInstrument }

/**
 * The supported provider that lists `canonicalId`, or null when none does.
 * Throws the typed `ProviderUnavailableError` when every source for the venue
 * is unavailable here, and a plain error for any other provider failure.
 */
export async function resolveCanonical(registry: ProviderRegistry, canonicalId: string): Promise<ResolvedCanonical | null> {
  const venue = canonicalVenue(canonicalId);
  if (!venue) return null;
  const failures: string[] = [];
  const unavailable: ProviderUnavailableError[] = [];
  for (const provider of registry.forVenue(venue)) {
    if (provider.catalog.availability.support !== "supported") continue;
    try {
      const instruments = await registry.catalog(provider.id);
      const found = instruments.find((item) => item.identity.canonicalId.toLowerCase() === canonicalId.toLowerCase());
      if (found) return { providerId: provider.id, providerSymbol: found.listing.providerSymbol, instrument: found };
    } catch (error) {
      if (error instanceof ProviderUnavailableError) unavailable.push(error);
      failures.push(`${provider.id}: ${safeError(error)}`);
    }
  }
  // Every source for the venue said it is unavailable here (Binance's 451):
  // that typed reason is the answer, not an anonymous resolution failure.
  if (failures.length > 0 && unavailable.length === failures.length) throw unavailable[0]!;
  if (failures.length > 0) throw new Error(`canonical resolution provider failures: ${failures.join("; ")}`);
  return null;
}

function compact(rows: readonly Candle[], symbol: string, interval: string, completeness?: CandleCompleteness,
  noTradeOpens?: readonly number[]) {
  // R25 empty-intervals-2: the no-trade intervals inside the served window, so
  // the chart can tell them from a provider hole (which it still flags).
  const first = rows[0]?.openTime;
  const noTrade = first === undefined ? [] : (noTradeOpens ?? []).filter((open) => open > first);
  return { format: "compact-v1", symbol, interval,
    stepMs: resolutionMs(interval), count: rows.length,
    ...(completeness ? { completeness } : {}),
    ...(noTrade.length > 0 ? { noTradeOpens: noTrade } : {}),
    // A calendar period's length varies, so its close is sent, not derived.
    ...(parseResolution(interval)?.calendar ? calendarWireFields(rows) : {}),
    bars: rows.map((row) => [row.openTime, row.open, row.high, row.low, row.close, row.volume]) };
}

/** The ECMAScript Date range, in epoch milliseconds either side of 1970. */
const MAX_EPOCH_MS = 8.64e15;

export interface ProviderResolutionPlan extends ResolutionPlan { source: Interval }
/** Source bars for open-anchored regular-session stock buckets: 15 minutes tile 09:30 exactly. */
const SESSION_FOLD_SOURCE: Interval = "15m";
interface CandleCompleteness {
  complete: boolean; missingBars: number; truncated: boolean; limitation?: string;
  /** Calendar resolutions: finished bars built from fewer daily bars than trading days. */
  partialBars?: number;
  /** Set when the account history bound (not the provider) truncated the window. */
  note?: string;
}

function resolutionMs(raw: string): number {
  const plan = parseResolution(raw);
  if (!plan) throw new Error(`not a canonical resolution: ${raw}`);
  return plan.ms;
}

/**
 * Choose only a provider-native interval that tiles the requested UTC bucket
 * exactly. A calendar resolution (`1W`, `1M`, `3M`, `12M`; owner decision
 * 2026-12-17) is built from the provider's own `1d` bars, so it needs `1d`.
 */
export function providerResolutionPlan(raw: string, resolutions: readonly Interval[]): ProviderResolutionPlan | null {
  const requested = parseResolution(raw);
  if (!requested) return null;
  if (requested.calendar) return resolutions.includes("1d") ? { ...requested, source: "1d" } : null;
  let source: Interval | null = null;
  for (const candidate of resolutions) {
    const step = INTERVAL_MS[candidate];
    if (step <= requested.ms && requested.ms % step === 0 &&
      (source === null || step > INTERVAL_MS[source])) source = candidate;
  }
  if (!source) return null;
  return { ...requested, source, factor: requested.ms / INTERVAL_MS[source],
    native: requested.ms === INTERVAL_MS[source] };
}

/**
 * The calendar a market's daily bars belong to, for calendar resolutions.
 *
 * Found, not invented: U.S. equities trade on New York exchange dates (the
 * adapter's daily bars open at New York midnight; holidays have no bar);
 * OANDA FX and metals use OANDA's own `D` alignment, 17:00 New York the
 * evening before (`oandaV20.fxDayBucketOpen`); a 24/7 market uses UTC days.
 * Any other session calendar (CME Globex, reference indices) has no daily-bar
 * convention declared here, so its calendar bars are refused with a reason.
 */
export function calendarConventionFor(instrument: CanonicalInstrument): CalendarConvention | null {
  const sessions = instrument.sessions;
  if (sessions.kind === "continuous") return UTC_CALENDAR;
  if (instrument.equity) return { timeZone: sessions.timezone, dayStartMinutes: 0 };
  if (sessions.calendarId === "OANDA_FX_WEEK" || sessions.calendarId === "OANDA_METALS_WEEK") {
    // OANDA's `D` bar for a date opens at 17:00 New York the evening before.
    return { timeZone: "America/New_York", dayStartMinutes: -7 * 60 };
  }
  return null;
}

/**
 * The trading days a market's calendar bar is expected to hold (review F1), so
 * a finished period the provider returned too few daily bars for is flagged
 * (`complete:false`, "built from 3 of 5 trading days") instead of passing as
 * whole. Holidays and closures are not expected days:
 *   24/7      every UTC calendar day;
 *   equities  the exchange's session dates from the official calendar the
 *             adapter already read (`dataset.sessionDays`; unknown → no flag);
 *   OANDA     Monday–Friday less 25 December and 1 January, the two days the
 *             FX/metals market does not trade (OANDA publishes no calendar).
 */
export function calendarTradingDays(instrument: CanonicalInstrument,
  sessionDays?: readonly { date: string }[]): TradingDays | undefined {
  if (instrument.sessions.kind === "continuous") return EVERY_DAY;
  if (instrument.equity) return sessionDays ? tradingDaysFromDates(sessionDays.map((day) => day.date)) : undefined;
  if (instrument.sessions.calendarId === "OANDA_FX_WEEK" || instrument.sessions.calendarId === "OANDA_METALS_WEEK") {
    return OANDA_TRADING_DAYS;
  }
  return undefined;
}
const OANDA_TRADING_DAYS = weekdayTradingDays([[12, 25], [1, 1]]);

/** Why a market with no declared daily-bar calendar cannot draw calendar bars. */
export const CALENDAR_UNSUPPORTED = "Weekly, monthly, quarterly and yearly bars are not available for this market: "
  + "its daily-bar calendar is not defined here, and building them on another market's calendar would misplace days.";

/**
 * A calendar read starts where the content of the period containing `startMs`
 * starts (17:00 New York the evening before, for OANDA), so the first bar is
 * made of its whole period rather than its last few days.
 */
export function calendarReadStart(plan: ResolutionPlan, startMs: number, calendar: CalendarConvention): number {
  return plan.calendar ? calendarPeriod(startMs, plan, calendar).startTime : startMs;
}

/**
 * Which native bars a canonical read is built from.
 *
 * F2: a regular-session stock chart at 1h and above uses buckets anchored to
 * the 09:30 open (TradingView's RTH convention), built from 15m bars that tile
 * the session exactly. Alpaca's clock-hour 09:00 bar holds pre-market prints
 * and is never used for it. The live relay builds the same buckets
 * (`regularSessionBucket`), so history, live and a reload agree.
 */
export function canonicalCandleSource(provider: MarketDataProviderAdapter, instrument: CanonicalInstrument,
  plan: ProviderResolutionPlan, session: string | undefined): { sessionFold: boolean; source: Interval } {
  const sessionFold = Boolean(instrument.equity) &&
    (session ?? provider.equities?.defaultSession) === "regular" && needsSessionAnchoredBuckets(plan.ms) &&
    provider.candles.resolutions.includes(SESSION_FOLD_SOURCE) && plan.ms % INTERVAL_MS[SESSION_FOLD_SOURCE] === 0;
  return { sessionFold, source: sessionFold ? SESSION_FOLD_SOURCE : plan.source };
}

/**
 * One canonical instrument's bars at `plan`: fetched from `startMs` (equities
 * through the provider, everything else through the candle cache), folded to
 * the requested resolution, cut to [requestedStartMs, endMs] and named by
 * `canonicalId` — exactly what `GET /api/market/v1/candles/:canonicalId`
 * serves before `limit` slices it.
 *
 * PINE-MKT: a Pine study on a non-Binance chart reads its bars through this
 * same function (`routes/pine.ts`), so it is computed from the bars the chart
 * draws, not from a second copy that could disagree.
 */
/**
 * Providers whose RANGED candle answers carry a flat zero-volume filler bar for
 * intervals with no trades — each confirmed against its public endpoint on a
 * thin pair (R25, 2026-12-21; C/R25/REPORTS/workstation.md): Coinbase, Kraken
 * (its own `count` is 0 on them), OKX and Binance.US. Gate.io's zero-volume
 * bars carry a price range (dust trades rounded to 0), so it is NOT here; Bybit
 * and KuCoin refuse this location and are unverified.
 */
export const EMPTY_INTERVAL_FILLER_PROVIDERS: ReadonlySet<string> = new Set([
  "coinbase-spot", "kraken-spot", "okx-spot", "binanceus-spot",
]);

export async function readCanonicalBars(registry: ProviderRegistry, input: {
  canonicalId: string; mapping: ResolvedCanonical; plan: ProviderResolutionPlan;
  sessionFold: boolean; source: Interval; startMs: number; requestedStartMs: number; endMs: number;
  /**
   * Required for an equity instrument: the chart's adjustment, session and feed.
   * `deferIncompleteSplits`: return a split the provider marks incomplete in
   * `dataset.incompleteSplits` instead of refusing (the engine refuses it only
   * when it falls inside the bars it keeps).
   */
  equity?: { adjustment: EquityAdjustmentMode; session: EquitySessionMode; feed: string; deferIncompleteSplits?: boolean;
    /** OWNER17 CH-01: anchor an adjusted read at this date (`chartAdjustmentAnchor`); absent = the window's end. */
    adjustThrough?: string };
  signal?: AbortSignal;
}): Promise<{ rows: Candle[]; dataset?: EquityBarSet; cacheOutcome?: string;
  /** R25: open times of intervals the provider reported as traded-nothing (dropped from `rows`). */
  noTradeOpens?: number[] }> {
  const { canonicalId, mapping, plan, sessionFold, source, startMs, requestedStartMs, endMs, signal } = input;
  const provider = registry.get(mapping.providerId);
  if (!provider) throw new Error(`provider is not registered: ${mapping.providerId}`);
  const inWindow = (row: { openTime: number }) => row.openTime >= requestedStartMs && row.openTime <= endMs;
  const named = (rows: readonly Candle[]) => rows.filter(inWindow).map((row) => ({ ...row, symbol: canonicalId })) as Candle[];
  const calendar = plan.calendar ? calendarConventionFor(mapping.instrument) : null;
  if (plan.calendar && !calendar) throw new Error(CALENDAR_UNSUPPORTED);
  /*
   * R25 (P0, revised by review empty-intervals): these venues' ranged candles
   * carry a flat zero-volume FILLER bar for every interval with no trades (see
   * `isEmptyIntervalFiller`). A DERIVED bucket takes its open/high/low only from
   * traded sub-bars and a trailing filler never sets its close — that is what
   * fixed the 1.48% 30m bar. The filler bars themselves are KEPT, native and
   * all-filler derived alike: a no-trade interval is the venue's own flat
   * zero-volume row at the last traded close (Binance's kline convention), not
   * a hole. Dropping them made backtests refuse on "missing" bars and quiet live
   * charts go stale; drawing them as gaps would be a render option, not data.
   */
  const emptyFiller = EMPTY_INTERVAL_FILLER_PROVIDERS.has(mapping.providerId);
  const fold = (rows: readonly Candle[], sessionDays?: readonly { date: string }[]): Candle[] => {
    const folded = foldBars(rows, plan, calendar
      ? { calendar, tradingDays: calendarTradingDays(mapping.instrument, sessionDays) }
      : { emptyFiller }) as Candle[];
    // A read that began after its first period's content started (a
    // provider's page bound) would make that bar from its last few days: drop it.
    if (calendar && folded.length > 0 && calendarPeriod(folded[0]!.openTime, plan, calendar).startTime < startMs) {
      folded.shift();
    }
    return folded;
  };
  if (mapping.instrument.equity) {
    const equity = input.equity;
    if (!provider.equities || !equity) throw new Error("equity semantics are unavailable");
    const dataset = await registry.call(provider.id, (registered) => registered.equities!.fetchCandles({
      instrument: mapping.instrument, interval: source, startMs, endMs, adjustment: equity.adjustment,
      session: equity.session, feed: equity.feed,
      ...(equity.adjustThrough !== undefined ? { adjustThrough: equity.adjustThrough } : {}), signal,
    }));
    const incomplete = dataset.incompleteSplits?.[0];
    if (incomplete && !equity.deferIncompleteSplits) throw new EquitySemanticError(incompleteSplitMessage(incomplete));
    // Review M1: an anchored dividend read whose reference close is outside the window.
    if (dataset.unpricedDividend) {
      throw new EquitySemanticError(dividendOutsideWindowMessage(dataset.unpricedDividend.action, dataset.unpricedDividend.windowEndDate));
    }
    const days = sessionFold ? dataset.sessionDays ?? await registry.call(provider.id, (registered) =>
      registered.equities!.calendar.days(equityCalendarDate(startMs), new Date(endMs).toISOString().slice(0, 10))) : [];
    const folded = sessionFold
      ? foldRegularSessionBars(dataset.bars, plan.id as Interval, plan.ms, INTERVAL_MS[source], days)
      : fold(dataset.bars, dataset.sessionDays);
    return { rows: named(folded as Candle[]), dataset };
  }
  // Through the candle cache (B-08): a warm switch is served from held
  // closed bars and re-reads only what may have closed since; a cold one
  // fetches the window's pages together. See `market/candleCache.ts`.
  const venue = canonicalVenue(canonicalId) ?? provider.id;
  const cached = await registry.candles(provider.id, venue,
    mapping.providerSymbol, plan.source, startMs, endMs, signal);
  if (!emptyFiller) return { rows: named(fold(cached.rows)), cacheOutcome: cached.outcome };
  /*
   * A window that STARTS on a no-trade row has no served close before it in
   * this read (a tail poll's `limit=3` often does): look a little further back
   * for the last close. Bounded; when nothing is found the provider's row is
   * kept as it came.
   */
  let previousClose: number | null = null;
  if (cached.rows.length > 0 && isEmptyIntervalFiller(cached.rows[0]!)) {
    previousClose = await lastTradedCloseBefore(startMs, INTERVAL_MS[plan.source],
      (from, to) => registry.candles(provider.id, venue, mapping.providerSymbol, plan.source, from, to, signal)
        .then((read) => read.rows, () => null));
  }
  return { rows: named(fold(normalizeEmptyIntervalPrices(cached.rows, previousClose))), cacheOutcome: cached.outcome };
}

/**
 * How far back (in source bars) a window starting on no-trade rows looks for
 * the last close, widening only while every row found is still a filler.
 *
 * R26-D2 (verify): one 50-bar look-back made a filler's price depend on where
 * the read began. Coinbase BTC-USD 1m 2015-01-25 00:00–00:47 read 250 (the
 * provider's previous-bar OPEN) on a chart opened there, but 240 (the last
 * traded close) in the Pine/backtest read of the same bars, which starts 1,500
 * bars earlier for warm-up — and an all-filler look-back passed a raw filler
 * price on as if it were a close. The last stage equals that warm-up, so a
 * chart and its studies agree whenever the engine itself can tell.
 */
export const FILLER_LOOKBACK_BARS: readonly number[] = [50, 300, 1500];

/**
 * The close of the last TRADED (non-filler) source bar before `startMs`, or
 * null when none is found within the bounded look-back (the provider's filler
 * price is then kept as it came). `read` returns the rows of [from, to], or
 * null on failure.
 */
export async function lastTradedCloseBefore(startMs: number, stepMs: number,
  read: (fromMs: number, toMs: number) => Promise<readonly Candle[] | null>): Promise<number | null> {
  let to = startMs - 1;
  for (const bars of FILLER_LOOKBACK_BARS) {
    const from = startMs - bars * stepMs;
    const rows = await read(from, to);
    if (rows === null) return null;
    for (let i = rows.length - 1; i >= 0; i--) {
      const row = rows[i]!;
      if (row.openTime < startMs && !isEmptyIntervalFiller(row)) return row.close;
    }
    to = from - 1;
  }
  return null;
}

/**
 * R25 data-3 (lead decision): a no-trade FILLER row keeps its place — the bar
 * count is the venue's — but its PRICE is the previous served bar's CLOSE.
 *
 * Coinbase fills a no-trade interval with the PREVIOUS BAR'S OPEN, not its
 * close (1m BTC-USD 10:31 O 45,176.42 C 45,125.94 → fillers 10:32–10:34 read
 * 45,176.42), so a quiet stretch showed a price that never traded there and
 * the tab's change (taken from the last bar) read −2.54 % against a true
 * −2.65 %. This rewrites only the filler rows' one price, to the last close
 * before them; nothing is added, removed or interpolated, and volume stays 0.
 * `previousClose` is the close before the first row (null: unknown — a leading
 * filler then keeps the provider's price).
 */
export function normalizeEmptyIntervalPrices<T extends Candle>(rows: readonly T[], previousClose: number | null): T[] {
  let last = previousClose;
  return rows.map((row) => {
    if (isEmptyIntervalFiller(row)) {
      if (last === null) { last = row.close; return row; }
      const price = last;
      return { ...row, open: price, high: price, low: price, close: price };
    }
    last = row.close;
    return row;
  });
}

/**
 * How many closed bars of [startMs, endMs] are missing.
 *
 * DATA-06: a market with a weekly session (OANDA FX/metals: Sunday evening to
 * Friday afternoon New York) has no bars while it is closed, so those slots
 * are not missing. EUR/USD daily said "15 missing of 50" because every
 * weekend day was counted. With a calendar session, only slots that overlap
 * the declared session count, walked on the provider's own bar grid (the
 * spacing between the bars it returned — OANDA's daily bar opens at 17:00
 * New York, not on a UTC midnight). A slot must fit inside a gap by half a
 * step, so a DST hour does not invent a bar. 24x7 markets keep the plain
 * count. U.S. equities never reach here: their adapter counts against the
 * exchange calendar, holidays included (`expectedEquityBars`).
 */
export function candleCompleteness(rows: readonly Candle[], startMs: number, endMs: number,
  stepMs: number, truncated: boolean, limitation?: string, sessions?: SessionModel,
  now: number = Date.now(),
  /** R25: intervals the provider reported with no trades — not bars, and not missing either. */
  noTradeOpens: readonly number[] = []): CandleCompleteness {
  const closedEnd = Math.min(endMs, now - stepMs);
  const opens = [...new Set([...rows.filter((row) => row.openTime >= startMs && row.openTime <= closedEnd &&
      !shortOfSourceBars(row)).map((row) => row.openTime),
    ...noTradeOpens.filter((open) => open >= startMs && open <= closedEnd)])].sort((a, b) => a - b);
  const present = opens.length;
  let missingBars: number;
  if (!sessions || sessions.kind === "continuous") {
    /*
     * R25 finish-2 note 7: counted from the first bar SLOT inside the window.
     * The route's window start (`to − (limit − 1) × step`) is not on the bar
     * grid, so the slot before it was expected while the bar in it was not
     * counted as present — every answer said `missingBars: 1` with no gap.
     */
    const firstSlot = Math.ceil(startMs / stepMs) * stepMs;
    const expected = closedEnd < firstSlot ? 0 : Math.floor((closedEnd - firstSlot) / stepMs) + 1;
    missingBars = Math.max(0, expected - present);
  } else {
    const open = (slot: number) => weeklySessionOverlaps(sessions, slot, stepMs);
    const half = stepMs / 2;
    missingBars = 0;
    if (present === 0) {
      for (let slot = startMs; slot <= closedEnd; slot += stepMs) if (open(slot)) missingBars += 1;
    } else {
      for (let slot = opens[0]! - stepMs; slot >= startMs; slot -= stepMs) if (open(slot)) missingBars += 1;
      for (let index = 1; index < present; index += 1) {
        for (let slot = opens[index - 1]! + stepMs; slot < opens[index]! - half; slot += stepMs) if (open(slot)) missingBars += 1;
      }
      for (let slot = opens[present - 1]! + stepMs; slot <= closedEnd; slot += stepMs) if (open(slot)) missingBars += 1;
    }
  }
  // The weekly model has no holiday calendar (OANDA publishes none): a day the
  // provider did not trade inside the declared week (25 Dec, 1 Jan, a metals
  // U.S.-holiday early close; backtests pack these, RESBT-04) is counted
  // missing. Said whenever a session market reports a gap, so it is not read as
  // an outage on its own.
  const holidayNote = sessions && sessions.kind !== "continuous" && missingBars > 0
    ? (sessions.calendarId === "OANDA_METALS_WEEK" ? METALS_HOLIDAY_LIMITATION : HOLIDAY_LIMITATION) : undefined;
  const said = [limitation, holidayNote].filter(Boolean).join(" ");
  return { complete: missingBars === 0, missingBars, truncated,
    ...(said ? { limitation: said } : {}) };
}

/**
 * Missing calendar bars: closed periods of the window with no daily bar at
 * all. A closed period built from fewer daily bars than it has trading days
 * (review F1: `expectedSourceBarCount`) is drawn but counted as partial and
 * said in words. Holidays and closures are not trading days, so a holiday
 * week is whole.
 */
export function calendarCompleteness(rows: readonly Candle[], startMs: number, endMs: number,
  plan: ResolutionPlan, calendar: CalendarConvention, truncated: boolean, limitation?: string,
  now: number = Date.now()): CandleCompleteness {
  const byOpen = new Map(rows.map((row) => [row.openTime, row as Candle & FoldCounts]));
  const closedEnd = Math.min(endMs, now);
  let missingBars = 0;
  let partialBars = 0;
  let period = calendarPeriod(startMs, plan, calendar);
  if (period.startTime < startMs) period = calendarPeriod(period.closeTime + 1, plan, calendar);
  while (period.closeTime < closedEnd) {
    const bar = byOpen.get(period.openTime);
    if (!bar) missingBars += 1;
    else if (bar.expectedSourceBarCount !== undefined && (bar.sourceBarCount ?? 0) < bar.expectedSourceBarCount) partialBars += 1;
    period = calendarPeriod(period.closeTime + 1, plan, calendar);
  }
  const partialNote = partialBars > 0
    ? `${partialBars} finished ${partialBars === 1 ? "bar is" : "bars are"} built from fewer daily bars than ` +
      "the period has trading days; each is marked on the chart." : undefined;
  const said = [limitation, partialNote].filter(Boolean).join(" ");
  return { complete: missingBars === 0 && partialBars === 0, missingBars, truncated,
    ...(partialBars > 0 ? { partialBars } : {}), ...(said ? { limitation: said } : {}) };
}
type FoldCounts = { sourceBarCount?: number; expectedSourceBarCount?: number };

/** Why a weekly-session market's missing-bar count may include a market holiday. */
export const HOLIDAY_LIMITATION = "Counted against the weekly trading hours, which list no holidays: "
  + "a day the provider did not trade (such as 25 December or 1 January) is counted as missing.";
/** The same for OANDA metals, which also stop early or close on U.S. market holidays (RESBT-04). */
export const METALS_HOLIDAY_LIMITATION = "Counted against the weekly trading hours, which list no holidays: "
  + "hours the provider did not trade (a U.S. holiday's early close or closed day, such as Good Friday or "
  + "25 December) are counted as missing.";

/**
 * `now` is injectable for the same reason every other clock-reading route
 * here makes it so: search classifies a dated future as live, expiring or
 * expired against the present, and a test that reads the real clock stops
 * holding the day its fixture contract expires.
 */
export function marketCatalogRoutesFor(
  registry: ProviderRegistry, options: { now?: () => number } = {},
): (app: FastifyInstance) => Promise<void> {
  return (app) => registerMarketCatalogRoutes(app, registry, options.now ?? Date.now);
}

export async function marketCatalogRoutes(app: FastifyInstance): Promise<void> {
  return registerMarketCatalogRoutes(app, providerRegistry);
}

/**
 * JOURNEYS-C: a market's NAME reaches its codes. "gold" found nothing while
 * "XAU" found 22 rows, because search compared only symbols and asset codes.
 *
 * Matching only, never identity: a row found through "gold" keeps its own
 * code and type, so an OKX perpetual on gold still reads "perpetual crypto".
 * Each alias says which rows it may reach. Commodity codes never match a
 * crypto SPOT row (Gate.io's `SI` token is not silver; a spot token named
 * XAU would not be gold). Index names reach only index-class rows (Kraken's
 * and Coinbase's `SPX` is a meme token, not the S&P 500).
 */
interface NameAlias { bases: readonly string[]; reach: "not_crypto_spot" | "index_class" }
const COMMODITY = (...bases: string[]): NameAlias => ({ bases, reach: "not_crypto_spot" });
const INDEX = (...bases: string[]): NameAlias => ({ bases, reach: "index_class" });
const NAME_ALIASES: Readonly<Record<string, NameAlias>> = Object.freeze({
  GOLD: COMMODITY("XAU", "GC"),
  SILVER: COMMODITY("XAG", "SI"),
  PLATINUM: COMMODITY("XPT"),
  PALLADIUM: COMMODITY("XPD"),
  COPPER: COMMODITY("XCU", "HG"),
  // DERIV-01: the codes also match a venue contract's `underlyingReference
  // .underlyingSymbol` (Coinbase Derivatives GOL → XAU, NOL → OIL, US5 →
  // US500; Kraken PF_WTIOILUSD → WTI).
  OIL: COMMODITY("CL", "OIL", "WTI", "BRENT"), CRUDE: COMMODITY("CL", "OIL", "WTI", "BRENT"),
  CRUDEOIL: COMMODITY("CL", "OIL", "WTI", "BRENT"), WTI: COMMODITY("CL", "WTI"), BRENT: COMMODITY("BRENT"),
  NATURALGAS: COMMODITY("NG", "NATGAS"), NATGAS: COMMODITY("NG", "NATGAS"),
  SP500: INDEX("SPX", "ES", "US500"), SANDP500: INDEX("SPX", "ES", "US500"), SNP500: INDEX("SPX", "ES", "US500"),
  NASDAQ: INDEX("NDX", "NQ"), NASDAQ100: INDEX("NDX", "NQ"),
  DOW: INDEX("DJI", "YM"), DOWJONES: INDEX("DJI", "YM"), DJIA: INDEX("DJI", "YM"),
});

/** The codes a typed market name stands for, and which rows it may reach; null for no name. */
export function nameAliasFor(term: string): NameAlias | null {
  const key = term.toUpperCase().replace(/&/g, "AND").replace(/[^A-Z0-9]/g, "");
  return NAME_ALIASES[key] ?? null;
}

/** Whether a row is one the alias may reach (see `NAME_ALIASES`). */
export function aliasReaches(alias: NameAlias, item: { identity: { baseAsset: string; assetClass: string; instrumentType: string };
  underlyingReference?: { underlyingSymbol: string } }): boolean {
  const codes = [item.identity.baseAsset, item.underlyingReference?.underlyingSymbol ?? ""].map((code) => code.toUpperCase());
  if (!codes.some((code) => alias.bases.includes(code))) return false;
  if (alias.reach === "index_class") return item.identity.assetClass === "index";
  return !(item.identity.assetClass === "crypto" && item.identity.instrumentType === "spot");
}

/*
 * OWNER17 UX-01: a market's NAME finds it. "Apple" and "Solana" found nothing
 * while AAPL and SOL did, because rows carried no name: the adapters dropped
 * the names their catalogue responses already hold (`listing.name`).
 *
 * Matching is by word prefix, case-insensitive: "apple", "Apple Inc", "sol".
 * A crypto venue whose catalogue names nothing (Kraken, Coinbase, Binance)
 * borrows the name of the SAME crypto base code only when every crypto spot
 * catalogue that names that code agrees on it. Never across asset classes
 * (Gate.io's `SI` token is not silver), never for a stock from another venue,
 * never for a contract that tracks a traditional underlying. Identity is
 * untouched: a row found by name keeps its own venue, code and type.
 */
/** Review F5: the quotes a reader means first (the dialog's own order, `rankSearchResults`). */
const MAINSTREAM_QUOTES = ["USDT", "USDC", "FDUSD", "USD", "EUR", "BTC", "ETH", "BNB"];
const quoteRank = (quote: string): number => {
  const at = MAINSTREAM_QUOTES.indexOf(quote.toUpperCase());
  return at < 0 ? MAINSTREAM_QUOTES.length : at;
};

export function normalizedName(text: string): string {
  return text.toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, " ").trim();
}

/**
 * 0 the whole name, 1 its first word(s), 2 a prefix of it, 3 a later word's
 * prefix; null no match. Review F1: a stock or fund's legal suffix is not part
 * of what a reader types — "Apple" IS "Apple Inc. Common Stock" — so for a
 * `security` its first words count as the whole name, and Apple the company
 * leads Gate.io's AAPLG token named just "Apple" (ties go to code A–Z).
 */
export function nameMatch(name: string | undefined, term: string, security = false): number | null {
  if (!name || term.length < 2) return null;
  const words = normalizedName(name);
  if (words === term) return 0;
  if (words.startsWith(`${term} `)) return security ? 0 : 1;
  if (words.startsWith(term)) return 2;
  return words.includes(` ${term}`) ? 3 : null;
}

type NamedRow = Pick<CanonicalInstrument, "identity" | "listing" | "underlyingReference">;
const isSecurity = (item: NamedRow): boolean =>
  item.identity.instrumentType === "stock" || item.identity.instrumentType === "etf";
const cryptoNameKey = (item: NamedRow): string | null =>
  item.identity.assetClass === "crypto" && !item.underlyingReference
    ? (item.identity.baseAsset.toUpperCase() === "XBT" ? "BTC" : item.identity.baseAsset.toUpperCase()) : null;

/**
 * The name a crypto base code may lend to a venue whose catalogue names
 * nothing (Kraken, Binance, OKX…). Review F2: one catalogue never lends — Gate.io's
 * `AI` is "Sleepless AI" while Coinbase's `AI` is Gensyn — so a code is lent
 * only when at least TWO independent catalogues (distinct venues) name it,
 * and every one of them agrees once spacing and case are set aside
 * ("BitcoinCash" = "Bitcoin Cash"). Anything else leaves the code unnamed.
 */
export const MIN_NAMING_SOURCES = 2;
export function sharedCryptoNames(rows: readonly NamedRow[]): Map<string, string> {
  const squash = (name: string) => normalizedName(name).replace(/ /g, "");
  const seen = new Map<string, { name: string; venues: Set<string>; ambiguous: boolean }>();
  for (const item of rows) {
    const key = cryptoNameKey(item);
    if (!key || item.identity.instrumentType !== "spot" || !item.listing.name) continue;
    const before = seen.get(key);
    if (!before) seen.set(key, { name: item.listing.name, venues: new Set([item.identity.venueId]), ambiguous: false });
    else {
      before.venues.add(item.identity.venueId);
      if (squash(before.name) !== squash(item.listing.name)) before.ambiguous = true;
    }
  }
  return new Map([...seen].filter(([, value]) => !value.ambiguous && value.venues.size >= MIN_NAMING_SOURCES)
    .map(([key, value]) => [key, value.name]));
}

/** The row's own name, or the shared crypto name its base code may borrow. */
export function rowName(item: NamedRow, shared: ReadonlyMap<string, string>): string | undefined {
  if (item.listing.name) return item.listing.name;
  const key = cryptoNameKey(item);
  return key ? shared.get(key) : undefined;
}

async function registerMarketCatalogRoutes(app: FastifyInstance, registry: ProviderRegistry, clock: () => number = Date.now): Promise<void> {
  app.get("/api/market/v1/providers", async () => ({
    contractVersion: MARKET_CONTRACT_VERSION,
    venues: venueRegistry.all(),
    providers: registry.all().map((provider) => ({
      id: provider.id,
      label: provider.label,
      venueIds: provider.venueIds,
      health: registry.health(provider.id),
      healthPolicy: provider.healthPolicy,
      rateLimits: provider.rateLimits,
      access: provider.access,
      documentation: provider.documentation,
      capabilities: {
        catalog: provider.catalog.availability,
        candles: { ...provider.candles.availability, resolutions: provider.candles.resolutions,
          pagination: provider.candles.pagination, stream: provider.candles.stream },
        ticker: { ...provider.ticker.availability, prices: provider.ticker.prices, stream: provider.ticker.stream },
        trades: provider.trades.support === "supported" ? { support: "supported" } : provider.trades,
        orderBook: provider.orderBook.support === "supported" ? { support: "supported" } : provider.orderBook,
        derivativeMetadata: provider.derivativeMetadata.support === "supported"
          ? { support: "supported" } : provider.derivativeMetadata,
        derivatives: provider.derivatives.support === "supported"
          ? { support: "supported", stream: provider.derivatives.stream } : provider.derivatives,
        execution: provider.execution,
      },
    })),
  }));

  app.get("/api/market/v1/instruments", async (req, reply) => {
    const query = req.query as { provider?: string; symbols?: string };
    const requested = query.provider?.trim().toLowerCase();
    const providers = requested && requested !== "all"
      ? [registry.get(requested)].filter((item) => item !== null)
      : [...registry.all()];
    if (providers.length === 0) return reply.code(404).send({ error: "provider is not registered" });
    const symbols = query.symbols?.split(",").map((item) => item.trim().toUpperCase()).filter(Boolean) ?? [];
    if (symbols.length > 100) return reply.code(400).send({ error: "at most 100 provider symbols may be requested" });

    const settled = await Promise.all(providers.map(async (provider) => {
      try {
        const instruments = await registry.call(provider.id, (registered) =>
          symbols.length > 0 ? registered.catalog.metadata(symbols) : registered.catalog.list());
        return { providerId: provider.id, instruments };
      } catch (error) {
        req.log.warn({ providerId: provider.id, err: error }, "provider catalog unavailable");
        return { providerId: provider.id, error: safeError(error) };
      }
    }));
    return {
      contractVersion: MARKET_CONTRACT_VERSION,
      providers: settled.filter((item): item is { providerId: string; instruments: never[] } => "instruments" in item),
      errors: settled.filter((item): item is { providerId: string; error: string } => "error" in item),
    };
  });

  app.get("/api/market/v1/search", async (req) => {
    const query = req.query as { q?: string; venue?: string; quote?: string; type?: string;
      expiry?: string; underlying?: string; limit?: string; assetClass?: string; offset?: string };
    const term = (query.q ?? "").trim().toUpperCase();
    const venue = (query.venue ?? "").trim().toUpperCase();
    const quote = (query.quote ?? "").trim().toUpperCase();
    const type = (query.type ?? "all").trim().toLowerCase();
    const expiry = (query.expiry ?? "live").trim().toLowerCase();
    const underlying = (query.underlying ?? "").trim().toUpperCase();
    /*
     * The asset class the caller is browsing, when it is browsing one.
     *
     * Additive and optional: absent (or empty) it does not participate, so a
     * client that never sends it gets exactly the answer it got before. It
     * exists because the workstation's primary filter is the asset CLASS —
     * "Crypto" spans spot, perpetual and dated crypto futures, which is not a
     * set any single `type=` names — and `identity.assetClass` already carries
     * that fact and is already filtered on for `type=commodity`.
     */
    const assetClass = (query.assetClass ?? "").trim().toLowerCase();
    const allowedTypes = new Set(["all", "spot", "perpetual", "future", "continuous_future", "stock", "etf", "fx_pair", "commodity", "index"]);
    const allowedExpiries = new Set(["all", "live", "30d", "90d", "expired"]);
    const allowedAssetClasses = new Set<string>(ASSET_CLASSES);
    if (!allowedTypes.has(type) || !allowedExpiries.has(expiry) ||
      (assetClass !== "" && !allowedAssetClasses.has(assetClass))) {
      return { contractVersion: MARKET_CONTRACT_VERSION, total: 0, venues: [], quotes: [], results: [],
        errors: [{ providerId: "query", error: "type/expiry/assetClass filter is invalid" }] };
    }
    const limit = Math.min(Math.max(Number(query.limit ?? 60) || 60, 1), 200);
    /*
     * UX-02: the dialog browses the whole catalogue a page at a time. Additive:
     * absent, the answer starts at the first row exactly as before.
     */
    const offset = Math.max(Math.floor(Number(query.offset ?? 0)) || 0, 0);
    /*
     * JOURNEYS-A: the dialog shows every pair as a ticker with no separator
     * (BTCUSD, EURUSD), but providers spell them BTC-USD, EUR_USD or EUR/USD,
     * so typing the ticker the dialog itself prints missed Coinbase and OANDA
     * entirely. Compare a separator-free form of the term with base+quote too.
     * Kraken lists spot bitcoin under its legacy code XBT, so "BTC" never
     * reached Kraken's BTC/USD; for matching only (never identity) XBT is BTC.
     */
    const compactTerm = term.replace(/[^A-Z0-9]/g, "");
    const alias = nameAliasFor(term);
    const searchBase = (item: { identity: { baseAsset: string } }) =>
      (item.identity.baseAsset.toUpperCase() === "XBT" ? "BTC" : item.identity.baseAsset.toUpperCase());
    const compactPair = (item: { identity: { baseAsset: string; quoteAsset: string } }) =>
      `${searchBase(item)}${item.identity.quoteAsset}`.toUpperCase();
    const nameTerm = normalizedName(query.q ?? "");
    // A row's name comes from its own catalogue; a crypto row whose venue
    // names nothing may borrow one the naming catalogues agree on. So a
    // venue-filtered search reads that venue plus the naming catalogues
    // (`namesAssets`: Coinbase, Gate.io) — never the unrelated providers —
    // and their rows and failures are not this answer's.
    const candidates = new Set((venue ? registry.forVenue(venue) : registry.all()).map((provider) => provider.id));
    const reads = registry.all().filter((provider) => candidates.has(provider.id) || provider.catalog.namesAssets === true);
    const everything = await Promise.all(reads.map(async (provider) => {
      if (provider.catalog.availability.support !== "supported") {
        return { providerId: provider.id, instruments: [] as never[], unavailable: provider.catalog.availability.reason };
      }
      try {
        return { providerId: provider.id,
          instruments: await registry.catalog(provider.id) };
      } catch (error) {
        return { providerId: provider.id, instruments: [] as never[], unavailable: safeError(error) };
      }
    }));
    const settled = everything.filter((group) => candidates.has(group.providerId));
    const shared = sharedCryptoNames(everything
      .filter((group) => registry.get(group.providerId)?.catalog.namesAssets === true)
      .flatMap((group) => group.instruments));
    const names = new Map<CanonicalInstrument, string | undefined>();
    const nameOf = (item: CanonicalInstrument): string | undefined => {
      if (!names.has(item)) names.set(item, rowName(item, shared));
      return names.get(item);
    };
    /** The item's base code has a consensus name, and it is exactly what was typed. */
    const consensusNameIs = (item: CanonicalInstrument): boolean => {
      const key = cryptoNameKey(item);
      const agreed = key ? shared.get(key) : undefined;
      return agreed !== undefined && nameTerm.length >= 2 && normalizedName(agreed) === nameTerm;
    };
    const now = clock();
    const results = settled.flatMap((group) => group.instruments).filter((item) => {
      const status = effectiveListingStatus(item, now);
      const maturity = item.derivative.kind === "contract" ? item.derivative.maturity : null;
      const expiryAt = maturity?.kind === "dated" ? Date.parse(maturity.expiresAt) : null;
      if (assetClass && item.identity.assetClass !== assetClass) return false;
      if (type === "commodity" && item.identity.assetClass !== "commodity") return false;
      if (type !== "all" && type !== "commodity" && item.identity.instrumentType !== type) return false;
      if (underlying && item.identity.baseAsset !== underlying) return false;
      if (expiry === "live" && status !== "active") return false;
      if (expiry === "expired" && status !== "delisted") return false;
      if (expiry === "30d" && (expiryAt === null || expiryAt < now || expiryAt > now + 30 * 86_400_000)) return false;
      if (expiry === "90d" && (expiryAt === null || expiryAt < now || expiryAt > now + 90 * 86_400_000)) return false;
      if (quote && item.identity.quoteAsset !== quote) return false;
      if (!term) return true;
      if (alias && aliasReaches(alias, item)) return true;
      if (nameMatch(nameOf(item), nameTerm, isSecurity(item)) !== null) return true;
      return item.listing.providerSymbol.toUpperCase().includes(term) ||
        item.identity.baseAsset.includes(term) || item.identity.quoteAsset.includes(term) ||
        (compactTerm.length >= 2 && (compactPair(item).includes(compactTerm)
          || item.listing.providerSymbol.toUpperCase().replace(/[^A-Z0-9]/g, "").includes(compactTerm)));
    }).sort((a, b) => {
      // DATA-06: a market's own cash price (OANDA XAU/USD for "gold", "XAU",
      // "XAUUSD") leads; GOLD the Barrick stock and the XAU perpetuals stay
      // listed after it, each with its own type.
      //
      // UX-01: then the code — exact ticker, base, ticker prefix — before the
      // name: the whole name, its first word(s), a prefix, a later word.
      // UX-02: an empty query reads ticker A–Z — base, then quote — then
      // venue. Review F5: a typed query's ties go base, then the mainstream
      // quotes, then venue, so the first page of a broad code (BTC) keeps the
      // USDT/USD rows. The listing itself breaks the last tie, so a page
      // boundary is the same on every request.
      const score = (item: typeof a) => {
        if (!term) return 0;
        if (item.identity.instrumentType === "commodity" &&
          ((alias !== null && aliasReaches(alias, item)) || item.identity.baseAsset === term || compactPair(item) === compactTerm)) return -1;
        if (item.listing.providerSymbol.toUpperCase() === term) return 0;
        if (item.identity.baseAsset === term || searchBase(item) === term || compactPair(item) === compactTerm
          || (alias !== null && aliasReaches(alias, item))) return 1;
        if (item.listing.providerSymbol.toUpperCase().startsWith(term)) return 2;
        // OWNER17 POLISH-01: "Solana" IS SOL. A crypto base code whose name
        // the naming catalogues agree on (`sharedCryptoNames`) and which
        // equals the typed name leads the name tier, ahead of a company whose
        // name merely starts with it (HSDT, "Solana Company Class A Common
        // Stock"). Data, not a list: a code named by one catalogue only
        // (Gate.io's AAPLG "Apple") stays level with Apple the company.
        if (consensusNameIs(item)) return 3;
        const named = nameMatch(nameOf(item), nameTerm, isSecurity(item));
        return named === null ? 8 : 4 + named;
      };
      return score(a) - score(b) || a.identity.baseAsset.localeCompare(b.identity.baseAsset) ||
        (term ? quoteRank(a.identity.quoteAsset) - quoteRank(b.identity.quoteAsset) : 0) ||
        a.identity.quoteAsset.localeCompare(b.identity.quoteAsset) ||
        a.identity.venueId.localeCompare(b.identity.venueId) ||
        a.listing.providerSymbol.localeCompare(b.listing.providerSymbol) ||
        a.identity.canonicalId.localeCompare(b.identity.canonicalId);
    });
    return {
      contractVersion: MARKET_CONTRACT_VERSION,
      total: results.length,
      offset,
      nextOffset: offset + limit < results.length ? offset + limit : null,
      venues: venueRegistry.all().map(({ id, label }) => ({ id, label })),
      quotes: [...new Set(results.map((item) => item.identity.quoteAsset))].sort(),
      results: results.slice(offset, offset + limit).map((item) => ({
        symbol: item.listing.providerSymbol,
        ...(nameOf(item) ? { name: nameOf(item) } : {}),
        canonicalId: item.identity.canonicalId, providerId: item.listing.providerId,
        providerSymbol: item.listing.providerSymbol, venueId: item.identity.venueId,
        baseAsset: item.identity.baseAsset, quoteAsset: item.identity.quoteAsset,
        settlementAsset: item.identity.settlementAsset, instrumentType: item.identity.instrumentType,
        series: item.identity.series, status: effectiveListingStatus(item, now), tracked: true,
        currency: item.currency, sessions: item.sessions, equity: item.equity, fx: item.fx,
        futures: item.futures, referenceIndex: item.referenceIndex,
        ...(item.underlyingReference ? { underlyingReference: item.underlyingReference } : {}),
        derivative: item.derivative, prices: item.prices, events: item.events, execution: item.execution,
        screener: { category: workstationCategory(item.identity.instrumentType, item.identity.assetClass),
          fields: screenerFieldsFor(item) },
      })),
      errors: settled.filter((item) => item.unavailable).map((item) =>
        ({ providerId: item.providerId, error: item.unavailable })),
    };
  });

  app.get("/api/market/v1/candles/:canonicalId", async (req, reply) => {
    const { canonicalId } = req.params as { canonicalId: string };
    const query = req.query as { interval?: string; from?: string; to?: string; limit?: string; format?: string;
      adjustment?: string; session?: string; feed?: string; purpose?: string; priceBasis?: string;
      continuousAdjustment?: string; rollSchedule?: string };
    const requestedInterval = query.interval ?? "";
    if (!parseResolution(requestedInterval)) return reply.code(400).send({ error: "a canonical interval is required" });
    // An explicit limit above the account bound is a client error (as on /api/symbols/:symbol/candles), not clamped.
    if (query.limit !== undefined && Number(query.limit) > 200_000) {
      return reply.code(400).send({ error: "limit must be 1..200000" });
    }
    const limit = Math.min(Math.max(Number(query.limit ?? 1000) || 1000, 1), 200_000);
    let mapping;
    try { mapping = await resolveCanonical(registry, canonicalId); }
    catch (error) {
      if (error instanceof ProviderUnavailableError) {
        return reply.code(422).send({ error: error.reason, unavailable: { kind: error.kind, reason: error.reason } });
      }
      return reply.code(502).send({ error: safeError(error) });
    }
    if (!mapping) return reply.code(404).send({ error: "canonical instrument is not available" });
    const provider = registry.get(mapping.providerId)!;
    const purpose = query.purpose ?? "chart";
    if (purpose !== "chart" && purpose !== "study" && purpose !== "alert" && purpose !== "execution" && purpose !== "backtest") {
      return reply.code(400).send({ error: "purpose must be chart, study, backtest, alert or execution" });
    }
    try {
      if (mapping.instrument.fx || mapping.instrument.derivative.kind === "continuous_series" || mapping.instrument.referenceIndex) {
        assertTraditionalResearchSemantics(mapping.instrument, { purpose: purpose === "study" || purpose === "alert" ? "chart" : purpose,
          priceBasis: query.priceBasis, continuousAdjustment: query.continuousAdjustment,
          rollSchedule: query.rollSchedule });
      }
    } catch (error) {
      if (error instanceof TraditionalMarketSemanticError) return reply.code(error.status).send({ error: error.message });
      throw error;
    }
    const plan = providerResolutionPlan(requestedInterval, provider.candles.resolutions);
    if (!plan) {
      return reply.code(422).send({ error: parseResolution(requestedInterval)?.calendar
        ? `${provider.label} publishes no daily bars, so ${requestedInterval} bars cannot be built from them`
        : `${provider.label} cannot serve ${requestedInterval} exactly`,
      supported: provider.candles.resolutions });
    }
    // Calendar bars (owner decision 2026-12-17) need the market's own calendar.
    const calendar = plan.calendar ? calendarConventionFor(mapping.instrument) : null;
    if (plan.calendar && !calendar) return reply.code(422).send({ error: CALENDAR_UNSUPPORTED });
    const endMs = Number(query.to ?? Date.now());
    let requestedStartMs = Number(query.from ?? endMs - (limit - 1) * plan.ms);
    // A calendar window opens with the whole period `from` falls in.
    if (calendar && Number.isFinite(requestedStartMs) && Math.abs(requestedStartMs) <= MAX_EPOCH_MS) {
      requestedStartMs = calendarReadStart(plan, requestedStartMs, calendar);
    }
    let startMs = requestedStartMs;
    /*
     * R20-01 (owner, 2026-12-18, Coinbase BTC/USDT 1W): a chart asks for its
     * pane's 10,000 bars at every interval, and 10,000 WEEKS (or months) of a
     * calendar interval reached back to the 19th century — Coinbase answered
     * HTTP 400 to the pre-1970 start (1W) and the monthly range "needs 667
     * pages; maximum is 512" (1M), so W and M failed while D worked. No
     * provider holds a bar before the Unix epoch, so the read starts there at
     * the earliest: the same answer, "every bar there is", that a 10,000-bar
     * daily request already gets. Nothing is truncated by this. Only a start
     * DERIVED from the bar count is floored: an explicit `from` is the
     * caller's own range and is still validated (and refused) as given.
     */
    if (query.from === undefined && Number.isFinite(startMs) && startMs < 0
      && Number.isFinite(endMs) && endMs >= 0) startMs = 0;
    // Finite is not enough: past the Date range (|t| > 8.64e15) `from += step`
    // stops advancing in float arithmetic and a provider's page loop
    // (`klineWindows`) never ends, whatever the bar bound below says.
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || startMs > endMs ||
      Math.abs(startMs) > MAX_EPOCH_MS || Math.abs(endMs) > MAX_EPOCH_MS) {
      return reply.code(400).send({ error: "from/to must be a valid ascending epoch-millisecond range" });
    }
    // F2 (`canonicalCandleSource`): regular-session stock buckets anchored to the 09:30 open.
    const { sessionFold, source } = canonicalCandleSource(provider, mapping.instrument, plan, query.session);
    const sourceMs = INTERVAL_MS[source];
    const maximumBars = provider.candles.pagination.maximumBars;
    let truncated = false;
    if (maximumBars !== undefined) {
      const earliest = endMs - (maximumBars - 1) * sourceMs;
      if (startMs < earliest) { startMs = earliest; truncated = true; }
    }
    /*
     * The same account bound as backfill/ensure (`routes/data.ts`), counted in
     * the SOURCE bars the provider is asked for. `limit` only slices AFTER the
     * fetch, and a derived resolution multiplies the span by its factor, so
     * without this `from=0&limit=10` (or `interval=1439m&limit=200000`) made the
     * server page years of 1m bars into memory; a span this wide also bypasses
     * the candle cache. Clamped to the newest bars after the provider's own
     * `maximumBars`, so the tighter of the two wins, and reported as truncated.
     * Every account alike (ACCT-A), as in `routes/data.ts`.
     */
    let historyLimit: string | undefined;
    if (Math.floor((endMs - startMs) / sourceMs) + 1 > MAX_HISTORY_BARS) {
      const n = (v: number) => v.toLocaleString("en-US");
      const asked = Math.floor((endMs - requestedStartMs) / sourceMs) + 1;
      startMs = endMs - (MAX_HISTORY_BARS - 1) * sourceMs;
      truncated = true;
      const native = !sessionFold && plan.native;
      historyLimit = `${requestedInterval}${native ? "" : ` is built from ${source} bars and this`} request ` +
        `covered about ${n(asked)} ${source} bars; an account may load at most ${n(MAX_HISTORY_BARS)} ` +
        `${source} bars at a time, so only the most recent were returned.`;
    }
    // A read that still bypasses the cache holds one of the shared history slots;
    // ordinary chart windows (cache-sized) are never gated.
    const admitted = registry.candleCache.bypasses(startMs, endMs, sourceMs)
      // R25: a chart pane over the caps waits its turn (bounded) rather than taking a 429 and retrying.
      ? await admitHistoryRequest.waiting(req, reply) : { ok: true as const, release: () => {} };
    if (!admitted.ok) return reply;
    const controller = new AbortController();
    const abort = () => controller.abort();
    req.raw.once("aborted", abort);
    try {
      if (mapping.instrument.equity) {
        if (!provider.equities) return reply.code(422).send({ error: "equity semantics are unavailable" });
        const adjustment = (query.adjustment ?? provider.equities.defaultAdjustment) as EquityAdjustmentMode;
        const session = (query.session ?? provider.equities.defaultSession) as EquitySessionMode;
        if (!provider.equities.adjustmentModes.includes(adjustment) || !provider.equities.sessionModes.includes(session)) {
          return reply.code(400).send({ error: "invalid equity adjustment/session mode" });
        }
        /*
         * OWNER17 CH-01: a chart, study, alert or execution read anchors an
         * adjusted series at today, so every window of one chart is on one
         * scale. A `backtest` read (a result page drawing a run's own bars)
         * keeps the window's anchor, which is what the engine reads
         * (`readSessionWindow`); it was refused outright before, which left an
         * equity backtest's result page without its chart.
         */
        const adjustThrough = purpose === "backtest" ? undefined : chartAdjustmentAnchor();
        try { assertEquityPricePurpose(adjustment, purpose, session); }
        catch (error) {
          if (error instanceof EquitySemanticError) return reply.code(error.status).send({ error: error.message });
          throw error;
        }
        let read;
        try {
          read = await readCanonicalBars(registry, { canonicalId, mapping, plan, sessionFold, source,
            startMs, requestedStartMs, endMs, equity: { adjustment, session, feed: query.feed ?? "iex",
              ...(adjustThrough !== undefined ? { adjustThrough } : {}) },
            signal: controller.signal });
        } catch (error) {
          // An adjusted chart across a split the provider marks incomplete (review H2).
          if (error instanceof EquitySemanticError) return reply.code(error.status).send({ error: error.message });
          throw error;
        }
        const dataset = read.dataset!;
        const named = read.rows.slice(-limit);
        const semantics = { adjustmentMode: dataset.adjustmentMode, sessionMode: dataset.sessionMode,
          phasesIncluded: dataset.phasesIncluded, feed: dataset.feed,
          executionCompatible: dataset.executionCompatible, studies: dataset.studies,
          corporateActionIds: dataset.corporateActionIds,
          ...(dataset.adjustedThrough ? { adjustedThrough: dataset.adjustedThrough } : {}),
          completeness: dataset.completeness,
          ...(historyLimit ? { historyLimit: { truncated: true, note: historyLimit } } : {}) };
        return query.format === "compact"
          ? { ...compact(named, canonicalId, requestedInterval), marketData: semantics }
          : { symbol: canonicalId, interval: requestedInterval, bars: named, marketData: semantics };
      }
      // Through the candle cache (B-08), in `readCanonicalBars`.
      const read = await readCanonicalBars(registry, { canonicalId, mapping, plan, sessionFold, source,
        startMs, requestedStartMs, endMs, signal: controller.signal });
      reply.header("x-candle-cache", read.cacheOutcome);
      const named = read.rows.slice(-limit);
      // Completeness is judged over the window the response can hold: `limit`
      // bars of the requested resolution ending at `to`. A from=0&limit=5
      // request is not "199,995 bars missing" — those bars were never asked for.
      const windowStartMs = Math.max(requestedStartMs, startMs, endMs - (limit - 1) * plan.ms);
      const completeness = { ...(calendar
        ? calendarCompleteness(named, windowStartMs, endMs, plan, calendar, truncated, provider.candles.pagination.limitation)
        : candleCompleteness(named, windowStartMs, endMs, plan.ms,
          truncated, provider.candles.pagination.limitation, mapping.instrument.sessions, Date.now(), read.noTradeOpens)),
      ...(historyLimit ? { note: historyLimit } : {}) };
      const traditional = mapping.instrument.fx ? { priceBasis: query.priceBasis, marketStructure: "otc_provider_quote",
        spreadIncluded: query.priceBasis === "bid" || query.priceBasis === "ask", providerHours: mapping.instrument.sessions,
        rollover: mapping.instrument.fx.rollover }
        : mapping.instrument.derivative.kind === "continuous_series" ? { directlyTradable: false,
          rollSchedule: query.rollSchedule, adjustment: query.continuousAdjustment,
          methodology: mapping.instrument.derivative } : mapping.instrument.futures ? { contract: mapping.instrument.futures } : undefined;
      return query.format === "compact" ? { ...compact(named, canonicalId, requestedInterval, completeness, read.noTradeOpens), marketData: traditional }
        : { symbol: canonicalId, interval: requestedInterval, bars: named, completeness, marketData: traditional };
    } catch (error) {
      req.log.warn({ providerId: provider.id, err: error }, "provider candles unavailable");
      // X-08: "not available from this location" / "needs your connection" is
      // a fact about this installation, said typed, not a 502 fault.
      if (error instanceof ProviderUnavailableError) {
        return reply.code(422).send({ error: error.reason, providerId: provider.id,
          unavailable: { kind: error.kind, reason: error.reason } });
      }
      // A range the caller asked for that cannot be paged is a client error, not a provider fault.
      if (error instanceof CandleRangeTooLargeError) {
        return reply.code(400).send({ error: `${error.message}. Ask for a shorter range (a smaller limit, or from/to closer together) or a larger interval.` });
      }
      return reply.code(502).send({ error: safeError(error), providerId: provider.id,
        health: registry.health(provider.id) });
    } finally { req.raw.off("aborted", abort); admitted.release(); }
  });

  app.get("/api/market/v1/instrument/:canonicalId", async (req, reply) => {
    const { canonicalId } = req.params as { canonicalId: string };
    try {
      const mapping = await resolveCanonical(registry, canonicalId);
      if (!mapping) return reply.code(404).send({ error: "canonical instrument is not available" });
      return { contractVersion: MARKET_CONTRACT_VERSION, providerId: mapping.providerId,
        providerSymbol: mapping.providerSymbol, instrument: mapping.instrument };
    } catch (error) {
      // R22: a location refusal is a fact about this installation, said typed (X-08), as the candles route does.
      if (error instanceof ProviderUnavailableError) {
        // R23 G1: a caller that only needs catalogue facts for display (the price-tick store, for every
        // watchlist row) opts in (`refusal=body`) to receive the recognised refusal as a 200 with the same
        // typed reason — as /api/symbols/tickers does (R22-01) — so an expected refusal is not a red
        // network error on every chart load. Any other caller keeps the typed 422.
        const unavailable = { kind: error.kind, reason: error.reason };
        if ((req.query as { refusal?: string }).refusal === "body") return reply.code(200).send({ unavailable });
        return reply.code(422).send({ error: error.reason, unavailable });
      }
      return reply.code(502).send({ error: safeError(error) });
    }
  });

  app.get("/api/market/v1/corporate-actions/:canonicalId", async (req, reply) => {
    const { canonicalId } = req.params as { canonicalId: string };
    const query = req.query as { start?: string; end?: string };
    let mapping;
    try { mapping = await resolveCanonical(registry, canonicalId); }
    catch (error) { return reply.code(502).send({ error: safeError(error) }); }
    if (!mapping) return reply.code(404).send({ error: "canonical instrument is not available" });
    const provider = registry.get(mapping.providerId)!;
    if (!mapping.instrument.equity || !provider.equities) {
      return reply.code(422).send({ error: "instrument has no corporate-action contract" });
    }
    const startDate = query.start ?? new Date(Date.now() - 366 * 86_400_000).toISOString().slice(0, 10);
    const endDate = query.end ?? new Date().toISOString().slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate) || !/^\d{4}-\d{2}-\d{2}$/.test(endDate) || startDate > endDate) {
      return reply.code(400).send({ error: "start/end must be ascending YYYY-MM-DD dates" });
    }
    try {
      const actions = await registry.call(provider.id, (registered) => registered.equities!.corporateActions({
        instrument: mapping.instrument, startDate, endDate,
      }));
      return { contractVersion: MARKET_CONTRACT_VERSION, canonicalId, providerId: provider.id,
        dataQuality: "complete", actions };
    } catch (error) { return reply.code(502).send({ error: safeError(error), providerId: provider.id }); }
  });

  app.get("/api/market/v1/screener", async (req, reply) => {
    const query = req.query as { type?: string; session?: string; adjustment?: string };
    const type = query.type ?? "stock";
    const session = query.session ?? "regular";
    const adjustment = query.adjustment ?? "raw";
    if (type !== "stock" && type !== "etf") return reply.code(400).send({ error: "type must be stock or etf" });
    if (session !== "regular" || adjustment !== "raw") {
      return reply.code(422).send({ error: "equity screener studies are regular-session/raw-only in X4" });
    }
    const providers = registry.all().filter((provider) => provider.equities);
    const settled = await Promise.all(providers.map(async (provider) => {
      try {
        const instruments = (await registry.catalog(provider.id))
          .filter((item) => item.identity.instrumentType === type);
        const observations = instruments.length > 0
          ? await registry.call(provider.id, (item) => item.ticker.fetch(instruments.map((instrument) => instrument.listing.providerSymbol)))
          : [];
        const byId = new Map(observations.map((item) => [item.canonicalInstrumentId, item]));
        return { providerId: provider.id, rows: instruments.map((instrument) => ({
          canonicalId: instrument.identity.canonicalId, symbol: instrument.listing.providerSymbol,
          venueId: instrument.identity.venueId, instrumentType: instrument.identity.instrumentType,
          last: byId.get(instrument.identity.canonicalId)?.values.last ?? null,
          listingStatus: effectiveListingStatus(instrument), session: "regular", adjustment: "raw",
          feed: instrument.equity!.marketData.defaultFeed,
          feedDelaySeconds: instrument.equity!.marketData.feedDelaySeconds,
        })) };
      } catch (error) { return { providerId: provider.id, error: safeError(error) }; }
    }));
    return { contractVersion: MARKET_CONTRACT_VERSION, category: type, session: "regular", adjustment: "raw",
      columns: ["symbol", "venue", "last", "listing_status", "feed_delay"],
      rows: settled.flatMap((item) => "rows" in item ? item.rows : []),
      errors: settled.filter((item) => "error" in item) };
  });

  app.get("/api/market/v1/screener/schema", async (req, reply) => {
    const category = String((req.query as { category?: string }).category ?? "crypto_spot") as WorkstationCategory;
    const fields = SCREENER_FIELDS[category];
    if (!fields) return reply.code(400).send({ error: `unknown screener category: ${category}` });
    return { contractVersion: MARKET_CONTRACT_VERSION, category, fields,
      note: "Only fields with valid data semantics for this market category are exposed." };
  });

  app.get("/api/market/v1/stream/:canonicalId", async (req, reply) => {
    const { canonicalId } = req.params as { canonicalId: string };
    const query = req.query as { kind?: SpotStreamKind; interval?: string };
    if (query.kind !== "ticker" && query.kind !== "candle") {
      return reply.code(400).send({ error: "kind must be ticker or candle" });
    }
    // Keyed providers (Alpaca IEX, OANDA practice) stream through this server: see marketLive.ts.
    const relayed = await liveStreamDescriptor(canonicalId, query.kind, query.interval, registry);
    if (relayed) return reply.code(relayed.code).send(relayed.body);
    let mapping;
    try { mapping = await resolveCanonical(registry, canonicalId); }
    catch (error) { return reply.code(502).send({ error: safeError(error) }); }
    if (!mapping) return reply.code(404).send({ error: "canonical instrument is not available" });
    const provider = registry.get(mapping.providerId)!;
    const contract = query.kind === "ticker" ? provider.ticker.stream : provider.candles.stream;
    if (contract.support !== "supported") return reply.code(422).send({ error: contract.reason });
    let interval: Interval = "1m";
    if (query.kind === "candle") {
      const requested = query.interval ?? "";
      if (!provider.candles.resolutions.includes(requested as Interval) ||
        !(contract.resolutions ?? provider.candles.resolutions).includes(requested as Interval)) {
        return reply.code(422).send({ error: `${provider.label} has no native ${requested} candle stream` });
      }
      interval = requested as Interval;
    }
    try {
      const request = await resolveSpotStreamRequest(provider.id, query.kind, mapping.providerSymbol, interval,
        fetch, mapping.instrument.identity.instrumentType as "spot" | "perpetual" | "future");
      return { contractVersion: MARKET_CONTRACT_VERSION, canonicalId, providerId: provider.id,
        providerSymbol: mapping.providerSymbol, interval, request };
    } catch (error) {
      return reply.code(502).send({ error: safeError(error), providerId: provider.id });
    }
  });

  app.get("/api/market/v1/tickers", async (req, reply) => {
    const query = req.query as { instruments?: string };
    const ids = [...new Set((query.instruments ?? "").split(",").map((item) => item.trim()).filter(Boolean))];
    if (ids.length === 0 || ids.length > 100) return reply.code(400).send({ error: "instruments must contain 1..100 canonical ids" });
    const resolved = await Promise.all(ids.map(async (canonicalId) => {
      try { return { canonicalId, mapping: await resolveCanonical(registry, canonicalId), error: null }; }
      catch (error) { return { canonicalId, mapping: null, error: safeError(error) }; }
    }));
    const grouped = new Map<string, { canonicalId: string; providerSymbol: string }[]>();
    for (const item of resolved) {
      if (!item.mapping) continue;
      const group = grouped.get(item.mapping.providerId) ?? [];
      group.push({ canonicalId: item.canonicalId, providerSymbol: item.mapping.providerSymbol });
      grouped.set(item.mapping.providerId, group);
    }
    const settled = await Promise.all([...grouped].map(async ([providerId, items]) => {
      try {
        const observations = await registry.call(providerId, (provider) =>
          provider.ticker.fetch(items.map((item) => item.providerSymbol)));
        const provider = registry.get(providerId)!;
        return { providerId, observations: observations.map((row) => ({ ...row,
          freshness: observationFreshness(row.observedAt, Date.now(), provider.healthPolicy.staleAfterMs) })) };
      } catch (error) { return { providerId, error: safeError(error) }; }
    }));
    return { contractVersion: MARKET_CONTRACT_VERSION,
      providers: settled.filter((item) => "observations" in item),
      errors: [...settled.filter((item) => "error" in item),
        ...resolved.filter((item) => item.error).map((item) => ({
          providerId: registry.forVenue(canonicalVenue(item.canonicalId) ?? "")[0]?.id ?? "unknown",
          error: item.error!,
        }))],
      missing: resolved.filter((item) => !item.mapping).map((item) => item.canonicalId) };
  });

  app.get("/api/market/v1/derivatives/:canonicalId", async (req, reply) => {
    const { canonicalId } = req.params as { canonicalId: string };
    let mapping;
    try { mapping = await resolveCanonical(registry, canonicalId); }
    catch (error) { return reply.code(502).send({ error: safeError(error) }); }
    if (!mapping) return reply.code(404).send({ error: "canonical instrument is not available" });
    if (mapping.instrument.derivative.kind !== "contract") {
      return reply.code(422).send({ error: "instrument is not a derivative contract" });
    }
    const provider = registry.get(mapping.providerId)!;
    if (provider.derivatives.support !== "supported") return reply.code(422).send({ error: provider.derivatives.reason });
    try {
      const observations = await registry.call(provider.id, () => provider.derivatives.support === "supported"
        ? provider.derivatives.snapshot([mapping!.providerSymbol]) : Promise.resolve([]));
      const observation = observations[0] ?? null;
      return { contractVersion: MARKET_CONTRACT_VERSION, instrument: mapping.instrument,
        observation, freshness: observation
          ? observationFreshness(observation.observedAt, Date.now(), provider.healthPolicy.staleAfterMs) : null,
        health: registry.health(provider.id) };
    } catch (error) { return reply.code(502).send({ error: safeError(error), providerId: provider.id }); }
  });

  app.get("/api/market/v1/funding/:canonicalId", async (req, reply) => {
    const { canonicalId } = req.params as { canonicalId: string };
    const query = req.query as { from?: string; to?: string };
    const to = Number(query.to ?? Date.now()), from = Number(query.from ?? to - 30 * 86_400_000);
    if (!Number.isFinite(from) || !Number.isFinite(to) || from > to || to - from > 366 * 86_400_000) {
      return reply.code(400).send({ error: "funding range must be ascending epoch milliseconds and at most 366 days" });
    }
    let mapping;
    try { mapping = await resolveCanonical(registry, canonicalId); }
    catch (error) { return reply.code(502).send({ error: safeError(error) }); }
    if (!mapping) return reply.code(404).send({ error: "canonical instrument is not available" });
    if (mapping.instrument.identity.instrumentType !== "perpetual") {
      return reply.code(422).send({ error: "funding applies only to perpetual contracts" });
    }
    const provider = registry.get(mapping.providerId)!;
    if (provider.derivatives.support !== "supported") return reply.code(422).send({ error: provider.derivatives.reason });
    if (provider.derivatives.fundingHistory.support !== "supported") {
      return reply.code(422).send({ error: provider.derivatives.fundingHistory.reason });
    }
    try { return { contractVersion: MARKET_CONTRACT_VERSION, canonicalId,
      observations: await registry.call(provider.id, () => provider.derivatives.support === "supported" &&
        provider.derivatives.fundingHistory.support === "supported"
        ? provider.derivatives.fundingHistory.fetch(mapping!.providerSymbol, from, to) : Promise.resolve([])) };
    } catch (error) { return reply.code(502).send({ error: safeError(error), providerId: provider.id }); }
  });

  app.get("/api/market/v1/compare", async (req, reply) => {
    const query = req.query as { base?: string; type?: string };
    const base = (query.base ?? "").trim().toUpperCase();
    const type = (query.type ?? "perpetual").trim().toLowerCase();
    if (!/^[A-Z0-9._-]{1,32}$/.test(base) || !["perpetual", "future"].includes(type)) {
      return reply.code(400).send({ error: "base and derivative type are required" });
    }
    const providers = registry.all().filter((provider) => provider.derivatives.support === "supported");
    const settled = await Promise.all(providers.map(async (provider) => {
      try {
        const instruments = (await registry.catalog(provider.id)).filter((item) =>
          item.identity.baseAsset === base && item.identity.instrumentType === type && effectiveListingStatus(item) === "active");
        const derivative = provider.derivatives;
        const observations = derivative.support === "supported"
          ? await registry.call(provider.id, () => derivative.snapshot(instruments.map((item) => item.listing.providerSymbol))) : [];
        return { providerId: provider.id, instruments, observations };
      } catch (error) { return { providerId: provider.id, error: safeError(error) }; }
    }));
    return { contractVersion: MARKET_CONTRACT_VERSION, base, type,
      providers: settled.filter((item) => "instruments" in item), errors: settled.filter((item) => "error" in item) };
  });
}
