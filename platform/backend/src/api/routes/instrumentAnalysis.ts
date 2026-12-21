/**
 * R23 C3: read-only reference facts for the instrument analysis workspace.
 *
 *   GET /api/market/v1/analysis/crypto/:canonicalId   asset facts (CoinGecko, DefiLlama)
 *   GET /api/market/v1/analysis/filings/:canonicalId  company filings (SEC EDGAR)
 *   GET /api/market/v1/analysis/identity/:canonicalId R25: which reference identity a listing HAS —
 *                                                     the curated mapping's answer only, no upstream read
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

export function instrumentAnalysisRoutes(deps: { fetcher?: Fetcher; now?: () => number; edgarUserAgent?: string } = {}) {
  return async function register(app: FastifyInstance): Promise<void> {
    const crypto = createCryptoFundamentals(deps);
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
      return crypto.analyse(canonicalId, identity);
    });

    /*
     * R25 (review G1-2): the instrument views offer Financials/Derivatives for a crypto listing only
     * when this mapping verifies its asset — so the menu never offers an entry that opens a refusal.
     * Pure and static (no source read), so the browser can ask on every symbol change.
     */
    app.get("/api/market/v1/analysis/identity/:canonicalId", async (req) => {
      const { canonicalId } = req.params as { canonicalId: string };
      const crypto = resolveCryptoAsset(canonicalId);
      return {
        contractVersion: "analysis.v1", instrumentId: canonicalId,
        crypto: crypto.ok
          ? { ok: true, entryId: crypto.entryId, entryName: crypto.entryName }
          : { ok: false, code: crypto.code, reason: crypto.reason },
      };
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
