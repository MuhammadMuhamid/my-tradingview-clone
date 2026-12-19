/**
 * The Shariah research workflow on one page: ① choose assets ② export research
 * files ③ import results ④ approve.
 *
 * Registered from `shariahRoutes` (same prefix, same session gate): every GET
 * here is readable by a signed-in account and every write acts on the
 * signed-in account's OWN research (OWNER17:ACCT-B; `USER_ROUTES` lists each
 * write). Batches and their drafts are their creator's alone; another
 * account's batch answers 404 exactly like a missing one. Refreshing the
 * shared listings catalogue is installation-wide and stays the installation
 * operator's (inventory §3).
 *
 * Nothing here classifies or publishes on its own. Approval hands each
 * returned file to the existing import/publication path (`researchBatch.ts`).
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { PoolClient } from "pg";
import { TS_SHARIAH_V1 } from "../../shariah/policy";
import {
  CATALOG_VENUE, RESEARCH_VENUE, listCatalog, listVenueCatalog, refreshCatalog, refreshVenueCatalog, researchVenueOptions,
  spotResearchVenue, tradingUsdtListings, venueSpotListings, type SpotResearchVenue,
} from "../../shariah/catalog";
import {
  ResearchBatchError, approveBatch, buildBatchZip, closeBatch, createResearchBatch, getBatchDetail,
  getBatchDraft, getBatchFileText, importBatchResultFile, listBatches, listDecisions, openAssignments,
  parseBaseAssetSelection, parseInstrumentSelection, rejectBatchResults, type BatchViewer, type ReviewPackContextLoader,
} from "../../shariah/researchBatch";
import { OFFERED_OPTIONAL_RESEARCH_FIELDS, REQUIRED_RESEARCH_FIELDS_V2 } from "../../shariah/researchFields";
import { identityChecks } from "../../shariah/researchSubjects";
import { decisionAgeDays, isDueForReReview, type ShariahReviewPolicy } from "../../shariah/freshness";
import type { BinanceSpotSymbolMeta } from "../../shariah/sync";
import type { AllocationRequest } from "../../shariah/allocation";
import type { ShariahAssetState } from "../../repositories/shariah";
import { userIdOf } from "../../security/requestUser";
import type { CanonicalInstrument } from "../../market/model";
import { ProviderUnavailableError } from "../../market/retry";

type Operator = { identity: string } | { status: 401 | 403; error: string; code?: "installation_control" };

export interface ShariahResearchDeps {
  connect: () => Promise<PoolClient>;
  readExchangeSymbols: () => Promise<readonly BinanceSpotSymbolMeta[]>;
  /** Any signed-in account, acting on its own research (OWNER17:ACCT-B). */
  accountActorOf: (req: FastifyRequest) => Promise<Operator>;
  /** The installation operator: only the shared catalogue refresh (inventory §3). */
  installationOperatorOf: (req: FastifyRequest) => Promise<Operator>;
  /** The registry sync the old "Sync universe" ran, given the same exchange answer. */
  syncRegistry: (exchangeSymbols: readonly BinanceSpotSymbolMeta[]) =>
    Promise<{ ok: true; result: Record<string, unknown> } | { ok: false; status: number; body: Record<string, unknown> }>;
  /** THIS account's view of the registry (OWNER17 SH-01 B1). */
  listAllAssets: (userId: string) => Promise<ShariahAssetState[]>;
  /** THIS account's re-review interval (OWNER17:ACCT-B). */
  getReviewPolicy: (userId: string) => Promise<ShariahReviewPolicy>;
  trackedSymbols: () => Promise<string[]>;
  loadContext: ReviewPackContextLoader;
  /**
   * OWNER17 SH-01: one registry spot venue's catalogue — production reads the
   * market-data registry (`providerRegistry.catalog`), the same catalogue
   * symbol search uses. Never called for Binance.
   */
  readVenueInstruments: (venue: SpotResearchVenue) => Promise<readonly CanonicalInstrument[]>;
  /** The registry identities of one venue's listings (`repositories/shariah.listListingAssets`). */
  listListingAssets: (venueId: string, userId: string) => Promise<ShariahAssetState[]>;
}

const viewerOf = (req: FastifyRequest): BatchViewer => ({ userId: userIdOf(req) });

function sendBatchError(reply: FastifyReply, error: unknown) {
  if (error instanceof ResearchBatchError) {
    return reply.code(error.status).send({ error: error.message, ...error.details });
  }
  throw error;
}

