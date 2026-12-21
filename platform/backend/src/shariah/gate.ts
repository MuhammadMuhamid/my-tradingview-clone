/**
 * The ONE backend authority that decides whether a Spot intent may create new
 * exposure, and the ONE place the signed Platform->Bot `shariah` context block
 * is built.
 *
 * Every Platform path capable of producing a Spot BUY calls
 * `assertShariahExposureAllowed` (manual order route, LiveRunner's single
 * emission chokepoint, the live test-signal route). Frontend disabling is UX;
 * this is the enforcement.
 *
 * The semantics, stated once so no caller can hold a different opinion:
 *
 * - SPOT ONLY. BUY creates or increases exposure and is gated. SELL reduces or
 *   exits exposure and is NEVER gated — not by classification, not by mode, not
 *   by an unresolvable asset. An operator holding a position that has just been
 *   re-screened EXCLUDED must always be able to get out of it.
 * - NOTHING HERE LIQUIDATES. The gate returns allow/deny for an intent the
 *   caller already had. It never generates an order, never closes a position,
 *   and a status change is therefore never able to sell anything: the only
 *   effect of an asset going EXCLUDED is that the next BUY is refused.
 * - FAIL CLOSED ON IDENTITY. A symbol with no resolvable registry identity
 *   (a listing with no recorded identity, unknown base asset, asset absent from the registry) is
 *   `REVIEW`, not "unclassified, therefore fine". UNSCREENED and STALE have
 *   already collapsed to REVIEW in policy.ts `effectiveShariahStatus`; this
 *   module never re-derives that mapping.
 * - NO CACHE. Mode and classification are read per intent (mode.ts explains
 *   why), so an asset re-screened a second ago is already in force.
 * - ONE ACCOUNT (OWNER17 SH-01 B1). Every intent names the account it acts
 *   for (`userId`): the session's account on a request, the deployment's
 *   owner on the runner. Mode and decisions are THAT account's, so another
 *   account's publication or Mode can never allow or refuse this BUY. There is
 *   no global fallback for decisions: `userId: null` (an automation with no
 *   owning account) reads no decisions at all, so it is REVIEW everywhere.
 */
import {
  TS_SHARIAH_V1, type Classification, type PolicyVersion,
} from "./policy";
import { getShariahMode, type ShariahMode } from "./mode";
import { canonicalizeLegacySpotSymbol, normalizeCanonicalInstrumentId } from "../market/model";
import * as shariahRepo from "../repositories/shariah";
import { REUSE_OUTDATED_REASON } from "./underlyingIdentity";
import { AAOIFI_SS21_PROFILE, type AaoifiEvaluation, type EquityMethodologyId } from "./aaoifi";
import type { EquityFactsV1 } from "./equityFacts";
import { evaluateUnder, getAdoptedEquityFacts, getEquityMethodology } from "./equityMethodology";

/** Spot sides. Deliberately only two — no futures, margin or short semantics exist here. */
export type SpotSide = "BUY" | "SELL";

/**
 * The block carried on every Platform->Bot execution request.
 *
 * The key names are the wire contract and are frozen: `mode`, `policyVersion`,
 * `assetId`, `baseAsset`, `effectiveStatus`, `publicationId`. It travels inside
 * the request BODY, which `manualTrading/client.ts` canonicalises in full and
 * covers by the HMAC — so it is signed evidence, not an advisory header a
 * tamperer could rewrite.
 */
export interface ShariahRequestContext {
  mode: ShariahMode;
  /**
   * TS_SHARIAH_V1 whenever mode is "enforce"; null when the mode is off.
   * R20-08: a stock/fund answered under the account's selected methodology
   * names THAT methodology (e.g. AAOIFI_SS21_TS1). Such an answer is a typed
   * answer and is never signed onto a Bot request (`signableContext`).
   */
  policyVersion: PolicyVersion | EquityMethodologyId | null;
  /** The registry's own scalar identity, unconverted. Null when unresolvable. */
  assetId: string | null;
  baseAsset: string | null;
  /** Always one of the three public answers. UNSCREENED/STALE are already REVIEW. */
  effectiveStatus: Classification;
  /** The current publication this status came from; null where there legitimately is none. */
  publicationId: string | null;
}

