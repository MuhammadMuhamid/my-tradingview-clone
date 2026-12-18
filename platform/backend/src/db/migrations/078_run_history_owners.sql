-- 078: OWNER17:CMP-07 — one owned run identity and history.
--
-- Every research run is named by (kind, existing id) over the stores that
-- already hold it: `backtests`, `optimization_runs`, `stress_runs` and the
-- Research service's own run files. Two of them had no owning account; this
-- records one. No result is copied.
--
--   stress_runs.owner_user_id   the account that started the analysis, from
--                               the session. NULL on a row from before this
--                               column (the administrator's, as every other
--                               pre-ownership row). SET NULL, not CASCADE: the
--                               analysis's window backtests reference it.
--
--   research_recipe_runs        a recipe run started through Trading Scene
--                               (`POST /api/research/optimize/runs`): the
--                               Research service's run id, who started it and
--                               what was asked. Status and results stay in the
--                               Research service and are read from it. A run
--                               the service has that Trading Scene did not
--                               start is recorded with no owner when it is
--                               first listed (the pre-ownership rule).
--
-- Additive only; no existing row changes. Idempotent.
ALTER TABLE stress_runs ADD COLUMN IF NOT EXISTS owner_user_id uuid
  REFERENCES users(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS stress_runs_owner_created_idx ON stress_runs (owner_user_id, created_at DESC);

COMMENT ON COLUMN stress_runs.owner_user_id IS
  'The account that started this stress analysis. NULL = from before ownership (the administrator''s).';

CREATE TABLE IF NOT EXISTS research_recipe_runs (
  run_id        text PRIMARY KEY CHECK (run_id ~ '^bt-[0-9]{8}T[0-9]{6}Z-[0-9a-f]{12}$'),
  owner_user_id uuid REFERENCES users(id) ON DELETE CASCADE,
  tree_id       text NOT NULL,
  kind          text NOT NULL,
  name          text,
  symbols       jsonb NOT NULL DEFAULT '[]'::jsonb,
  settings      jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS research_recipe_runs_owner_created_idx
  ON research_recipe_runs (owner_user_id, created_at DESC);

COMMENT ON TABLE research_recipe_runs IS
  'Who started each Research-service recipe run, and what was asked (tree, kind, symbols, effort/workers/folds/topN). Identity only: status and results stay in the Research service.';
