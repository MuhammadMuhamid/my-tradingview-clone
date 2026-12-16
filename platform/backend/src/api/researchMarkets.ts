/**
 * RESBT-01: what the Backtest and Optimize forms offer as markets.
 *
 * The forms listed only the Binance pairs in the `symbols` table, so from a
 * host where Binance answers 451 every choice failed. This answers:
 *
 *   - `binance`: the existing reach probe (`data/marketDataReach.ts`);
 *   - `suggestions`: BTC, ETH and SOL against USD on Coinbase and Kraken, as
 *     the venues' own catalogs list them (exact canonical ids, nothing
 *     guessed: Kraken's bitcoin may be listed as XBT), skipping a venue the
 *     registry reports unavailable or whose catalog does not answer in time;
 *   - `defaultMarket`: null while Binance is reachable (the forms keep their
 *     Binance default), otherwise the first suggestion that can be read here;
 *   - `fees`: each venue's default taker fee and its source, so the form can
 *     set and label the commission when the market changes.
 *
 * Any other crypto spot market stays choosable through the symbol search.
 *
 * RESBT-02: after the crypto suggestions, a few U.S. stocks/ETFs (Alpaca) and
 * OANDA FX pairs, when this server is connected to them. They never become
 * the default market; any other stock, ETF or FX pair is in the symbol search.
 */
import type { ProviderRegistry } from "../market/registry";
import { venueRegistry } from "../market/venues";
import { marketDataReach, type MarketDataReach } from "../data/marketDataReach";
import { VENUE_DEFAULT_TAKER_FEES, type VenueFeeDefault } from "../engine/marketSource";

export interface ResearchMarket { symbol: string; label: string; venueId: string; venueLabel: string; providerId: string }

/** RESBT-02: where a venue's prices come from and how far back it serves, in words. */
export interface VenueSource { providerLabel: string; history: string }

export interface ResearchMarkets {
  binance: MarketDataReach;
  /** RESBT-02: per venue this server can read candles from. */
  sources: Record<string, VenueSource>;
  suggestions: ResearchMarket[];
  defaultMarket: (ResearchMarket & { reason: string }) | null;
  fees: Record<string, VenueFeeDefault>;
}

const VENUES = ["COINBASE", "KRAKEN"] as const;
const BASES = ["BTC", "ETH", "SOL"] as const;
const CATALOG_WAIT_MS = 6_000;

async function venueSuggestions(registry: ProviderRegistry, venueId: string): Promise<ResearchMarket[]> {
  const venueLabel = venueRegistry.get(venueId)?.label ?? venueId;
  for (const provider of registry.forVenue(venueId)) {
    if (provider.catalog.availability.support !== "supported") continue;
    if (provider.candles.availability.support !== "supported") continue;
    if (registry.health(provider.id).state === "unavailable") continue;
    let timer: NodeJS.Timeout | undefined;
    try {
      const catalog = await Promise.race([
        registry.catalog(provider.id),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("catalog timeout")), CATALOG_WAIT_MS); }),
      ]);
      const found: ResearchMarket[] = [];
      for (const base of BASES) {
        const item = catalog.find((row) => row.identity.assetClass === "crypto" && row.identity.instrumentType === "spot"
          && row.identity.quoteAsset === "USD" && row.listing.status !== "delisted"
          && (row.identity.baseAsset === base || (base === "BTC" && row.identity.baseAsset === "XBT")));
        if (item) {
          found.push({ symbol: item.identity.canonicalId, venueId, venueLabel, providerId: provider.id,
            label: `${venueLabel} ${base}/USD` });
        }
      }
      if (found.length > 0) return found;
    } catch {
      /* this venue offers nothing here now; the symbol search still can */
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  return [];
}

