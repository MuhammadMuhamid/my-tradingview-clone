-- 085: OWNER17:SHARE-01 — portable research files (mission §8.3).
--
-- An account imports another account's shared scripts, configs and results
-- only by explicit adoption, and every adopted copy is the IMPORTING
-- account's own. Additive and idempotent:
--
--   * pine_scripts.import_source / strategy_configs.import_source: where an
--     adopted copy came from (the file's source label, export id, item digest,
--     first source). NULL for everything written in this account.
--   * imported_research_results: backtest and search RESULTS adopted from a
--     file. Kept apart from backtests/optimization_runs on purpose: these
--     figures were computed by the source, are never treated as this
--     installation's runs, and are always shown as "not reproduced here".
--
-- Down: DROP TABLE imported_research_results; ALTER TABLE pine_scripts DROP
-- COLUMN import_source; ALTER TABLE strategy_configs DROP COLUMN import_source.
ALTER TABLE pine_scripts ADD COLUMN IF NOT EXISTS import_source jsonb;
ALTER TABLE strategy_configs ADD COLUMN IF NOT EXISTS import_source jsonb;
COMMENT ON COLUMN pine_scripts.import_source IS
  'OWNER17:SHARE-01: the shared research file this account adopted the script from. NULL = written in this account.';
COMMENT ON COLUMN strategy_configs.import_source IS
  'OWNER17:SHARE-01: the shared research file this account adopted the config from. NULL = saved in this account.';

CREATE TABLE IF NOT EXISTS imported_research_results (
  id            uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_user_id uuid        NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  kind          text        NOT NULL CHECK (kind IN ('backtest', 'search')),
  title         text        NOT NULL,
  summary       jsonb       NOT NULL,
  import_source jsonb       NOT NULL,
  export_id     uuid        NOT NULL,
  item_digest   text        NOT NULL CHECK (item_digest ~ '^[0-9a-f]{64}$'),
  imported_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (owner_user_id, item_digest)
);
CREATE INDEX IF NOT EXISTS imported_research_results_owner_idx
  ON imported_research_results (owner_user_id, imported_at DESC);
COMMENT ON TABLE imported_research_results IS
  'OWNER17:SHARE-01: backtest and search results an account adopted from a shared research file. Source-generated figures, never reproduced by importing; private to owner_user_id.';
