/** Canonical, provider-neutral market vocabulary (contract version 1). */

export const MARKET_CONTRACT_VERSION = "market.v1" as const;

export const ASSET_CLASSES = ["crypto", "equity", "fx", "commodity", "index"] as const;
export type CanonicalAssetClass = (typeof ASSET_CLASSES)[number];

export const INSTRUMENT_TYPES = [
  "spot", "perpetual", "future", "continuous_future", "stock", "etf", "fx_pair", "commodity", "index",
] as const;
export type InstrumentType = (typeof INSTRUMENT_TYPES)[number];

export type Support =
  | { support: "unsupported"; reason: string }
  | { support: "supported" };

export type KnownNumber =
  | { state: "known"; value: number }
  | { state: "unknown"; reason: string };

export interface InstrumentIdentity {
  canonicalId: string;
  venueId: string;
  assetClass: CanonicalAssetClass;
  instrumentType: InstrumentType;
  baseAsset: string;
  quoteAsset: string;
  settlementAsset: string;
  series:
    | { kind: "spot" }
    | { kind: "cash" }
    | { kind: "perpetual" }
    | { kind: "continuous"; methodologyId: string }
    | { kind: "dated"; expiry: string; delivery: "cash" | "physical" | "provider_defined" };
}

export interface ProviderListing {
  providerId: string;
  providerSymbol: string;
  status: "active" | "halted" | "delisted" | "unknown";
  /**
   * OWNER17 UX-01: the provider's own plain name for what this listing trades,
   * when the catalogue response it already reads carries one (Alpaca
   * `/v2/assets` `name` "Apple Inc. Common Stock"; Gate.io currency pair
   * `base_name` "Solana"). Optional and additive to market.v1: display and
   * search only, never identity — absent wherever the provider gives none.
   */
  name?: string;
}

/**
 * A provider's name field as a display name, or undefined when it says nothing
 * beyond the code itself. Bounded and single-line: it is provider data shown
 * as text, never markup or identity.
 */
export function providerName(value: unknown, code: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const name = value.replace(/\s+/g, " ").trim().slice(0, 120);
  return name && name.toUpperCase() !== String(code ?? "").trim().toUpperCase() ? name : undefined;
}

export interface PrecisionRules {
  priceTick: KnownNumber;
  quantityLot: KnownNumber;
  minimumQuantity: KnownNumber;
  minimumNotional: KnownNumber;
  priceDecimals: KnownNumber;
  quantityDecimals: KnownNumber;
}

export type SessionModel =
  | { kind: "continuous"; timezone: "UTC"; calendarId: "24x7"; supports24x7: true }
  | {
      kind: "calendar";
      timezone: string;
      calendarId: string;
      supports24x7: false;
      weeklySessions: readonly { days: readonly number[]; open: string; close: string }[];
    };

export interface PriceRoleCapabilities {
  last: Support;
  bid: Support;
  ask: Support;
  mid: Support;
  mark: Support;
  index: Support;
}

export interface EventCapabilities {
  corporateActions:
    | { support: "unsupported"; reason: string }
    | { support: "supported"; eventTypes: readonly ("split" | "dividend" | "symbol_change" | "merger")[] };
  funding:
    | { support: "unsupported"; reason: string }
    | { support: "supported"; historical: boolean; stream: boolean };
  openInterest:
    | { support: "unsupported"; reason: string }
    | { support: "supported"; historical: boolean; stream: boolean };
}

