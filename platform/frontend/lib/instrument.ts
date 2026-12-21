import type { CalendarConvention } from "./resolution";
/**
 * What names an instrument, in the browser.
 *
 * Mirrors `backend/src/types/instrument.ts`, the way `lib/types` mirrors the
 * backend response shapes: there is no shared package in this repository, and
 * `tests/instrument.test.ts` asserts the two agree on the venue registry, the
 * default asset class and the parse rules so they cannot drift in silence.
 *
 * ── The whole of what this adds ────────────────────────────────────────────
 *
 * Legacy bare/venue-qualified Binance spot names keep their established
 * behavior. Multi-venue spot and derivative instruments use the full
 * `instrument:v1` identity so venue, product type, settlement and dated series
 * survive chart, watchlist, search, storage and API seams without collisions.
 *
 * BINANCE_US is a different exchange with a different listing set, not a host
 * variant of this one. It is not registered, and resolving it fails rather
 * than quietly returning Binance.
 */

/** Default venue for legacy bare spot symbols. */
export const DEFAULT_VENUE = "BINANCE";

/** Browser routing classes; execution remains separately capability-gated. */
export const CRYPTO_SPOT = "crypto_spot";
export const CRYPTO_DERIVATIVE = "crypto_derivative";
export const US_EQUITY = "us_equity";
export const FX = "fx";
export const TRADITIONAL_FUTURE = "traditional_future";
export const REFERENCE_INDEX = "reference_index";

export type AssetClass = typeof CRYPTO_SPOT | typeof CRYPTO_DERIVATIVE | typeof US_EQUITY |
  typeof FX | typeof TRADITIONAL_FUTURE | typeof REFERENCE_INDEX;

export const DEFAULT_ASSET_CLASS: AssetClass = CRYPTO_SPOT;

export interface VenueProfile {
  id: string;
  label: string;
  assetClass: AssetClass;
}

/** Legacy venue-qualified shorthand remains Binance-only; X1 venues use full canonical ids. */
export const VENUES: Readonly<Record<string, VenueProfile>> = Object.freeze({
  [DEFAULT_VENUE]: { id: DEFAULT_VENUE, label: "Binance", assetClass: CRYPTO_SPOT },
});

export function isRegisteredVenue(venue: string): boolean {
  return Object.prototype.hasOwnProperty.call(VENUES, venue.toUpperCase());
}

export interface InstrumentId {
  venue: string;
  ticker: string;
  assetClass: AssetClass;
}

const VENUE_RE = /^[A-Z][A-Z0-9_]{1,23}$/;
const TICKER_RE = /^[A-Z0-9]{2,24}$/;
const CANONICAL_RE = /^instrument:v1:([A-Z][A-Z0-9_]{1,23}):(spot|perpetual|future|continuous_future|stock|etf|fx_pair|commodity|index):([A-Z0-9._-]+):([A-Z0-9._-]+):([A-Z0-9._-]+):(spot|cash|perpetual|dated-(\d{8})|continuous-([a-z0-9._-]+))$/i;

export type CanonicalInstrumentType = "spot" | "perpetual" | "future" | "continuous_future" | "stock" | "etf" |
  "fx_pair" | "commodity" | "index";

export interface CanonicalDisplayParts {
  venue: string;
  type: CanonicalInstrumentType;
  base: string;
  quote: string;
  settlement: string;
  series: string;
  expiry: string | null;
}

export function isCanonicalInstrumentId(raw: string): boolean {
  return canonicalDisplayParts(raw) !== null;
}

export function canonicalDisplayParts(raw: string): CanonicalDisplayParts | null {
  const match = CANONICAL_RE.exec(String(raw ?? "").trim());
  if (!match) return null;
  const type = match[2]!.toLowerCase() as CanonicalInstrumentType;
  const series = match[6]!.toLowerCase();
  if ((type === "spot" && series !== "spot") || (type === "perpetual" && series !== "perpetual") ||
    (type === "future" && !series.startsWith("dated-")) ||
    (type === "continuous_future" && !series.startsWith("continuous-")) ||
    ((type === "stock" || type === "etf" || type === "fx_pair" || type === "commodity" || type === "index") && series !== "cash")) return null;
  const compact = match[7];
  const expiry = compact ? `${compact.slice(0, 4)}-${compact.slice(4, 6)}-${compact.slice(6, 8)}` : null;
  if (expiry) {
    const parsed = new Date(`${expiry}T00:00:00Z`);
    if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== expiry) return null;
  }
  return { venue: match[1]!.toUpperCase(), type, base: match[3]!.toUpperCase(), quote: match[4]!.toUpperCase(),
    settlement: match[5]!.toUpperCase(), series, expiry };
}

