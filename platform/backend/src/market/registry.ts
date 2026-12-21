import type {
  MarketDataProviderAdapter, ProviderHealthSnapshot, ProviderHealthState,
} from "./provider";
import type { CanonicalInstrument } from "./model";
import type { Candle, Interval } from "../types/market";
import { INTERVAL_MS } from "../types/market";
import { ProviderCandleCache, type CandleCacheOptions, type CandleCacheResult } from "./candleCache";
import { CandleRangeTooLargeError, ProviderUnavailableError } from "./retry";

interface MutableHealth {
  consecutiveFailures: number;
  lastSuccessAt: number | null;
  lastFailureAt: number | null;
  rateLimitedUntil: number | null;
  /** The typed reason of the latest failure when it was a declared unavailability; cleared by a success. */
  unavailable: { kind: ProviderUnavailableError["kind"]; reason: string } | null;
}

export class ProviderRegistry {
  private readonly providers = new Map<string, MarketDataProviderAdapter>();
  private readonly healthByProvider = new Map<string, MutableHealth>();
  private readonly catalogCache = new Map<string, { expiresAt: number; value: readonly CanonicalInstrument[] }>();
  private readonly catalogInflight = new Map<string, Promise<readonly CanonicalInstrument[]>>();
  /**
   * OWNER17 UX-01 review F3: a failed catalogue read is remembered briefly
   * too, so a burst of searches does not re-ask (and re-count against) a
   * provider that has just failed.
   */
  private readonly catalogFailures = new Map<string, { expiresAt: number; error: unknown }>();
  static readonly CATALOG_FAILURE_TTL_MS = 5_000;
  /** Closed provider bars held between chart requests; one per registry. */
  readonly candleCache: ProviderCandleCache;

  constructor(options: { candleCache?: CandleCacheOptions } = {}) {
    this.candleCache = new ProviderCandleCache(options.candleCache);
  }

  register(provider: MarketDataProviderAdapter): void {
    const id = provider.id.toLowerCase();
    if (this.providers.has(id)) throw new Error(`provider already registered: ${provider.id}`);
    this.providers.set(id, provider);
    this.healthByProvider.set(id, {
      consecutiveFailures: 0, lastSuccessAt: null, lastFailureAt: null, rateLimitedUntil: null, unavailable: null,
    });
  }

  get(providerId: string): MarketDataProviderAdapter | null {
    return this.providers.get(providerId.toLowerCase()) ?? null;
  }

  all(): readonly MarketDataProviderAdapter[] {
    return [...this.providers.values()];
  }

  forVenue(venueId: string): readonly MarketDataProviderAdapter[] {
    const venue = venueId.toUpperCase();
    return this.all().filter((provider) => provider.venueIds.includes(venue));
  }

  async call<T>(providerId: string, operation: (provider: MarketDataProviderAdapter) => Promise<T>,
    now = Date.now()): Promise<T> {
    const provider = this.get(providerId);
    if (!provider) throw new Error(`provider is not registered: ${providerId}`);
    const health = this.healthByProvider.get(provider.id.toLowerCase())!;
    try {
      const value = await operation(provider);
      health.consecutiveFailures = 0;
      health.lastSuccessAt = now;
      health.rateLimitedUntil = null;
      health.unavailable = null;
      return value;
    } catch (error) {
      // A caller that went away (a chart switching symbol) says nothing about
      // the provider; counting it would mark a healthy venue unavailable after
      // three quick switches.
      if (error instanceof Error && error.name === "AbortError") throw error;
      // Likewise a request that asked for more than can be paged is the caller's error.
      if (error instanceof CandleRangeTooLargeError) throw error;
      health.consecutiveFailures += 1;
      health.lastFailureAt = now;
      health.unavailable = error instanceof ProviderUnavailableError ? { kind: error.kind, reason: error.reason } : null;
      const retryAfterMs = typeof error === "object" && error !== null &&
        "retryAfterMs" in error && typeof error.retryAfterMs === "number"
        ? Math.max(0, error.retryAfterMs) : null;
      health.rateLimitedUntil = retryAfterMs === null ? null : now + retryAfterMs;
      throw error;
    }
  }

