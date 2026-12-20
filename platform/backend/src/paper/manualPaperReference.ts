/**
 * The market price a manual PAPER order is simulated at, read from the
 * Platform's OWN market data (the same provider registry and candle cache the
 * chart reads) — or a refusal in words. Never a guess: no bar, an old bar, a
 * closed market, a mid-only FX price or an unreadable source is a refusal, and
 * a refused order is never simulated.
 *
 * Market-data reads only. This module places nothing anywhere.
 */
import type { ProviderRegistry } from "../market/registry";
import { effectiveListingStatus, normalizeCanonicalInstrumentId, type CanonicalInstrument } from "../market/model";
import { ProviderUnavailableError } from "../market/retry";
import { equityCalendarDate, equitySessionPhase } from "../market/usEquities";
import { resolveCanonical } from "../api/routes/marketCatalog";
import {
  MANUAL_PAPER_REFERENCE_MAX_AGE_MS, MANUAL_PAPER_REFERENCE_STEP_MS, MANUAL_PAPER_TYPES,
  type ManualPaperInstrumentType, type ManualPaperReference, type ManualPaperSide,
} from "../engine/manualPaper";

export class ManualPaperRefusal extends Error {
  constructor(message: string, readonly status = 422, readonly code = "paper_refused") {
    super(message);
    this.name = "ManualPaperRefusal";
  }
}

const TYPE_REFUSAL: Record<string, string> = {
  perpetual: "Paper trading simulates spot, stocks/ETFs and FX/metals only. Perpetual contracts (derivatives) are not simulated.",
  future: "Paper trading simulates spot, stocks/ETFs and FX/metals only. Futures contracts (derivatives) are not simulated.",
  continuous_future: "A continuous futures series is a research series, not an orderable instrument.",
  index: "A reference index is a benchmark, not an orderable instrument.",
};

/** The orderable type of a canonical id, or a refusal (unknown id, derivative, index). */
export function manualPaperInstrumentType(raw: string): { canonicalId: string; type: ManualPaperInstrumentType } {
  const canonicalId = normalizeCanonicalInstrumentId(raw);
  if (!canonicalId) throw new ManualPaperRefusal("instrument must be a canonical instrument id", 400, "invalid_instrument");
  const type = canonicalId.split(":")[3] ?? "";
  if (!(MANUAL_PAPER_TYPES as readonly string[]).includes(type)) {
    throw new ManualPaperRefusal(TYPE_REFUSAL[type] ?? "This instrument type is not simulated by paper trading.", 422, "type_not_simulated");
  }
  return { canonicalId, type: type as ManualPaperInstrumentType };
}

export interface ManualPaperPricing {
  canonicalId: string;
  type: ManualPaperInstrumentType;
  providerId: string;
  instrument: CanonicalInstrument;
  reference: ManualPaperReference;
}

const READ_WINDOW_MS = 10 * 60_000;

function words(error: unknown): string {
  return error instanceof Error && error.message ? error.message.slice(0, 200) : "provider unavailable";
}

/** Any provider failure is a refusal (no fill on unreadable data), never a 5xx. */
async function guarded<T>(read: () => Promise<T>, what: string): Promise<T> {
  try { return await read(); } catch (error) {
    if (error instanceof ManualPaperRefusal) throw error;
    if (error instanceof ProviderUnavailableError) {
      throw new ManualPaperRefusal(`Market data unavailable: ${error.reason}. No paper order was simulated.`, 422, "data_unavailable");
    }
    throw new ManualPaperRefusal(`${what} could not be read (${words(error)}). No paper order was simulated.`, 422, "data_unavailable");
  }
}

function age(ms: number): string {
  const seconds = Math.round(ms / 1000);
  return seconds < 120 ? `${seconds} s` : `${Math.round(seconds / 60)} min`;
}

/**
 * The reference for one order. `side` matters for FX/metals only (ask for a
 * buy, bid for a sell). `now` is the submission instant.
 */
