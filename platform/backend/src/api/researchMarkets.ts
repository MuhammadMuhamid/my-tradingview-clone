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
 */
import type { ProviderRegistry } from "../market/registry";
import { venueRegistry } from "../market/venues";
import { marketDataReach, type MarketDataReach } from "../data/marketDataReach";
import { VENUE_DEFAULT_TAKER_FEES, type VenueFeeDefault } from "../engine/marketSource";

export interface ResearchMarket { symbol: string; label: string; venueId: string; venueLabel: string; providerId: string }

export interface ResearchMarkets {
  binance: MarketDataReach;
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

export async function researchMarkets(
  registry: ProviderRegistry, reach: () => Promise<MarketDataReach> = () => marketDataReach(),
): Promise<ResearchMarkets> {
  const [binance, ...byVenue] = await Promise.all([reach(), ...VENUES.map((venue) => venueSuggestions(registry, venue))]);
  const suggestions = byVenue.flat();
  const first = suggestions[0];
  const defaultMarket = binance.state === "reachable" || !first ? null : {
    ...first,
    reason: binance.state === "refused_here"
      ? `Binance refuses market-data requests from this server's location, so ${first.label} is chosen instead.`
      : `Binance market data could not be reached just now, so ${first.label} is chosen instead.`,
  };
  return { binance, suggestions, defaultMarket, fees: { ...VENUE_DEFAULT_TAKER_FEES } };
}
