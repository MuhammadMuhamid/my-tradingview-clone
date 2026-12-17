/**
 * OWNER17 SH-01 B1: an account deliberately adopting legacy decisions.
 *
 * Before accounts owned Shariah decisions there was one installation-wide set
 * (`shariah_records` + publications with no owner). Migration 074 keeps it as
 * a frozen REFERENCE: no account's status, never read by the gate. This module
 * is the ONLY place that copies a decision forward, and it does so only on an
 * account's explicit request, only from a legacy (ownerless) publication, and
 * always as a new, attributed publication that names its source — so "what the
 * installation said" and "what this account adopted, when, by whom" stay two
 * separate facts. `publication.ts` still never reads a prior classification.
 */
import type { ShariahDbClient } from "./sync";
import type { Classification, PolicyVersion } from "./policy";
import { ShariahPublicationError, writeAccountRecord } from "./publication";

export interface LegacyAdoptionResult {
  adopted: { assetId: string; publicationId: string; adoptedFromPublicationId: string; classification: Classification }[];
  skipped: { assetId: string; reason: string }[];
}

/**
 * An account deliberately adopts legacy (installation-wide, pre-B1) decisions
 * as its own. Nothing is adopted silently: this runs only on the account's
 * explicit request, for the assets it names (or every adoptable one).
 *
 * Each adoption APPENDS a new publication owned by the account
 * (`source = 'legacy_adoption'`, `adopted_from_publication_id` = the legacy
 * row, `published_by` = the adopter), cites the same evidence, and becomes the
 * account's current record. The legacy row is untouched, so the original
 * source and this account's adoption stay two separate facts.
 *
 * Refused per asset, with a reason: no legacy decision; a legacy decision that
 * is no longer SCREENED (STALE describes what may be another project); and an
 * asset this account has already decided itself (its own decision is never
 * overwritten by a legacy one).
 *
 * The caller owns the transaction.
 */
export async function adoptLegacyDecisionsWithin(db: ShariahDbClient, input: {
  userId: string; adoptedBy: string; assetIds: readonly string[] | "all";
}): Promise<LegacyAdoptionResult> {
  if (typeof input.adoptedBy !== "string" || input.adoptedBy.trim().length === 0) {
    throw new ShariahPublicationError("an adoption requires the adopting operator identity");
  }
  const named = input.assetIds === "all" ? null : [...new Set(input.assetIds.map(String))];
  if (named && (named.length === 0 || named.some((id) => !/^[0-9]+$/.test(id)))) {
    throw new ShariahPublicationError("name the assets to adopt by registry id");
  }
  const ids = named ?? (await db.query<{ asset_id: string }>(
    `SELECT asset_id FROM shariah_records
      WHERE lifecycle = 'SCREENED' AND current_publication_id IS NOT NULL ORDER BY asset_id`)).rows
    .map((r) => String(r.asset_id));
  ids.sort((a, b) => Number(a) - Number(b));
  // The publication lock order (Binance mapping rows, then listing rows, by id).
  await db.query("SELECT 1 FROM shariah_asset_binance_mappings WHERE asset_id = ANY($1::bigint[]) ORDER BY asset_id FOR UPDATE", [ids]);
  await db.query("SELECT 1 FROM shariah_asset_listing_mappings WHERE asset_id = ANY($1::bigint[]) ORDER BY asset_id FOR UPDATE", [ids]);

  const result: LegacyAdoptionResult = { adopted: [], skipped: [] };
  for (const assetId of ids) {
    const legacy = (await db.query<{
      lifecycle: string; publication_id: string | null; policy_version: PolicyVersion; classification: Classification;
      reason: string; prohibited_categories: string[] | null; reviewed_at: unknown; owner_user_id: string | null;
    }>(
      `SELECT g.lifecycle, p.publication_id, p.policy_version, p.classification, p.reason,
              p.prohibited_categories, p.reviewed_at, p.owner_user_id
         FROM shariah_records g
         LEFT JOIN shariah_publications p ON p.publication_id = g.current_publication_id
        WHERE g.asset_id = $1`, [assetId])).rows[0];
    if (!legacy || legacy.publication_id === null || legacy.owner_user_id !== null) {
      result.skipped.push({ assetId, reason: "There is no legacy decision for this asset." });
      continue;
    }
    if (legacy.lifecycle !== "SCREENED") {
      result.skipped.push({ assetId, reason: "The legacy decision is out of date (the listing changed since); research it again instead." });
      continue;
    }
    const own = await db.query("SELECT 1 FROM shariah_account_records WHERE user_id = $1 AND asset_id = $2 AND current_publication_id IS NOT NULL",
      [input.userId, assetId]);
    if (own.rows.length > 0) {
      result.skipped.push({ assetId, reason: "Your account already has its own decision for this asset; it was kept." });
      continue;
    }
    const identity = (await db.query<{ base_asset: string | null; project_name: string | null }>(
      `SELECT COALESCE(m.base_asset, l.base_asset) AS base_asset, a.project_name
         FROM shariah_assets a
         LEFT JOIN shariah_asset_binance_mappings m ON m.asset_id = a.asset_id
         LEFT JOIN shariah_asset_listing_mappings l ON l.asset_id = a.asset_id
        WHERE a.asset_id = $1`, [assetId])).rows[0];
    const inserted = (await db.query<{ publication_id: string; published_at: unknown }>(
      `INSERT INTO shariah_publications (
         asset_id, policy_version, classification, lifecycle, reason, prohibited_categories,
         base_asset_at_publication, project_name_at_publication, reviewed_at, published_by,
         source, published_at, owner_user_id, adopted_from_publication_id)
       VALUES ($1, $2, $3, 'SCREENED', $4, $5, $6, $7, $8, $9, 'legacy_adoption', clock_timestamp(), $10, $11)
       RETURNING publication_id, published_at`,
      [assetId, legacy.policy_version, legacy.classification, legacy.reason, legacy.prohibited_categories,
        identity?.base_asset ?? null, identity?.project_name ?? null, legacy.reviewed_at,
        input.adoptedBy.trim(), input.userId, legacy.publication_id])).rows[0]!;
    const publicationId = String(inserted.publication_id);
    await db.query(
      `INSERT INTO shariah_publication_evidence (publication_id, evidence_id)
       SELECT $1, evidence_id FROM shariah_publication_evidence WHERE publication_id = $2`,
      [publicationId, legacy.publication_id]);
    await writeAccountRecord(db, {
      userId: input.userId, assetId, classification: legacy.classification, policyVersion: legacy.policy_version,
      reason: legacy.reason, categories: legacy.prohibited_categories ?? [], reviewedAt: legacy.reviewed_at,
      publishedAt: inserted.published_at, publicationId,
    });
    result.adopted.push({ assetId, publicationId, adoptedFromPublicationId: String(legacy.publication_id),
      classification: legacy.classification });
  }
  return result;
}
