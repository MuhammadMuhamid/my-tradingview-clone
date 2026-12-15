-- RES-01, companion to 063_research_jobs.sql (same reserved number; it sorts
-- after it, and some fixture databases had already recorded that filename, so
-- it is extended here rather than edited). Additive only.
--
--   owner_user_id   the account that started the search. Every read and the
--                   cancel are scoped to it; another account gets 404. Deleting
--                   the account deletes its searches (and, through
--                   backtests.optimization_run_id, their tested combinations).
--                   NULL only on a row from before this column (admin-visible).
--   input_manifest  the immutable inputs, written once at creation: dataset
--                   range and split, the closed-bar end it was clamped to, the
--                   fully resolved settings, objective, costs, seed and the
--                   engine identity. The candle fingerprint each combination
--                   actually simulated is on its own backtest's provenance.
--   optimization_ordinal  the combination's position in the plan, so the
--                   worker order and every tie in the ranking are deterministic
--                   (rows created in one transaction share created_at).
ALTER TABLE optimization_runs ADD COLUMN IF NOT EXISTS owner_user_id uuid
  REFERENCES users(id) ON DELETE CASCADE;
ALTER TABLE optimization_runs ADD COLUMN IF NOT EXISTS input_manifest jsonb;
ALTER TABLE backtests ADD COLUMN IF NOT EXISTS optimization_ordinal integer;

-- One search at a time per account: the worker is shared, and the budget cap
-- only bounds one run.
CREATE UNIQUE INDEX IF NOT EXISTS optimization_runs_one_active_per_owner
  ON optimization_runs (owner_user_id) WHERE status = 'running';
CREATE INDEX IF NOT EXISTS optimization_runs_owner_created_idx
  ON optimization_runs (owner_user_id, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS backtests_optimization_ordinal_idx
  ON backtests (optimization_run_id, optimization_ordinal) WHERE optimization_run_id IS NOT NULL;

COMMENT ON COLUMN optimization_runs.owner_user_id IS
  'The account that started this search. Reads and cancel are scoped to it.';
COMMENT ON COLUMN optimization_runs.input_manifest IS
  'Immutable inputs recorded at creation (dataset range, resolved settings, objective, costs, seed, engine identity).';
