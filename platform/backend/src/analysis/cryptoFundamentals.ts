/**
 * R23 C3: asset-level facts for a crypto SPOT listing, from public reference
 * sources, for the read-only instrument analysis workspace.
 *
 * ── Identity: never a ticker ───────────────────────────────────────────────
 * A listing reaches an asset only through the curated, evidence-backed
 * cross-venue mapping (`shariah/underlyingIdentity.ts`, TS_UNDERLYING_IDENTITY_V1):
 * the venue's own asset code on that venue names the native asset. Each mapped
 * asset then names ONE CoinGecko coin id below, and the coin record CoinGecko
 * returns is checked again at read time — the id must match and the coin must
 * be NATIVE (no asset platform, i.e. not a token, wrapped or bridged copy).
 * DefiLlama's chain is chosen by its own `gecko_id` field equal to that coin
 * id, never by a symbol. Anything unmapped is refused with the reason.
 *
 * ── What is shown ──────────────────────────────────────────────────────────
 * Only values the source reports (market cap, rank, FDV, supplies, aggregate
 * 24h volume, ATH and drawdown, network TVL) plus three plainly derived
 * ratios (dominance = market cap / CoinGecko total market cap; market cap /
 * TVL). Market cap is the asset's, as the source reports it; nothing is
 * summed from venue tickers, and the source's aggregate price is labelled as
 * an aggregate, not this listing's price. Missing → `null` with the reason.
 *
 * ── Terms ──────────────────────────────────────────────────────────────────
 * CoinGecko public API (keyless, IP rate-limited; API terms §4.3 require a
 * visible "Powered by CoinGecko" attribution linked near the data, §6.1 a
 * cache refresh at least every 24 h). DefiLlama free API (keyless, rate
 * limited, no key read). Checked 2026-12-20. Cache: current facts 10 min,
 * series 6 h, a failed refresh serves the last value (≤ 24 h) marked stale.
 */
import { parseInstrumentId, underlyingOf, UNDERLYING_IDENTITY_ENTRIES, UNDERLYING_IDENTITY_VERSION } from "../shariah/underlyingIdentity";
import { SourceCache, SourceError, getJson, type Cached, type Fetcher } from "./sourceCache";
import { CM_ASSETS, CM_SOURCE, coinMetricsEnabled, coinMetricsOffReason, createCoinMetrics, type CmAsset, type CmData } from "./coinMetrics";
import { buildFinancialPanels, buildNetworkPanels, buildOwnershipPanels, normalizeChainFees } from "./onchainAnalysis";
import type { Panel, Unavailable } from "./panels";
import { MEMPOOL_SOURCE, createMempool } from "./mempoolSpace";
import { analysisPersonalUse } from "./personalUse";
import { BG_SOURCE, bgeometricsEnabled, bgeometricsOffReason, createBgeometrics } from "./bgeometrics";

export const ANALYSIS_CONTRACT_VERSION = "analysis.v1";

export interface CoinSource {
  coingeckoId: string;
  /** What was checked, and when, to pin this coin id to the mapped asset. */
  evidence: string;
}

/** Keyed by the underlying-identity entry id. Adding one is a reviewed change. */
export const CRYPTO_FUNDAMENTAL_SOURCES: Readonly<Record<string, CoinSource>> = Object.freeze({
  BTC: { coingeckoId: "bitcoin", evidence: "CoinGecko /coins/bitcoin: name “Bitcoin”, asset_platform_id null (native coin); DefiLlama chain “Bitcoin” gecko_id bitcoin. Read 2026-12-20." },
  ETH: { coingeckoId: "ethereum", evidence: "CoinGecko /coins/ethereum: name “Ethereum”, asset_platform_id null (native coin); DefiLlama chain “Ethereum” gecko_id ethereum. Read 2026-12-20." },
  SOL: { coingeckoId: "solana", evidence: "CoinGecko /coins/solana: name “Solana”, asset_platform_id null (native coin); DefiLlama chain “Solana” gecko_id solana. Read 2026-12-20." },
});

/**
 * R25 (ledger P-43): reference-data venue coverage beyond the Shariah mapping.
 *
 * TS_UNDERLYING_IDENTITY_V1 (shariah/underlyingIdentity.ts) covers Binance,
 * Coinbase and Kraken and is ALSO what the Shariah cross-venue adoption
 * reads — so it is not widened here. This list admits further venues for the
 * analysis workspace's REFERENCE data only (facts about the asset, never a
 * Shariah decision), each by the venue's OWN public metadata naming the
 * native asset — never by a ticker match. Read 2026-12-21.
 */
