/**
 * R23 C3: read-only reference facts for the instrument analysis workspace.
 *
 *   GET /api/market/v1/analysis/crypto/:canonicalId   asset facts (CoinGecko, DefiLlama)
 *   GET /api/market/v1/analysis/filings/:canonicalId  company filings (SEC EDGAR)
 *   GET /api/market/v1/analysis/identity/:canonicalId R25: which reference identity a listing HAS —
 *                                                     the curated mapping's answer only, no upstream read
 *   GET /api/market/v1/analysis/network/:canonicalId  R25 on-chain activity, fees, mining (Coin Metrics, DefiLlama)
 *   GET /api/market/v1/analysis/ownership/:canonicalId R25 addresses with balance, exchange holdings (Coin Metrics)
 *   GET /api/market/v1/analysis/derivatives/:canonicalId R25 OI / funding / liquidation history per venue
 *   GET /api/market/v1/analysis/news/:canonicalId     R25 crypto: GDELT article index · U.S. stock: SEC filings feed
 *   GET /api/market/v1/analysis/social/:canonicalId   R25 public attention (Wikimedia page views) for a verified crypto asset
 *
 * Under `/api/market/v1/` so every signed-in account reaches them exactly as
 * it reaches candles (`security/requestUser.ts`), with no new permission.
 * GET only; nothing is stored, ordered or decided. A listing without a
 * verified identity is refused (422) with the reason; a source that cannot be
 * reached is a 502 with the reason — never a guessed value.
 */
import type { FastifyInstance } from "fastify";
import { createCryptoFundamentals, resolveCryptoAsset } from "../../analysis/cryptoFundamentals";
import { createSecFilings, FilingsRefusal } from "../../analysis/secFilings";
import { SourceError, type Fetcher } from "../../analysis/sourceCache";
import { createDerivativesHistory } from "../../analysis/derivativesHistory";
import { createNewsSocial } from "../../analysis/newsSocial";
import { foldShared } from "../../analysis/panels";
import { parseStockListing } from "../../analysis/secFilings";