/** Stocks, ETFs and FX pairs offered when connected: venue, type, base, quote, label. */
const OTHER_SUGGESTIONS: readonly { venueId: string; type: string; base: string; quote: string; label: string }[] = [
  { venueId: "NASDAQ", type: "stock", base: "AAPL", quote: "USD", label: "AAPL (Nasdaq)" },
  { venueId: "ARCA", type: "etf", base: "SPY", quote: "USD", label: "SPY (NYSE Arca)" },
  { venueId: "OANDA", type: "fx_pair", base: "EUR", quote: "USD", label: "OANDA EUR/USD" },
  { venueId: "OANDA", type: "fx_pair", base: "USD", quote: "JPY", label: "OANDA USD/JPY" },
];

async function otherSuggestions(registry: ProviderRegistry): Promise<ResearchMarket[]> {
  const found: ResearchMarket[] = [];
  const catalogs = new Map<string, Promise<Awaited<ReturnType<ProviderRegistry["catalog"]>> | null>>();
  for (const want of OTHER_SUGGESTIONS) {
    for (const provider of registry.forVenue(want.venueId)) {
      if (provider.catalog.availability.support !== "supported") continue;
      if (provider.candles.availability.support !== "supported") continue;
      if (registry.health(provider.id).state === "unavailable") continue;
      if (!catalogs.has(provider.id)) {
        let timer: NodeJS.Timeout | undefined;
        catalogs.set(provider.id, Promise.race([
          registry.catalog(provider.id),
          new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("catalog timeout")), CATALOG_WAIT_MS); }),
        ]).catch(() => null).finally(() => { if (timer) clearTimeout(timer); }));
      }
      const catalog = await catalogs.get(provider.id)!;
      const item = catalog?.find((row) => row.identity.venueId === want.venueId && row.identity.instrumentType === want.type
        && row.identity.baseAsset === want.base && row.identity.quoteAsset === want.quote && row.listing.status !== "delisted");
      if (item) {
        found.push({ symbol: item.identity.canonicalId, venueId: want.venueId, providerId: provider.id, label: want.label,
          venueLabel: venueRegistry.get(want.venueId)?.label ?? want.venueId });
        break;
      }
    }
  }
  return found;
}

/**
 * Each readable venue's source and history reach, from the provider's own
 * declaration: a recent-history window is stated in bars; otherwise the run
 * loads whatever the provider publishes and the result states the range it
 * actually loaded. No start date is claimed that was not observed.
 */
export function venueSources(registry: ProviderRegistry): Record<string, VenueSource> {
  const out: Record<string, VenueSource> = {};
  for (const provider of registry.all()) {
    if (provider.candles.availability.support !== "supported" || registry.health(provider.id).state === "unavailable") continue;
    const window = provider.candles.pagination.maximumBars;
    const history = window !== undefined
      ? `History: only the most recent ${window.toLocaleString("en-US")} bars of each timeframe.`
      : "History: as far back as it publishes; the result shows the dates actually loaded.";
    for (const venueId of provider.venueIds) out[venueId] ??= { providerLabel: provider.label, history };
  }
  return out;
}

export async function researchMarkets(
  registry: ProviderRegistry, reach: () => Promise<MarketDataReach> = () => marketDataReach(),
): Promise<ResearchMarkets> {
  const [binance, other, ...byVenue] = await Promise.all([reach(), otherSuggestions(registry),
    ...VENUES.map((venue) => venueSuggestions(registry, venue))]);
  const crypto = byVenue.flat();
  const suggestions = [...crypto, ...other];
  const first = crypto[0];
  const defaultMarket = binance.state === "reachable" || !first ? null : {
    ...first,
    reason: binance.state === "refused_here"
      ? `Binance refuses market-data requests from this server's location, so ${first.label} is chosen instead.`
      : `Binance market data could not be reached just now, so ${first.label} is chosen instead.`,
  };
  return { binance, sources: venueSources(registry), suggestions, defaultMarket, fees: { ...VENUE_DEFAULT_TAKER_FEES } };
}
