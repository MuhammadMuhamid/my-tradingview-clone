import type { Candle, Interval } from "../types/market";
import {
  MARKET_CONTRACT_VERSION, UNKNOWN_COMPLIANCE, canonicalInstrumentId, knownNumber, supported,
  unknownNumber, type CanonicalInstrument, type ExecutionCapabilities,
} from "./model";
import type { MarketDataProviderAdapter, ProviderDocumentationSource } from "./provider";
import { ProviderUnavailableError } from "./retry";

const ACCESSED = "2026-09-10";
/** The one-line reasons these rows show as "Needs your connection — <reason>". */
export const OANDA_CONNECTION_REASON = "an OANDA practice account is not connected";
export const IBKR_CONNECTION_REASON = "an IBKR session with exchange data is not connected";
const notConnected = (reason: string) => async (): Promise<never> => {
  throw new ProviderUnavailableError(`Needs your connection — ${reason}`, "not_connected");
};
const no = (reason: string) => ({ support: "unsupported" as const, reason });
const events = (openInterest = false) => ({
  corporateActions: no("not applicable to this instrument type"),
  funding: no("funding is not a canonical market-data event for this instrument"),
  openInterest: openInterest ? { support: "supported" as const, historical: false, stream: true }
    : no("provider adapter does not expose open interest"),
});
const paperDirections = (enabled: boolean): ExecutionCapabilities => ({
  mutationBoundary: "bot_only", availability: { paper: enabled, testnet: false, live: false },
  directions: { long: enabled, short: enabled },
  shortSale: enabled ? { support: "supported", borrowRequired: false, availabilityCheckRequired: false }
    : no("read-only instrument"),
  leverage: no("account margin is provider/account-specific and is never inferred"),
  marginModes: enabled ? ["cross"] : [], reduceOnly: false, positionModes: ["one_way"],
});
const price = (tick: number, qty = 1) => ({ priceTick: knownNumber(tick, "missing tick"),
  quantityLot: knownNumber(qty, "missing lot"), minimumQuantity: knownNumber(qty, "missing minimum"),
  minimumNotional: unknownNumber("provider/account-specific"),
  priceDecimals: unknownNumber("derived presentation only; tick is authoritative"),
  quantityDecimals: { state: "known" as const, value: 0 } });

const OANDA_DOCS: readonly ProviderDocumentationSource[] = Object.freeze([
  { title: "OANDA v20 Instrument", url: "https://developer.oanda.com/rest-live-v20/instrument-df/",
    accessedOn: ACCESSED, covers: ["catalog", "metadata", "candles"], access: "authentication_required",
    limits: ["Candles select midpoint, bid, ask, or combinations; default is midpoint", "Pricing is account-specific OTC dealer data"] },
  { title: "OANDA v20 Pricing", url: "https://developer.oanda.com/rest-live-v20/pricing-ep/",
    accessedOn: ACCESSED, covers: ["ticker", "ticker_stream"], access: "authentication_required",
    limits: ["Prices expose closeout bid/ask and tradeable status; this is not a consolidated FX tape"] },
  { title: "OANDA v20 Order", url: "https://developer.oanda.com/rest-live-v20/order-ep/",
    accessedOn: ACCESSED, covers: ["paper_orders"], access: "authentication_required",
    limits: ["Practice and live REST environments are distinct", "X5 compiles only the practice host"] },
  { title: "OANDA trading hours", url: "https://www.oanda.com/us-en/trading/hours-of-operation/",
    accessedOn: ACCESSED, covers: ["calendar"], access: "public",
    limits: ["Forex trades Sunday-Friday 17:05-16:59 New York time with a daily six-minute break", "Holiday hours can differ"] },
  { title: "OANDA financing fees", url: "https://www.oanda.com/us-en/trading/financing-fees/",
    accessedOn: ACCESSED, covers: ["metadata"], access: "public",
    limits: ["Financing is provider/account/instrument dependent and may include multi-day weekend treatment"] },
]);

/*
 * R24 C: an OANDA FX price's TICK is its display precision, not its pip.
 * OANDA quotes fractional pips — EUR_USD to 0.00001 (displayPrecision 5,
 * pipLocation -4), USD_JPY to 0.001 — so a 0.0001 tick cut every axis, OHLC
 * and quote to four places and refused a valid 1.07143 limit. The pip stays
 * the pip (`fx.pipSize`); without the account's own displayPrecision the
 * standard one-decimal-finer fractional pip is used.
 */
const fractionalPip = (pipSize: number): number => Number((pipSize / 10).toPrecision(1));

