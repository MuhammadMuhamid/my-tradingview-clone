# Instrument-analysis data sources — audit and owner decisions (R25, 2026-12-21)

What feeds the chart's analysis views (Financials, Network, Ownership, Derivatives, Social, News), what was evaluated and
rejected, and what only the owner can decide. Every "used" source below was called from the development machine on
2026-12-21 without a key or sign-up. Code: `backend/src/analysis/*` (one adapter per source, cached, stale-on-failure,
every panel names its source and definition). Licence statements quote the source's own published terms where they were
readable; where they were not, that is said, and the item is an owner decision before any commercial use.

## 1. Sources in use

| Source | Used for | Access / limits | Licence (as published) | Commercial use |
|---|---|---|---|---|
| CoinGecko public API | current cap, FDV, supplies, ATH, dominance now; SOL 365-day cap | keyless, IP rate-limited; history > 365 d is paid (HTTP 401) | API terms: visible "Powered by CoinGecko" attribution near the data; refresh ≤ 24 h | **Owner decision D-4** (keyless use for a product) |
| Coin Metrics Community API | BTC/ETH cap, supply, MVRV, addresses, tx, fees, issuance, hash rate, exchange holdings/flows; SOL price + estimated cap | keyless; 10 req / 6 s; one request per asset per 12 h here | **CC BY-NC 4.0** (non-commercial, attribution) | **Not permitted** without a Coin Metrics licence → `COINMETRICS_COMMUNITY=off` |
| BGeometrics (bitcoin-data.com) — **OFF by default** | when enabled: BTC supply in profit, SOPR, dominance history, difficulty (NVT not shown: undocumented definition) | terms (updated 2026-10-14): the API "is available with a free API key"; free tier 10 req/h, 15/day; history from 2022-12-21; SOPR delayed 7 days; disk cache, honours its rate headers | free tier for "personal projects, research, and evaluation"; non-commercial display with attribution; serving its data "through an API or data feed" is commercial redistribution (Professional plan) | **Owner decision**: register a free key and set `BGEOMETRICS=on`; never served over MCP until decided |
| DefiLlama API | chain TVL, chain fees (chain chosen by its `gecko_id`) | keyless | free, open API; attribution shown | Owner to confirm (no restrictive term found) |
| OKX, Gate, Kraken Futures, Hyperliquid, Deribit public market data | per-venue OI, volume, funding history, Gate liquidations | keyless public endpoints; ≤ 1 h caches | each venue's API terms were not reviewed clause by clause in R25 | **Owner decision** before redistributing venue data |
| SEC EDGAR (data.sec.gov) | company facts (10 FY + 12 quarters), filings feed | keyless; fair-access policy asks for a contact User-Agent | U.S. public-domain filings | Permitted; **D-3** (contact) unlocks all tickers, not only 29 |
| Publisher RSS (Cointelegraph, Decrypt, Yahoo Finance; CoinDesk opt-in) | headline + link + time | OFF unless `NEWS_PERSONAL_USE=1` (§4) | per-feed terms in §4 | **Not for public/commercial use** |
| GDELT DOC 2.0 API | news index (headline + link): crypto BTC/ETH/SOL and curated stocks AAPL/MSFT/NVDA/TSLA/AMZN/META (R25 OR-B: OR'd aliases, 30-day window, newest first) | keyless; 1 request / 5 s (server spaces ≥ 6 s; one query per subject, raw answer 3 h on disk; long 429 stretches → honest empty state with next try) | "free and open for any use, commercial or non-commercial, with citation"; headlines belong to publishers (linked, not reproduced) | Permitted with citation |
| Wikimedia pageviews REST | public attention (Social) | keyless, identifying User-Agent | pageview data CC0 | Permitted |

Switches: `COINMETRICS_COMMUNITY=off` removes Coin Metrics; BGeometrics is off unless `BGEOMETRICS=on`. Missing panels say why.
(R25 used BGeometrics' endpoints without a key during evaluation; its terms ask for a free key — that is why it is now off.)
`ANALYSIS_CACHE_DIR` places BGeometrics' disk cache (default: OS temp dir).

## 2. Per family: what is shown, alternatives, best realistic path

"Key", "paid" and "terms not confirmed" for alternatives come from each provider's public documentation; no account was
created and no key requested (agents may not sign up). Results marked with an HTTP code were observed from this machine.

| Family | Shown now | Alternatives evaluated (result) | Best realistic path for the gap |
|---|---|---|---|
| Market cap / FDV / supply | BTC/ETH full history; SOL est. cap 2020-; FDV today only | CoinGecko history > 365 d (paid); CM CapMrktFFUSD (paid) | CoinGecko paid or Demo key (owner) for FDV history |
| Dominance vs price | today only by default (BTC history when BGeometrics is enabled) | CoinGecko global chart (paid, 401); BGeometrics (see above) | CoinGecko paid plan, or BGeometrics key (BTC) |
| MVRV / realized price | BTC, ETH | CM CapRealUSD (paid; realized price derived exactly from MVRV instead) | — |
| Supply in profit, SOPR, NVT | not shown by default (BGeometrics off); NVT never (undocumented definition) | CM paid tier (403); BGeometrics (free key, non-commercial, no API redistribution); Glassnode (API needs a paid plan); CryptoQuant (key) | Owner: BGeometrics key for BTC, or a paid provider |
| Valuation models (S2F, power law) | refused by policy | — | Owner decision: show as labelled models or not |
| Address activity, tx/transfers | BTC, ETH | Etherscan (free **key**, ETH only), Blockchair (free tier; terms not confirmed), Solana RPC (current values only) | Etherscan free key for ETH depth (owner); SOL needs a paid indexer |
| Transfer value USD, large transactions | not shown | CM paid; Whale Alert (paid); Dune (free **key** + credits, query upkeep) | Dune free key (owner) or paid provider |
| Fees, miner revenue, Puell, hashprice, hash rate, difficulty | BTC (+ fees ETH/SOL); difficulty only with BGeometrics on | mempool.space (terms page unreadable), blockchain.com (API terms forbid caching), BGeometrics (see above) | Self-hosted mempool/bitcoind (no licence question) |
| OI, funding, liquidations | 5 venues funding, OKX+Gate OI, Gate liquidations | Binance/Bybit/KuCoin refuse this location (451/403/400302) — not bypassed; Coinglass/Coinalyze (keys) | Coinalyze free **key** or Coinglass paid for market-wide liquidations (owner) |
| Ownership (balance bands, active supply, concentration) | addresses with balance, exchange holdings/flows (BTC/ETH) | CM paid; BGeometrics band endpoints (definitions undocumented; budget); Glassnode (paid) | Paid provider (owner) |
| Social (rank, posts, dominance, sentiment) | public attention (Wikipedia views) | LunarCrush (paid), Santiment (free tier needs **key**, limited history), X/Reddit APIs (paid commercial), CoinGecko community data (null) | Santiment free key (owner) for social volume/sentiment |
| News | GDELT index (crypto + curated stocks), SEC filings (stocks) | Publisher RSS — adapter built, all OFF (see §4), CryptoPanic (key), Messari news (key) | Owner: permission/licence for publisher RSS (§4) or a CryptoPanic/Messari key |
| Equity financials | SEC facts: 10 FY, 12 quarters (derived Q4 marked), balance sheet, ROE, D/E, dividends | SEC frames API (cross-company; not needed per company) | D-3 SEC contact for all U.S. tickers; ETF holdings need N-PORT parsing or a provider |
| Equity ownership | none built — News lists the company's own Form 4 filings | SEC Form 4 (insider transactions) and 13F-HR (institutional, quarterly, 45-day lag): public, same EDGAR source; needs parsing per filer | Build a holdings table from SEC (engineering); consolidated ownership % needs a licensed provider (owner) |

## 3. Owner decisions (none is decided in code)

1. **Commercial use**: Coin Metrics Community (CC BY-NC) and BGeometrics free tier are non-commercial. Before any commercial
   deployment (the product has membership/package history), licence them or switch them off.
1a. **BGeometrics key**: register a free API key (their terms require one), then set `BGEOMETRICS=on` and `BGEOMETRICS_API_KEY`;
   `on` without a key stays off. The key is sent as an `X-API-KEY` header — confirm the transport their portal names on registration.
1b. **BGeometrics over MCP**: its terms treat API/data-feed access as commercial redistribution; its panels are excluded from
   MCP (`analysis_history`, `analysis_reference`) until the owner decides.
2. **Free-key sources** (each needs a sign-up the agents may not do): CoinGecko Demo key, Etherscan, Santiment free tier, Dune,
   Messari, Coinalyze, CryptoPanic. Each would close a specific gap above; none was used.
3. **Paid providers** (D-5): Glassnode / CryptoQuant / Coin Metrics Pro for ETH/SOL valuation and holder distribution;
   LunarCrush for social; Coinglass for market-wide liquidations.
4. **SEC contact** (D-3) and **CoinGecko terms** (D-4) — unchanged from earlier rounds.
5. **Venue market-data terms** — confirm before redistributing venue data beyond the owner's own use.
6. **Valuation models** — whether to show stock-to-flow / power-law curves as clearly labelled models.

## 4. News (R25 OR-B, 2026-12-21)

One normalized service (`backend/src/analysis/newsService.ts`): provider adapters → relevance → dedupe → newest-first pages.
- **Relevance**: `headline` (an unambiguous alias in the title — Bitcoin/BTC, Solana/$SOL, AAPL/Apple Inc./Tim Cook; an
  ambiguous alias — SOL, Apple, Tesla, Amazon, Meta, Ether — only with a context word in the same title), `tagged` (the
  publisher's own asset tag feed), `mentions` (GDELT matched the asset in the text AND the outlet is a crypto specialist;
  equities: headline only). Everything else is dropped. Dedupe: URL key (no www/utm/fragment/amp) then title fingerprint.
- **Times**: `publishedAt` only when the publisher states it (RSS pubDate); GDELT's `seendate` is "first seen by GDELT".
- **Untrusted input**: tags/entities/CDATA stripped, titles ≤ 300 chars, http(s) links without credentials, feeds ≤ 2 MB,
  fixed feed URLs on allow-listed hosts, a cross-host redirect is refused, descriptions/bodies never read, rendered as text.
- **Diagnosis (live, 2026-12-21 07:24 ET)**: old query `bitcoin sourcelang:english`, 7 d, maxrecords 250 → GDELT answered
  **23** rows (thin index, not a cap); the headline rule kept **4** (newest 2026-12-17). GDELT then refused this host (429)
  for every retry ≥ 8–25 s apart over 10+ minutes — the binding constraint is GDELT's coverage and rate limit, not filtering.
  When it answered again (12:46 UTC) the new 30-day query returned 250 rows (cap) whose newest was 2026-12-17 10:00 UTC:
  GDELT's index has no Bitcoin articles after that (a ~4-day ingest gap). Freshness cannot come from GDELT this week.

### Publisher feeds (R26-B1): private personal use, default OFF

`NEWS_PERSONAL_USE=1` (owner-approved for the owner's private local use; **unset in code and in any public/commercial deployment**)
enables the feeds marked *personal* below. `NEWS_RSS_FEEDS=id,id` names feeds explicitly (including *explicit*-only ones such as
`coindesk`) and works without the flag. The coverage answer carries `personalUse`.
What is kept: headline, link, publisher timestamp, provider id — **no body/description text, no images, nothing on disk** (feeds
live in a 30-min in-memory TTL cache, stale copy ≤ 2 h, marked stale). Every row links to the original, shows its publisher
(link host) and "Published" time; GDELT rows say "First seen by GDELT". Syndicated copies merge (URL key, then title fingerprint).

| Source | Feed URL(s) used | Terms clause (read 2026-12-21) | Personal use | Attribution / storage / rate | State |
|---|---|---|---|---|---|
| Cointelegraph | `/rss` + `/rss/tag/{bitcoin,ethereum,solana}` | ToS §3/§10: "for your own personal non-commercial use"; "quoting … includes clear attribution to Cointelegraph"; no RSS clause; "store (in any medium)", "automated scraping, or creation of independent content pipelines" restricted | yes (display of headline + link) | attribution = publisher shown + link; memory only; ≥ 3 s/host, 30-min TTL | personal |
| Decrypt | `decrypt.co/feed` | ToS (2020-10-12): RSS is part of the Services, "used only in a noncommercial manner"; no "cache or archive the Content"; no scraping | yes (headline + link) | no attribution clause (shown anyway); memory only, TTL ≤ 30 min, stale ≤ 2 h | personal |
| Yahoo Finance | `feeds.finance.yahoo.com/rss/2.0/headline?s=<TICKER>` (equities only) | ToS §2(o): RSS "you are only permitted to display the content that is provided in the feed, without modification"; §2(e) no commercial use; §2(d)(ix) automated access to the Services barred (the RSS carve-out applies) | yes (unmodified title + link) | link shown; memory only; 3 s/host | personal |
| CoinDesk | `coindesk.com/arc/outboundfeeds/rss/` | terms eff. 2026-10-30 (R25 reading): personal non-commercial; "may not use, copy, reproduce, republish … the Content". Not re-readable today: site answers 429 / security checkpoint (not circumvented) | unconfirmed | — | explicit opt-in only (`NEWS_RSS_FEEDS=coindesk`) |
| The Block | `theblock.co/rss.xml` | ToS §08: feed may not be used "in any application other than an RSS feed reader"; §07 no "systematic or automated data collection" | no | — | not implemented |
| Bitcoin Magazine | `bitcoinmagazine.com/.rss/full/` | site and terms behind a bot checkpoint (HTTP 403); terms unreadable | unconfirmed | — | not implemented |
| SEC press releases | `sec.gov/news/pressreleases.rss` | sec.gov policy: public information, may be copied, cite SEC; ≤ 10 req/s; no unclassified bots | yes | cite SEC | not wired: no per-asset headlines (EDGAR filings already shown) |
| Nasdaq RSS | `nasdaq.com/feed/rssoutbound?symbol=` | no answer from this host | — | — | not implemented |

Reliability: per-source **health** in `coverage[].health` = `{lastOkAt, lastErrorAt, lastError, consecutiveFailures, nextRetryAt}`;
transient failures (timeout/5xx) retry twice (1 s, 3 s) per feed; 429/403/malformed are not retried and the source is not asked
again for 15 min; one request at a time per publisher host, ≥ 3 s apart; GDELT unchanged (6 s gap, raw answer 3 h on disk, last good
copy ≤ 7 d). One failing source never hides the others; all failing → empty list with the plain-words notice, never old or invented rows.

Asset identity (`NEWS_SUBJECTS`): BTC (Bitcoin/BTC), ETH (Ethereum/ETH; "ether" needs a crypto word), SOL (Solana/$SOL; bare "SOL"
needs a crypto word), AAPL/MSFT/NVDA/TSLA/AMZN/META (ticker or company name; ambiguous names — Apple, Tesla, Amazon, Meta — need a
market word). A symbol feed's market wraps ("Stock markets firmer …") are not forced relevant. Other tickers show no headlines.

Measured 2026-12-21 15:1x UTC with `NEWS_PERSONAL_USE=1` — see C/R26/REPORTS/news.md. Not used: Google News, scraping of any site,
paywalled content. Still open for the owner: written permission or a licence from CoinDesk (to enable it with confidence), or a
CryptoPanic/Messari key (§3 item 2).