export function instrumentTypeLabel(type: CanonicalInstrumentType): "SPOT" | "PERP" | "FUTURE" | "CONTINUOUS" | "STOCK" | "ETF" | "FX" | "COMMODITY" | "INDEX" {
  return type === "spot" ? "SPOT" : type === "perpetual" ? "PERP" : type === "future" ? "FUTURE"
    : type === "continuous_future" ? "CONTINUOUS" : type === "stock" ? "STOCK" : type === "etf" ? "ETF"
      : type === "fx_pair" ? "FX" : type === "commodity" ? "COMMODITY" : "INDEX";
}

export function isDerivativeInstrumentId(raw: string): boolean {
  const parts = canonicalDisplayParts(raw); return parts?.type === "perpetual" || parts?.type === "future";
}

export function isEquityInstrumentId(raw: string): boolean {
  const parts = canonicalDisplayParts(raw); return parts?.type === "stock" || parts?.type === "etf";
}

/**
 * DATA-06: a market with trading hours whose live state the server relay
 * reports (U.S. stocks/ETFs, OANDA FX and metals). Its history legitimately
 * stops at the last close over a night, a weekend or a holiday, so "behind
 * the interval grid" is not staleness for it: the relay's status says
 * "Market closed — last price …" when closed and "Reconnecting…" (stale)
 * when a feed goes quiet during open hours.
 */
export function isSessionMarketId(raw: string): boolean {
  const parts = canonicalDisplayParts(raw);
  return parts?.type === "stock" || parts?.type === "etf" || parts?.type === "fx_pair" ||
    (parts?.type === "commodity" && parts.venue === "OANDA");
}

/**
 * The trading-day convention of a market's daily bars, as the server builds
 * calendar bars with it (`calendarConventionFor`): U.S. stocks/ETFs on New
 * York dates, OANDA FX and metals on OANDA's 17:00 New York day, everything
 * else on UTC days. Used to name a bar's DATE ("loaded from 2026-03-02").
 */
export function marketCalendarFor(raw: string): CalendarConvention {
  const parts = canonicalDisplayParts(raw);
  if (parts?.type === "stock" || parts?.type === "etf") return { timeZone: "America/New_York", dayStartMinutes: 0 };
  if (parts?.venue === "OANDA" && (parts.type === "fx_pair" || parts.type === "commodity")) {
    return { timeZone: "America/New_York", dayStartMinutes: -7 * 60 };
  }
  return { timeZone: "UTC", dayStartMinutes: 0 };
}

/**
 * R20-10: whether a bar's `volume` is a TICK COUNT rather than traded volume.
 *
 * OANDA prices FX and metals from quotes; the figure its candles carry is how
 * many price updates the bar had. The Screener already treats these markets as
 * having no traded volume (backend `NO_TRADED_VOLUME`: fx_pair, commodity), and
 * the chart must not present the count as traded volume either.
 */
export function volumeIsTickCount(raw: string): boolean {
  const parts = canonicalDisplayParts(raw);
  return parts?.type === "fx_pair" || parts?.type === "commodity";
}

export function isTraditionalInstrumentId(raw: string): boolean {
  const parts = canonicalDisplayParts(raw);
  return parts?.type === "fx_pair" || parts?.type === "continuous_future" || parts?.type === "index" ||
    (parts?.type === "commodity" && parts.venue === "OANDA") ||
    (parts?.type === "future" && ["CME", "NYMEX", "COMEX", "CBOT"].includes(parts.venue));
}