export async function readManualPaperReference(
  registry: ProviderRegistry, rawInstrument: string, side: ManualPaperSide, now = Date.now(),
): Promise<ManualPaperPricing> {
  const { canonicalId, type } = manualPaperInstrumentType(rawInstrument);
  const mapping = await guarded(() => resolveCanonical(registry, canonicalId), "The market catalogue");
  if (!mapping) throw new ManualPaperRefusal("Unknown instrument: no connected market lists it.", 404, "unknown_instrument");
  const instrument = mapping.instrument;
  const status = effectiveListingStatus(instrument, now);
  if (status !== "active") {
    throw new ManualPaperRefusal(`The listing is ${status}, so no paper order is simulated.`, 422, "listing_inactive");
  }
  const provider = registry.get(mapping.providerId);
  if (!provider || provider.candles.availability.support !== "supported" || !provider.candles.resolutions.includes("1m")) {
    throw new ManualPaperRefusal("This market's data source publishes no 1-minute bars, so no reference price exists.", 422, "no_reference");
  }

  // Stocks/ETFs: the regular session only, by the provider's own calendar.
  let sessionDays: Awaited<ReturnType<NonNullable<typeof provider.equities>["calendar"]["days"]>> | null = null;
  if (type === "stock" || type === "etf") {
    const equities = provider.equities;
    if (!equities) throw new ManualPaperRefusal("This stock/ETF source has no market calendar, so the session cannot be checked.", 422, "no_calendar");
    const date = equityCalendarDate(now);
    sessionDays = await guarded(() => registry.call(provider.id, () => equities.calendar.days(date, date)), "The market calendar");
    if (equitySessionPhase(now, sessionDays) !== "regular") {
      throw new ManualPaperRefusal("The market is closed (paper stock/ETF orders are simulated in the regular session only).", 422, "market_closed");
    }
  }

  const from = now - READ_WINDOW_MS;
  let bar: { openTime: number; price: number } | null = null;
  let basis: ManualPaperReference["basis"] = "last_close";
  const closed = (openTime: number) => openTime + MANUAL_PAPER_REFERENCE_STEP_MS <= now;
  if (type === "fx_pair" || type === "commodity") {
    const bidAsk = provider.candles.bidAsk;
    if (!bidAsk) {
      throw new ManualPaperRefusal("Only mid prices are available for this market; a buy or sell would be priced without its spread, so it is not simulated.", 422, "no_bid_ask");
    }
    basis = side === "BUY" ? "ask_close" : "bid_close";
    const rows = await guarded(() => registry.call(provider.id, (p) =>
      p.candles.bidAsk!(mapping.providerSymbol, "1m", from, now)), "Bid/ask prices");
    const last = rows.filter((row) => closed(row.openTime)).sort((a, b) => a.openTime - b.openTime).at(-1);
    if (last) bar = { openTime: last.openTime, price: side === "BUY" ? last.askClose : last.bidClose };
  } else {
    const read = await guarded(() => registry.candles(provider.id, instrument.identity.venueId, mapping.providerSymbol,
      "1m", from, now), "Price bars");
    const last = read.rows.filter((row) => closed(row.openTime)
      && (sessionDays === null || equitySessionPhase(row.openTime, sessionDays) === "regular"))
      .sort((a, b) => a.openTime - b.openTime).at(-1);
    if (last) bar = { openTime: last.openTime, price: last.close };
  }
  if (!bar) {
    throw new ManualPaperRefusal("No closed 1-minute bar in the last 10 minutes: the data is missing or the market is not trading. No paper order was simulated.", 422, "stale_reference");
  }
  if (!(bar.price > 0) || !Number.isFinite(bar.price)) {
    throw new ManualPaperRefusal("The latest bar carries no usable price. No paper order was simulated.", 422, "no_reference");
  }
  const barCloseAt = bar.openTime + MANUAL_PAPER_REFERENCE_STEP_MS;
  const ageMs = Math.max(0, now - barCloseAt);
  if (ageMs > MANUAL_PAPER_REFERENCE_MAX_AGE_MS) {
    throw new ManualPaperRefusal(`The latest price is ${age(ageMs)} old (paper orders need a bar closed within 3 minutes). No paper order was simulated.`, 422, "stale_reference");
  }
  const feed = instrument.equity ? ` · ${instrument.equity.marketData.defaultFeed.toUpperCase()} feed (${instrument.equity.marketData.feedCoverage === "single_venue" ? "single venue" : "consolidated"})` : "";
  return { canonicalId, type, providerId: provider.id, instrument,
    reference: { price: bar.price, basis, barOpenAt: bar.openTime, barCloseAt, ageMs, source: `${provider.label}${feed}` } };
}
