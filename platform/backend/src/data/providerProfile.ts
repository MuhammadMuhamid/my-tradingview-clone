/**
 * Where market data comes from, written down instead of scattered.
 *
 * ── What this changes: nothing ─────────────────────────────────────────────
 *
 * The primary REST origin, the alternates, the host allowlist and the stream
 * origins are exactly what this build already used — `config`'s
 * `BINANCE_MARKET_DATA_HOSTS` for REST and the browser's own
 * `MARKET_STREAM_ORIGINS` for the websocket. This is a description of that
 * policy in one shape, not a new policy: no endpoint is added, none is
 * removed, and nothing here loosens the allowlist that makes a mistyped host
 * a startup failure rather than a silent price source.
 *
 * ── Why write it down at all ───────────────────────────────────────────────
 *
 * Because "which hosts may this process talk to for prices" is currently three
 * separate facts in three files, and a second provider — whenever one is
 * actually implemented — would make it six. A profile makes the answer one
 * object that a facade, an operator surface and a CSP review can all read.
 *
 * ── Binance.US ─────────────────────────────────────────────────────────────
 *
 * Absent from this profile, deliberately. It is a different venue (see
 * `types/instrument`), not a host variant of this one; it has its own
 * read-only market-data provider, `binanceus-spot`, with distinct ids.
 */
import { BINANCE_MARKET_DATA_HOSTS, DEFAULT_BINANCE_MARKET_DATA_BASE_URL, config } from "../config";
import { CRYPTO_SPOT, DEFAULT_VENUE, type AssetClass } from "../types/instrument";

export interface ProviderProfile {
  /** Stable id for the implementation this profile describes. */
  id: string;
  label: string;
  venue: string;
  assetClass: AssetClass;

  /** Default REST origin when nothing is configured. */
  restPrimary: string;
  /**
   * Public market-data-only origins that serve the identical REST surface,
   * under the same Terms and location eligibility. Selection is only ever an
   * explicit `BINANCE_MARKET_DATA_BASE_URL` choice where Binance is
   * permitted; never an automatic fallback after a 451/403.
   */
  restAlternates: readonly string[];
  /** Every host the REST allowlist accepts. A value outside it fails at boot. */
  restAllowedHosts: readonly string[];

  /**
   * Websocket origins this installation advertises for Binance Spot, from
   * `binanceStreamOriginsFor` (the operator's explicit host choice; official
   * by default). The browser consumes the server-provided origins rather than
   * its own list (LIVE-01); a test asserts each is one the browser allows.
   */
  streamOrigins: readonly string[];

  /**
   * What is knowingly NOT covered. Availability by region is a real property
   * of these hosts and is recorded as an observation, never as a mechanism:
   * nothing in this repository routes around a geographic restriction.
   */
  notes: readonly string[];
}

/**
 * The Binance Spot stream origin this installation advertises.
 *
 * Follows the operator's explicit REST host choice: the official stream host
 * by default; `data-stream.binance.vision` only when
 * `BINANCE_MARKET_DATA_BASE_URL` is deliberately set to
 * `data-api.binance.vision` — Binance's documented equivalent public host,
 * under the same Terms and location eligibility (DATA-03). One origin: there
 * is no second host to fall back to after a refusal.
 */
export function binanceStreamOriginsFor(restBaseUrl: string): readonly string[] {
  return new URL(restBaseUrl).hostname === "data-api.binance.vision"
    ? ["wss://data-stream.binance.vision"] : ["wss://stream.binance.com:9443"];
}

export const BINANCE_STREAM_ORIGINS: readonly string[] = binanceStreamOriginsFor(config.binanceMarketDataBaseUrl);

export const BINANCE_SPOT_PROFILE: ProviderProfile = Object.freeze({
  id: "binance-spot",
  label: "Binance Spot (public market data)",
  venue: DEFAULT_VENUE,
  assetClass: CRYPTO_SPOT,

  restPrimary: DEFAULT_BINANCE_MARKET_DATA_BASE_URL,
  restAlternates: Object.freeze(["https://data-api.binance.vision"]),
  restAllowedHosts: Object.freeze([...BINANCE_MARKET_DATA_HOSTS]),

  streamOrigins: Object.freeze([...BINANCE_STREAM_ORIGINS]),

  notes: Object.freeze([
    "Public endpoints only: no credential is ever attached, and no account or " +
      "order endpoint is reachable through this profile.",
    "api.binance.com answers HTTP 451 where Binance's Terms restrict the location " +
      "(for example the United States). data-api.binance.vision is under the same " +
      "Terms and eligibility, so it is not an alternative there: a 451 stops and is " +
      "reported as \"Binance is not available from this location\". Selecting the " +
      "vision host is an explicit deployment choice where Binance is permitted.",
    "Binance.US is a separate venue with its own provider (market/officialSpotAdapters, " +
      "binanceus-spot); it is never a host variant of, or fallback for, this profile.",
  ]),
}) as ProviderProfile;

/** Every profile this build implements. One, for now, and that is the point. */
export const PROVIDER_PROFILES: readonly ProviderProfile[] = Object.freeze([
  BINANCE_SPOT_PROFILE,
]);

export function providerProfileFor(venue: string): ProviderProfile | null {
  const upper = venue.toUpperCase();
  return PROVIDER_PROFILES.find((p) => p.venue === upper) ?? null;
}
