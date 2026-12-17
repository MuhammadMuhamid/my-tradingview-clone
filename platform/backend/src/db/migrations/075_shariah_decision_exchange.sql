-- OWNER17 SH-01 slice B2: one account deliberately adopting decisions another
-- account exported (TS_SHARIAH_DECISIONS_EXPORT_V1, src/shariah/decisionExchange.ts).
--
-- Additive only, and idempotent. No existing row is read or rewritten.
--
-- An adoption is an ordinary publication owned by the RECEIVING account
-- (`source = 'account_import'`, published_by = the adopter), going through
-- the one publication authority. What the file said about where the decision
-- came from is recorded beside it, as the file stated it, and is never
-- trusted as a ruling:
--
--   * `import_export_id`   — the random id of the export file it came from;
--   * `import_item_digest` — the item's SHA-256 digest (re-importing the same
--                            file is recognised and adopts nothing twice);
--   * `import_source`      — the original source as the file stated it
--                            (non-identifying label, origin, classification,
--                            review and publication dates, first source).
--
-- The original source and the receiving account's adoption therefore stay two
-- separate facts on one immutable row: the adopter and adoption time in the
-- ordinary columns, the source in these three.

ALTER TABLE shariah_publications ADD COLUMN IF NOT EXISTS import_export_id uuid;
ALTER TABLE shariah_publications ADD COLUMN IF NOT EXISTS import_item_digest text;
ALTER TABLE shariah_publications ADD COLUMN IF NOT EXISTS import_source jsonb;

-- One more provenance value. Widening a CHECK validates existing rows; it
-- updates none.
ALTER TABLE shariah_publications DROP CONSTRAINT IF EXISTS shariah_publications_source_check;
ALTER TABLE shariah_publications ADD CONSTRAINT shariah_publications_source_check
  CHECK (source IN ('manual', 'review_import', 'legacy_adoption', 'account_import'));

-- An account import always carries its whole source.
ALTER TABLE shariah_publications DROP CONSTRAINT IF EXISTS shariah_publications_account_import_shape_ck;
ALTER TABLE shariah_publications ADD CONSTRAINT shariah_publications_account_import_shape_ck
  CHECK ((source = 'account_import') = (
    import_export_id IS NOT NULL
    AND import_item_digest IS NOT NULL AND import_item_digest ~ '^[0-9a-f]{64}$'
    AND import_source IS NOT NULL AND jsonb_typeof(import_source) = 'object'
  ));

-- Review F5: and no other row may carry ANY of the three — a manual, review
-- import, legacy adoption or NULL-source (pre-043) row has all three NULL.
-- Every existing row passes: the columns are new, so they are NULL on it.
ALTER TABLE shariah_publications DROP CONSTRAINT IF EXISTS shariah_publications_import_columns_only_ck;
ALTER TABLE shariah_publications ADD CONSTRAINT shariah_publications_import_columns_only_ck
  CHECK ((source IS NOT NULL AND source = 'account_import')
    OR (import_export_id IS NULL AND import_item_digest IS NULL AND import_source IS NULL));

CREATE INDEX IF NOT EXISTS shariah_publications_import_idx
  ON shariah_publications (owner_user_id, import_export_id, import_item_digest)
  WHERE import_export_id IS NOT NULL;
