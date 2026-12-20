-- 093: OWNER17:D1 (owner decision 2026-12-20) — research recipes on the
-- account's own computers.
--
-- On a hosted-control-only server (COMPUTE_EXECUTION=devices) a recipe run
-- (search, walk-forward, holdout, replay) is queued here and taken by one of
-- its starter's OWN connected computers (the compute-device runner), which
-- runs it on that computer's own Research service under the run id chosen
-- here. The hosted server runs none of it. The backtest queue (`backtests`,
-- 077/080/087) is not touched.
--
--   research_recipe_runs.device_state   NULL: run by this server's own Research
--                                       service (every row before this, and
--                                       every run on a local install —
--                                       unchanged). Otherwise queued → running
--                                       → completed | stopped | failed.
--   device_request                      what the computer is asked to create:
--                                       only fields this server validated (tree,
--                                       symbols, budget, folds/topN, workers,
--                                       parent run, output scope "run").
--   compute_device_id / _attempt_id /   the computer holding it and its current
--   compute_attempts / heartbeat_at     attempt, as on `backtests` (077); the
--                                       computer stays named after a lost lease
--                                       so the same computer reattaches to the
--                                       run it already started; a disconnected
--                                       computer's run is released to any.
--   cancel_requested_at                 Stop asked while a computer runs it.
--   device_progress / device_note       the computer's measured progress, and
--                                       why it waits or ended, in words.
--   started_at / ended_at               when a computer first took it; when it ended.
--
--   compute_device_reports.recipe_catalog   the recipes the computer's own
--                                       Research service offers, as that
--                                       computer reported them (bounded, read
--                                       only by its own account), and when.
--
-- Additive, idempotent. Down: DROP the columns and index named here.
ALTER TABLE research_recipe_runs ADD COLUMN IF NOT EXISTS device_state text;
DO $$ BEGIN
  ALTER TABLE research_recipe_runs ADD CONSTRAINT research_recipe_runs_device_state_check
    CHECK (device_state IS NULL OR device_state IN ('queued', 'running', 'completed', 'stopped', 'failed'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
ALTER TABLE research_recipe_runs ADD COLUMN IF NOT EXISTS device_request jsonb;
ALTER TABLE research_recipe_runs ADD COLUMN IF NOT EXISTS compute_device_id uuid REFERENCES ai_tokens (id) ON DELETE SET NULL;
ALTER TABLE research_recipe_runs ADD COLUMN IF NOT EXISTS compute_attempt_id uuid;
ALTER TABLE research_recipe_runs ADD COLUMN IF NOT EXISTS compute_attempts integer NOT NULL DEFAULT 0;
ALTER TABLE research_recipe_runs ADD COLUMN IF NOT EXISTS heartbeat_at timestamptz;
ALTER TABLE research_recipe_runs ADD COLUMN IF NOT EXISTS cancel_requested_at timestamptz;
ALTER TABLE research_recipe_runs ADD COLUMN IF NOT EXISTS device_progress jsonb;
ALTER TABLE research_recipe_runs ADD COLUMN IF NOT EXISTS device_note text;
ALTER TABLE research_recipe_runs ADD COLUMN IF NOT EXISTS started_at timestamptz;
ALTER TABLE research_recipe_runs ADD COLUMN IF NOT EXISTS ended_at timestamptz;

CREATE INDEX IF NOT EXISTS research_recipe_runs_device_open_idx
  ON research_recipe_runs (owner_user_id, created_at) WHERE device_state IN ('queued', 'running');

ALTER TABLE compute_device_reports ADD COLUMN IF NOT EXISTS recipe_catalog jsonb;
ALTER TABLE compute_device_reports ADD COLUMN IF NOT EXISTS recipe_catalog_at timestamptz;

COMMENT ON COLUMN research_recipe_runs.device_state IS
  'OWNER17:D1: NULL = run by this server''s own Research service (unchanged). Otherwise the state of a recipe run queued for, and run on, one of its owner''s own computers.';
COMMENT ON COLUMN compute_device_reports.recipe_catalog IS
  'OWNER17:D1: the recipes this computer''s own Research service offers, as the computer reported them (bounded). Read only for its own account.';