export const ANALYSIS_VENUE_EXTENSION: ReadonlyArray<{ venueId: string; baseAsset: string; entryId: string; evidence: string }> = Object.freeze([
  ...(["BTC", "ETH", "SOL"] as const).map((code) => ({ venueId: "GATEIO", baseAsset: code, entryId: code,
    evidence: `Gate API v4 GET /spot/currencies/${code}: name “${{ BTC: "Bitcoin", ETH: "Ethereum", SOL: "Solana" }[code]}”, native chain “${{ BTC: "BTC", ETH: "ETH", SOL: "SOL" }[code]}” with no token contract (other chains listed are deposit networks, not what the spot pair trades). Read 2026-12-21.` })),
  ...(["BTC", "ETH", "SOL"] as const).map((code) => ({ venueId: "OKX", baseAsset: code, entryId: code,
    evidence: `OKX GET /api/v5/public/instruments (SPOT ${code}-USDT) baseCcy ${code}; OKX's own ${code}-USDT index (GET /api/v5/market/index-components) is computed from the ${code} spot pairs of Binance, Coinbase and others — OKX itself treats its ${code} as that same asset. Read 2026-12-21.` })),
]);

/** Assets whose network is a smart-contract platform (market cap ÷ DeFi TVL is meaningful). */
export const SMART_CONTRACT_PLATFORMS: ReadonlySet<string> = new Set(["ETH", "SOL"]);

export type CryptoIdentity =
  | { ok: true; entryId: string; entryName: string; definition: string; mappingVersion: string;
    venueId: string; baseAsset: string; coingeckoId: string; evidence: string }
  | { ok: false; code: "not_canonical" | "not_spot" | "no_verified_identity"; reason: string };

export function resolveCryptoAsset(canonicalId: string): CryptoIdentity {
  const parts = parseInstrumentId(canonicalId);
  if (!parts) return { ok: false, code: "not_canonical", reason: "Asset facts need one exact listing (venue and pair)." };
  if (parts.instrumentType !== "spot") {
    // The copy names what the listing actually is: a contract is not the asset; a stock, fund or currency pair has no crypto asset record.
    const contract = parts.instrumentType === "perpetual" || parts.instrumentType === "future";
    return { ok: false, code: "not_spot",
      reason: contract
        ? "Crypto asset data is shown for spot listings. A contract on the asset is not the asset itself — open the spot listing."
        : `Crypto asset data applies to crypto spot listings; this listing is ${{ stock: "a stock", etf: "a fund (ETF)", fx_pair: "a currency pair",
          commodity: "a commodity", index: "an index", continuous_future: "a futures series" }[parts.instrumentType] ?? `a ${parts.instrumentType.replace(/_/g, " ")} listing`}.` };
  }
  const shariahEntry = underlyingOf(parts.venueId, parts.baseAsset, "spot");
  const extension = shariahEntry ? null : ANALYSIS_VENUE_EXTENSION.find((x) => x.venueId === parts.venueId && x.baseAsset === parts.baseAsset) ?? null;
  const entry = shariahEntry ?? (extension ? UNDERLYING_IDENTITY_ENTRIES.find((e) => e.id === extension.entryId) ?? null : null);
  const source = entry ? CRYPTO_FUNDAMENTAL_SOURCES[entry.id] : undefined;
  if (entry && source && extension) {
    return { ok: true, entryId: entry.id, entryName: entry.name, definition: entry.definition,
      mappingVersion: `${UNDERLYING_IDENTITY_VERSION} + analysis venue extension R25`, venueId: parts.venueId, baseAsset: parts.baseAsset,
      coingeckoId: source.coingeckoId, evidence: `${extension.evidence} ${source.evidence}` };
  }
  if (!entry || !source) {
    // User-facing copy: the mapping's internal version id stays in `mappingVersion`, never in the reason.
    return { ok: false, code: "no_verified_identity",
      reason: `No verified asset identity maps ${parts.venueId}'s ${parts.baseAsset} to a native asset with a reference source ` +
        `(the verified mapping covers Bitcoin, Ether and Solana on Binance, Coinbase, Kraken, OKX and Gate). Facts are never matched by ticker.` };
  }
  return { ok: true, entryId: entry.id, entryName: entry.name, definition: entry.definition,
    mappingVersion: UNDERLYING_IDENTITY_VERSION, venueId: parts.venueId, baseAsset: parts.baseAsset,
    coingeckoId: source.coingeckoId, evidence: source.evidence };
}

// ── normalisation (pure) ──────────────────────────────────────────────────

const num = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
const signed = (value: unknown): number | null => typeof value === "number" && Number.isFinite(value) ? value : null;
const iso = (value: unknown): string | null =>
  typeof value === "string" && Number.isFinite(Date.parse(value)) ? new Date(Date.parse(value)).toISOString() : null;
const usd = (value: unknown): number | null =>
  value && typeof value === "object" ? num((value as Record<string, unknown>).usd) : null;