export interface ShariahGateDecision {
  allowed: boolean;
  /** Operator-readable refusal. Null when allowed. */
  reason: string | null;
  context: ShariahRequestContext;
  /**
   * R20-09: set when the instrument's canonical type decided the status (no
   * account decision was read). Not part of the signed wire block.
   */
  instrumentRule: InstrumentRule | null;
  /**
   * R20-08 (owner decision item 6): the account's selected stock-screening
   * methodology when it decided a STOCK's status, with the per-condition
   * evaluation. Null otherwise. Not part of the signed wire block.
   */
  equity?: EquityGateAnswer | null;
}

/** The methodology that answered for a stock, as the status read and the ticket show it. */
export interface EquityGateAnswer {
  methodology: EquityMethodologyId;
  label: string;
  implementationVersion: string;
  sourceUrl: string;
  factSetId: string | null;
  evaluation: AaoifiEvaluation;
}

/** Raised by `assertShariahExposureAllowed`. Carries the signed context for logging. */
export class ShariahExposureBlockedError extends Error {
  readonly status = 403;
  constructor(message: string, readonly context: ShariahRequestContext) {
    super(message);
    this.name = "ShariahExposureBlockedError";
  }
}

/** No cross-venue aliases: only the Binance Spot USDT listing can resolve to
 * this registry's stable asset ID. Keep venue, type, quote and series intact. */
function screenedBinanceBase(canonical: string | null): string | null {
  return /^instrument:v1:BINANCE:spot:([A-Z0-9]{1,20}):USDT:USDT:spot$/.exec(canonical ?? "")?.[1] ?? null;
}

/** Bare symbols are supported only on the legacy Binance Spot boundary. */
export function baseAssetOfSymbol(symbol: string): string | null {
  return screenedBinanceBase(canonicalizeLegacySpotSymbol(symbol));
}

type ShariahSpotIntent = { symbol: string; side: SpotSide; userId: string | null } & (
  { canonicalInstrumentId?: never; venue?: never } |
  { canonicalInstrumentId: string; venue: string }
);

function screenedBaseOfIntent(intent: ShariahSpotIntent): string | null {
  if (intent.canonicalInstrumentId === undefined) return baseAssetOfSymbol(intent.symbol);
  const base = screenedBinanceBase(normalizeCanonicalInstrumentId(intent.canonicalInstrumentId));
  // On multi-venue routes, classify the listing actually being routed, not
  // merely the client's claimed canonical ID. A mismatch is unclassified.
  return base && intent.venue === "binance" && intent.symbol.toUpperCase() === `${base}USDT` ? base : null;
}

/**
 * OWNER17 SH-01: an exact spot listing on a venue other than Binance, by its
 * canonical id — its own registry identity (migration 073), resolved by the
 * WHOLE id and nothing less. No ticker, quote or venue is substituted, so a
 * decision on Coinbase SOL-USD never answers for Kraken SOL/USD or Binance
 * SOLUSDT, and theirs never answer for it.
 */
function listingInstrumentOf(canonical: string | null): { instrumentId: string; venue: string } | null {
  const m = /^instrument:v1:([A-Z][A-Z0-9_]{1,23}):spot:([A-Z0-9][A-Z0-9._-]{0,31}):([A-Z0-9][A-Z0-9._-]{0,31}):([A-Z0-9][A-Z0-9._-]{0,31}):spot$/
    .exec(canonical ?? "");
  if (!m || m[1] === "BINANCE" || m[3] !== m[4]) return null;
  return { instrumentId: canonical!, venue: m[1]! };
}

const compactSymbol = (symbol: string): string => symbol.toUpperCase().replace(/[^A-Z0-9]/g, "");

