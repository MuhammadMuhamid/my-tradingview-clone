-- SHARIAH-02: chosen research fields, rejection of a returned classification,
-- and an append-only record of every approval and rejection.
--
-- Additive only. The registry, the immutable publication history, the policy,
-- the gate and the Bot floor are unchanged. A rejection publishes nothing and
-- changes no status: it only records that an administrator declined to publish
-- a returned classification, so that asset is no longer waiting for approval.
--
-- 1. shariah_research_batches.research_fields — the optional research fields
--    the operator asked for when exporting (the policy's required answers are
--    always asked for and are not listed here).
-- 2. shariah_research_batch_assets.state gains 'rejected'.
-- 3. shariah_research_decisions — one row per asset per decision: who, when,
--    which batch, file and reviewed draft revision, the exact returned file
--    (sha256), the proposed classification, the publication it produced (for
--    an approval) and the administrator's note (required for a rejection).
--    Append-only, guarded by the same trigger as shariah_publications.

ALTER TABLE shariah_research_batches
  ADD COLUMN IF NOT EXISTS research_fields text[] NOT NULL DEFAULT '{}';

ALTER TABLE shariah_research_batch_assets
  DROP CONSTRAINT IF EXISTS shariah_research_batch_assets_state_check;
ALTER TABLE shariah_research_batch_assets
  ADD CONSTRAINT shariah_research_batch_assets_state_check
  CHECK (state IN ('outstanding', 'returned', 'approved', 'rejected'));

CREATE TABLE IF NOT EXISTS shariah_research_decisions (
  decision_id      bigserial   PRIMARY KEY,
  batch_id         text        NOT NULL REFERENCES shariah_research_batches (batch_id),
  file_no          integer     NOT NULL,
  asset_id         bigint      NOT NULL REFERENCES shariah_assets (asset_id),
  base_asset       text        NOT NULL,
  decision         text        NOT NULL CHECK (decision IN ('approved', 'rejected')),
  -- What the returned file proposed for this asset.
  classification   text        NOT NULL CHECK (classification IN ('ELIGIBLE', 'EXCLUDED', 'REVIEW')),
  decided_by       text        NOT NULL CHECK (length(btrim(decided_by)) > 0),
  decided_by_user  text        NOT NULL,
  decided_at       timestamptz NOT NULL DEFAULT clock_timestamp(),
  draft_revision   text        NOT NULL CHECK (draft_revision ~ '^[a-f0-9]{64}$'),
  result_sha256    text        NOT NULL CHECK (result_sha256 ~ '^[a-f0-9]{64}$'),
  publication_id   bigint      REFERENCES shariah_publications (publication_id),
  note             text,
  FOREIGN KEY (batch_id, file_no) REFERENCES shariah_research_batch_files (batch_id, file_no),
  CONSTRAINT shariah_research_decisions_shape_ck CHECK (
    (decision = 'approved' AND publication_id IS NOT NULL)
    OR (decision = 'rejected' AND publication_id IS NULL AND note IS NOT NULL AND length(btrim(note)) > 0)
  )
);
CREATE INDEX IF NOT EXISTS shariah_research_decisions_batch_idx
  ON shariah_research_decisions (batch_id, decided_at DESC);
CREATE INDEX IF NOT EXISTS shariah_research_decisions_asset_idx
  ON shariah_research_decisions (asset_id, decided_at DESC);

DROP TRIGGER IF EXISTS shariah_research_decisions_append_only ON shariah_research_decisions;
CREATE TRIGGER shariah_research_decisions_append_only
  BEFORE UPDATE OR DELETE ON shariah_research_decisions
  FOR EACH ROW EXECUTE FUNCTION shariah_append_only_guard();
