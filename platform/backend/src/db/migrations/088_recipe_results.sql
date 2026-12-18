-- 088: OWNER17:RES-02 — each account's own recipe results.
--
-- A recipe run started for an account other than the installation owner
-- writes only into its own Research run directory (Research `outputScope`
-- "run"), never into the owner's leaderboards; holdout/replay of such a run
-- re-tests that account's own finished search run (`parent_run_id`).
--
--   research_recipe_runs.output_scope   'tree' (the owner's leaderboards, as
--                                       before) or 'run' (the account's own).
--   research_recipe_runs.parent_run_id  the account's own search run a
--                                       holdout/replay re-tests.
--   research_recipe_results             a bounded summary of a finished
--                                       run's own results (best setting per
--                                       symbol, walk-forward folds, holdout
--                                       rows), read once from the Research
--                                       service and kept here so the account
--                                       keeps them. Owner CASCADE: a deleted
--                                       account's results go with it.
--
-- Additive, idempotent. Down: DROP TABLE research_recipe_results;
-- ALTER TABLE research_recipe_runs DROP COLUMN parent_run_id, DROP COLUMN output_scope.
ALTER TABLE research_recipe_runs ADD COLUMN IF NOT EXISTS output_scope text NOT NULL DEFAULT 'tree';
DO $$ BEGIN
  ALTER TABLE research_recipe_runs ADD CONSTRAINT research_recipe_runs_output_scope_check
    CHECK (output_scope IN ('tree', 'run'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
ALTER TABLE research_recipe_runs ADD COLUMN IF NOT EXISTS parent_run_id text
  CHECK (parent_run_id ~ '^bt-[0-9]{8}T[0-9]{6}Z-[0-9a-f]{12}$');

CREATE TABLE IF NOT EXISTS research_recipe_results (
  run_id        text PRIMARY KEY REFERENCES research_recipe_runs(run_id) ON DELETE CASCADE,
  owner_user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind          text NOT NULL,
  state         text NOT NULL,
  results       jsonb NOT NULL,
  read_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS research_recipe_results_owner_idx
  ON research_recipe_results (owner_user_id, read_at DESC);

COMMENT ON TABLE research_recipe_results IS
  'OWNER17:RES-02: an account''s own finished recipe run, summarised (bounded) from the Research service''s run directory. Never the installation owner''s leaderboards.';