export interface CoinFacts {
  id: string; name: string; symbol: string;
  lastUpdated: string | null;
  priceUsd: number | null; marketCapUsd: number | null; rank: number | null; fdvUsd: number | null;
  circulating: number | null; total: number | null; max: number | null; volume24hUsd: number | null;
  athUsd: number | null; athDate: string | null; athChangePct: number | null;
  /** R26 Social: CoinGecko's own community figures — share of today's up-votes on its page, users with it in a watchlist. */
  sentimentUpPct?: number | null; watchlistUsers?: number | null;
}

/** CoinGecko `/coins/{id}` → facts. Throws when the record is not the expected native coin. */
export function normalizeCoin(raw: unknown, expectedId: string): CoinFacts {
  if (!raw || typeof raw !== "object") throw new SourceError("CoinGecko sent no coin record", "malformed");
  const r = raw as Record<string, unknown>;
  if (r.id !== expectedId) throw new SourceError(`CoinGecko answered for “${String(r.id)}”, not ${expectedId}`, "malformed");
  if (r.asset_platform_id !== null && r.asset_platform_id !== undefined) {
    throw new SourceError(`CoinGecko lists ${expectedId} as a token on ${String(r.asset_platform_id)}, not a native coin`, "malformed");
  }
  const md = (r.market_data && typeof r.market_data === "object" ? r.market_data : {}) as Record<string, unknown>;
  return {
    id: expectedId, name: typeof r.name === "string" ? r.name : expectedId,
    symbol: typeof r.symbol === "string" ? r.symbol.toUpperCase() : "",
    lastUpdated: iso(md.last_updated) ?? iso(r.last_updated),
    priceUsd: usd(md.current_price), marketCapUsd: usd(md.market_cap),
    rank: num(md.market_cap_rank) ?? num(r.market_cap_rank), fdvUsd: usd(md.fully_diluted_valuation),
    circulating: num(md.circulating_supply), total: num(md.total_supply), max: num(md.max_supply),
    volume24hUsd: usd(md.total_volume), athUsd: usd(md.ath),
    athDate: md.ath_date && typeof md.ath_date === "object" ? iso((md.ath_date as Record<string, unknown>).usd) : null,
    athChangePct: md.ath_change_percentage && typeof md.ath_change_percentage === "object"
      ? signed((md.ath_change_percentage as Record<string, unknown>).usd) : null,
    sentimentUpPct: num(r.sentiment_votes_up_percentage), watchlistUsers: num(r.watchlist_portfolio_users),
  };
}

/** CoinGecko `/global` → the total market cap in USD and its time. */
export function normalizeGlobal(raw: unknown): { totalMarketCapUsd: number | null; updatedAt: string | null } {
  const data = raw && typeof raw === "object" ? (raw as Record<string, unknown>).data as Record<string, unknown> | undefined : undefined;
  if (!data) throw new SourceError("CoinGecko sent no global record", "malformed");
  const updated = num(data.updated_at);
  return { totalMarketCapUsd: usd(data.total_market_cap), updatedAt: updated !== null ? new Date(updated * 1000).toISOString() : null };
}

/** DefiLlama `/v2/chains` → the chain whose `gecko_id` is the coin id, or null. */
export function chainForCoin(raw: unknown, coingeckoId: string): { name: string; tvlUsd: number | null } | null {
  if (!Array.isArray(raw)) throw new SourceError("DefiLlama sent no chain list", "malformed");
  const matches = raw.filter((c) => c && typeof c === "object" && (c as Record<string, unknown>).gecko_id === coingeckoId);
  if (matches.length !== 1) return null; // none, or ambiguous: refuse rather than pick
  const chain = matches[0] as Record<string, unknown>;
  return typeof chain.name === "string" ? { name: chain.name, tvlUsd: num(chain.tvl) } : null;
}

export type Point = [number, number];

/** `[[ms, value], …]` → finite, ascending, de-duplicated points. */
export function cleanSeries(raw: unknown): Point[] {
  if (!Array.isArray(raw)) return [];
  const byTime = new Map<number, number>();
  for (const row of raw) {
    if (!Array.isArray(row)) continue;
    const t = signed(row[0]), v = num(row[1]);
    if (t !== null && v !== null) byTime.set(t, v);
  }
  return [...byTime.entries()].sort((a, b) => a[0] - b[0]);
}

export interface Fact { key: string; label: string; value: number | null; unit: string; source: string;
  asOf: string | null; note?: string; reason?: string }

export interface CryptoAnalysis {
  contractVersion: typeof ANALYSIS_CONTRACT_VERSION;
  instrumentId: string;
  identity: Extract<CryptoIdentity, { ok: true }>;
  facts: Fact[];
  series: { marketCap: { unit: "USD"; source: string; points: Point[]; fetchedAt: string; stale: boolean } | null;
    tvl: { unit: "USD"; source: string; chain: string; points: Point[]; fetchedAt: string; stale: boolean } | null };
  sources: AnalysisSource[];
  /** R25: historical panels (Financials) and the families that cannot be shown, with the reason. */
  panels: Panel[];
  unavailable: Unavailable[];
}