/** Query semantics shared by chart and backtest candle callers. */
export function canonicalCandleSemantics(raw: string, purpose: "chart" | "backtest" = "chart"): string {
  const parts = canonicalDisplayParts(raw);
  if (!parts) return "";
  if (parts.type === "fx_pair") return `&purpose=${purpose}&priceBasis=mid`;
  if (parts.type === "continuous_future") {
    const schedule = parts.series.replace(/^continuous-/, "");
    const adjustment = schedule.endsWith("-unadjusted") ? "none" : "none";
    return `&purpose=${purpose}&rollSchedule=${encodeURIComponent(schedule)}&continuousAdjustment=${adjustment}`;
  }
  return `&purpose=${purpose}`;
}

export class InstrumentIdError extends Error {}

/** Split into venue and ticker without judging whether either is supported. */
export function splitInstrumentId(raw: string): { venue: string; ticker: string } {
  const original = String(raw ?? "").trim();
  const canonical = CANONICAL_RE.exec(original);
  if (canonical) return { venue: canonical[1]!.toUpperCase(), ticker: `${canonical[3]}-${canonical[4]}`.toUpperCase() };
  const value = original.toUpperCase();
  const colon = value.indexOf(":");
  if (colon < 0) return { venue: DEFAULT_VENUE, ticker: value };
  return { venue: value.slice(0, colon), ticker: value.slice(colon + 1) };
}

/** The full identity, or a refusal that names the reason. */
export function resolveInstrument(raw: string): InstrumentId {
  const { venue, ticker } = splitInstrumentId(raw);
  if (!VENUE_RE.test(venue)) {
    throw new InstrumentIdError(`invalid venue in instrument id: ${JSON.stringify(raw)}`);
  }
  if (!TICKER_RE.test(ticker)) {
    throw new InstrumentIdError(`invalid ticker in instrument id: ${JSON.stringify(raw)}`);
  }
  const profile = VENUES[venue];
  if (!profile) {
    throw new InstrumentIdError(
      `venue ${venue} is not implemented on this installation ` +
      `(registered: ${Object.keys(VENUES).join(", ")})`
    );
  }
  return { venue: profile.id, ticker, assetClass: profile.assetClass };
}

export function tryResolveInstrument(raw: string): InstrumentId | null {
  try { return resolveInstrument(raw); }
  catch { return null; }
}

/** `BINANCE:BTCUSDT` — the qualified form, for display and for links. */
export function formatInstrumentId(id: InstrumentId): string {
  return `${id.venue}:${id.ticker}`;
}

/**
 * The bare ticker, which is what the API, storage and the Bot all carry.
 *
 * Two production paths reduce through it today: the apply deep link
 * (`lib/deepLink`) and the symbol dialog's selection
 * (`components/tv/SymbolSearch`). Every other surface accepts bare tickers
 * only, and that is deliberate — Wave A introduced the vocabulary, not a
 * repository-wide rewrite of every place a symbol is handled. Reducing here
 * before a symbol reaches a request is what keeps a qualified identity from
 * ever reaching a column or a Bot payload.
 */
export function storedSymbol(raw: string): string {
  if (isCanonicalInstrumentId(raw)) return String(raw).trim();
  return resolveInstrument(raw).ticker;
}

/** Canonical id used when importing legacy Binance-only saved state. */
export function canonicalizeLegacySpotSymbol(raw: string): string | null {
  const original = String(raw ?? "").trim();
  if (!original) return null;
  const parts = canonicalDisplayParts(original);
  if (parts) return `instrument:v1:${parts.venue}:${parts.type}:${parts.base}:${parts.quote}:${parts.settlement}:${parts.series}`;
  const value = original.toUpperCase();
  const ticker = value.replace(/^BINANCE:/, "");
  if (!/^[A-Z0-9]{2,24}$/.test(ticker)) return null;
  const quote = ["USDT", "USDC", "FDUSD", "TUSD", "BUSD", "BTC", "ETH", "BNB", "TRY", "EUR"]
    .find((candidate) => ticker.endsWith(candidate) && ticker.length > candidate.length);
  if (!quote) return null;
  return `instrument:v1:BINANCE:spot:${ticker.slice(0, -quote.length)}:${quote}:${quote}:spot`;
}