function listingOfIntent(intent: ShariahSpotIntent): { instrumentId: string; venueSymbol: string | null } | null {
  if (intent.canonicalInstrumentId === undefined) {
    // A bare canonical id names its venue itself (the status read, a chart row).
    const listing = listingInstrumentOf(normalizeCanonicalInstrumentId(intent.symbol));
    return listing ? { instrumentId: listing.instrumentId, venueSymbol: null } : null;
  }
  const listing = listingInstrumentOf(normalizeCanonicalInstrumentId(intent.canonicalInstrumentId));
  // The routed venue must be the listing's own venue; otherwise unclassified.
  if (!listing || String(intent.venue).toUpperCase() !== listing.venue) return null;
  return { instrumentId: listing.instrumentId, venueSymbol: String(intent.symbol ?? "") };
}

/**
 * R20-09 (owner policy, mission V5 constraint 4): what an instrument's
 * CANONICAL TYPE alone already settles, before any account decision is read.
 *
 * - `conventional_derivative` — perpetuals, dated futures and continuous
 *   futures (options, CFDs and leveraged derivative products are not in the
 *   catalogue; if one is ever added it belongs here). Automatically EXCLUDED
 *   from new exposure under Shariah Mode; no research pack is needed or used.
 * - `reference_index` — viewable and usable as an analytical benchmark, never a
 *   tradable spot asset.
 * - `fx_metal_contract_unresolved` — FX pairs and metals: price series are
 *   research data; the trading contract's settlement/possession/leverage/
 *   interest policy is unresolved, and physical gold's status is never borrowed
 *   for a broker contract. REVIEW: no new exposure under Shariah Mode.
 * - `equity_fund_unassessed` — stocks and funds (index ETFs included) have no
 *   adopted screening profile yet (R20-08). REVIEW, never auto-excluded and
 *   never auto-approved: a fund structure needs identification first.
 *
 * Spot (and any legacy bare ticker) returns null: its answer is the account's
 * own decision for that exact listing, below. Nothing here is a ruling of the
 * app's own; it is the owner's adopted product policy, applied by type.
 */
export type InstrumentRule =
  | "conventional_derivative" | "reference_index" | "fx_metal_contract_unresolved" | "equity_fund_unassessed"
  /** R20-08: a stock evaluated under the account's selected methodology from its adopted facts. */
  | "equity_methodology";

const RULE_OF_TYPE: Record<string, InstrumentRule> = {
  perpetual: "conventional_derivative", future: "conventional_derivative", continuous_future: "conventional_derivative",
  index: "reference_index", fx_pair: "fx_metal_contract_unresolved", commodity: "fx_metal_contract_unresolved",
  stock: "equity_fund_unassessed", etf: "equity_fund_unassessed",
};

const TYPE_WORDS: Record<string, string> = {
  perpetual: "a perpetual contract", future: "a dated futures contract", continuous_future: "a continuous futures series",
  index: "a reference index", fx_pair: "an FX pair", commodity: "a metal/commodity contract",
  stock: "a stock", etf: "a fund (ETF)",
};

/** The rule an instrument's canonical type settles, or null for spot / a bare legacy ticker. */
export function instrumentRuleOf(symbol: string): { rule: InstrumentRule; type: string } | null {
  const canonical = normalizeCanonicalInstrumentId(symbol);
  const type = canonical?.split(":")[3] ?? "";
  const rule = RULE_OF_TYPE[type];
  return rule ? { rule, type } : null;
}

/** A canonical id as a person reads it ("BTCUSDT perpetual on BINANCE"), never the raw id. */
function displayOf(symbol: string): string {
  const canonical = normalizeCanonicalInstrumentId(symbol);
  if (!canonical) return String(symbol).toUpperCase();
  const [, , venue, , base, quote] = canonical.split(":");
  return `${base}/${quote} on ${venue}`;
}