export type DerivativeTerms =
  | { kind: "none" }
  | {
      kind: "continuous_series";
      root: string;
      methodologyId: string;
      selection: "front" | "next";
      rollTrigger: "calendar" | "volume" | "open_interest";
      adjustment: "none" | "back_adjusted_difference" | "back_adjusted_ratio";
      rollScheduleSource: string;
      directlyTradable: false;
    }
  | {
      kind: "contract";
      /** Economic value represented by one provider contract/quantity unit. */
      contractSize: { value: number; unit: "base" | "quote" };
      /** Provider-published multiplier, retained separately from normalized size. */
      multiplier: number;
      /** Unit accepted/reported by the venue's quantity fields. */
      quantityUnit: "contracts" | "base" | "quote";
      settlement: "linear" | "inverse";
      maturity:
        | { kind: "perpetual" }
        | { kind: "dated"; expiry: string; expiresAt: string;
            delivery: "cash" | "physical" | "provider_defined" };
    };

export interface ExecutionCapabilities {
  mutationBoundary: "bot_only";
  availability: { paper: boolean; testnet: boolean; live: boolean };
  directions: { long: boolean; short: boolean };
  shortSale:
    | { support: "unsupported"; reason: string }
    | { support: "supported"; borrowRequired: boolean; availabilityCheckRequired: boolean };
  leverage:
    | { support: "unsupported"; reason: string }
    | { support: "supported"; minimum: number; maximum: number };
  marginModes: readonly ("cash" | "cross" | "isolated")[];
  reduceOnly: boolean;
  positionModes: readonly ("one_way" | "hedge")[];
}

export interface ComplianceMetadata {
  shariah: {
    status: "unknown";
    reason: "not_classified_by_market_metadata";
    /** Existing Platform policy/snapshots remain the classification authority. */
    classificationAuthority: "platform_shariah_policy";
  };
  jurisdictionTags: readonly string[];
}

export interface CanonicalInstrument {
  contractVersion: typeof MARKET_CONTRACT_VERSION;
  identity: InstrumentIdentity;
  listing: ProviderListing;
  currency: string;
  precision: PrecisionRules;
  derivative: DerivativeTerms;
  sessions: SessionModel;
  prices: PriceRoleCapabilities;
  events: EventCapabilities;
  execution: ExecutionCapabilities;
  compliance: ComplianceMetadata;
  /** Required and exhaustive for stock/ETF instruments; absent elsewhere. */
  equity?: {
    securityType: "stock" | "etf";
    classificationSource: string;
    primaryListing: { venueId: string; mic: string | null };
    fractional: Support;
    marketData: {
      defaultFeed: string;
      feedEntitlement: string;
      feedCoverage: "single_venue" | "consolidated";
      feedDelaySeconds: number;
      historicalEmbargoSeconds: number;
      defaultAdjustment: "raw";
      executionPriceAdjustment: "raw";
      defaultSession: "regular";
      extendedHours: Support;
      overnight: Support;
    };
    borrow: {
      shortable: "yes" | "no" | "unknown";
      status: "easy_to_borrow" | "hard_to_borrow" | "unknown";
      availabilityCheckRequired: true;
      source: string;
    };
  };
  /** Decentralized OTC FX quote semantics. Never represented as consolidated last trade. */
  fx?: {
    baseCurrency: string;
    quoteCurrency: string;
    marketStructure: "otc_provider_quote";
    defaultPriceBasis: "mid";
    supportedPriceBases: readonly ("bid" | "ask" | "mid")[];
    pipSize: number;
    rollover: { capability: "provider_dependent" | "unavailable"; boundaryTime: string; timezone: string };
    feed: FeedStatus;
  };
  /** Exchange-listed futures and non-tradable continuous research series. */
  futures?: {
    exchange: string;
    root: string;
    contractCode: string | null;
    monthCode: string | null;
    contractMonth: string | null;
    expiry: string | null;
    firstTradeDate: string | null;
    lastTradeDate: string | null;
    firstNoticeDate: string | null;
    lastDeliveryDate: string | null;
    multiplier: number;
    tickSize: number;
    tickValue: number;
    settlementCurrency: string;
    overnightSession: true;
    openInterest: Support;
    chainPosition: "front" | "next" | "other" | "continuous";
    feed: FeedStatus;
  };
  /** A cash/reference index quote is never itself an orderable instrument. */
  referenceIndex?: { methodologyOwner: string; directlyTradable: false; feed: FeedStatus };
  /**
   * A crypto-venue contract that tracks a traditional underlying (Binance
   * TradFi perpetuals). It is a derivative on the venue, never the stock,
   * commodity, currency or index itself, and `label` says so in plain words.
   */
  underlyingReference?: {
    kind: "tracks_underlying";
    underlyingSymbol: string;
    underlyingClass: "equity" | "commodity" | "fx" | "index" | "unknown";
    directlyOwned: false;
    label: string;
  };
}

