-- Owner decision item 6 (R20-08): one personal stock-screening methodology per
-- account, and the account's own researched equity FACTS (TS_EQUITY_FACTS_V1),
-- imported and then adopted explicitly.
--
-- Additive only, and idempotent. No existing row is read or rewritten; crypto
-- decisions, Modes and publications are untouched.
--
-- No row in shariah_account_equity_methodology = no methodology selected:
-- stocks and funds stay unassessed (REVIEW), exactly as before this migration.
-- Nothing assigns a methodology to an existing account.

CREATE TABLE IF NOT EXISTS shariah_account_equity_methodology (
  user_id     uuid        PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
  methodology text        NOT NULL CHECK (methodology IN ('AAOIFI_SS21_TS1')),
  selected_at timestamptz NOT NULL DEFAULT now()
);

-- Every deliberate selection change, for the account's own provenance.
CREATE TABLE IF NOT EXISTS shariah_equity_methodology_changes (
  change_id        bigserial   PRIMARY KEY,
  user_id          uuid        NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  from_methodology text,
  to_methodology   text,
  changed_by       text        NOT NULL,
  changed_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS shariah_equity_methodology_changes_user_idx
  ON shariah_equity_methodology_changes (user_id, changed_at DESC);

-- One imported fact document for one exact stock listing. `adopted_at` set =
-- the account put it in force; at most one adopted, unsuperseded set per
-- listing. The document itself never changes after import.
CREATE TABLE IF NOT EXISTS shariah_equity_fact_sets (
  fact_set_id    bigserial   PRIMARY KEY,
  user_id        uuid        NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  instrument_id  text        NOT NULL,
  schema_version text        NOT NULL CHECK (schema_version = 'TS_EQUITY_FACTS_V1'),
  facts          jsonb       NOT NULL,
  facts_sha256   text        NOT NULL CHECK (facts_sha256 ~ '^[0-9a-f]{64}$'),
  source_label   text,
  imported_by    text        NOT NULL,
  imported_at    timestamptz NOT NULL DEFAULT now(),
  adopted_by     text,
  adopted_at     timestamptz,
  superseded_at  timestamptz,
  CONSTRAINT shariah_equity_fact_sets_adoption_shape_ck CHECK ((adopted_at IS NULL) = (adopted_by IS NULL)),
  CONSTRAINT shariah_equity_fact_sets_supersede_shape_ck CHECK (superseded_at IS NULL OR adopted_at IS NOT NULL)
);
CREATE UNIQUE INDEX IF NOT EXISTS shariah_equity_fact_sets_current_uq
  ON shariah_equity_fact_sets (user_id, instrument_id)
  WHERE adopted_at IS NOT NULL AND superseded_at IS NULL;
CREATE INDEX IF NOT EXISTS shariah_equity_fact_sets_user_idx
  ON shariah_equity_fact_sets (user_id, instrument_id, imported_at DESC);

-- The facts, their listing, owner and fingerprint are immutable; only the
-- adoption/supersession timestamps may be set (each once).
CREATE OR REPLACE FUNCTION shariah_equity_fact_sets_guard() RETURNS trigger AS $$
BEGIN
  IF NEW.facts IS DISTINCT FROM OLD.facts OR NEW.facts_sha256 IS DISTINCT FROM OLD.facts_sha256
     OR NEW.instrument_id IS DISTINCT FROM OLD.instrument_id OR NEW.user_id IS DISTINCT FROM OLD.user_id
     OR NEW.schema_version IS DISTINCT FROM OLD.schema_version
     OR NEW.imported_at IS DISTINCT FROM OLD.imported_at OR NEW.imported_by IS DISTINCT FROM OLD.imported_by
     OR (OLD.adopted_at IS NOT NULL AND NEW.adopted_at IS DISTINCT FROM OLD.adopted_at)
     OR (OLD.superseded_at IS NOT NULL AND NEW.superseded_at IS DISTINCT FROM OLD.superseded_at) THEN
    RAISE EXCEPTION 'shariah_equity_fact_sets: imported facts are immutable; only adoption and supersession are recorded'
      USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS shariah_equity_fact_sets_guard_trg ON shariah_equity_fact_sets;
CREATE TRIGGER shariah_equity_fact_sets_guard_trg
  BEFORE UPDATE ON shariah_equity_fact_sets
  FOR EACH ROW EXECUTE FUNCTION shariah_equity_fact_sets_guard();

COMMENT ON TABLE shariah_account_equity_methodology IS
  'The account''s selected stock-screening methodology (R20-08). No row: none selected, stocks/funds unassessed (REVIEW).';
COMMENT ON TABLE shariah_equity_fact_sets IS
  'The account''s imported TS_EQUITY_FACTS_V1 documents per exact stock listing; adopted explicitly; facts immutable.';
