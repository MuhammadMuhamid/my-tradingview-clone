-- OWNER17 SH-01 slice B1: each account owns its Shariah decisions, Mode and audit.
--
-- Additive only, and idempotent. No existing row is read, rewritten, moved or
-- assigned to anyone:
--
--   * `shariah_records`, every `shariah_publications` row, the installation
--     `shariah.mode` setting and every `shariah_mode_changes` row stay exactly
--     as they are. From here on they are the LEGACY REFERENCE: the decisions
--     and Mode this installation had before accounts owned them. Nothing new is
--     written into `shariah_records` by a publication, and nothing writes the
--     installation Mode key again.
--   * An account adopts a legacy decision only deliberately, which appends a
--     NEW publication owned by that account (`source = 'legacy_adoption'`,
--     `adopted_from_publication_id` = the legacy row). The original row and the
--     adoption are separate facts.
--
-- Every new column is nullable: NULL means "legacy, installation-wide", which
-- is the honest reading of every row that existed before this migration.

-- ── 1. The account's current decision for one registry asset ─────────────────
-- The same shape and rules as `shariah_records` (022/023), keyed by account.
-- A missing row reads UNSCREENED, i.e. REVIEW — never ELIGIBLE.
CREATE TABLE IF NOT EXISTS shariah_account_records (
  user_id               uuid        NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  asset_id              bigint      NOT NULL REFERENCES shariah_assets (asset_id),
  classification        text        NOT NULL DEFAULT 'REVIEW',
  lifecycle             text        NOT NULL DEFAULT 'UNSCREENED',
  policy_version        text        NOT NULL DEFAULT 'TS_SHARIAH_V1',
  reason                text,
  prohibited_categories text[],
  reviewed_at           timestamptz,
  published_at          timestamptz,
  updated_at            timestamptz NOT NULL DEFAULT now(),
  current_publication_id bigint     REFERENCES shariah_publications (publication_id),
  PRIMARY KEY (user_id, asset_id),
  CONSTRAINT shariah_account_records_classification_ck
    CHECK (classification IN ('ELIGIBLE', 'EXCLUDED', 'REVIEW')),
  CONSTRAINT shariah_account_records_lifecycle_ck
    CHECK (lifecycle IN ('SCREENED', 'UNSCREENED', 'STALE')),
  CONSTRAINT shariah_account_records_policy_version_ck
    CHECK (policy_version IN ('TS_SHARIAH_V1')),
  CONSTRAINT shariah_account_records_categories_ck
    CHECK (prohibited_categories IS NULL OR prohibited_categories <@ ARRAY[
      'RIBA_INTEREST_BASED_FINANCE', 'GAMBLING_BETTING_CASINO',
      'PORNOGRAPHY_ADULT_SEXUAL_BUSINESS', 'ALCOHOL', 'PORK_PROHIBITED_FOOD',
      'TOBACCO', 'CONVENTIONAL_INSURANCE', 'PROHIBITED_BUSINESS_OWNERSHIP_OR_FINANCING'
    ]::text[]),
  CONSTRAINT shariah_account_records_excluded_shape_ck
    CHECK (classification <> 'EXCLUDED' OR (
      reason IS NOT NULL
      AND prohibited_categories IS NOT NULL
      AND array_length(prohibited_categories, 1) > 0
    ))
);
CREATE INDEX IF NOT EXISTS shariah_account_records_asset_idx ON shariah_account_records (asset_id);

-- ── 2. The account's own Shariah Mode ────────────────────────────────────────
-- No row: the account has not chosen, and reads the frozen legacy installation
-- Mode (src/shariah/mode.ts), so an installation that enforced keeps enforcing.
CREATE TABLE IF NOT EXISTS shariah_account_modes (
  user_id    uuid        PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
  mode       text        NOT NULL CHECK (mode IN ('off', 'enforce')),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- ── 3. Who owns each appended fact (NULL = legacy, installation-wide) ────────
-- No foreign keys on the append-only tables: their triggers refuse the UPDATE a
-- SET NULL would need, and history outlives an account (as with
-- shariah_research_batches.created_by_user).
ALTER TABLE shariah_publications ADD COLUMN IF NOT EXISTS owner_user_id uuid;
ALTER TABLE shariah_publications ADD COLUMN IF NOT EXISTS adopted_from_publication_id bigint
  REFERENCES shariah_publications (publication_id);
CREATE INDEX IF NOT EXISTS shariah_publications_owner_idx
  ON shariah_publications (owner_user_id, asset_id, published_at DESC, publication_id DESC);

-- One more provenance value. Widening a CHECK validates existing rows; it
-- updates none.
ALTER TABLE shariah_publications DROP CONSTRAINT IF EXISTS shariah_publications_source_check;
ALTER TABLE shariah_publications ADD CONSTRAINT shariah_publications_source_check
  CHECK (source IN ('manual', 'review_import', 'legacy_adoption'));
-- An adoption always names what it adopted, and only an adoption does.
ALTER TABLE shariah_publications DROP CONSTRAINT IF EXISTS shariah_publications_adoption_shape_ck;
ALTER TABLE shariah_publications ADD CONSTRAINT shariah_publications_adoption_shape_ck
  CHECK ((source = 'legacy_adoption') = (adopted_from_publication_id IS NOT NULL));

ALTER TABLE shariah_mode_changes ADD COLUMN IF NOT EXISTS user_id uuid;
CREATE INDEX IF NOT EXISTS shariah_mode_changes_user_idx ON shariah_mode_changes (user_id, changed_at DESC);

ALTER TABLE shariah_evidence ADD COLUMN IF NOT EXISTS created_by_user uuid;

ALTER TABLE shariah_universe_snapshots ADD COLUMN IF NOT EXISTS owner_user_id uuid;

-- ── 4. Whose decisions an automation trades under ────────────────────────────
-- Set when a deployment is created. Existing deployments stay NULL (no owner is
-- guessed); the runner then reads no account's decisions, and an administrator
-- claims one deliberately.
ALTER TABLE deployments ADD COLUMN IF NOT EXISTS owner_user_id uuid REFERENCES users (id) ON DELETE SET NULL;