/** Compatibility projection for the legacy Binance-only strategy/optimizer store. */
export function legacyBinanceSpotTicker(raw: string): string | null {
  const canonical = canonicalDisplayParts(raw);
  if (canonical) {
    return canonical.venue === "BINANCE" && canonical.type === "spot"
      ? `${canonical.base}${canonical.quote}` : null;
  }
  return tryResolveInstrument(raw)?.ticker ?? null;
}

/** The same, without the throw: unresolvable input yields null. */
export function tryStoredSymbol(raw: string): string | null {
  if (isCanonicalInstrumentId(raw)) return String(raw).trim();
  return tryResolveInstrument(raw)?.ticker ?? null;
}

/** True when two symbol strings name the same instrument, however written. */
export function sameInstrument(a: string, b: string): boolean {
  if (isCanonicalInstrumentId(a) || isCanonicalInstrumentId(b)) {
    return a.toLowerCase() === b.toLowerCase();
  }
  const left = tryResolveInstrument(a);
  const right = tryResolveInstrument(b);
  if (!left || !right) return false;
  return left.venue === right.venue && left.ticker === right.ticker;
}

/**
 * The instrument's QUALIFIED identity — venue, pair, asset class.
 *
 * This once said "no component calls this yet", written when it was a
 * placeholder for a second venue. It is now the other half of the symbol
 * display policy and sixteen call sites depend on it: `displayTicker` is what
 * a CONTROL shows, and this is what a tooltip, an accessible name or a
 * confirmation says, so the identity is always one hover away from the ticker
 * without a `BINANCE:` prefix cluttering the bar.
 *
 * It still degrades on purpose: with exactly one venue implemented it returns
 * the bare ticker rather than a prefix that says nothing the header does not
 * already say. The day a second venue lands, that answer changes here rather
 * than in sixteen JSX expressions that each grew their own rule.
 */
export function displaySymbol(raw: string): string {
  const canonical = canonicalDisplayParts(raw);
  if (canonical) return `${canonical.venue}:${canonical.base}/${canonical.quote} · ${instrumentTypeLabel(canonical.type)}` +
    (canonical.expiry ? ` ${canonical.expiry}` : "");
  const id = tryResolveInstrument(raw);
  if (!id) return String(raw ?? "").toUpperCase();
  return Object.keys(VENUES).length > 1 ? formatInstrumentId(id) : id.ticker;
}

/**
 * The instrument as a WORKSTATION would name it: the ticker, and nothing else.
 *
 * `displaySymbol` above is the qualified identity — venue, pair, asset class,
 * expiry — and it is the right answer for a tooltip, a symbol dialog row, a
 * watchlist detail header or an export. It is the wrong answer for the toolbar
 * pill, which is why this exists as a second function rather than as a flag on
 * the first one.
 *
 * A canonical FX id rendered through `displaySymbol` reads
 * `OANDA:EUR/USD · FX`: 184px of chrome spent restating three things the chart
 * header already says, in a control whose job is to say WHICH instrument. The
 * same id here is `EURUSD`. Dated series keep their expiry, because two
 * contracts on the same underlying are genuinely different instruments and a
 * bare `BTCUSD` would name both.
 *
 * Legacy bare tickers are unchanged: `BTCUSDT` was already the ticker.
 */
export function displayTicker(raw: string): string {
  const canonical = canonicalDisplayParts(raw);
  if (canonical) {
    /*
     * TVP8 owner veto (OV-B, R1-08): the reference writes a ticker the way
     * the venue lists it — `BTCUSDT`, `EURUSD`, `AAPL` — with no slash. The
     * slash form read as a different product in the one control a user
     * aims at first, and in every watchlist row. Pairs concatenate; an
     * equity, an index or a commodity is its root alone; a perpetual keeps
     * the `.P` suffix the reference uses; a dated series keeps its expiry,
     * because two contracts on one underlying are different instruments.
     */
    // DATA-06: a cash commodity (OANDA XAU_USD) is priced in a currency and
    // is written as its pair, `XAUUSD`, as OANDA and the reference write it.
    const single = canonical.type === "stock" || canonical.type === "etf" || canonical.type === "index";
    const root = single ? canonical.base : `${canonical.base}${canonical.quote}`;
    if (canonical.expiry) return `${root} ${canonical.expiry}`;
    return canonical.type === "perpetual" ? `${root}.P` : root;
  }
  const id = tryResolveInstrument(raw);
  return id ? id.ticker : String(raw ?? "").toUpperCase();
}