function instrumentRuleReason(rule: InstrumentRule, type: string, symbol: string): string {
  const what = `${symbol} is ${TYPE_WORDS[type] ?? "this instrument type"}`;
  const tail = " Charts, analysis, watchlists and research on it stay available. " +
    "Closing or reducing an existing position is still allowed.";
  switch (rule) {
    case "conventional_derivative":
      return `Shariah Mode is on and ${what}. Conventional derivatives (perpetuals, futures, options, CFDs ` +
        "and leveraged derivative products) are automatically excluded from new exposure by instrument type; " +
        "no research decision is involved." + tail;
    case "reference_index":
      return `Shariah Mode is on and ${what}: a benchmark for charts and analysis, not a tradable spot asset.` + tail;
    case "fx_metal_contract_unresolved":
      return `Shariah Mode is on and ${what}. Its price series is research data, but the trading contract's ` +
        "settlement, possession, leverage and interest terms have no adopted Shariah policy (a metal's physical " +
        "status is not the contract's), so new exposure is blocked." + tail;
    case "equity_fund_unassessed":
      return `Shariah Mode is on and ${what} with no adopted stock/fund screening methodology yet, so it is ` +
        "unassessed and new exposure is blocked. Nothing is approved by ticker." + tail;
    case "equity_methodology":
      return `Shariah Mode is on and ${what}.` + tail;
  }
}

/** R20-08: why a stock under the account's methodology is not ELIGIBLE (or a fund under it stays REVIEW). */
function equityMethodologyReason(symbol: string, type: string, answer: EquityGateAnswer | null, label: string): string {
  const tail = " Charts, analysis, watchlists and research on it stay available. " +
    "Closing or reducing an existing position is still allowed.";
  if (!answer) {
    return `Shariah Mode is on and ${symbol} is ${TYPE_WORDS[type] ?? "a fund"}. Your selected methodology (${label}) ` +
      "is applied to individual stocks only: fund-level facts (holdings, mandate, structure) are not supported yet, " +
      "so it is REVIEW and new exposure is blocked." + tail;
  }
  return `Shariah Mode is on and ${symbol} is ${answer.evaluation.status} under ${label}: ` +
    `${answer.evaluation.summary} New exposure is blocked.` + tail;
}

/** Normalises the many spellings the call sites use ("buy", "BUY", "Sell"). */
export function normalizeSpotSide(side: unknown): SpotSide | null {
  const value = String(side ?? "").trim().toUpperCase();
  return value === "BUY" || value === "SELL" ? value : null;
}

/**
 * The rule itself, as a pure function — the thing Paper, live and manual paths
 * must all agree on, provable without a database.
 *
 * NEW EXPOSURE (BUY) is allowed only when enforcement is off, or the asset's
 * effective status is ELIGIBLE. REVIEW and EXCLUDED both refuse; UNSCREENED and
 * STALE never reach here as themselves, having already resolved to REVIEW.
 */
export function decideSpotExposure(input: {
  mode: ShariahMode;
  side: SpotSide;
  effectiveStatus: Classification;
}): { allowed: boolean; reason: string | null } {
  if (input.side === "SELL") return { allowed: true, reason: null };
  if (input.mode !== "enforce") return { allowed: true, reason: null };
  if (input.effectiveStatus === "ELIGIBLE") return { allowed: true, reason: null };
  return { allowed: false, reason: null };
}

function refusalReason(context: ShariahRequestContext, symbol: string, reuseOutdated = false,
  strictHoldReason: string | null = null): string {
  const name = context.baseAsset ?? symbol;
  // R26 M-4: the account's strict compliance holds this settled decision (read boundary).
  if (strictHoldReason && context.effectiveStatus === "REVIEW") {
    return `Shariah Mode is on and ${name} is REVIEW: ${strictHoldReason} ` +
      "New exposure is blocked. Selling or reducing an existing position is still allowed.";
  }
  if (reuseOutdated && context.effectiveStatus === "REVIEW") {
    return `Shariah Mode is on and ${name} is REVIEW: ${REUSE_OUTDATED_REASON} ` +
      "New exposure is blocked. Selling or reducing an existing position is still allowed.";
  }
  if (context.assetId === null) {
    return `Shariah Mode is on and ${symbol} has no Shariah registry identity ` +
      "(a decision covers one exact listing — venue, pair and type — and none is recorded for this one). " +
      "New exposure is blocked. " +
      "Selling or reducing an existing position is still allowed.";
  }
  if (context.effectiveStatus === "EXCLUDED") {
    return `Shariah Mode is on and ${name} is EXCLUDED under ${TS_SHARIAH_V1}. ` +
      "New exposure is blocked. Selling or reducing an existing position is still allowed.";
  }
  return `Shariah Mode is on and ${name} is not ELIGIBLE (currently REVIEW under ` +
    `${TS_SHARIAH_V1} — it is unscreened, stale, or was reviewed and found unclear). ` +
    "New exposure is blocked until a fresh screening publishes it as ELIGIBLE. " +
    "Selling or reducing an existing position is still allowed.";
}