export interface AnalysisSource { id: string; name: string; url: string; attribution: string; licence?: string;
  fetchedAt: string | null; stale: boolean; note: string | null; error: string | null }

/** R25: Network / Ownership answer for one verified asset. */
export interface OnchainAnalysis {
  contractVersion: typeof ANALYSIS_CONTRACT_VERSION;
  instrumentId: string;
  identity: Extract<CryptoIdentity, { ok: true }>;
  panels: Panel[];
  unavailable: Unavailable[];
  sources: AnalysisSource[];
  /** R26 Social: CoinGecko's community figures for the asset (today's values), when read. */
  community?: { sentimentUpPct: number | null; watchlistUsers: number | null; asOf: string | null };
}

const CG = "CoinGecko", DL = "DefiLlama";

/** Assemble the response from whatever each source answered. Pure. */
export function buildCryptoAnalysis(input: {
  instrumentId: string; identity: Extract<CryptoIdentity, { ok: true }>;
  coin: Cached<CoinFacts> | Error; global: Cached<ReturnType<typeof normalizeGlobal>> | Error;
  chains: Cached<unknown> | Error; marketCaps: Cached<Point[]> | Error;
  tvlHistory: (chain: string) => Cached<Point[]> | Error | null;
}): Omit<CryptoAnalysis, "panels" | "unavailable"> {
  const { identity } = input;
  const coin = input.coin instanceof Error ? null : input.coin.value;
  const coinWhy = input.coin instanceof Error ? input.coin.message : null;
  const global = input.global instanceof Error ? null : input.global.value;
  const asOf = coin?.lastUpdated ?? null;
  const unit = coin?.symbol || identity.entryId;
  const fact = (key: string, label: string, value: number | null | undefined, u: string, source = CG,
    at: string | null = asOf, note?: string): Fact => {
    const v = value ?? null;
    return { key, label, value: v, unit: u, source, asOf: at, ...(note ? { note } : {}),
      ...(v === null ? { reason: coinWhy ?? `${source} does not report it` } : {}) };
  };
  const dominance = coin?.marketCapUsd != null && global?.totalMarketCapUsd
    ? (coin.marketCapUsd / global.totalMarketCapUsd) * 100 : null;

  let chain: { name: string; tvlUsd: number | null } | null = null;
  let chainWhy: string | null = null;
  if (input.chains instanceof Error) chainWhy = input.chains.message;
  else {
    try {
      chain = chainForCoin(input.chains.value, identity.coingeckoId);
      if (!chain) chainWhy = `DefiLlama lists no single chain whose CoinGecko id is ${identity.coingeckoId}`;
    } catch (error) { chainWhy = (error as Error).message; }
  }
  const chainsAt = input.chains instanceof Error ? null : new Date(input.chains.fetchedAt).toISOString();
  const tvlFact: Fact = { key: "tvl", label: `DeFi TVL on the ${chain?.name ?? identity.entryName} network`,
    value: chain?.tvlUsd ?? null, unit: "USD", source: DL, asOf: chainsAt,
    note: "Value locked in DeFi protocols on the network (DefiLlama's chain TVL), not the asset's market value.",
    ...(chain?.tvlUsd == null ? { reason: chainWhy ?? "DefiLlama does not report it" } : {}) };
  // Market cap ÷ TVL describes smart-contract platforms whose value rests on the DeFi they host; for Bitcoin it is noise.
  const mcapTvl = SMART_CONTRACT_PLATFORMS.has(identity.entryId) && coin?.marketCapUsd != null && chain?.tvlUsd ? coin.marketCapUsd / chain.tvlUsd : null;

  const facts: Fact[] = [
    fact("market_cap", "Market capitalization", coin?.marketCapUsd, "USD"),
    fact("rank", "Market-cap rank", coin?.rank, "rank"),
    fact("fdv", "Fully diluted valuation", coin?.fdvUsd, "USD"),
    fact("circulating_supply", "Circulating supply", coin?.circulating, unit),
    fact("total_supply", "Total supply", coin?.total, unit),
    fact("max_supply", "Maximum supply", coin?.max, unit, CG, asOf, coin && coin.max === null ? "No maximum supply reported" : undefined),
    fact("volume_24h", "Aggregate 24h volume", coin?.volume24hUsd, "USD", CG, asOf,
      "Across the venues CoinGecko tracks — not this listing's volume."),
    { ...fact("dominance", "Market-cap dominance", dominance, "%", CG, global?.updatedAt ?? asOf,
      "This market cap ÷ CoinGecko's total crypto market cap."),
    ...(dominance === null ? { reason: input.global instanceof Error ? input.global.message : coinWhy ?? "total market cap not reported" } : {}) },
    fact("price_aggregate", "Aggregate price", coin?.priceUsd, "USD", CG, asOf,
      "CoinGecko's volume-weighted price across venues — not this listing's quote."),
    fact("ath", "All-time high", coin?.athUsd, "USD", CG, asOf, coin?.athDate ? `Reached ${coin.athDate.slice(0, 10)} (aggregate price)` : undefined),
    fact("ath_drawdown", "Below all-time high", coin?.athChangePct, "%", CG, asOf),
    tvlFact,
    { key: "mcap_tvl", label: "Market cap ÷ network TVL", value: mcapTvl, unit: "ratio", source: `${CG} + ${DL}`,
      asOf: asOf ?? chainsAt, ...(mcapTvl === null ? { reason: SMART_CONTRACT_PLATFORMS.has(identity.entryId)
        ? "needs both market cap and network TVL" : `not meaningful for ${identity.entryName}: DeFi on its network is a side market, not what the asset's value rests on` } : {}) },
  ];

  const tvlHist = chain ? input.tvlHistory(chain.name) : null;
  const age = (c: Cached<unknown>) => ({ fetchedAt: new Date(c.fetchedAt).toISOString(), stale: c.stale });
  const marketCapSeries = input.marketCaps instanceof Error || input.marketCaps.value.length < 2 ? null
    : { unit: "USD" as const, source: CG, points: input.marketCaps.value, ...age(input.marketCaps) };
  const tvlSeries = !chain || !tvlHist || tvlHist instanceof Error || tvlHist.value.length < 2 ? null
    : { unit: "USD" as const, source: DL, chain: chain.name, points: tvlHist.value, ...age(tvlHist) };
  // Every part a source answered from an older copy is named, not only the headline record.
  const staleParts = (parts: Array<[string, Cached<unknown> | Error | null]>) => parts
    .filter((p): p is [string, Cached<unknown>] => !!p[1] && !(p[1] instanceof Error) && p[1].stale)
    .map(([name, c]) => `${name} from ${new Date(c.fetchedAt).toISOString().slice(0, 16).replace("T", " ")} UTC (refresh failed: ${c.staleReason})`);

  const status = (c: Cached<unknown> | Error | null, parts: Array<[string, Cached<unknown> | Error | null]>) => {
    const stale = staleParts(parts);
    const note = stale.length ? `showing older copies: ${stale.join("; ")}` : null;
    return c === null ? { fetchedAt: null, stale: stale.length > 0, note, error: null }
      : c instanceof Error ? { fetchedAt: null, stale: stale.length > 0, note, error: c.message }
        : { fetchedAt: new Date(c.fetchedAt).toISOString(), stale: stale.length > 0, note, error: null };
  };
  return {
    contractVersion: ANALYSIS_CONTRACT_VERSION, instrumentId: input.instrumentId, identity, facts,
    series: { marketCap: marketCapSeries, tvl: tvlSeries },
    sources: [
      { id: "coingecko", name: CG, url: `https://www.coingecko.com/en/coins/${identity.coingeckoId}`, attribution: "Powered by CoinGecko",
        ...status(input.coin, [["asset record", input.coin], ["total market cap", input.global], ["market-cap history", input.marketCaps]]) },
      { id: "defillama", name: DL, url: chain ? `https://defillama.com/chain/${encodeURIComponent(chain.name)}` : "https://defillama.com/chains",
        attribution: "TVL data: DefiLlama", ...status(input.chains, [["chain list", input.chains], ["TVL history", tvlHist]]) },
    ],
  };
}