/**
 * What the instrument is CALLED, for the one line at the top-left of a chart.
 *
 * ── Why this is not `displayTicker` with prettier spacing ──────────────────
 *
 * The reference's status line reads `Bitcoin / TetherUS · 1h · Binance` in
 * 16px regular: a descriptive name, not a listing code. `BTCUSDT` in 14px bold
 * is the control grammar — the toolbar pill, the watchlist row — and the
 * contract keeps it there. This is the other half of the same policy: the
 * chart's own headline may say what the thing IS, and the symbol CONTROL still
 * says the ticker. What neither may ever be is a canonical `instrument:v1:…`
 * id, which is the rule §5 actually exists to enforce.
 *
 * ── Why a table, and why it is allowed to be incomplete ────────────────────
 *
 * There is no descriptive-name feed in this installation, and inventing one
 * would be a promise. So the table below is only what is genuinely known, and
 * BOTH halves of a pair have to be known before a name is offered — otherwise
 * the answer is the ticker, unchanged. `Bitcoin / USDT` — half-translated —
 * would be worse than either, because it reads as a name and is not one.
 */
const ASSET_NAMES: Readonly<Record<string, string>> = Object.freeze({
  BTC: "Bitcoin", XBT: "Bitcoin", ETH: "Ethereum", SOL: "Solana", BNB: "BNB",
  XRP: "XRP", ADA: "Cardano", DOGE: "Dogecoin", AVAX: "Avalanche", DOT: "Polkadot",
  LINK: "Chainlink", LTC: "Litecoin", TRX: "TRON", MATIC: "Polygon", ATOM: "Cosmos",
  USDT: "TetherUS", USDC: "USD Coin", BUSD: "Binance USD", FDUSD: "First Digital USD",
  DAI: "Dai", TUSD: "TrueUSD",
  USD: "U.S. Dollar", EUR: "Euro", GBP: "British Pound", JPY: "Japanese Yen",
  CHF: "Swiss Franc", AUD: "Australian Dollar", CAD: "Canadian Dollar",
  NZD: "New Zealand Dollar",
  // OANDA's spot metals (type `commodity`), never a crypto token of that code.
  XAU: "Gold", XAG: "Silver", XPT: "Platinum", XPD: "Palladium",
});

/** Quote currencies a legacy bare ticker can end with, longest first. */
const BARE_QUOTES: readonly string[] = ["FDUSD", "BUSD", "TUSD", "USDT", "USDC", "DAI",
  "USD", "EUR", "GBP", "JPY", "BTC", "ETH", "BNB"];

/** `BTCUSDT` → `["BTC", "USDT"]`, or null when the split is not knowable. */
function splitBareTicker(ticker: string): [string, string] | null {
  for (const quote of BARE_QUOTES) {
    if (ticker.length > quote.length && ticker.endsWith(quote)) {
      return [ticker.slice(0, -quote.length), quote];
    }
  }
  return null;
}

export function displayName(raw: string): string {
  const ticker = displayTicker(raw);
  const canonical = canonicalDisplayParts(raw);
  /*
   * Only the two-legged CASH instruments are named.
   *
   * An equity, an index or a commodity has no pair and this installation holds
   * no company names. A perpetual or a dated future has a pair, but its ticker
   * carries the `.P` or the expiry that says WHICH contract it is — and a name
   * that dropped that would name two different instruments identically, which
   * is the one failure mode worse than being terse.
   */
  const pair: [string, string] | null = canonical
    ? (canonical.type === "spot" || canonical.type === "fx_pair" || canonical.type === "commodity"
      ? [canonical.base, canonical.quote]
      : null)
    : splitBareTicker(ticker);
  if (!pair) return ticker;
  const base = ASSET_NAMES[pair[0]];
  const quote = ASSET_NAMES[pair[1]];
  return base && quote ? `${base} / ${quote}` : ticker;
}