function fx(providerId: string, symbol: string, base: string, quote: string, pipSize: number,
  priceTick = fractionalPip(pipSize)): CanonicalInstrument {
  const identity = { canonicalId: "", venueId: "OANDA", assetClass: "fx" as const,
    instrumentType: "fx_pair" as const, baseAsset: base, quoteAsset: quote, settlementAsset: quote,
    series: { kind: "cash" as const } };
  identity.canonicalId = canonicalInstrumentId(identity);
  return { contractVersion: MARKET_CONTRACT_VERSION, identity,
    listing: { providerId, providerSymbol: symbol, status: "active" }, currency: quote,
    precision: { ...price(priceTick), quantityLot: knownNumber(1, "one unit"), minimumQuantity: knownNumber(1, "one unit") },
    derivative: { kind: "none" }, sessions: { kind: "calendar", timezone: "America/New_York",
      calendarId: "OANDA_FX_WEEK", supports24x7: false,
      weeklySessions: [{ days: [0], open: "17:05", close: "24:00" },
        { days: [1, 2, 3, 4], open: "00:00", close: "16:59" },
        { days: [1, 2, 3, 4], open: "17:05", close: "24:00" },
        { days: [5], open: "00:00", close: "16:59" }] },
    prices: { last: no("OTC FX has no centralized consolidated last trade"), bid: supported(), ask: supported(),
      mid: supported(), mark: no("no canonical mark"), index: no("no canonical index") },
    events: events(), execution: paperDirections(true), compliance: UNKNOWN_COMPLIANCE,
    fx: { baseCurrency: base, quoteCurrency: quote, marketStructure: "otc_provider_quote",
      defaultPriceBasis: "mid", supportedPriceBases: ["bid", "ask", "mid"], pipSize,
      rollover: { capability: "provider_dependent", boundaryTime: "17:00", timezone: "America/New_York" },
      feed: { status: "needs_connection", label: OANDA_CONNECTION_REASON, delaySeconds: null } } };
}

const OANDA_ID = "oanda-v20-fx-practice";
const OANDA_FX = Object.freeze([
  fx(OANDA_ID, "EUR_USD", "EUR", "USD", 0.0001), fx(OANDA_ID, "GBP_USD", "GBP", "USD", 0.0001),
  fx(OANDA_ID, "USD_JPY", "USD", "JPY", 0.01),
]);

/** One more OANDA currency pair, as the connected practice account lists it (`oandaV20.ts`). */
export function oandaFxInstrument(symbol: string, base: string, quote: string, pipSize: number,
  priceTick?: number): CanonicalInstrument {
  return fx(OANDA_ID, symbol, base, quote, pipSize, priceTick);
}

/**
 * OANDA's published metals hours (New York): Sunday 18:00 to Friday 17:00
 * with a daily break 17:00-18:00. Holiday hours can differ.
 */
export const OANDA_METALS_SESSIONS = Object.freeze([{ days: [0], open: "18:00", close: "24:00" },
  { days: [1, 2, 3, 4], open: "00:00", close: "17:00" }, { days: [1, 2, 3, 4], open: "18:00", close: "24:00" },
  { days: [5], open: "00:00", close: "17:00" }]);

/**
 * A spot precious-metal price (XAU_USD = gold in US dollars) quoted OTC by
 * OANDA, as the connected practice account lists it (instrument type METAL).
 *
 * Identity: `commodity` on venue OANDA, cash series — never a perpetual,
 * a future or the stock that shares a ticker (GOLD is Barrick). Read-only
 * here: no execution path is declared for it (`traditionalExecution.ts`
 * accepts only FX pairs and futures). Listed only when an account is
 * connected, so there is no "needs your connection" row to declare.
 */
export function oandaMetalInstrument(symbol: string, base: string, quote: string, tick: number): CanonicalInstrument {
  const identity = { canonicalId: "", venueId: "OANDA", assetClass: "commodity" as const,
    instrumentType: "commodity" as const, baseAsset: base, quoteAsset: quote, settlementAsset: quote,
    series: { kind: "cash" as const } };
  identity.canonicalId = canonicalInstrumentId(identity);
  return { contractVersion: MARKET_CONTRACT_VERSION, identity,
    listing: { providerId: OANDA_ID, providerSymbol: symbol, status: "active" }, currency: quote,
    precision: { ...price(tick), quantityLot: knownNumber(1, "one unit"), minimumQuantity: knownNumber(1, "one unit") },
    derivative: { kind: "none" }, sessions: { kind: "calendar", timezone: "America/New_York",
      calendarId: "OANDA_METALS_WEEK", supports24x7: false, weeklySessions: OANDA_METALS_SESSIONS },
    prices: { last: no("OTC metal has no centralized consolidated last trade"), bid: supported(), ask: supported(),
      mid: supported(), mark: no("no canonical mark"), index: no("no canonical index") },
    events: events(), execution: paperDirections(false), compliance: UNKNOWN_COMPLIANCE };
}