/** Injectable for tests; production binds to the settings store and the read boundary. */
export interface ShariahGateDeps {
  /** The ACTING ACCOUNT's Mode (OWNER17 SH-01 B1). */
  readMode?: (userId: string | null) => Promise<ShariahMode>;
  /** The acting account's decision for a Binance base asset. */
  lookupBaseAsset?: (baseAsset: string, userId: string | null) => Promise<{
    assetId: string; baseAsset: string;
    effectiveStatus: Classification; currentPublicationId: string | null;
    /** R21 review MEDIUM-1: why a REVIEW is REVIEW, for the refusal's words only. */
    reuseOutdated?: boolean;
    /** R26 M-4: why the account's strict compliance holds it (refusal words only). */
    strictHoldReason?: string | null;
  } | null>;
  /**
   * OWNER17 SH-01: an exact non-Binance spot listing by canonical id, while its
   * venue lists it. When a test injects `lookupBaseAsset` without this, the
   * injected registry is the whole registry and knows no listings (fail
   * closed); production reads `shariah_asset_listing_mappings`.
   */
  lookupListing?: (instrumentId: string, userId: string | null) => Promise<{
    assetId: string; baseAsset: string; symbol: string;
    effectiveStatus: Classification; currentPublicationId: string | null;
    reuseOutdated?: boolean;
    strictHoldReason?: string | null;
  } | null>;
  /**
   * R20-08: the acting account's selected stock-screening methodology (null:
   * none — stocks stay unassessed) and its adopted facts for one exact stock
   * listing. As with `lookupListing`, a test that injects `lookupBaseAsset`
   * without these has injected the whole registry: no methodology, no facts.
   */
  readEquityMethodology?: (userId: string) => Promise<EquityMethodologyId | null>;
  lookupEquityFacts?: (instrumentId: string, userId: string) => Promise<{ factSetId: string; facts: EquityFactsV1 } | null>;
  /** The evaluation clock (staleness); production uses the wall clock. */
  now?: () => Date;
}

async function defaultListingLookup(instrumentId: string, userId: string | null) {
  const asset = await shariahRepo.getActiveListingAssetByInstrumentId(instrumentId, userId);
  return asset && asset.listing ? {
    assetId: asset.assetId, baseAsset: asset.baseAsset, symbol: asset.listing.symbol,
    effectiveStatus: asset.effectiveStatus, currentPublicationId: asset.currentPublicationId,
    reuseOutdated: asset.reuseOutdated === true, strictHoldReason: asset.strictHoldReason ?? null,
  } : null;
}

/**
 * Resolves the registry facts for a symbol and applies the rule. Always
 * returns a fully populated context — including when the intent is refused and
 * when the mode is off — because the same block is what gets signed onto the
 * outbound Bot request.
 */