/**
 * The venue as a reader would say it: `Binance`, `Nasdaq`, `S&P` — not
 * `BINANCE`.
 *
 * TradingView's status line ends `· Binance`, in the same muted weight as the
 * interval beside it, because which exchange you are looking at is context
 * rather than identity. A shouted `BINANCE:` welded to the front of the ticker
 * is neither.
 *
 * Returns null for a legacy bare ticker, where there is exactly one venue and
 * naming it says nothing — the same rule `displaySymbol` already applies.
 */
export function displayVenue(raw: string): string | null {
  const canonical = canonicalDisplayParts(raw);
  const venue = canonical?.venue ?? (Object.keys(VENUES).length > 1
    ? tryResolveInstrument(raw)?.venue ?? null
    : null);
  if (!venue) return null;
  const known = VENUES[venue];
  if (known) return known.label;
  const spelled = VENUE_SPELLING[venue];
  if (spelled) return spelled;
  // Acronyms stay shouted; anything word-shaped is title-cased, word by word
  // (R24b: `BINANCE_US` read "Binance_us" in the status line).
  return venue.length <= 3 ? venue : venue.split("_")
    .map((word) => word.length <= 2 ? word : word[0]! + word.slice(1).toLowerCase()).join(" ");
}

/** Venue ids whose own spelling title-casing would get wrong. */
const VENUE_SPELLING: Readonly<Record<string, string>> = {
  BINANCE_US: "Binance.US", GATEIO: "Gate.io", KUCOIN: "KuCoin", OKX: "OKX", NYSE_ARCA: "NYSE Arca",
};

/**
 * The `Description` form of the status-line title (R3b-25).
 *
 * TradingView's `Title` dropdown offers `Name` / `Ticker` / `Description`, and
 * its description is the exchange's own long name for the listing. This
 * installation holds no such string — `ASSET_NAMES` is as long as it knows —
 * so `Description` resolves to the descriptive name rather than to a
 * placeholder or an empty headline. It is a separate function, not
 * `displayName` under another name, because the day a provider hands us a real
 * description this is the one place that has to learn it.
 */
export function displayDescription(raw: string): string {
  return displayName(raw);
}

/*
 * ── R3b-24: the instrument's own mark, for the status line ─────────────────
 *
 * The reference draws a 24px venue/asset logo before the name. We do not ship
 * third-party logos (OV-K: our own vector, always), and the product already
 * answers this question in two places — the symbol dialog's asset disc and the
 * watchlist row's chip — with a tinted disc carrying the base asset's initial.
 * This is that generator, moved to where both of them can eventually read it
 * from: a component cannot import a private constant out of `SymbolSearch`,
 * which is how the product ended up with the same table written twice.
 *
 * The tints are the assets a reader recognises BY colour; everything else is
 * the neutral selected-chip grey, which says "an instrument" without inventing
 * a brand for it.
 */
/*
 * R25 (3B): ONE mark for an asset, everywhere — the status line, the
 * watchlist row and details, the symbol dialog. There were three generators
 * (a tinted one-letter disc here and in the symbol dialog, a hue-derived
 * two-letter monogram in the watchlist), so Solana was a purple "S" on the
 * chart, a teal "SO" in the watchlist and a grey "S" in search.
 *
 * Still our own drawing (OV-K: no third-party brand artwork). For the assets
 * a reader recognises at a glance the disc carries the asset's CURRENCY SIGN
 * (₿ U+20BF, Ξ, ◎, ₮ …) — typographic symbols in common use, not logos — on
 * the asset's recognisable colour; every other asset gets the deterministic
 * two-letter monogram in a hue derived from its name. Identity colours are
 * data, not chrome, which is why they are literals here and not tokens.
 */