function parseSplit(body: Record<string, unknown>): AllocationRequest | string {
  const files = body.fileCount;
  const max = body.maxPerFile;
  if (files !== undefined && max !== undefined) return "Choose a number of files OR a maximum per file, not both.";
  if (files !== undefined) return { fileCount: Number(files) };
  if (max !== undefined) return { maxPerFile: Number(max) };
  return "Choose a number of files or a maximum number of assets per file.";
}

/**
 * Review F3: a provider's refusal by LOCATION (HTTP 451, "restricted
 * location") — nothing else. Retrying from this server cannot fix it.
 */
export function isLocationRefusal(cause: string): boolean {
  // OWNER17 console review F3: Binance's edge also refuses a location with 403
  // (binanceSpotAdapter and market/retry read it the same way).
  return /\b451\b|restricted location|is not available from this location/i.test(cause)
    || /^Binance 403\b/.test(cause);
}

/**
 * OWNER17 console: the typed refusal body for a read the venue refused by
 * location, or null for any other failure. A location refusal is a fact about
 * this installation, not an upstream fault, so the refresh answers it with the
 * platform's typed 422 (`unavailable.kind = "restricted_location"`, as the
 * symbols routes do) rather than 502 Bad Gateway. Recognised both as the
 * market layer's ProviderUnavailableError and as Binance's own 451 answer
 * through `data/binanceRest` (`Binance 451: …`). Every other failure stays 502.
 */
export function locationUnavailable(error: unknown, venueName: string):
  { kind: "restricted_location"; reason: string } | null {
  if (error instanceof ProviderUnavailableError) {
    return error.kind === "restricted_location" ? { kind: "restricted_location", reason: error.reason } : null;
  }
  const message = String((error as Error)?.message ?? error);
  return isLocationRefusal(message)
    ? { kind: "restricted_location", reason: `${venueName} is not available from this location` } : null;
}

/**
 * A refresh failure as one of a few plain causes. The provider's own text
 * (JSON bodies, error codes, hostnames) is never shown; the route logs it.
 */
function plainFailure(name: string, cause: string, list: string, others: string): string {
  if (isLocationRefusal(cause)) {
    return `${name} refuses requests from this server's location, so ${list} was not changed. Trying again from this server will not help.${others}`;
  }
  const network = /ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ENETUNREACH|fetch failed|network|socket/i.test(cause);
  const what = /\b429\b|rate.?limit|too many requests/i.test(cause) ? "is limiting requests right now"
    : /timed? ?out|ETIMEDOUT|AbortError|aborted/i.test(cause) ? "did not answer in time"
    : network ? "could not be reached"
    : /\b5\d\d\b/.test(cause) ? "reported a server error"
    : /\b40[13]\b/.test(cause) ? "refused the request"
    : "answered in a way Trading Scene could not read";
  const advice = network ? "Check the server's internet connection, then select Refresh available assets again."
    : "Select Refresh available assets again later.";
  return `${name} ${what}, so ${list} was not changed.${others} ${advice}`;
}

/** A Binance refresh failure in plain words (its refusal body, a legal link, is never primary copy). */
export function refreshFailure(cause: string): string {
  const text = plainFailure("Binance", cause, "the list", "");
  return isLocationRefusal(cause) ? `${text} The assets already listed can still be researched.` : text;
}

/**
 * OWNER17 SH-01: a venue catalogue read failure in plain words, naming that
 * venue. The other venues are never affected by one venue failing.
 */
export function venueRefreshFailure(venue: SpotResearchVenue, cause: string): string {
  return plainFailure(venue.label, cause, "its list", " Other markets are not affected.");
}