/**
 * What a catalog row's source can do right now, in the §5.4 vocabulary.
 *
 * `needs_connection`: the provider exists but this installation has not
 * connected the account it needs. `not_available`: no source this server can
 * show. Both rows stay searchable, sorted after available rows, with `label`
 * as the one-line reason. `delayed` carries a provider-declared delay.
 * `provider_indicative`: the provider is configured on this installation and
 * serves indicative (OTC dealer) quotes, not an exchange tape; the row is
 * chartable and `label` says what the prices are. Whether the stream is up
 * right now is the live relay's status, not the catalog's.
 */
export interface FeedStatus {
  status: "delayed" | "needs_connection" | "not_available" | "provider_indicative";
  label: string;
  delaySeconds: number | null;
}

const TOKEN = /^[A-Z0-9][A-Z0-9._-]{0,31}$/;
const VENUE = /^[A-Z][A-Z0-9_]{1,23}$/;
const CANONICAL_INSTRUMENT = /^instrument:v1:([A-Z][A-Z0-9_]{1,23}):(spot|perpetual|future|continuous_future|stock|etf|fx_pair|commodity|index):([A-Z0-9._-]+):([A-Z0-9._-]+):([A-Z0-9._-]+):(spot|cash|perpetual|dated-(\d{8})|continuous-([a-z0-9._-]+))$/i;

/** Validate and normalize canonical ids that cross persistence seams. */
export function normalizeCanonicalInstrumentId(raw: string): string | null {
  const match = CANONICAL_INSTRUMENT.exec(String(raw ?? "").trim());
  if (!match) return null;
  const type = match[2]!.toLowerCase() as InstrumentType;
  const series = match[6]!.toLowerCase();
  const expected: Record<InstrumentType, string> = {
    spot: "spot", perpetual: "perpetual", future: "dated-", continuous_future: "continuous-", stock: "cash", etf: "cash",
    fx_pair: "cash", commodity: "cash", index: "cash",
  };
  if (expected[type].endsWith("-") ? !series.startsWith(expected[type]) : series !== expected[type]) return null;
  if (series.startsWith("dated-")) {
    const compact = match[7]!;
    const expiry = `${compact.slice(0, 4)}-${compact.slice(4, 6)}-${compact.slice(6, 8)}`;
    const parsed = new Date(`${expiry}T00:00:00Z`);
    if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== expiry) return null;
  }
  return `instrument:v1:${match[1]!.toUpperCase()}:${type}:${match[3]!.toUpperCase()}:` +
    `${match[4]!.toUpperCase()}:${match[5]!.toUpperCase()}:${series}`;
}

/**
 * Convert a legacy Binance Spot ticker at a persistence boundary into the
 * canonical economic identity.  Old rows intentionally keep their provider
 * symbol in compatibility projections, but watchlists, layouts and alert
 * identity must not keep inventing a second spelling for the same market.
 */