interface KnownMark {
  /** A currency sign that stays legible at 16px; absent where the sign is ambiguous small (Ξ reads ≡, ◎ a target). */
  glyph?: string;
  background: string; ink: string;
}
const KNOWN_MARKS: Readonly<Record<string, KnownMark>> = Object.freeze({
  BTC: { glyph: "\u20bf", background: "#f7931a", ink: "#111111" },
  // R25 review (theme-B-J #4): Ξ and ◎ are illegible at watchlist size — the ticker on the asset's colour instead.
  ETH: { background: "#627eea", ink: "#f5f5f5" },
  SOL: { background: "linear-gradient(135deg, #9945ff 0%, #5b8cf0 55%, #14c98f 100%)", ink: "#ffffff" },
  USDT: { glyph: "\u20ae", background: "#26a17b", ink: "#f5f5f5" },
  USDC: { glyph: "$", background: "#2775ca", ink: "#f5f5f5" },
  BNB: { background: "#f3ba2f", ink: "#111111" },
  XRP: { background: "#2b3138", ink: "#f5f5f5" },
  ADA: { glyph: "\u20b3", background: "#0033ad", ink: "#f5f5f5" },
  DOGE: { glyph: "\u00d0", background: "#c2a633", ink: "#111111" },
  LTC: { glyph: "\u0141", background: "#345d9d", ink: "#f5f5f5" },
});

export interface InstrumentMark {
  /** What the disc says: a currency sign, or a one-to-two letter monogram — never the whole ticker. */
  initial: string;
  /** Inline paint for the disc (a colour or a gradient) and its ink. */
  background: string;
  ink: string;
  /** `sign` for a recognised asset's currency sign, `monogram` for the derived fallback. */
  kind: "sign" | "monogram";
}

/** The base asset a symbol is about (`instrument:v1:…`, `BTCUSDT`, `AAPL`). */
export function markAsset(raw: string): string {
  const canonical = canonicalDisplayParts(raw);
  return (canonical?.base ?? splitBareTicker(displayTicker(raw))?.[0] ?? displayTicker(raw)).toUpperCase();
}

/**
 * The mark for a base asset (`BTC`, `SOL`, `AAPL`) at a disc size in px.
 *
 * A legible currency sign where one exists (₿ ₮ $ ₳ Ð Ł); otherwise the
 * ticker itself — three letters from a 22px disc up, two below — on the
 * asset's recognisable colour, or on a hue derived from its name.
 */
export function assetMark(asset: string, size = 20, identity?: string | null): InstrumentMark {
  const key = asset.toUpperCase();
  const letters = key.replace(/[^A-Z0-9]/g, "").slice(0, size >= 22 ? 3 : 2) || "?";
  /*
   * R25 (theme-3 #4): keyed on the INSTRUMENT, not the ticker text. The known
   * table is crypto assets; an equity, ETF, FX pair or index that happens to
   * share letters with one (the "USD" ETF, USD in a forex pair) never borrows
   * its colour, and two such instruments get different hues.
   */
  const type = identity ? canonicalDisplayParts(identity)?.type ?? null : null;
  const crypto = type === null || type === "spot" || type === "perpetual" || type === "future";
  const known = crypto ? KNOWN_MARKS[key] : undefined;
  if (known?.glyph) return { initial: known.glyph, background: known.background, ink: known.ink, kind: "sign" };
  if (known) return { initial: letters, background: known.background, ink: known.ink, kind: "monogram" };
  let hue = 0;
  for (const c of `${crypto ? "" : `${type}:`}${key}`) hue = (hue * 31 + c.charCodeAt(0)) % 360;
  return { initial: letters, background: `hsl(${hue} 38% 30%)`, ink: `hsl(${hue} 70% 86%)`, kind: "monogram" };
}

/** The disc this installation draws for an instrument. */
export function instrumentMark(raw: string): InstrumentMark {
  return assetMark(markAsset(raw), 20, raw);
}

/**
 * Whether this instrument's market is open right now, or null when this build
 * cannot know (R3b-24).
 *
 * The reference puts a market-status dot after the venue. Crypto spot and
 * crypto derivatives trade continuously, which is a fact about the market and
 * not a guess — the watchlist's details panel already says `Market open` for
 * exactly these and `Streaming` for the rest. For an equity, an FX pair or a
 * dated future the answer depends on a session calendar this installation does
 * not hold, and a dot that guessed would be a green light on a closed market.
 * Null renders nothing, which is the honest state.
 */
export function marketOpen(raw: string): boolean | null {
  const canonical = canonicalDisplayParts(raw);
  if (!canonical) return true; // legacy bare tickers here are Binance spot
  return canonical.type === "spot" || canonical.type === "perpetual" ? true : null;
}