  /**
   * One bounded provider catalog read shared by search, watchlists, metadata and
   * rapid symbol switching. A 100-row mixed watchlist must not turn into 100
   * identical upstream directory requests; concurrent misses coalesce too.
   */
  async catalog(providerId: string, now = Date.now(), ttlMs = 15_000): Promise<readonly CanonicalInstrument[]> {
    const id = providerId.toLowerCase();
    const cached = this.catalogCache.get(id);
    if (cached && cached.expiresAt > now) return cached.value;
    const failed = this.catalogFailures.get(id);
    if (failed && failed.expiresAt > now) throw failed.error;
    const active = this.catalogInflight.get(id);
    if (active) return active;
    const request = this.call(providerId, async (provider) => {
      if (provider.catalog.availability.support !== "supported") {
        throw new ProviderUnavailableError(provider.catalog.availability.reason, "not_supported");
      }
      return provider.catalog.list();
    }, now).then((value) => {
      this.catalogCache.set(id, { expiresAt: now + Math.max(0, ttlMs), value });
      this.catalogFailures.delete(id);
      return value;
    }, (error: unknown) => {
      this.catalogFailures.set(id, { expiresAt: now + ProviderRegistry.CATALOG_FAILURE_TTL_MS, error });
      throw error;
    }).finally(() => this.catalogInflight.delete(id));
    this.catalogInflight.set(id, request);
    return request;
  }

  /**
   * A provider's bars for [startMs, endMs] through the candle cache.
   *
   * Every provider fetch the cache decides to make still goes through `call`,
   * so health and rate-limit state see it; an answer served from held bars
   * makes no provider call and so says nothing about the provider's health.
   */
  async candles(providerId: string, venueId: string, providerSymbol: string, interval: Interval,
    startMs: number, endMs: number, signal?: AbortSignal): Promise<CandleCacheResult> {
    const provider = this.get(providerId);
    if (!provider) throw new Error(`provider is not registered: ${providerId}`);
    // B-07: a provider that declares it cannot serve candles is never called.
    // The declaration's reason is the answer, typed, rather than a 502 from
    // whatever its unimplemented fetch happens to throw.
    if (provider.candles.availability.support !== "supported") {
      throw new ProviderUnavailableError(provider.candles.availability.reason, "not_supported");
    }
    return this.candleCache.read({
      venueId, providerId: provider.id, providerSymbol, interval, stepMs: INTERVAL_MS[interval],
      startMs, endMs, closedBarsOnly: provider.candles.closedBarsOnly === true,
      // The caller's own signal. Reads of one series are serialised, never
      // shared, so an abandoned read fails only itself: the next reader of the
      // same series then makes its own fetch, and nothing half-read is stored.
      fetch: (from, to): Promise<Candle[]> => this.call(provider.id, (registered) =>
        registered.candles.fetch(providerSymbol, interval, from, to, signal)),
    });
  }

  clearCatalog(providerId?: string): void {
    if (providerId) {
      this.catalogCache.delete(providerId.toLowerCase());
      this.catalogFailures.delete(providerId.toLowerCase());
    } else {
      this.catalogCache.clear();
      this.catalogFailures.clear();
    }
  }

  health(providerId: string, now = Date.now()): ProviderHealthSnapshot {
    const provider = this.get(providerId);
    if (!provider) throw new Error(`provider is not registered: ${providerId}`);
    const current = this.healthByProvider.get(provider.id.toLowerCase())!;
    const stale = current.lastSuccessAt !== null && now - current.lastSuccessAt > provider.healthPolicy.staleAfterMs;
    let state: ProviderHealthState = "unknown";
    if (current.rateLimitedUntil !== null && current.rateLimitedUntil > now) state = "rate_limited";
    // X-08: a declared unavailability (HTTP 451, no connection) is not a
    // transient fault to count up to a threshold; it is the state, now.
    else if (current.unavailable !== null) state = "unavailable";
    else if (current.consecutiveFailures >= provider.healthPolicy.unavailableAfterFailures) state = "unavailable";
    else if (current.consecutiveFailures > 0 || stale) state = "degraded";
    else if (current.lastSuccessAt !== null) state = "healthy";
    return {
      providerId: provider.id,
      state,
      consecutiveFailures: current.consecutiveFailures,
      lastSuccessAt: current.lastSuccessAt,
      lastFailureAt: current.lastFailureAt,
      stale,
      retryAfterMs: current.rateLimitedUntil === null ? null : Math.max(0, current.rateLimitedUntil - now),
      ...(current.unavailable ? { unavailable: { ...current.unavailable } } : {}),
    };
  }
}