export const oandaFxPracticeAdapter: MarketDataProviderAdapter = {
  id: OANDA_ID, label: "OANDA FX · practice", venueIds: ["OANDA"],
  healthPolicy: { staleAfterMs: 15_000, unavailableAfterFailures: 3 },
  rateLimits: { buckets: [{ id: "oanda-account", limit: { kind: "provider_reported", source: "response headers/account" }, windowMs: 1_000 }],
    retry: { maxAttempts: 3, baseDelayMs: 250, maximumDelayMs: 2_000, retryableStatuses: [429, 500, 502, 503, 504] } },
  access: { mode: "authentication_required", proof: "official_contract_only", reason: "practice token/account not configured; external handshake UNVERIFIED_DISABLED" },
  documentation: OANDA_DOCS,
  catalog: { availability: supported(), list: async () => [...OANDA_FX], metadata: async (symbols) => OANDA_FX.filter((row) => symbols.includes(row.listing.providerSymbol)) },
  candles: { availability: no(`Needs your connection — ${OANDA_CONNECTION_REASON}`), resolutions: ["1m", "5m", "15m", "1h", "1d"],
    pagination: { maxPageSize: 5000, direction: "backward" }, stream: { support: "unsupported", reason: "OANDA candle stream is not modeled" },
    fetch: notConnected(OANDA_CONNECTION_REASON) as (symbol: string, interval: Interval, start: number, end: number, signal?: AbortSignal) => Promise<Candle[]> },
  ticker: { availability: no(`Needs your connection — ${OANDA_CONNECTION_REASON}`), prices: OANDA_FX[0]!.prices,
    fetch: notConnected(OANDA_CONNECTION_REASON), stream: { support: "unsupported", reason: "practice token/account required" } },
  trades: no("OTC quote feed is not represented as centralized trades"), orderBook: no("OANDA liquidity ladder is not modeled as a consolidated order book"),
  derivativeMetadata: no("spot FX has no futures terms"), derivatives: no("spot FX has no funding/OI analytics"),
  execution: paperDirections(true),
};

/**
 * One exchange futures contract, as a contract provider reports it.
 *
 * There is deliberately no built-in list (X-08, §5.4 rule 7): a hard-coded
 * table goes stale — the last one still marked CLV26, CLX26, CLZ26 and NGV26
 * active months after they expired. Contracts come from a provider, or the
 * class is "needs your connection".
 */
export interface FutureSpec { venue: "NYMEX" | "COMEX" | "CME"; root: string; code: string; month: string; expiry: string;
  firstTrade: string | null; firstNotice: string | null; lastDelivery: string | null; multiplier: number; tick: number;
  assetClass: "commodity" | "index"; chain: "front" | "next" | "other"; delivery: "cash" | "physical" }

const IBKR_ID = "ibkr-tws-futures-paper";
const IBKR_FEED = { status: "needs_connection" as const, label: IBKR_CONNECTION_REASON, delaySeconds: null };

