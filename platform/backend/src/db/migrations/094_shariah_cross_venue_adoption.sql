-- R21 item 4 (owner decision R20-Q4): an account deliberately reusing its own
-- research about an underlying asset for another venue's spot listing of the
-- SAME asset, where that identity is positively verified by the curated,
-- versioned mapping in src/shariah/underlyingIdentity.ts.
--
-- Additive only, and idempotent. No existing row is read or rewritten.
--
-- A reuse is an ordinary publication owned by the adopting account for the
-- target listing (`source = 'cross_venue_adoption'`), naming the account's
-- original research publication (`adopted_from_publication_id`) and the
-- mapping entry and version that verified the identity (`identity_mapping`),
-- so "what was researched, where" and "this account applied it to that
-- listing under mapping V<n>" stay two separate facts on immutable rows.
ALTER TABLE shariah_publications ADD COLUMN IF NOT EXISTS identity_mapping jsonb;

-- One more provenance value. Widening a CHECK validates existing rows; it updates none.
ALTER TABLE shariah_publications DROP CONSTRAINT IF EXISTS shariah_publications_source_check;
ALTER TABLE shariah_publications ADD CONSTRAINT shariah_publications_source_check
  CHECK (source IN ('manual', 'review_import', 'legacy_adoption', 'account_import', 'cross_venue_adoption'));

-- An adoption (legacy or cross-venue) always names what it adopted, and only an adoption does.
ALTER TABLE shariah_publications DROP CONSTRAINT IF EXISTS shariah_publications_adoption_shape_ck;
ALTER TABLE shariah_publications ADD CONSTRAINT shariah_publications_adoption_shape_ck
  CHECK ((source IN ('legacy_adoption', 'cross_venue_adoption')) = (adopted_from_publication_id IS NOT NULL));

-- A cross-venue adoption always names its mapping, and no other row carries one.
ALTER TABLE shariah_publications DROP CONSTRAINT IF EXISTS shariah_publications_identity_mapping_shape_ck;
ALTER TABLE shariah_publications ADD CONSTRAINT shariah_publications_identity_mapping_shape_ck
  CHECK ((COALESCE(source, '') = 'cross_venue_adoption') = (
    identity_mapping IS NOT NULL AND jsonb_typeof(identity_mapping) = 'object'
    AND identity_mapping ? 'version' AND identity_mapping ? 'entryId'
  ));