export async function evaluateShariahGate(
  intent: ShariahSpotIntent,
  deps: ShariahGateDeps = {}
): Promise<ShariahGateDecision> {
  const readMode = deps.readMode ?? getShariahMode;
  const lookup = deps.lookupBaseAsset
    ?? (async (base: string, userId: string | null) => shariahRepo.getActiveBinanceAssetByBaseSymbol(base, userId));

  const lookupListing = deps.lookupListing
    ?? (deps.lookupBaseAsset ? async () => null : defaultListingLookup);

  const userId = intent.userId;
  const mode = await readMode(userId);
  /*
   * R20-09: a non-spot canonical type is settled by the owner's adopted type
   * policy before (and instead of) any account decision. No decision of any
   * account, cached or replayed, can make a perpetual ELIGIBLE.
   */
  const typed = instrumentRuleOf(intent.canonicalInstrumentId ?? intent.symbol);
  if (typed) {
    const shown = displayOf(intent.canonicalInstrumentId ?? intent.symbol);
    /*
     * R20-08 (owner decision item 6): with a methodology SELECTED by this
     * account, a stock is evaluated from this account's ADOPTED facts for this
     * exact listing — read per intent, no cache, like every decision here. No
     * methodology (the default) leaves today's "unassessed" answer unchanged.
     * A fund stays REVIEW: fund-level facts are not supported.
     */
    const injectedRegistry = deps.lookupBaseAsset !== undefined;
    const readMethodology = deps.readEquityMethodology
      ?? (injectedRegistry ? async () => null : getEquityMethodology);
    const methodology = typed.rule === "equity_fund_unassessed" && userId !== null ? await readMethodology(userId) : null;
    if (methodology) {
      const label = AAOIFI_SS21_PROFILE.shortLabel;
      let equity: EquityGateAnswer | null = null;
      if (typed.type === "stock") {
        const lookupFacts = deps.lookupEquityFacts ?? (injectedRegistry ? async () => null : getAdoptedEquityFacts);
        const instrumentId = normalizeCanonicalInstrumentId(intent.canonicalInstrumentId ?? intent.symbol)!;
        const adopted = await lookupFacts(instrumentId, userId!);
        // The adopted facts must name this exact listing; anything else is no facts.
        const facts = adopted && adopted.facts.security?.instrumentId === instrumentId ? adopted : null;
        equity = { methodology, label: AAOIFI_SS21_PROFILE.label,
          implementationVersion: AAOIFI_SS21_PROFILE.implementationVersion, sourceUrl: AAOIFI_SS21_PROFILE.sourceUrl,
          factSetId: facts?.factSetId ?? null,
          evaluation: evaluateUnder(methodology, facts?.facts ?? null, (deps.now ?? (() => new Date()))()) };
      }
      const effectiveStatus = equity?.evaluation.status ?? "REVIEW";
      const context: ShariahRequestContext = {
        mode, policyVersion: mode === "enforce" ? methodology : null, assetId: null, baseAsset: null,
        effectiveStatus, publicationId: null,
      };
      const decision = decideSpotExposure({ mode, side: intent.side, effectiveStatus });
      return { allowed: decision.allowed, context, equity,
        instrumentRule: equity ? "equity_methodology" : typed.rule,
        reason: decision.allowed ? null : equityMethodologyReason(shown, typed.type, equity, label) };
    }
    const context: ShariahRequestContext = {
      mode, policyVersion: mode === "enforce" ? TS_SHARIAH_V1 : null, assetId: null, baseAsset: null,
      effectiveStatus: typed.rule === "conventional_derivative" ? "EXCLUDED" : "REVIEW", publicationId: null,
    };
    const decision = decideSpotExposure({ mode, side: intent.side, effectiveStatus: context.effectiveStatus });
    return { allowed: decision.allowed, context, instrumentRule: typed.rule, equity: null,
      reason: decision.allowed ? null : instrumentRuleReason(typed.rule, typed.type, shown) };
  }
  const baseAsset = screenedBaseOfIntent(intent);
  let asset: Awaited<ReturnType<typeof lookup>> = baseAsset ? await lookup(baseAsset, userId) : null;
  if (!baseAsset) {
    // The listing's own decision, whatever its quote currency (owner decision 2026-12-18).
    const listing = listingOfIntent(intent);
    const found = listing ? await lookupListing(listing.instrumentId, userId) : null;
    // The routed venue symbol must be this listing's own; a mismatch is unclassified.
    asset = found && (listing!.venueSymbol === null || compactSymbol(listing!.venueSymbol) === compactSymbol(found.symbol))
      ? { assetId: found.assetId, baseAsset: found.baseAsset,
        effectiveStatus: found.effectiveStatus, currentPublicationId: found.currentPublicationId,
        reuseOutdated: found.reuseOutdated === true, strictHoldReason: found.strictHoldReason ?? null }
      : null;
  }

  const context: ShariahRequestContext = {
    mode,
    policyVersion: mode === "enforce" ? TS_SHARIAH_V1 : null,
    assetId: asset?.assetId ?? null,
    baseAsset: asset?.baseAsset ?? baseAsset,
    // No registry row is REVIEW, never ELIGIBLE. The repository has already
    // collapsed UNSCREENED/STALE to REVIEW through policy.ts.
    effectiveStatus: asset?.effectiveStatus ?? "REVIEW",
    publicationId: asset?.currentPublicationId ?? null,
  };

  const decision = decideSpotExposure({ mode, side: intent.side, effectiveStatus: context.effectiveStatus });
  return {
    instrumentRule: null,
    equity: null,
    allowed: decision.allowed,
    reason: decision.allowed ? null
      : userId === null
        ? `Shariah Mode is on and this automation has no owning account, so no account's Shariah decision ` +
          `applies to ${String(intent.symbol).toUpperCase()} (decisions belong to one account; there is no ` +
          "installation-wide answer). New exposure is blocked until an administrator assigns the automation " +
          "to their account. Selling or reducing an existing position is still allowed."
        : refusalReason(context, String(intent.symbol).toUpperCase(), asset?.reuseOutdated === true,
          asset?.strictHoldReason ?? null),
    context,
  };
}