function future(spec: FutureSpec): CanonicalInstrument {
  const identity = { canonicalId: "", venueId: spec.venue, assetClass: spec.assetClass,
    instrumentType: "future" as const, baseAsset: spec.root, quoteAsset: "USD", settlementAsset: "USD",
    series: { kind: "dated" as const, expiry: spec.expiry, delivery: spec.delivery } };
  identity.canonicalId = canonicalInstrumentId(identity);
  return { contractVersion: MARKET_CONTRACT_VERSION, identity,
    listing: { providerId: IBKR_ID, providerSymbol: `${spec.root}|FUT|${spec.venue}|${spec.month.replace("-", "")}`,
      status: "active" }, currency: "USD", precision: price(spec.tick),
    derivative: { kind: "contract", contractSize: { value: spec.multiplier, unit: "base" }, multiplier: spec.multiplier,
      quantityUnit: "contracts", settlement: "linear", maturity: { kind: "dated", expiry: spec.expiry,
        expiresAt: `${spec.expiry}T23:59:59.999Z`, delivery: spec.delivery } },
    sessions: { kind: "calendar", timezone: "America/Chicago", calendarId: "CME_GLOBEX",
      supports24x7: false, weeklySessions: [{ days: [0], open: "17:00", close: "24:00" },
        { days: [1, 2, 3, 4], open: "00:00", close: "16:00" },
        { days: [1, 2, 3, 4], open: "17:00", close: "24:00" },
        { days: [5], open: "00:00", close: "16:00" }] },
    prices: { last: supported(), bid: supported(), ask: supported(), mid: supported(), mark: no("exchange futures have no canonical mark"), index: no("underlying index is distinct") },
    events: events(true), execution: paperDirections(true), compliance: UNKNOWN_COMPLIANCE,
    futures: { exchange: spec.venue, root: spec.root, contractCode: spec.code, monthCode: spec.code.slice(-3, -2),
      contractMonth: spec.month, expiry: spec.expiry, firstTradeDate: spec.firstTrade, lastTradeDate: spec.expiry,
      firstNoticeDate: spec.firstNotice, lastDeliveryDate: spec.lastDelivery, multiplier: spec.multiplier,
      tickSize: spec.tick, tickValue: spec.tick * spec.multiplier, settlementCurrency: "USD", overnightSession: true,
      openInterest: supported(), chainPosition: spec.chain, feed: IBKR_FEED } };
}

function continuous(front: FutureSpec): CanonicalInstrument {
  const { root, venue } = front;
  const methodologyId = `${root.toLowerCase()}-front-calendar-unadjusted`;
  const identity = { canonicalId: "", venueId: venue, assetClass: front.assetClass,
    instrumentType: "continuous_future" as const, baseAsset: root, quoteAsset: "USD", settlementAsset: "USD",
    series: { kind: "continuous" as const, methodologyId } };
  identity.canonicalId = canonicalInstrumentId(identity);
  const base = future(front);
  return { ...base, identity,
    listing: { providerId: IBKR_ID, providerSymbol: `${root}|CONTINUOUS|RESEARCH`, status: "active" },
    derivative: { kind: "continuous_series", root, methodologyId, selection: "front", rollTrigger: "calendar",
      adjustment: "none", rollScheduleSource: "explicit registered schedule; never provider SMART routing", directlyTradable: false },
    execution: paperDirections(false), futures: { ...base.futures!,
      contractCode: null, monthCode: null, contractMonth: null, expiry: null, firstTradeDate: null,
      lastTradeDate: null, firstNoticeDate: null, lastDeliveryDate: null, chainPosition: "continuous", feed: IBKR_FEED } };
}

function cashIndex(symbol: "SPX" | "NDX" | "DJI", venue: "CBOE_INDEX" | "NASDAQ_INDEX" | "DJ_INDEX"): CanonicalInstrument {
  const identity = { canonicalId: "", venueId: venue, assetClass: "index" as const, instrumentType: "index" as const,
    baseAsset: symbol, quoteAsset: "USD", settlementAsset: "USD", series: { kind: "cash" as const } };
  identity.canonicalId = canonicalInstrumentId(identity);
  return { contractVersion: MARKET_CONTRACT_VERSION, identity,
    listing: { providerId: IBKR_ID, providerSymbol: `${symbol}|IND|${venue}|USD`, status: "active" },
    currency: "USD", precision: price(0.01), derivative: { kind: "none" },
    sessions: { kind: "calendar", timezone: "America/New_York", calendarId: "REFERENCE_INDEX",
      supports24x7: false, weeklySessions: [{ days: [1, 2, 3, 4, 5], open: "09:30", close: "16:00" }] },
    prices: { last: supported(), bid: no("reference value has no executable bid"), ask: no("reference value has no executable ask"),
      mid: no("reference value has no executable spread"), mark: no("not a derivative mark"), index: supported() },
    events: events(), execution: paperDirections(false), compliance: UNKNOWN_COMPLIANCE,
    referenceIndex: { methodologyOwner: symbol === "SPX" ? "S&P DJI" : symbol === "NDX" ? "Nasdaq" : "S&P DJI",
      directlyTradable: false, feed: IBKR_FEED } };
}

const CASH_INDICES = Object.freeze([cashIndex("SPX", "CBOE_INDEX"), cashIndex("NDX", "NASDAQ_INDEX"),
  cashIndex("DJI", "DJ_INDEX")]);