export async function shariahResearchRoutes(app: FastifyInstance, deps: ShariahResearchDeps): Promise<void> {
  const withClient = async <T>(fn: (client: PoolClient) => Promise<T>): Promise<T> => {
    const client = await deps.connect();
    try { return await fn(client); } finally { client.release(); }
  };

  /**
   * R20-07: every market option, each researchable one with how many listings
   * its stored list holds now — so the page can open on a market that
   * actually has a list on this server (Binance refuses some locations)
   * instead of an empty one. A count is what is stored, not a reachability
   * claim; choosing a market stays the reader's.
   */
  async function venueOptions(client: PoolClient) {
    const { rows } = await client.query<{ venue: string; listed: number }>(
      "SELECT venue, count(*) FILTER (WHERE status = 'TRADING')::int AS listed FROM shariah_venue_listings GROUP BY venue");
    const listed = new Map(rows.map((r) => [r.venue, Number(r.listed)]));
    return researchVenueOptions().map((v) => v.supported
      ? { ...v, listedCount: listed.get(v.id === RESEARCH_VENUE.id ? CATALOG_VENUE : v.id) ?? 0 } : v);
  }

  /** R20-07: what the page offers to ask for — required decision facts, and optional metadata only. */
  const researchFields = {
    required: REQUIRED_RESEARCH_FIELDS_V2,
    optional: OFFERED_OPTIONAL_RESEARCH_FIELDS.map((f) => ({ key: f.key, label: f.label })),
  };

  /**
   * ① The selection list: every listed Binance Spot USDT asset, plus every
   * registry asset (so a delisted, already-researched one stays visible),
   * with its status, last research and whether it is already out.
   */
  app.get("/api/shariah/catalog", async (req, reply) => {
    const viewer = viewerOf(req);
    const requested = (req.query as { venue?: unknown } | undefined)?.venue;
    if (requested !== undefined && requested !== RESEARCH_VENUE.id) {
      const venue = spotResearchVenue(requested);
      if (!venue) return reply.code(400).send({ error: "That market cannot be researched here. Choose one from the list." });
      return venueCatalog(viewer, venue);
    }
    const [{ listings, lastRefreshedAt }, assignments, venues] = await withClient(async (client) =>
      [await listCatalog(client), await openAssignments(client, viewer), await venueOptions(client)] as const);
    const listedBases = new Set(listings.filter((l) => l.status === "TRADING").map((l) => l.baseAsset));
    const [registry, reviewPolicy, tracked] = await Promise.all([
      deps.listAllAssets(viewer.userId), deps.getReviewPolicy(viewer.userId), deps.trackedSymbols(),
    ]);
    const trackedSet = new Set(tracked);
    const byBase = new Map(registry.map((a) => [a.baseAsset, a]));
    const now = Date.now();
    const bases = new Set<string>([
      ...listings.filter((l) => l.status === "TRADING").map((l) => l.baseAsset),
      ...registry.map((a) => a.baseAsset),
    ]);
    const listingOf = new Map(listings.map((l) => [l.baseAsset, l]));
    const assets = [...bases].sort().map((base) => {
      const listing = listingOf.get(base) ?? null;
      const asset = byBase.get(base) ?? null;
      const checks = identityChecks(base, listedBases);
      return {
        key: base,
        // R20-07: the research subject this listing belongs to (one per USDT pair here).
        subjectKey: `BINANCE:${base}`,
        ...(checks.length > 0 ? { identityChecks: checks } : {}),
        baseAsset: base,
        quoteAsset: "USDT",
        pair: `${base}/USDT`,
        instrumentId: `instrument:v1:BINANCE:spot:${base}:USDT:USDT:spot`,
        symbol: listing?.symbol ?? `${base}USDT`,
        listed: listing?.status === "TRADING",
        assetId: asset?.assetId ?? null,
        lifecycle: asset?.lifecycle ?? null,
        effectiveStatus: asset?.effectiveStatus ?? null,
        binanceAvailable: asset?.binanceAvailable ?? null,
        lastResearchedAt: asset?.reviewedAt ?? null,
        decisionAgeDays: asset ? decisionAgeDays(asset, now) : null,
        dueForReReview: asset ? isDueForReReview(asset, reviewPolicy, now) : false,
        tracked: trackedSet.has(`${base}USDT`),
        openBatch: asset ? assignments.get(String(asset.assetId)) ?? null : null,
      };
    });
    return {
      policyVersion: TS_SHARIAH_V1,
      venue: RESEARCH_VENUE,
      venues,
      researchFields,
      lastRefreshedAt,
      assets,
    };
  });

  /**
   * OWNER17 SH-01: ① for one registry spot venue — every listing its catalogue
   * holds, each its own exact identity (venue + base + quote + spot), with that
   * listing's OWN registry state and nothing borrowed from another venue.
   */
  async function venueCatalog(viewer: BatchViewer, venue: SpotResearchVenue) {
    const [{ listings, lastRefreshedAt }, assignments, venues] = await withClient(async (client) =>
      [await listVenueCatalog(client, venue), await openAssignments(client, viewer), await venueOptions(client)] as const);
    const listedBases = new Set(listings.filter((l) => l.status === "TRADING").map((l) => l.baseAsset));
    const [registry, reviewPolicy] = await Promise.all([deps.listListingAssets(venue.venueId, viewer.userId), deps.getReviewPolicy(viewer.userId)]);
    const byId = new Map(registry.map((a) => [String(a.assetId), a]));
    const now = Date.now();
    const assets = listings
      .filter((l) => l.status === "TRADING" || l.assetId !== null)
      .map((l) => {
        const asset = l.assetId ? byId.get(l.assetId) ?? null : null;
        const checks = identityChecks(l.baseAsset, listedBases);
        return {
          key: l.instrumentId,
          // R20-07: one research subject per asset of this venue — its pairs across quotes are researched together.
          subjectKey: `${venue.venueId}:${l.baseAsset}`,
          ...(checks.length > 0 ? { identityChecks: checks } : {}),
          baseAsset: l.baseAsset,
          quoteAsset: l.quoteAsset,
          pair: `${l.baseAsset}/${l.quoteAsset}`,
          symbol: l.symbol,
          instrumentId: l.instrumentId,
          listed: l.status === "TRADING",
          assetId: asset?.assetId ?? null,
          lifecycle: asset?.lifecycle ?? null,
          effectiveStatus: asset?.effectiveStatus ?? null,
          binanceAvailable: null,
          lastResearchedAt: asset?.reviewedAt ?? null,
          decisionAgeDays: asset ? decisionAgeDays(asset, now) : null,
          dueForReReview: asset ? isDueForReReview(asset, reviewPolicy, now) : false,
          tracked: false,
          openBatch: asset ? assignments.get(String(asset.assetId)) ?? null : null,
        };
      });
    return {
      policyVersion: TS_SHARIAH_V1,
      venue: { id: venue.id, label: venue.label },
      venues,
      researchFields,
      lastRefreshedAt,
      assets,
    };
  }

  /**
   * "Refresh available assets": one exchangeInfo read, stored whole in the
   * catalog, then the same registry sync as before on that same answer.
   *
   * OWNER17 SH-01: with `{ venue }` naming a registry spot venue, that venue's
   * catalogue alone is read and stored; a failure there names that venue and
   * changes nothing anywhere else. Binance is only ever read through its own
   * path below — never through another venue, mirror or location.
   */
  app.post("/api/shariah/catalog/refresh", async (req, reply) => {
    const operator = await deps.installationOperatorOf(req);
    if (!("identity" in operator)) return reply.code(operator.status).send({ code: operator.code, error: operator.error });
    const requested = ((req.body ?? {}) as { venue?: unknown }).venue;
    if (requested !== undefined && requested !== RESEARCH_VENUE.id) {
      const venue = spotResearchVenue(requested);
      if (!venue) return reply.code(400).send({ error: "That market cannot be researched here. Choose one from the list." });
      let instruments: readonly CanonicalInstrument[];
      try {
        instruments = await deps.readVenueInstruments(venue);
      } catch (error) {
        req.log.warn({ err: error, venue: venue.id }, "Shariah catalog refresh: venue catalogue read failed");
        const text = venueRefreshFailure(venue, String((error as Error)?.message ?? error));
        const unavailable = locationUnavailable(error, venue.label);
        if (unavailable) return reply.code(422).send({ error: text, unavailable, venue: venue.id });
        return reply.code(502).send({ error: text, venue: venue.id });
      }
      const listings = venueSpotListings(venue, instruments);
      if (listings.length === 0) {
        return reply.code(502).send({
          error: `${venue.label} answered with no trading spot pairs, so its list was not changed. Other markets are not affected. Try again later.`,
          venue: venue.id,
        });
      }
      const catalog = await withClient((client) => refreshVenueCatalog(client, venue, listings));
      return { venue: { id: venue.id, label: venue.label }, catalog, registry: { skipped: true, reason: null } };
    }
    let exchangeSymbols: readonly BinanceSpotSymbolMeta[];
    try {
      exchangeSymbols = await deps.readExchangeSymbols();
    } catch (error) {
      req.log.warn({ err: error }, "Shariah catalog refresh: Binance exchangeInfo read failed");
      const text = refreshFailure(String((error as Error)?.message ?? error));
      const unavailable = locationUnavailable(error, "Binance");
      if (unavailable) return reply.code(422).send({ error: text, unavailable });
      return reply.code(502).send({ error: text });
    }
    const listings = tradingUsdtListings(exchangeSymbols);
    if (listings.length === 0) {
      return reply.code(502).send({
        error: "Binance answered with no trading USDT pairs, so the list was not changed. "
          + "This usually means Binance is degraded or restricted from this server. Try again later.",
        exchangeSymbols: exchangeSymbols.length,
      });
    }
    const catalog = await withClient((client) => refreshCatalog(client, listings));
    const registry = await deps.syncRegistry(exchangeSymbols);
    return {
      venue: RESEARCH_VENUE,
      catalog,
      registry: registry.ok ? registry.result : { skipped: true, reason: registry.body.error ?? null },
    };
  });

  app.get("/api/shariah/research-batches", async (req) => ({
    batches: await withClient((client) => listBatches(client, viewerOf(req))),
  }));

  /** ② Export: creates the batch and its files. Nothing about the assets' status changes. */
  app.post("/api/shariah/research-batches", async (req, reply) => {
    const operator = await deps.accountActorOf(req);
    if (!("identity" in operator)) return reply.code(operator.status).send({ code: operator.code, error: operator.error });
    const body = (req.body ?? {}) as Record<string, unknown>;
    try {
      // OWNER17 SH-01: `{ venue, instrumentIds }` exports exact listings of one registry spot venue.
      const listingVenue = body.venue !== undefined && body.venue !== RESEARCH_VENUE.id ? spotResearchVenue(body.venue) : null;
      if (body.venue !== undefined && body.venue !== RESEARCH_VENUE.id && !listingVenue) {
        return reply.code(400).send({ error: "That market cannot be researched here. Choose one from the list." });
      }
      const instrumentIds = listingVenue ? parseInstrumentSelection(body.instrumentIds, listingVenue) : undefined;
      const baseAssets = listingVenue ? [] : parseBaseAssetSelection(body.baseAssets);
      const split = parseSplit(body);
      if (typeof split === "string") return reply.code(400).send({ error: split });
      const created = await withClient((client) => createResearchBatch(client, {
        viewer: viewerOf(req), createdBy: operator.identity, baseAssets, split,
        ...(listingVenue ? { listingVenue, instrumentIds } : {}),
        includeAlreadyOut: body.includeAlreadyOut === true, loadContext: deps.loadContext,
        researchFields: Array.isArray(body.researchFields) ? body.researchFields as string[] : undefined,
      }));
      return reply.code(201).send(created);
    } catch (error) {
      return sendBatchError(reply, error);
    }
  });

  app.get("/api/shariah/research-batches/:batchId", async (req, reply) => {
    const { batchId } = req.params as { batchId: string };
    try {
      return await withClient((client) => getBatchDetail(client, batchId, viewerOf(req)));
    } catch (error) { return sendBatchError(reply, error); }
  });

  /** One file, byte-for-byte as first exported. */
  app.get("/api/shariah/research-batches/:batchId/files/:fileNo", async (req, reply) => {
    const { batchId, fileNo } = req.params as { batchId: string; fileNo: string };
    if (!/^[0-9]{1,4}$/.test(fileNo)) return reply.code(400).send({ error: "fileNo must be a number" });
    try {
      const file = await withClient((client) => getBatchFileText(client, batchId, Number(fileNo), viewerOf(req)));
      return reply
        .header("content-type", "application/json; charset=utf-8")
        .header("content-disposition", `attachment; filename="${file.name}"`)
        .header("x-content-sha256", file.sha256)
        .send(file.text);
    } catch (error) { return sendBatchError(reply, error); }
  });

  /** Every file, READ_ME_FIRST.txt, AI_RESEARCH_INSTRUCTIONS.md and RETURN_TEMPLATE.json in one ZIP. */
  app.get("/api/shariah/research-batches/:batchId/download", async (req, reply) => {
    const { batchId } = req.params as { batchId: string };
    try {
      const { name, zip } = await withClient((client) => buildBatchZip(client, batchId, viewerOf(req)));
      return reply
        .header("content-type", "application/zip")
        .header("content-disposition", `attachment; filename="${name}"`)
        .send(zip);
    } catch (error) { return sendBatchError(reply, error); }
  });

  /** ③ One returned file into the draft. The browser sends each chosen file in turn. */
  app.post("/api/shariah/research-batches/:batchId/results", { bodyLimit: 4 * 1024 * 1024 }, async (req, reply) => {
    const operator = await deps.accountActorOf(req);
    if (!("identity" in operator)) return reply.code(operator.status).send({ code: operator.code, error: operator.error });
    const { batchId } = req.params as { batchId: string };
    const body = (req.body ?? {}) as { fileName?: unknown; document?: unknown };
    try {
      return await withClient((client) => importBatchResultFile(client, {
        batchId, viewer: viewerOf(req), importedBy: operator.identity, document: body.document,
        fileName: typeof body.fileName === "string" ? body.fileName.slice(0, 200) : null,
      }));
    } catch (error) { return sendBatchError(reply, error); }
  });

  app.get("/api/shariah/research-batches/:batchId/draft", async (req, reply) => {
    const { batchId } = req.params as { batchId: string };
    try {
      return await withClient((client) => getBatchDraft(client, batchId, viewerOf(req)));
    } catch (error) { return sendBatchError(reply, error); }
  });

  /** ④ Approve: the batch's own account only; each file through the existing publication path. */
  app.post("/api/shariah/research-batches/:batchId/approve", async (req, reply) => {
    const operator = await deps.accountActorOf(req);
    if (!("identity" in operator)) return reply.code(operator.status).send({ code: operator.code, error: operator.error });
    const { batchId } = req.params as { batchId: string };
    const body = (req.body ?? {}) as { revision?: unknown; fileNos?: unknown; acknowledgedAssetIds?: unknown };
    if (typeof body.revision !== "string" || !/^[a-f0-9]{64}$/.test(body.revision)) {
      return reply.code(409).send({ error: "Review the current drafts before approving." });
    }
    const revision = body.revision;
    let fileNos: number[] | undefined;
    if (body.fileNos !== undefined) {
      if (!Array.isArray(body.fileNos) || body.fileNos.length === 0
          || !body.fileNos.every((n) => Number.isSafeInteger(n) && n > 0)
          || new Set(body.fileNos).size !== body.fileNos.length) {
        return reply.code(400).send({ error: "fileNos must name distinct files in the reviewed draft." });
      }
      fileNos = body.fileNos;
    }
    const acks = Array.isArray(body.acknowledgedAssetIds)
      ? body.acknowledgedAssetIds.map((v) => String(v).trim()).filter((v) => /^[0-9]+$/.test(v)) : [];
    try {
      return await withClient((client) => approveBatch(client, {
        batchId, viewer: viewerOf(req), publishedBy: operator.identity, revision, fileNos, acknowledgedAssetIds: [...new Set(acks)],
      }));
    } catch (error) { return sendBatchError(reply, error); }
  });

  /**
   * Reject: decline to publish the returned classification for these assets.
   * The batch's own account only, bound to the reviewed draft revision, a
   * note is required; nothing is published and no status changes.
   */
  app.post("/api/shariah/research-batches/:batchId/reject", async (req, reply) => {
    const operator = await deps.accountActorOf(req);
    if (!("identity" in operator)) return reply.code(operator.status).send({ code: operator.code, error: operator.error });
    const { batchId } = req.params as { batchId: string };
    const body = (req.body ?? {}) as { revision?: unknown; assetIds?: unknown; note?: unknown };
    if (typeof body.revision !== "string" || !/^[a-f0-9]{64}$/.test(body.revision)) {
      return reply.code(409).send({ error: "Review the current drafts before rejecting." });
    }
    if (!Array.isArray(body.assetIds) || !body.assetIds.every((v) => /^[0-9]+$/.test(String(v)))) {
      return reply.code(400).send({ error: "assetIds must list the assets whose classification you reject." });
    }
    try {
      return await withClient((client) => rejectBatchResults(client, {
        batchId, viewer: viewerOf(req), decidedBy: operator.identity, revision: body.revision as string,
        assetIds: (body.assetIds as unknown[]).map((v) => String(v)),
        note: typeof body.note === "string" ? body.note : "",
      }));
    } catch (error) { return sendBatchError(reply, error); }
  });

  /** ⑤ The decision history: every approval and rejection, who and when. */
  app.get("/api/shariah/research-decisions", async (req) => {
    const { batchId } = (req.query ?? {}) as { batchId?: string };
    return { decisions: await withClient((client) => listDecisions(client, viewerOf(req), { batchId: batchId ?? null })) };
  });

  app.post("/api/shariah/research-batches/:batchId/close", async (req, reply) => {
    const operator = await deps.accountActorOf(req);
    if (!("identity" in operator)) return reply.code(operator.status).send({ code: operator.code, error: operator.error });
    const { batchId } = req.params as { batchId: string };
    try {
      await withClient((client) => closeBatch(client, batchId, viewerOf(req)));
      return { batchId, status: "closed" };
    } catch (error) { return sendBatchError(reply, error); }
  });
}