/**
 * ── What TS_SHARIAH_V1 actually rules on, and what it does not ────────────
 *
 * The policy's own premise is spot crypto. `policy.ts` says so, the methodology
 * document says "Spot only. There are no futures, margin or short semantics",
 * and the type above says the same: two sides, no leverage, no short.
 *
 * The derivatives route nevertheless gated a perpetual on the SPOT base
 * asset's verdict and stamped the signed block with it — so opening a short on
 * an ELIGIBLE asset passed. That is the product asserting a permissibility
 * conclusion about leverage and shorting that this policy version never made,
 * and it is the one failure mode worse than refusing: a wrong answer delivered
 * with the full apparatus of a right one.
 *
 * So the scope is checked before the asset is. Outside spot, and with
 * enforcement on, a new position is REFUSED — not because the instrument is
 * impermissible, which nothing here knows, but because nothing here knows. The
 * refusal says exactly that, and names the two honest ways out: trade it with
 * Shariah Mode off, or wait for a policy version that covers it.
 *
 * R20-09 (owner policy, mission V5): for conventional DERIVATIVES the answer
 * is no longer "nothing here knows". The owner adopted automatic exclusion of
 * conventional futures, perpetuals, options, CFDs and leveraged derivatives
 * from new exposure by instrument type, so their refusal says EXCLUDED and
 * names that rule. Equities and FX/metals keep the "no finding" refusal.
 *
 * SELL is never gated, here as everywhere. An operator must always be able to
 * get out of a position, whatever the scope and whatever the mode. Callers
 * pass "SELL" only for a position-REDUCING intent: a sell that opens a short
 * is new exposure and is passed as "BUY" (derivatives: not reduceOnly /
 * closePosition; equities: OPEN_SHORT).
 */
export type ExposureScope = "spot" | "derivative" | "equity" | "traditional";

const SCOPE_DESCRIPTION: Record<Exclude<ExposureScope, "spot">, string> = {
  derivative: "derivatives, leverage or short exposure",
  equity: "equities",
  traditional: "foreign exchange or metals trading contracts",
};

/** True only for the asset class this policy version has a finding about. */
export function policyCoversScope(scope: ExposureScope): boolean {
  return scope === "spot";
}