export function instrumentAnalysisRoutes(deps: { fetcher?: Fetcher; now?: () => number; edgarUserAgent?: string;
  env?: Record<string, string | undefined> } = {}) {
  return async function register(app: FastifyInstance): Promise<void> {
    const crypto = createCryptoFundamentals(deps);
    const derivatives = createDerivativesHistory(deps);
    const newsSocial = createNewsSocial(deps);
    /*
     * SEC's fair-access policy asks automated clients to declare a company
     * name and a contact address. The project never invents one: without an
     * owner-declared `SEC_EDGAR_USER_AGENT` it sends a generic product
     * identifier with no personal data (and SEC's full ticker file, which
     * refuses that, is not used).
     */
    const filings = createSecFilings({ ...deps, userAgent: deps.edgarUserAgent ?? process.env.SEC_EDGAR_USER_AGENT });

    app.get("/api/market/v1/analysis/crypto/:canonicalId", async (req, reply) => {
      const { canonicalId } = req.params as { canonicalId: string };
      const identity = resolveCryptoAsset(canonicalId);
      if (!identity.ok) return reply.code(422).send({ code: identity.code, error: identity.reason });
      return foldShared(await crypto.analyse(canonicalId, identity));
    });

    /*
     * R25 (review G1-2): the instrument views offer Financials/Derivatives for a crypto listing only
     * when this mapping verifies its asset — so the menu never offers an entry that opens a refusal.
     * Pure and static (no source read), so the browser can ask on every symbol change.
     */
    app.get("/api/market/v1/analysis/identity/:canonicalId", async (req) => {
      const { canonicalId } = req.params as { canonicalId: string };
      const asset = resolveCryptoAsset(canonicalId);
      /*
       * A U.S. stock: the SEC registrant's own name for the header (review A-9). One cached SEC read
       * shared with Financials/News; unreachable SEC → no name, never a guessed one.
       */
      let equity: { ok: true; name: string } | { ok: false; code: string; reason: string } | null = null;
      if (parseStockListing(canonicalId).ok) {
        try {
          const r = await filings.registrant(canonicalId);
          equity = r.ok ? { ok: true, name: r.name } : { ok: false, code: r.code, reason: r.reason };
        } catch (cause) {
          equity = { ok: false, code: "source_unavailable", reason: cause instanceof Error ? cause.message : String(cause) };
        }
      }
      return {
        contractVersion: "analysis.v1", instrumentId: canonicalId,
        crypto: asset.ok
          ? { ok: true, entryId: asset.entryId, entryName: asset.entryName }
          : { ok: false, code: asset.code, reason: asset.reason },
        equity,
      };
    });

    // R25: Network / Ownership for a verified asset. A family no free source covers is refused (422) with the reason.
    for (const kind of ["network", "ownership"] as const) {
      app.get(`/api/market/v1/analysis/${kind}/:canonicalId`, async (req, reply) => {
        const { canonicalId } = req.params as { canonicalId: string };
        const identity = resolveCryptoAsset(canonicalId);
        if (!identity.ok) return reply.code(422).send({ code: identity.code, error: identity.reason });
        try {
          return foldShared(await (kind === "network" ? crypto.network(canonicalId, identity) : crypto.ownership(canonicalId, identity)));
        } catch (error) {
          if (error instanceof SourceError) return reply.code(error.code === "refused" ? 422 : 502).send({ code: error.code, error: error.message });
          throw error;
        }
      });
    }

    app.get("/api/market/v1/analysis/derivatives/:canonicalId", async (req, reply) => {
      const { canonicalId } = req.params as { canonicalId: string };
      const identity = resolveCryptoAsset(canonicalId);
      if (!identity.ok) return reply.code(422).send({ code: identity.code, error: identity.reason });
      if (!derivatives.supports(identity.entryId)) {
        return reply.code(422).send({ code: "no_history_source", error: `No venue history mapping covers ${identity.entryName}.` });
      }
      return foldShared(await derivatives.read(identity.entryId, identity.entryName));
    });

    app.get("/api/market/v1/analysis/news/:canonicalId", async (req, reply) => {
      const { canonicalId } = req.params as { canonicalId: string };
      const qs = req.query as { view?: string; offset?: string; limit?: string; scope?: string };
      const paging = { offset: Number(qs.offset ?? 0), limit: Number(qs.limit ?? 25), scope: qs.scope === "all" ? "all" as const : "headline" as const };
      try {
        const stock = parseStockListing(canonicalId);
        if (stock.ok) {
          // A stock: its SEC filings feed, or (view=headlines) curated GDELT headlines for the company.
          if (qs.view !== "headlines") return { kind: "filings", ...(await filings.recentFilings(canonicalId, 120)), headlines: newsSocial.supportsNews(stock.ticker) };
          if (!newsSocial.supportsNews(stock.ticker)) return reply.code(422).send({ code: "no_news_subject", error: `No curated headline query covers ${stock.ticker}; its SEC filings are shown instead.` });
          return { kind: "articles", ...(await newsSocial.news(stock.ticker, stock.ticker, paging)) };
        }
        const identity = resolveCryptoAsset(canonicalId);
        if (!identity.ok) return reply.code(422).send({ code: identity.code, error: identity.reason });
        if (!newsSocial.supportsNews(identity.entryId)) return reply.code(422).send({ code: "no_news_subject", error: `No curated news query covers ${identity.entryName}.` });
        return { kind: "articles", ...(await newsSocial.news(identity.entryId, identity.entryName, paging)) };
      } catch (error) {
        if (error instanceof FilingsRefusal) return reply.code(422).send({ code: error.code, error: error.message });
        if (error instanceof SourceError) return reply.code(502).send({ code: error.code, error: error.message });
        throw error;
      }
    });

    app.get("/api/market/v1/analysis/social/:canonicalId", async (req, reply) => {
      const { canonicalId } = req.params as { canonicalId: string };
      const identity = resolveCryptoAsset(canonicalId);
      if (!identity.ok) return reply.code(422).send({ code: identity.code, error: identity.reason });
      if (!newsSocial.supports(identity.entryId)) return reply.code(422).send({ code: "no_social_subject", error: `No curated attention source covers ${identity.entryName}.` });
      try {
        const [price, community] = await Promise.all([crypto.priceHistory(identity.entryId), crypto.community(identity).catch(() => null)]);
        const answer = await newsSocial.social(canonicalId, identity, price.points);
        return { ...answer, ...(community ? { community: community.value } : {}),
          sources: [...answer.sources, ...(price.source ? [price.source] : []), ...(community ? [community.source] : [])] };
      } catch (error) {
        if (error instanceof SourceError) return reply.code(502).send({ code: error.code, error: error.message });
        throw error;
      }
    });

    app.get("/api/market/v1/analysis/filings/:canonicalId", async (req, reply) => {
      const { canonicalId } = req.params as { canonicalId: string };
      try {
        return await filings.analyse(canonicalId);
      } catch (error) {
        if (error instanceof FilingsRefusal) return reply.code(422).send({ code: error.code, error: error.message });
        if (error instanceof SourceError) return reply.code(502).send({ code: error.code, error: error.message });
        throw error;
      }
    });
  };
}