// ── fetching ──────────────────────────────────────────────────────────────

const CG_BASE = "https://api.coingecko.com/api/v3";
const DL_BASE = "https://api.llama.fi";
const HOUR = 3_600_000;
const ONE_YEAR_MS = 366 * 86_400_000;
const HEADERS = { "user-agent": "TradingScene/1.0 (self-hosted analysis workspace)" };

export function createCryptoFundamentals(deps: { fetcher?: Fetcher; now?: () => number; env?: Record<string, string | undefined>;
  /** BGeometrics' disk cache; null = memory only. Default: ANALYSIS_CACHE_DIR / OS temp — but none when a fetcher is injected (tests). */
  cacheDir?: string | null } = {}) {
  const fetcher: Fetcher = deps.fetcher ?? ((url, init) => fetch(url, init));
  const now = deps.now ?? Date.now;
  const current = { ttlMs: 10 * 60_000, maxStaleMs: 24 * HOUR, maxEntries: 32, now };
  const coins = new SourceCache<CoinFacts>(current);
  const globals = new SourceCache<ReturnType<typeof normalizeGlobal>>(current);
  const chains = new SourceCache<unknown>(current);
  const history = new SourceCache<Point[]>({ ttlMs: 6 * HOUR, maxStaleMs: 24 * HOUR, maxEntries: 32, now });
  const fees = new SourceCache<{ chain: string; points: Point[] }>({ ttlMs: 6 * HOUR, maxStaleMs: 24 * HOUR, maxEntries: 8, now });
  const cmEnabled = coinMetricsEnabled(deps.env ?? process.env);
  const coinMetrics = createCoinMetrics({ fetcher, now });
  const mempoolEnabled = analysisPersonalUse(deps.env ?? process.env);
  const mempool = createMempool({ fetcher, now });
  const bgEnabled = bgeometricsEnabled(deps.env ?? process.env);
  const bgeometrics = createBgeometrics({ fetcher, now, apiKey: (deps.env ?? process.env).BGEOMETRICS_API_KEY ?? null,
    cacheDir: deps.cacheDir !== undefined ? deps.cacheDir : deps.fetcher ? null : (deps.env?.ANALYSIS_CACHE_DIR ?? undefined) });
  const settle = async <T>(p: Promise<T>): Promise<T | Error> => p.catch((e: unknown) => e instanceof Error ? e : new Error(String(e)));
  const iso = (ms: number) => new Date(ms).toISOString();

  /** Coin Metrics for the asset, or why not (disabled, not in the free tier, unreachable). */
  const readCm = async (entryId: string): Promise<{ entry: CmAsset | null; cm: Cached<CmData> | null; why: string | null; error: string | null }> => {
    const entry = CM_ASSETS[entryId] ?? null;
    if (!cmEnabled) return { entry, cm: null, why: coinMetricsOffReason(deps.env ?? process.env), error: null };
    if (!entry) return { entry, cm: null, why: "Coin Metrics' free tier does not cover this asset", error: null };
    const cm = await settle(coinMetrics.read(entry));
    return cm instanceof Error ? { entry, cm: null, why: `Coin Metrics could not be read: ${cm.message}`, error: cm.message }
      : { entry, cm, why: null, error: null };
  };
  const cmSource = (r: Awaited<ReturnType<typeof readCm>>): AnalysisSource | null => !cmEnabled || !r.entry ? null : {
    id: CM_SOURCE.id, name: CM_SOURCE.name, url: CM_SOURCE.url, attribution: CM_SOURCE.attribution, licence: CM_SOURCE.licence,
    fetchedAt: r.cm ? iso(r.cm.fetchedAt) : null, stale: r.cm?.stale ?? false,
    note: r.cm?.stale ? `showing the copy from ${iso(r.cm.fetchedAt).slice(0, 16).replace("T", " ")} UTC (refresh failed: ${r.cm.staleReason})` : null,
    error: r.error };
  const bgSource = (bg: { reads: Array<Cached<unknown> | Error> } | null): AnalysisSource | null => {
    if (!bg) return null;
    const errors = bg.reads.filter((r): r is Error => r instanceof Error).map((e) => e.message);
    const good = bg.reads.filter((r): r is Cached<unknown> => !(r instanceof Error));
    const stale = good.filter((r) => r.stale);
    return { id: BG_SOURCE.id, name: BG_SOURCE.name, url: BG_SOURCE.url, attribution: BG_SOURCE.attribution, licence: BG_SOURCE.licence,
      fetchedAt: good.length ? new Date(Math.min(...good.map((r) => r.fetchedAt))).toISOString() : null, stale: stale.length > 0,
      note: stale.length ? `older copy (refresh failed: ${stale[0]!.staleReason})` : null, error: errors.length ? [...new Set(errors)].join("; ") : null };
  };
  const chainOf = (list: Cached<unknown> | Error, id: string) => {
    if (list instanceof Error) return null;
    try { return chainForCoin(list.value, id); } catch { return null; }
  };
  const tvlHistory = (name: string) => settle(history.get(`tvl:${name}`, async () => {
    const raw = await getJson(fetcher, DL, `${DL_BASE}/v2/historicalChainTvl/${encodeURIComponent(name)}`, HEADERS);
    const rows = Array.isArray(raw) ? raw.map((r) => [Number((r as Record<string, unknown>).date) * 1000,
      (r as Record<string, unknown>).tvl]) : [];
    return cleanSeries(rows);
  }));
  const chainList = () => settle(chains.get("chains", () => getJson(fetcher, DL, `${DL_BASE}/v2/chains`, HEADERS)));

  return {
    async analyse(instrumentId: string, identity: Extract<CryptoIdentity, { ok: true }>): Promise<CryptoAnalysis> {
      const id = identity.coingeckoId;
      const [coin, global, chainsAnswer, marketCaps, cmRead] = await Promise.all([
        settle(coins.get(id, async () => normalizeCoin(await getJson(fetcher, CG,
          `${CG_BASE}/coins/${id}?localization=false&tickers=false&market_data=true&community_data=false&developer_data=false&sparkline=false`, HEADERS), id))),
        settle(globals.get("global", async () => normalizeGlobal(await getJson(fetcher, CG, `${CG_BASE}/global`, HEADERS)))),
        chainList(),
        settle(history.get(`mcap:${id}`, async () => {
          const raw = await getJson(fetcher, CG, `${CG_BASE}/coins/${id}/market_chart?vs_currency=usd&days=365&interval=daily`, HEADERS);
          return cleanSeries((raw as Record<string, unknown> | null)?.market_caps);
        })),
        readCm(identity.entryId),
      ]);
      // BGeometrics covers Bitcoin only (three cached requests a day at most).
      const bg = identity.entryId === "BTC" && bgEnabled ? await bgeometrics.read(["sopr", "supplyProfit", "dominance"]) : null;
      const chain = chainOf(chainsAnswer, id);
      const tvlFull: Cached<Point[]> | Error | null = chain ? await tvlHistory(chain.name) : null;
      // The headline series keeps its one-year window (MCP and older readers); the panel gets the full history.
      const cutoff = now() - ONE_YEAR_MS;
      const tvlYear = tvlFull && !(tvlFull instanceof Error) ? { ...tvlFull, value: tvlFull.value.filter(([t]) => t >= cutoff) } : tvlFull;
      const base = buildCryptoAnalysis({ instrumentId, identity, coin, global, chains: chainsAnswer, marketCaps,
        tvlHistory: () => tvlYear });
      const coinFacts = coin instanceof Error ? null : coin.value;
      const { panels, unavailable } = buildFinancialPanels({
        entryId: identity.entryId, entryName: identity.entryName, symbol: coinFacts?.symbol || identity.entryId,
        cmEntry: cmRead.entry, cm: cmRead.cm?.value ?? null, cmWhy: cmRead.why,
        marketCap365: marketCaps instanceof Error ? null : marketCaps.value, maxSupply: coinFacts?.max ?? null,
        tvl: chain && tvlFull && !(tvlFull instanceof Error) ? { chain: chain.name, points: tvlFull.value } : null,
        tvlWhy: !chain ? `DefiLlama lists no single chain whose CoinGecko id is ${id}` : tvlFull instanceof Error ? tvlFull.message : null,
        bg: bg?.data ?? null,
        bgWhy: identity.entryId === "BTC" && !bgEnabled ? `${bgeometricsOffReason(deps.env ?? process.env)}; Coin Metrics publishes it only in its paid tier` : null,
      });
      const bgSrc = bgSource(bg);
      const cmSrc = cmSource(cmRead);
      return { ...base, sources: [...base.sources, ...(cmSrc ? [cmSrc] : []), ...(bgSrc ? [bgSrc] : [])], panels, unavailable };
    },

    /** R25 Network: activity, transactions, fees and — for proof-of-work chains — mining. */
    async network(instrumentId: string, identity: Extract<CryptoIdentity, { ok: true }>): Promise<OnchainAnalysis> {
      const id = identity.coingeckoId;
      const [cmRead, feeRead, bg, mp] = await Promise.all([readCm(identity.entryId),
        settle(fees.get(id, async () => normalizeChainFees(await getJson(fetcher, DL,
          `${DL_BASE}/summary/fees/${encodeURIComponent(id)}?dataType=dailyFees`, HEADERS, 20_000), id))),
        identity.entryId === "BTC" && bgEnabled ? bgeometrics.read(["difficulty"]) : Promise.resolve(null),
        // R26-B2: Bitcoin difficulty from mempool.space (every retarget since 2009) — personal-use flag, one request / 12 h.
        identity.entryId === "BTC" && mempoolEnabled ? settle(mempool.read()) : Promise.resolve(null)]);
      const mpOk = mp && !(mp instanceof Error) ? mp : null;
      const { panels, unavailable } = buildNetworkPanels({ entryName: identity.entryName, symbol: identity.entryId,
        cmEntry: cmRead.entry, cm: cmRead.cm?.value ?? null, cmWhy: cmRead.why,
        fees: feeRead instanceof Error ? null : feeRead.value, feesWhy: feeRead instanceof Error ? feeRead.message : null,
        difficulty: mpOk?.value.difficulty ?? bg?.data.difficulty ?? null, difficultySource: mpOk ? "mempool" : "bgeometrics",
        hashrateFallback: mpOk ? mpOk.value.hashrate.map(([t, h]): [number, number] => [t, h / 1e12]) : null,
        difficultyWhy: mp instanceof Error ? `mempool.space could not be read: ${mp.message}`
          : bg ? (bg.reads[0] instanceof Error ? bg.reads[0].message : null)
          : identity.entryId === "BTC" ? `Coin Metrics' free tier has no difficulty; mempool.space is read only with ANALYSIS_PERSONAL_USE=1 and ${bgeometricsOffReason(deps.env ?? process.env)}` : null });
      if (panels.length === 0) throw new SourceError(`No network data could be read for ${identity.entryName}: ${unavailable.map((u) => u.reason).slice(0, 2).join("; ")}`, "unavailable");
      const cmSrc = cmSource(cmRead);
      const dlSrc: AnalysisSource = { id: "defillama", name: DL, url: `https://defillama.com/chain/${encodeURIComponent(identity.entryName)}?fees=true`,
        attribution: "Fee data: DefiLlama", licence: "DefiLlama free API",
        fetchedAt: feeRead instanceof Error ? null : iso(feeRead.fetchedAt), stale: !(feeRead instanceof Error) && feeRead.stale,
        note: null, error: feeRead instanceof Error ? feeRead.message : null };
      const bgSrc = bgSource(bg);
      const mpSrc: AnalysisSource | null = mp ? { id: MEMPOOL_SOURCE.id, name: MEMPOOL_SOURCE.name, url: MEMPOOL_SOURCE.url,
        attribution: MEMPOOL_SOURCE.attribution, licence: MEMPOOL_SOURCE.licence,
        fetchedAt: mp instanceof Error ? null : iso(mp.fetchedAt), stale: !(mp instanceof Error) && mp.stale,
        note: !(mp instanceof Error) && mp.stale ? `older copy (refresh failed: ${mp.staleReason})` : null, error: mp instanceof Error ? mp.message : null } : null;
      return { contractVersion: ANALYSIS_CONTRACT_VERSION, instrumentId, identity, panels, unavailable,
        sources: [...(cmSrc ? [cmSrc] : []), dlSrc, ...(mpSrc && mpOk ? [mpSrc] : []), ...(bgSrc ? [bgSrc] : [])] };
    },

    /** R25 Ownership: addresses with balance and exchange holdings (Coin Metrics only). */
    async ownership(instrumentId: string, identity: Extract<CryptoIdentity, { ok: true }>): Promise<OnchainAnalysis> {
      const cmRead = await readCm(identity.entryId);
      const { panels, unavailable } = buildOwnershipPanels({ entryName: identity.entryName, symbol: identity.entryId,
        cm: cmRead.cm?.value ?? null, cmWhy: cmRead.why });
      if (panels.length === 0) {
        throw new SourceError(cmRead.error ? `Coin Metrics could not be read: ${cmRead.error}`
          : `No free source with suitable terms publishes holder data for ${identity.entryName}.`, cmRead.error ? "unavailable" : "refused");
      }
      return { contractVersion: ANALYSIS_CONTRACT_VERSION, instrumentId, identity, panels, unavailable,
        sources: [cmSource(cmRead)].filter((s): s is AnalysisSource => s !== null) };
    },

    /**
     * R26 Social: CoinGecko's community figures (share of up-votes today, watchlist users) from the same cached
     * `/coins/{id}` read the Financials view makes — no extra request when it is warm. Null when CoinGecko failed.
     */
    async community(identity: Extract<CryptoIdentity, { ok: true }>): Promise<{ value: NonNullable<OnchainAnalysis["community"]>; source: AnalysisSource } | null> {
      const id = identity.coingeckoId;
      const coin = await settle(coins.get(id, async () => normalizeCoin(await getJson(fetcher, CG,
        `${CG_BASE}/coins/${id}?localization=false&tickers=false&market_data=true&community_data=false&developer_data=false&sparkline=false`, HEADERS), id)));
      if (coin instanceof Error) return null;
      const c = coin.value;
      if (c.sentimentUpPct == null && c.watchlistUsers == null) return null;
      return { value: { sentimentUpPct: c.sentimentUpPct ?? null, watchlistUsers: c.watchlistUsers ?? null, asOf: c.lastUpdated },
        source: { id: "coingecko", name: CG, url: `https://www.coingecko.com/en/coins/${id}`, attribution: "Powered by CoinGecko",
          fetchedAt: iso(coin.fetchedAt), stale: coin.stale, note: coin.stale ? `older copy (refresh failed: ${coin.staleReason})` : null, error: null } };
    },

    /** The Coin Metrics daily price for context lines on other views (Social), with its source; null when not read. */
    async priceHistory(entryId: string): Promise<{ points: Point[] | null; source: AnalysisSource | null }> {
      const r = await readCm(entryId);
      return { points: r.cm?.value.PriceUSD ?? null, source: r.cm ? cmSource(r) : null };
    },

    clear(): void { mempool.clear(); coins.clear(); globals.clear(); chains.clear(); history.clear(); fees.clear(); coinMetrics.clear(); bgeometrics.clear(); },
  };
}