/**
 * Refuse new exposure in an asset class the policy does not rule on.
 *
 * ── Why this returns NOTHING when it allows ───────────────────────────────
 *
 * It used to return a context: the mode, the policy version when enforcing,
 * and `assetId: null, baseAsset: null` because a scope check has no asset to
 * name. The routes signed that onto the outbound request, and the Bot's
 * contract reads `mode: "enforce"` as a promise that a COMPLETE asset decision
 * follows — `webhookContract.ts` requires `assetId` and `baseAsset` to be valid
 * strings under it.
 *
 * So the block was rejected, by `readShariahContext` at the top of the Bot's
 * handler, BEFORE its entry/exit branch. Which meant a `reduceOnly` close was
 * refused: an operator enforcing Shariah Mode could not get out of a
 * derivative position. That is the one outcome this whole module says is
 * impossible, and it was caused by claiming a decision that had not been made.
 *
 * The honest shape is that there is no decision to convey. A scope the policy
 * does not rule on produces a REFUSAL or it produces silence — never a
 * half-filled decision. The Bot's own installation floor still governs, which
 * is the correct second line for a class this policy cannot speak to.
 */
export async function assertShariahScopeAllowed(
  intent: { scope: ExposureScope; side: SpotSide; userId: string | null },
  deps: ShariahGateDeps = {}
): Promise<null> {
  // SELL is never gated, here as everywhere — and it must not be handed a
  // decision either, because a decision is what makes the far side validate one.
  if (intent.side === "SELL") return null;
  if (policyCoversScope(intent.scope)) return null;
  const mode = await (deps.readMode ?? getShariahMode)(intent.userId);
  if (mode !== "enforce") return null;
  const context: ShariahRequestContext = {
    mode,
    policyVersion: TS_SHARIAH_V1,
    assetId: null,
    baseAsset: null,
    effectiveStatus: "REVIEW",
    publicationId: null,
  };
  if (intent.scope === "derivative") {
    // R20-09 (owner policy): excluded by instrument type, not "unknown".
    throw new ShariahExposureBlockedError(
      "Shariah Mode is on. Conventional derivatives (perpetuals, futures, options, CFDs and leveraged "
      + "derivative products) are automatically excluded from new exposure by instrument type, so opening or "
      + "increasing a position, long or short, is refused; no research decision is involved. Charts and "
      + "analysis stay available. Closing or reducing an existing position is never blocked.",
      { ...context, effectiveStatus: "EXCLUDED" },
    );
  }
  throw new ShariahExposureBlockedError(
    `Shariah Mode is on. ${TS_SHARIAH_V1} screens Binance Spot crypto assets and makes `
    + `no finding about ${SCOPE_DESCRIPTION[intent.scope as Exclude<ExposureScope, "spot">]}, `
    + "so this order is refused rather than cleared by a spot asset's verdict. Closing or "
    + "reducing an existing position is never blocked. To open one, either turn Shariah "
    + "Mode off or wait for a policy version that covers this asset class.",
    context,
  );
}

/**
 * The block to sign onto an outbound request, or null when there is nothing
 * to convey (review R20-09 MEDIUM-2). A typed-instrument answer under
 * enforcement names no asset (`assetId: null`), and the Bot reads `enforce`
 * as a promise that a complete asset decision follows — so, exactly as
 * `assertShariahScopeAllowed` does, it produces a refusal or SILENCE, never a
 * half decision. Only a typed SELL can reach here allowed under enforcement
 * (a typed BUY is refused), so this changes no reachable spot behaviour.
 */
export function signableContext(decision: ShariahGateDecision): ShariahRequestContext | null {
  if (decision.instrumentRule !== null && decision.context.mode === "enforce") return null;
  // Only the crypto policy is a signable answer; a methodology-labelled block never travels.
  return decision.context.policyVersion === null || decision.context.policyVersion === TS_SHARIAH_V1 ? decision.context : null;
}

/**
 * The call every new-exposure path makes. Throws `ShariahExposureBlockedError`
 * with an operator-readable reason when refused; returns the context to sign
 * onto the outbound request when allowed (null: nothing to sign, see above).
 */
export async function assertShariahExposureAllowed(
  intent: ShariahSpotIntent,
  deps: ShariahGateDeps = {}
): Promise<ShariahRequestContext | null> {
  const decision = await evaluateShariahGate(intent, deps);
  if (!decision.allowed) {
    throw new ShariahExposureBlockedError(decision.reason ?? "blocked by Shariah Mode", decision.context);
  }
  return signableContext(decision);
}