const IBKR_DOCS: readonly ProviderDocumentationSource[] = Object.freeze([
  { title: "IBKR current TWS API documentation", url: "https://www.interactivebrokers.com/campus/ibkr-api-page/twsapi-doc/", accessedOn: ACCESSED,
    covers: ["paper_orders"], access: "authentication_required", limits: ["TWS/Gateway session required", "Paper execution inherits account permissions"] },
  { title: "IBKR current TWS API market data documentation", url: "https://www.interactivebrokers.com/campus/ibkr-api-page/twsapi-doc/", accessedOn: ACCESSED,
    covers: ["ticker", "candles"], access: "authentication_required", limits: ["Live, frozen, delayed and delayed-frozen types are distinct", "Exchange subscriptions may be required"] },
  { title: "IBKR paper trading accounts", url: "https://www.ibkrguides.com/clientportal/aboutpapertradingaccounts.htm", accessedOn: ACCESSED,
    covers: ["paper_orders"], access: "authentication_required", limits: ["Paper inherits live account permissions and subscriptions", "Fills are simulated"] },
  { title: "CME contract specifications", url: "https://www.cmegroup.com/markets/energy/crude-oil/light-sweet-crude.contractSpecs.html", accessedOn: ACCESSED,
    covers: ["contract_terms", "calendar", "open_interest"], access: "public", limits: ["Display data licensing/entitlements are separate from contract specifications", "Actual expiry calendar remains authoritative"] },
  { title: "CME market data licensing", url: "https://www.cmegroup.com/market-data/licensing-policy.html", accessedOn: ACCESSED,
    covers: ["ticker", "candles"], access: "public", limits: ["No free real-time CME entitlement is claimed"] },
]);

/**
 * The IBKR futures/index adapter over the contracts a provider supplied.
 * Production supplies none, so the exchange-futures class is absent rather
 * than stale; the reference indices stay listed as "needs your connection".
 * Continuous research series exist only for a root whose front contract was
 * supplied.
 */
export function createIbkrFuturesPaperAdapter(contracts: readonly FutureSpec[] = []): MarketDataProviderAdapter {
  const fronts = contracts.filter((spec) => spec.chain === "front" && (spec.root === "CL" || spec.root === "ES"));
  const IBKR_CATALOG = Object.freeze([...contracts.map(future), ...fronts.map(continuous), ...CASH_INDICES]);
  return {
  id: IBKR_ID, label: "IBKR futures/index · paper", venueIds: ["NYMEX", "COMEX", "CME", "CBOE_INDEX", "NASDAQ_INDEX", "DJ_INDEX"],
  healthPolicy: { staleAfterMs: 15_000, unavailableAfterFailures: 3 },
  rateLimits: { buckets: [{ id: "tws-session", limit: { kind: "provider_reported", source: "TWS pacing rules" }, windowMs: 600_000 }],
    retry: { maxAttempts: 2, baseDelayMs: 500, maximumDelayMs: 2_000, retryableStatuses: [429, 500, 502, 503, 504] } },
  access: { mode: "authentication_required", proof: "official_contract_only", reason: "TWS/Gateway paper session and exchange subscriptions absent; external handshake UNVERIFIED_DISABLED" },
  documentation: IBKR_DOCS,
  catalog: { availability: supported(), list: async () => [...IBKR_CATALOG],
    metadata: async (symbols) => IBKR_CATALOG.filter((row) => symbols.includes(row.listing.providerSymbol) || symbols.includes(row.futures?.contractCode ?? "")) },
  candles: { availability: no(`Needs your connection — ${IBKR_CONNECTION_REASON}`), resolutions: ["1m", "5m", "15m", "1h", "1d"],
    pagination: { maxPageSize: 1000, direction: "backward", limitation: "IBKR historical pacing and duration limits apply" },
    stream: { support: "unsupported", reason: "TWS socket session is not configured" }, fetch: notConnected(IBKR_CONNECTION_REASON) },
  ticker: { availability: no(`Needs your connection — ${IBKR_CONNECTION_REASON}`), prices: IBKR_CATALOG[0]!.prices,
    fetch: notConnected(IBKR_CONNECTION_REASON), stream: { support: "unsupported", reason: "TWS socket session is not configured" } },
  trades: no("time-and-sales requires entitlement and is not modeled"), orderBook: no("market depth requires separate entitlement"),
  derivativeMetadata: { support: "supported", fetch: async (symbols) => IBKR_CATALOG.filter((row) =>
    row.derivative.kind === "contract" && symbols.includes(row.listing.providerSymbol)) },
  derivatives: no("runtime TWS market-data session is absent"), execution: paperDirections(true),
  };
}

export const ibkrFuturesPaperAdapter = createIbkrFuturesPaperAdapter();

export const officialTraditionalAdapters = Object.freeze([oandaFxPracticeAdapter, ibkrFuturesPaperAdapter]);