export function canonicalizeLegacySpotSymbol(raw: string): string | null {
  const value = String(raw ?? "").trim().toUpperCase();
  if (!value) return null;
  const canonical = normalizeCanonicalInstrumentId(value);
  if (canonical) return canonical;
  const qualified = /^BINANCE:([A-Z0-9]{2,24})$/.exec(value);
  const ticker = qualified?.[1] ?? (/^[A-Z0-9]{2,24}$/.test(value) ? value : null);
  if (!ticker) return null;
  const quotes = ["USDT", "USDC", "FDUSD", "TUSD", "BUSD", "BTC", "ETH", "BNB", "TRY", "EUR"];
  const quote = quotes.find((candidate) => ticker.endsWith(candidate) && ticker.length > candidate.length);
  if (!quote) return null;
  return canonicalInstrumentId({
    venueId: "BINANCE", instrumentType: "spot", baseAsset: ticker.slice(0, -quote.length),
    quoteAsset: quote, settlementAsset: quote, series: { kind: "spot" },
  });
}

/** Expiry is economic state, not a provider status guess. */
export function effectiveListingStatus(instrument: CanonicalInstrument, now = Date.now()): ProviderListing["status"] {
  if (instrument.listing.status === "delisted") return "delisted";
  const maturity = instrument.derivative.kind === "contract" ? instrument.derivative.maturity : null;
  if (maturity?.kind === "dated" && Date.parse(maturity.expiresAt) <= now) return "delisted";
  return instrument.listing.status;
}

function token(value: string, label: string, pattern = TOKEN): string {
  const normalized = String(value).trim().toUpperCase();
  if (!pattern.test(normalized)) throw new Error(`invalid ${label}: ${JSON.stringify(value)}`);
  return normalized;
}

/** The id contains economic identity only. Provider ids and symbols never enter it. */
export function canonicalInstrumentId(input: {
  venueId: string;
  instrumentType: InstrumentType;
  baseAsset: string;
  quoteAsset: string;
  settlementAsset: string;
  series: InstrumentIdentity["series"];
}): string {
  const venue = token(input.venueId, "venue", VENUE);
  const base = token(input.baseAsset, "base asset");
  const quote = token(input.quoteAsset, "quote asset");
  const settlement = token(input.settlementAsset, "settlement asset");
  const expectedSeries: Record<InstrumentType, InstrumentIdentity["series"]["kind"]> = {
    spot: "spot", perpetual: "perpetual", future: "dated", continuous_future: "continuous", stock: "cash", etf: "cash",
    fx_pair: "cash", commodity: "cash", index: "cash",
  };
  if (input.series.kind !== expectedSeries[input.instrumentType]) {
    throw new Error(`${input.instrumentType} requires ${expectedSeries[input.instrumentType]} series semantics`);
  }
  if (input.series.kind === "dated") {
    const parsed = new Date(`${input.series.expiry}T00:00:00Z`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(input.series.expiry) || !Number.isFinite(parsed.getTime()) ||
      parsed.toISOString().slice(0, 10) !== input.series.expiry) {
      throw new Error(`dated instrument expiry must be a real YYYY-MM-DD date: ${JSON.stringify(input.series.expiry)}`);
    }
  }
  const series = input.series.kind === "dated"
    ? `dated-${input.series.expiry.replace(/-/g, "")}`
    : input.series.kind === "continuous"
      ? `continuous-${token(input.series.methodologyId, "continuous methodology").toLowerCase()}`
    : input.series.kind;
  return `instrument:v1:${venue}:${input.instrumentType}:${base}:${quote}:${settlement}:${series}`;
}

export function unknownNumber(reason: string): KnownNumber {
  return { state: "unknown", reason };
}

export function knownNumber(value: number, reasonIfUnknown: string): KnownNumber {
  return Number.isFinite(value) && value > 0
    ? { state: "known", value }
    : unknownNumber(reasonIfUnknown);
}

export const unsupported = (reason: string): Support => ({ support: "unsupported", reason });
export const supported = (): Support => ({ support: "supported" });

export const UNKNOWN_COMPLIANCE: ComplianceMetadata = Object.freeze({
  shariah: Object.freeze({
    status: "unknown" as const,
    reason: "not_classified_by_market_metadata" as const,
    classificationAuthority: "platform_shariah_policy" as const,
  }),
  jurisdictionTags: Object.freeze([]),
});
