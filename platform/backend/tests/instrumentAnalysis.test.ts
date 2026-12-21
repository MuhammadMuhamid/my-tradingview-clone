/**
 * R23 C3: instrument analysis reference facts — identity mapping and its
 * refusals, normalisation (units, provenance, partial states), SEC annual
 * period selection (amendments/restatements, units, share classes), the
 * cache's stale-on-failure rule, and the routes over a stubbed network.
 * No real network: every upstream answer is a fixture shaped like the
 * provider's documented/observed response (read 2026-12-20).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import {
  buildCryptoAnalysis, chainForCoin, cleanSeries, normalizeCoin, normalizeGlobal, resolveCryptoAsset,
} from "../src/analysis/cryptoFundamentals";
import {
  annualValues, cikFromTickerFile, normalizeCompanyFacts, parseStockListing, secTicker, verifyRegistrant,
} from "../src/analysis/secFilings";
import { SourceCache, SourceError } from "../src/analysis/sourceCache";
import { underlyingOf } from "../src/shariah/underlyingIdentity";
import { instrumentAnalysisRoutes } from "../src/api/routes/instrumentAnalysis";

const COINBASE_BTC = "instrument:v1:COINBASE:spot:BTC:USD:USD:spot";
const KRAKEN_XBT = "instrument:v1:KRAKEN:spot:XBT:USD:USD:spot";
const BINANCE_SOL = "instrument:v1:BINANCE:spot:SOL:USDT:USDT:spot";
const AAPL = "instrument:v1:NASDAQ:stock:AAPL:USD:USD:cash";

const coinFixture = (id = "bitcoin", platform: string | null = null) => ({
  id, symbol: "btc", name: "Bitcoin", asset_platform_id: platform,
  market_data: {
    current_price: { usd: 46476 }, market_cap: { usd: 935_321_911_330 }, market_cap_rank: 1,
    fully_diluted_valuation: { usd: 975_000_000_000 }, total_volume: { usd: 16_669_615_924 },
    ath: { usd: 126080 }, ath_change_percentage: { usd: -63.13788 }, ath_date: { usd: "2025-10-06T10:57:42.000Z" },
    circulating_supply: 20_124_390.625, total_supply: 20_124_390.625, max_supply: 21_000_000,
    last_updated: "2026-12-20T14:25:54.000Z",
  },
});
const globalFixture = { data: { total_market_cap: { usd: 1_755_663_567_154.7 }, updated_at: 1797776397 } };
const chainsFixture = [
  { gecko_id: "bitcoin", tvl: 540_710_710.53, tokenSymbol: "BTC", name: "Bitcoin" },
  { gecko_id: "ethereum", tvl: 33_185_658_114, tokenSymbol: "ETH", name: "Ethereum" },
  // A different network whose token symbol is also "BTC" must never be chosen.
  { gecko_id: "some-wrapped-btc", tvl: 9, tokenSymbol: "BTC", name: "Imposter" },
];

// ── identity ──────────────────────────────────────────────────────────────

test("crypto identity: a mapped venue code reaches the asset; Kraken's XBT is Bitcoin by Kraken's metadata", () => {
  const coinbase = resolveCryptoAsset(COINBASE_BTC);
  const kraken = resolveCryptoAsset(KRAKEN_XBT);
  assert.equal(coinbase.ok && coinbase.coingeckoId, "bitcoin");
  assert.equal(kraken.ok && kraken.coingeckoId, "bitcoin");
  assert.equal(kraken.ok && kraken.mappingVersion, "TS_UNDERLYING_IDENTITY_V1");
  assert.equal(resolveCryptoAsset(BINANCE_SOL).ok && (resolveCryptoAsset(BINANCE_SOL) as { coingeckoId: string }).coingeckoId, "solana");
});

test("crypto identity refusals: unmapped venue code, unmapped venue, derivative, non-canonical", () => {
  const doge = resolveCryptoAsset("instrument:v1:COINBASE:spot:DOGE:USD:USD:spot");
  assert.equal(doge.ok, false);
  assert.equal(!doge.ok && doge.code, "no_verified_identity");
  assert.match(!doge.ok ? doge.reason : "", /never matched by ticker/);
  // "BTC" on a venue no evidence covers is not assumed to be Bitcoin.
  const kucoin = resolveCryptoAsset("instrument:v1:KUCOIN:spot:BTC:USDT:USDT:spot");
  assert.equal(!kucoin.ok && kucoin.code, "no_verified_identity");
  // R25 (P-43): OKX and Gate reach the asset for REFERENCE data by their own metadata — the Shariah mapping is unchanged.
  const okx = resolveCryptoAsset("instrument:v1:OKX:spot:BTC:USDT:USDT:spot");
  assert.equal(okx.ok && okx.coingeckoId, "bitcoin");
  assert.match(okx.ok ? okx.mappingVersion : "", /analysis venue extension/);
  assert.match(okx.ok ? okx.evidence : "", /index-components/);
  assert.equal(resolveCryptoAsset("instrument:v1:GATEIO:spot:SOL:USDT:USDT:spot").ok && "ok", "ok");
  assert.equal(underlyingOf("OKX", "BTC"), null, "the Shariah cross-venue mapping is not widened");
  // Kraken's own code is XBT; a "BTC" code on Kraken is not in the evidence.
  assert.equal(resolveCryptoAsset("instrument:v1:KRAKEN:spot:BTC:USD:USD:spot").ok, false);
  const perp = resolveCryptoAsset("instrument:v1:BINANCE:perpetual:BTC:USDT:USDT:perpetual");
  assert.equal(!perp.ok && perp.code, "not_spot");
  assert.equal(!resolveCryptoAsset("BTCUSDT").ok && (resolveCryptoAsset("BTCUSDT") as { code: string }).code, "not_canonical");
});

// ── crypto normalisation ──────────────────────────────────────────────────

test("coin record: the expected native coin only", () => {
  const facts = normalizeCoin(coinFixture(), "bitcoin");
  assert.equal(facts.marketCapUsd, 935_321_911_330);
  assert.equal(facts.symbol, "BTC");
  assert.equal(facts.athChangePct, -63.13788);
  assert.throws(() => normalizeCoin(coinFixture("wrapped-bitcoin"), "bitcoin"), /not bitcoin/);
  assert.throws(() => normalizeCoin(coinFixture("bitcoin", "ethereum"), "bitcoin"), /token on ethereum/);
  // Missing / non-finite / negative values stay null, never 0.
  const sparse = normalizeCoin({ id: "bitcoin", asset_platform_id: null,
    market_data: { market_cap: { usd: -1 }, max_supply: null, total_volume: { usd: Number.NaN } } }, "bitcoin");
  assert.equal(sparse.marketCapUsd, null);
  assert.equal(sparse.max, null);
  assert.equal(sparse.volume24hUsd, null);
});

test("DefiLlama chain is chosen by gecko_id, never by token symbol; ambiguity refuses", () => {
  assert.deepEqual(chainForCoin(chainsFixture, "bitcoin"), { name: "Bitcoin", tvlUsd: 540_710_710.53 });
  assert.equal(chainForCoin(chainsFixture, "solana"), null);
  assert.equal(chainForCoin([...chainsFixture, { gecko_id: "bitcoin", name: "Dup", tvl: 1 }], "bitcoin"), null);
});

test("series cleaning: finite, ascending, de-duplicated", () => {
  assert.deepEqual(cleanSeries([[3, 30], [1, 10], [1, 11], [2, Number.NaN], ["x", 4], [4, -1]]), [[1, 11], [3, 30]]);
});

test("assembled crypto facts: dominance and mcap/TVL derived; provenance, units and partial states", () => {
  const identity = resolveCryptoAsset(COINBASE_BTC);
  assert.ok(identity.ok);
  const at = Date.parse("2026-12-20T14:30:00Z");
  const out = buildCryptoAnalysis({
    instrumentId: COINBASE_BTC, identity,
    coin: { value: normalizeCoin(coinFixture(), "bitcoin"), fetchedAt: at, stale: false, staleReason: null },
    global: new SourceError("CoinGecko rate limit reached; try again in a minute", "rate_limited"),
    chains: { value: chainsFixture, fetchedAt: at, stale: true, staleReason: "DefiLlama did not answer" },
    marketCaps: { value: [[1, 2], [2, 3]], fetchedAt: at, stale: false, staleReason: null },
    tvlHistory: () => new SourceError("DefiLlama did not answer", "unavailable"),
  });
  const get = (k: string) => out.facts.find((f) => f.key === k)!;
  assert.equal(get("market_cap").value, 935_321_911_330);
  assert.equal(get("market_cap").unit, "USD");
  assert.equal(get("market_cap").asOf, "2026-12-20T14:25:54.000Z");
  assert.equal(get("circulating_supply").unit, "BTC");
  // Dominance needs the global total, which failed: null WITH the reason.
  assert.equal(get("dominance").value, null);
  assert.match(get("dominance").reason!, /rate limit/);
  assert.equal(get("tvl").value, 540_710_710.53);
  assert.equal(get("tvl").source, "DefiLlama");
  // R25 review: market cap ÷ DeFi TVL is only for smart-contract platforms; for Bitcoin it is withheld with the reason.
  assert.equal(get("mcap_tvl").value, null);
  assert.match(get("mcap_tvl").reason ?? "", /not meaningful for Bitcoin/);
  assert.match(get("price_aggregate").note!, /not this listing's quote/);
  assert.match(get("volume_24h").note!, /not this listing's volume/);
  assert.equal(out.series.marketCap?.points.length, 2);
  assert.equal(out.series.tvl, null);
  const dl = out.sources.find((s) => s.name === "DefiLlama")!;
  assert.equal(dl.stale, true);
  assert.match(dl.note!, /refresh failed/);
  assert.equal(out.sources.find((s) => s.name === "CoinGecko")!.attribution, "Powered by CoinGecko");
});

test("dominance = market cap / CoinGecko total market cap", () => {
  const identity = resolveCryptoAsset(COINBASE_BTC);
  assert.ok(identity.ok);
  const ok = <T>(value: T) => ({ value, fetchedAt: 0, stale: false, staleReason: null });
  const out = buildCryptoAnalysis({ instrumentId: COINBASE_BTC, identity,
    coin: ok(normalizeCoin(coinFixture(), "bitcoin")), global: ok(normalizeGlobal(globalFixture)),
    chains: ok(chainsFixture), marketCaps: ok([]), tvlHistory: () => null });
  const dom = out.facts.find((f) => f.key === "dominance")!.value!;
  assert.ok(Math.abs(dom - (935_321_911_330 / 1_755_663_567_154.7) * 100) < 1e-9);
  assert.equal(out.series.marketCap, null, "fewer than two points is no series");
});

// ── cache ─────────────────────────────────────────────────────────────────

test("cache: shares one in-flight load, serves fresh, then stale-on-failure within the limit, then errors", async () => {
  let clock = 0;
  const cache = new SourceCache<number>({ ttlMs: 10, maxStaleMs: 100, maxEntries: 2, now: () => clock });
  let calls = 0;
  const load = async () => { calls++; return calls; };
  const [a, b] = await Promise.all([cache.get("k", load), cache.get("k", load)]);
  assert.equal(calls, 1);
  assert.equal(a.value, 1); assert.equal(b.value, 1);
  clock = 5;
  assert.equal((await cache.get("k", load)).value, 1);
  clock = 50;
  const stale = await cache.get("k", async () => { throw new SourceError("down", "unavailable"); });
  assert.equal(stale.stale, true);
  assert.equal(stale.value, 1);
  assert.equal(stale.staleReason, "down");
  clock = 200;
  await assert.rejects(cache.get("k", async () => { throw new SourceError("down", "unavailable"); }), /down/);
});

test("cache: a failed refresh is not retried upstream until retryAfter; a synchronous throw never sticks", async () => {
  let clock = 0;
  const cache = new SourceCache<number>({ ttlMs: 10, maxStaleMs: 1_000, maxEntries: 2, retryAfterMs: 100, now: () => clock });
  await cache.get("k", async () => 1);
  clock = 20;
  let calls = 0;
  const failing = async () => { calls++; throw new SourceError("429", "rate_limited"); };
  assert.equal((await cache.get("k", failing)).stale, true);
  clock = 60;
  assert.equal((await cache.get("k", failing)).stale, true);
  assert.equal(calls, 1, "no second upstream request inside retryAfter");
  clock = 130;
  assert.equal((await cache.get("k", async () => 2)).value, 2, "asked again after retryAfter");
  const sync = new SourceCache<number>({ ttlMs: 10, maxStaleMs: 10, maxEntries: 2, retryAfterMs: 0, now: () => clock });
  await assert.rejects(sync.get("s", (() => { throw new Error("boom"); }) as unknown as () => Promise<number>), /boom/);
  assert.equal((await sync.get("s", async () => 7)).value, 7, "the failed run is not left in flight");
});

test("crypto: stale global total and stale series are named in the source note", () => {
  const identity = resolveCryptoAsset(COINBASE_BTC);
  assert.ok(identity.ok);
  const at = Date.parse("2026-12-20T10:00:00Z");
  const out = buildCryptoAnalysis({ instrumentId: COINBASE_BTC, identity,
    coin: { value: normalizeCoin(coinFixture(), "bitcoin"), fetchedAt: at, stale: false, staleReason: null },
    global: { value: normalizeGlobal(globalFixture), fetchedAt: at - 3_600_000, stale: true, staleReason: "CoinGecko rate limit reached" },
    chains: { value: chainsFixture, fetchedAt: at, stale: false, staleReason: null },
    marketCaps: { value: [[1, 2], [2, 3]], fetchedAt: at - 7_200_000, stale: true, staleReason: "CoinGecko did not answer" },
    tvlHistory: () => null });
  const cg = out.sources.find((s) => s.name === "CoinGecko")!;
  assert.equal(cg.stale, true);
  assert.match(cg.note!, /total market cap from 2026-12-20 09:00 UTC/);
  assert.match(cg.note!, /market-cap history from 2026-12-20 08:00 UTC/);
  assert.equal(out.series.marketCap!.stale, true);
  assert.equal(out.sources.find((s) => s.name === "DefiLlama")!.stale, false);
});

// ── SEC ───────────────────────────────────────────────────────────────────

const fy = (start: string, end: string, val: number, form = "10-K", filed = "2026-11-03", accn = "0000320193-26-000026") =>
  ({ start, end, val, form, filed, accn, fp: "FY", fy: 2026 });
const inst = (end: string, val: number, form = "10-K", filed = "2026-11-03") =>
  ({ end, val, form, filed, accn: "0000320193-26-000026", fp: "FY", fy: 2026 });

const factsFixture = {
  cik: 320193, entityName: "Apple Inc.",
  facts: {
    dei: { EntityCommonStockSharesOutstanding: { units: { shares: [inst("2026-10-23", 14_532_182_000)] } } },
    "us-gaap": {
      RevenueFromContractWithCustomerExcludingAssessedTax: { units: { USD: [
        fy("2024-09-29", "2025-09-27", 416_000_000_000, "10-K", "2025-10-31"),
        fy("2025-09-28", "2026-09-26", 478_834_000_000),
        // A quarter inside the year is not an annual value.
        fy("2026-06-28", "2026-09-26", 120_000_000_000),
      ] } },
      NetIncomeLoss: { units: { USD: [
        fy("2024-09-29", "2025-09-27", 100, "10-K", "2025-10-31"),
        // Restated in the next year's 10-K: the later filing wins and is marked revised.
        fy("2024-09-29", "2025-09-27", 112_000_000_000, "10-K", "2026-11-03"),
        fy("2025-09-28", "2026-09-26", 132_175_000_000),
      ] } },
      GrossProfit: { units: { USD: [fy("2025-09-28", "2026-09-26", 233_602_000_000)] } },
      OperatingIncomeLoss: { units: { USD: [fy("2025-09-28", "2026-09-26", 158_063_000_000)] } },
      EarningsPerShareDiluted: { units: { "USD/shares": [fy("2025-09-28", "2026-09-26", 8.98)] } },
      NetCashProvidedByUsedInOperatingActivities: { units: { USD: [fy("2025-09-28", "2026-09-26", 145_097_000_000)] } },
      PaymentsToAcquirePropertyPlantAndEquipment: { units: { USD: [fy("2025-09-28", "2026-09-26", 9_041_000_000)] } },
      CashAndCashEquivalentsAtCarryingValue: { units: { USD: [inst("2026-09-26", 36_305_000_000)] } },
      LongTermDebt: { units: { USD: [inst("2026-09-26", 78_114_000_000, "10-K/A", "2026-12-01")] } },
      AssetsCurrent: { units: { USD: [inst("2026-09-26", 173_857_000_000)] } },
      LiabilitiesCurrent: { units: { USD: [inst("2026-09-26", 169_915_000_000)] } },
      // Reported only in another currency: not converted, listed as missing with the reason.
      LongTermDebtNoncurrent: { units: { EUR: [inst("2026-09-26", 1)] } },
    },
  },
};

test("SEC annual values: period-end labels, latest filing wins, amendments and restatements marked, quarters ignored", () => {
  const gaap = factsFixture.facts["us-gaap"] as Record<string, unknown>;
  const net = annualValues(gaap, ["NetIncomeLoss"], "USD", "duration");
  assert.equal(net.get("2025-09-27")!.value, 112_000_000_000);
  assert.equal(net.get("2025-09-27")!.revised, true);
  assert.equal(net.get("2026-09-26")!.revised, false);
  const rev = annualValues(gaap, ["RevenueFromContractWithCustomerExcludingAssessedTax", "Revenues"], "USD", "duration");
  assert.equal(rev.size, 2, "the quarter is not an annual period");
  const debt = annualValues(gaap, ["LongTermDebt"], "USD", "instant");
  assert.equal(debt.get("2026-09-26")!.revised, true, "a 10-K/A value is marked");
});

test("SEC overview: derived ratios from one period, missing units explained, share count as of the cover date", () => {
  const o = normalizeCompanyFacts(factsFixture);
  assert.equal(o.years.length, 2);
  const latest = o.years[0]!;
  assert.equal(latest.periodEnd, "2026-09-26");
  assert.ok(Math.abs(latest.derived.grossMargin! - 233_602 / 478_834) < 1e-9);
  assert.ok(Math.abs(latest.derived.operatingMargin! - 158_063 / 478_834) < 1e-9);
  assert.equal(latest.derived.freeCashFlow, 145_097_000_000 - 9_041_000_000);
  assert.ok(Math.abs(latest.derived.currentRatio! - 173_857 / 169_915) < 1e-9);
  assert.equal(latest.values.epsDiluted!.unit, "USD/shares");
  // The older year has revenue and net income only: no margin is invented from other years.
  assert.equal(o.years[1]!.derived.grossMargin, null);
  const noncurrent = o.missing.find((m) => m.key === "longTermDebtNoncurrent")!;
  assert.match(noncurrent.reason, /EUR, not USD; not converted/);
  assert.deepEqual(o.sharesOutstanding, { value: 14_532_182_000, asOf: "2026-10-23", filed: "2026-11-03", form: "10-K" });
  assert.equal(o.latestFiling!.form, "10-K/A");
});

test("SEC share classes: several counts on one cover date are not collapsed into one", () => {
  const multi = structuredClone(factsFixture);
  multi.facts.dei.EntityCommonStockSharesOutstanding.units.shares.push(inst("2026-10-23", 5_000_000_000));
  const o = normalizeCompanyFacts(multi);
  assert.equal(o.sharesOutstanding, null);
  assert.match(o.sharesNote!, /several share classes/);
});

test("SEC identity: exact ticker on the listing's exchange, else refused", () => {
  const sub = { name: "Apple Inc.", tickers: ["AAPL"], exchanges: ["Nasdaq"], fiscalYearEnd: "0925" };
  const ok = verifyRegistrant(sub, { venueId: "NASDAQ", ticker: "AAPL" }, 320193);
  assert.equal(ok.ok && ok.cik, "0000320193");
  const wrongVenue = verifyRegistrant(sub, { venueId: "NYSE", ticker: "AAPL" }, 320193);
  assert.equal(!wrongVenue.ok && wrongVenue.code, "identity_mismatch");
  const delisted = verifyRegistrant({ tickers: [], exchanges: [] }, { venueId: "NYSE", ticker: "XOM" }, 34088);
  assert.match(!delisted.ok ? delisted.reason : "", /does not list XOM/);
  assert.equal(secTicker("BRK.B"), "BRK-B");
  assert.equal(parseStockListing("instrument:v1:ARCA:etf:SPY:USD:USD:cash").ok, false);
  assert.match((parseStockListing("instrument:v1:ARCA:etf:SPY:USD:USD:cash") as { reason: string }).reason, /fund/);
  assert.equal((parseStockListing("instrument:v1:OANDA:fx_pair:EUR:USD:USD:cash") as { code: string }).code, "not_stock");
});

test("SEC ticker file: one registrant for one ticker on one exchange", () => {
  const file = { fields: ["cik", "name", "ticker", "exchange"], data: [
    [320193, "Apple Inc.", "AAPL", "Nasdaq"], [1067983, "Berkshire", "BRK-B", "NYSE"], [1, "Other", "AAPL", "OTC"]] };
  assert.equal(cikFromTickerFile(file, { venueId: "NASDAQ", ticker: "AAPL" }), 320193);
  assert.equal(cikFromTickerFile(file, { venueId: "NYSE", ticker: "BRK.B" }), 1067983);
  assert.equal(cikFromTickerFile(file, { venueId: "NYSE", ticker: "AAPL" }), null);
});

// ── routes over a stubbed network ─────────────────────────────────────────

function stubFetcher(routes: Record<string, unknown | number>, seen: string[]) {
  return async (url: string, init: { headers: Record<string, string> }) => {
    seen.push(`${url} UA=${init.headers["user-agent"]}`);
    const hit = Object.entries(routes).find(([prefix]) => url.startsWith(prefix));
    if (!hit) return new Response("no", { status: 404 });
    return typeof hit[1] === "number" ? new Response("x", { status: hit[1] })
      : new Response(JSON.stringify(hit[1]), { status: 200, headers: { "content-type": "application/json" } });
  };
}

test("routes: crypto facts with attribution; refusals are 422 with the reason; nothing but GET", async () => {
  const seen: string[] = [];
  const app = Fastify();
  await app.register(instrumentAnalysisRoutes({ env: { ANALYSIS_PERSONAL_USE: "1" }, fetcher: stubFetcher({
    "https://api.coingecko.com/api/v3/coins/bitcoin/market_chart": { market_caps: [[1, 2], [2, 3]] },
    "https://api.coingecko.com/api/v3/coins/bitcoin": coinFixture(),
    "https://api.coingecko.com/api/v3/global": globalFixture,
    "https://api.llama.fi/v2/chains": chainsFixture,
    "https://api.llama.fi/v2/historicalChainTvl/Bitcoin": [{ date: Math.floor(Date.now() / 1000) - 86400, tvl: 5 }, { date: Math.floor(Date.now() / 1000), tvl: 6 }],
  }, seen) }));
  try {
    const res = await app.inject({ method: "GET", url: `/api/market/v1/analysis/crypto/${encodeURIComponent(COINBASE_BTC)}` });
    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.equal(body.identity.entryId, "BTC");
    assert.equal(body.series.tvl.points.length, 2);
    assert.equal(body.sources[0].attribution, "Powered by CoinGecko");
    // R25: five reference reads + one Coin Metrics Community read; BGeometrics is OFF by default (owner decision), so none of its reads.
    assert.equal(seen.length, 6);
    assert.equal(seen.filter((u) => u.includes("community-api.coinmetrics.io")).length, 1);
    assert.equal(seen.filter((u) => u.includes("bitcoin-data.com")).length, 0);
    assert.match(body.unavailable.find((u: { key: string }) => u.key === "sopr").reason, /off by default/);
    // Second read: served from cache, no upstream request.
    await app.inject({ method: "GET", url: `/api/market/v1/analysis/crypto/${encodeURIComponent(KRAKEN_XBT)}` });
    assert.equal(seen.length, 6, "Kraken XBT and Coinbase BTC share one cached asset record");
    const refused = await app.inject({ method: "GET",
      url: `/api/market/v1/analysis/crypto/${encodeURIComponent("instrument:v1:COINBASE:spot:DOGE:USD:USD:spot")}` });
    assert.equal(refused.statusCode, 422);
    assert.equal(refused.json().code, "no_verified_identity");
    const post = await app.inject({ method: "POST", url: `/api/market/v1/analysis/crypto/${encodeURIComponent(COINBASE_BTC)}` });
    assert.equal(post.statusCode, 404);
  } finally { await app.close(); }
});

test("routes: SEC filings with a generic user agent (no personal data), identity-checked", async () => {
  const seen: string[] = [];
  const app = Fastify();
  await app.register(instrumentAnalysisRoutes({ edgarUserAgent: "", fetcher: stubFetcher({
    "https://data.sec.gov/submissions/CIK0000320193.json": { name: "Apple Inc.", tickers: ["AAPL"], exchanges: ["Nasdaq"], fiscalYearEnd: "0925" },
    "https://data.sec.gov/api/xbrl/companyfacts/CIK0000320193.json": factsFixture,
    "https://www.sec.gov/files/company_tickers_exchange.json": 403,
  }, seen) }));
  try {
    const res = await app.inject({ method: "GET", url: `/api/market/v1/analysis/filings/${encodeURIComponent(AAPL)}` });
    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.equal(body.identity.cik, "0000320193");
    assert.equal(body.identity.cikSource, "bundled_seed");
    assert.match(body.source.filingUrl, /Archives\/edgar\/data\/320193\/000032019326000026\//);
    assert.ok(seen.every((line) => line.endsWith("UA=TradingScene/1.0 (self-hosted research workstation)")));
    assert.ok(!seen.some((line) => line.includes("company_tickers")), "the ticker file is not requested without a declared contact");
    const unknown = await app.inject({ method: "GET",
      url: `/api/market/v1/analysis/filings/${encodeURIComponent("instrument:v1:NYSE:stock:ZZZZ:USD:USD:cash")}` });
    assert.equal(unknown.statusCode, 422);
    assert.equal(unknown.json().code, "no_cik");
    const wrongVenue = await app.inject({ method: "GET",
      url: `/api/market/v1/analysis/filings/${encodeURIComponent("instrument:v1:NYSE:stock:AAPL:USD:USD:cash")}` });
    assert.equal(wrongVenue.statusCode, 422);
    assert.equal(wrongVenue.json().code, "identity_mismatch");
    const etf = await app.inject({ method: "GET",
      url: `/api/market/v1/analysis/filings/${encodeURIComponent("instrument:v1:ARCA:etf:SPY:USD:USD:cash")}` });
    assert.equal(etf.json().code, "not_stock");
  } finally { await app.close(); }
});

test("routes: an unreachable source is a 502 with the reason, not a guessed value", async () => {
  const app = Fastify();
  await app.register(instrumentAnalysisRoutes({ edgarUserAgent: "", fetcher: stubFetcher({
    "https://data.sec.gov/": 503 }, []) }));
  try {
    const res = await app.inject({ method: "GET", url: `/api/market/v1/analysis/filings/${encodeURIComponent(AAPL)}` });
    assert.equal(res.statusCode, 502);
    assert.match(res.json().error, /SEC EDGAR answered HTTP 503/);
  } finally { await app.close(); }
});

test("R25 SEC: return on equity and debt to equity from the same fiscal year end; withheld when equity is not positive", () => {
  const base = (equity: number) => ({ facts: { "us-gaap": {
    NetIncomeLoss: { units: { USD: [fy("2025-09-28", "2026-09-26", 100)] } },
    StockholdersEquity: { units: { USD: [inst("2026-09-26", equity)] } },
    LongTermDebt: { units: { USD: [inst("2026-09-26", 50)] } },
    Assets: { units: { USD: [inst("2026-09-26", 900)] } },
  } } });
  const y = normalizeCompanyFacts(base(400), 10).years[0]!;
  assert.equal(y.derived.returnOnEquity, 0.25);
  assert.equal(y.derived.debtToEquity, 0.125);
  assert.equal(y.values.totalAssets?.value, 900);
  const neg = normalizeCompanyFacts(base(-10), 10).years[0]!;
  assert.equal(neg.derived.returnOnEquity, null);
  assert.equal(neg.derived.debtToEquity, null);
});

test("R25 SEC quarters: three-month values only; Q4 = annual − Q1..Q3 only when they tile the year, marked derived", async () => {
  const { quarterlyOverview } = await import("../src/analysis/secFilings");
  const q = (start: string, end: string, val: number, form = "10-Q") => ({ start, end, val, form, filed: "2026-08-01", accn: "a", fp: "Q", fy: 2026 });
  const gaap = { RevenueFromContractWithCustomerExcludingAssessedTax: { units: { USD: [
    q("2025-09-28", "2025-12-27", 100), q("2025-12-28", "2026-03-28", 90), q("2026-03-29", "2026-06-27", 80),
    q("2025-09-28", "2026-06-27", 270), // nine-month year-to-date: not a quarter
    fy("2025-09-28", "2026-09-26", 400),
  ] } }, NetIncomeLoss: { units: { USD: [q("2026-03-29", "2026-06-27", 20), fy("2025-09-28", "2026-09-26", 90)] } } };
  const out = quarterlyOverview(gaap);
  assert.deepEqual(out.map((x) => x.periodEnd), ["2026-09-26", "2026-06-27", "2026-03-28", "2025-12-27"]);
  assert.deepEqual(out[0]!.values.revenue, { value: 130, form: "10-K", filed: "2026-11-03", derived: true });
  assert.equal(out[0]!.values.netIncome, undefined, "net income lacks Q1–Q3: no Q4 is derived");
  assert.equal(out[1]!.values.revenue!.value, 80);
});

test("R25 routes: identity answers crypto from the curated mapping alone; a stock adds its SEC registrant name", async () => {
  const seen: string[] = [];
  const app = Fastify();
  await app.register(instrumentAnalysisRoutes({ fetcher: stubFetcher({
    "https://data.sec.gov/submissions/CIK0000320193.json": { name: "Apple Inc.", tickers: ["AAPL"], exchanges: ["Nasdaq"], fiscalYearEnd: "0925" },
  }, seen) }));
  try {
    const ok = await app.inject({ method: "GET", url: `/api/market/v1/analysis/identity/${encodeURIComponent(KRAKEN_XBT)}` });
    assert.equal(ok.statusCode, 200);
    assert.deepEqual(ok.json().crypto, { ok: true, entryId: "BTC", entryName: ok.json().crypto.entryName });
    const okx = await app.inject({ method: "GET",
      url: `/api/market/v1/analysis/identity/${encodeURIComponent("instrument:v1:OKX:spot:BTC:USDT:USDT:spot")}` });
    assert.equal(okx.statusCode, 200);
    assert.equal(okx.json().crypto.ok, okx.json().crypto.code === undefined, "a typed answer either way");
    const stock = await app.inject({ method: "GET",
      url: `/api/market/v1/analysis/identity/${encodeURIComponent("instrument:v1:NASDAQ:stock:AAPL:USD:USD:cash")}` });
    assert.equal(stock.json().crypto.ok, false);
    assert.deepEqual(stock.json().equity, { ok: true, name: "Apple Inc." }, "review A-9: the issuer's own name");
    assert.equal(okx.json().equity, null, "no SEC read for a crypto listing");
    assert.ok(seen.every((u) => u.startsWith("https://data.sec.gov/submissions/")), "crypto reads nothing; a stock reads only its SEC record");
  } finally { await app.close(); }
});
