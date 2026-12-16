-- PINEOPT-01: a settings search over a user's own Pine strategy() script, on the
-- existing optimizer (optimization_runs + one backtests row per combination,
-- the same worker, segments and ranking).
--
-- strategy_id decision: NULLABLE, not a sentinel "pine" row in `strategies`.
-- A sentinel row would surface in every strategy list (/api/strategies, the
-- Backtest and Stress forms, layouts, the research gateway, deployments by
-- key) and each would need a filter; a NULL is read by no join (no query joins
-- strategies to backtests or optimization_runs), and the CHECKs below keep
-- every row either a native run (strategy_id) or a Pine run (frozen source).
--
-- The parent holds the script's identity and its source FROZEN at submit: the
-- worker runs every combination from `pine_source`, so an edit to the script
-- while the search runs cannot mix two versions in one ranking. A combination
-- row carries the identity (script id + revision) and reads the source from
-- its parent; 200 copies of the source would add nothing. Deleting the script
-- keeps the search and its results (the id is set NULL; the source stays).
ALTER TABLE optimization_runs ALTER COLUMN strategy_id DROP NOT NULL;
ALTER TABLE optimization_runs ADD COLUMN IF NOT EXISTS pine_script_id uuid REFERENCES pine_scripts(id) ON DELETE SET NULL;
ALTER TABLE optimization_runs ADD COLUMN IF NOT EXISTS pine_revision bigint;
ALTER TABLE optimization_runs ADD COLUMN IF NOT EXISTS pine_name text;
ALTER TABLE optimization_runs ADD COLUMN IF NOT EXISTS pine_source text;
-- The script's input() declarations at submit (key, title, type, bounds), for titles in the results.
ALTER TABLE optimization_runs ADD COLUMN IF NOT EXISTS pine_inputs jsonb;
-- The strategy properties the USER set (capital, commission, slippage, order size,
-- fill on close). Every other property is the script's own strategy() declaration.
ALTER TABLE optimization_runs ADD COLUMN IF NOT EXISTS pine_settings jsonb;
ALTER TABLE optimization_runs DROP CONSTRAINT IF EXISTS optimization_runs_native_or_pine_ck;
ALTER TABLE optimization_runs ADD CONSTRAINT optimization_runs_native_or_pine_ck
  CHECK ((strategy_id IS NOT NULL) <> (pine_source IS NOT NULL));

ALTER TABLE backtests ALTER COLUMN strategy_id DROP NOT NULL;
ALTER TABLE backtests ADD COLUMN IF NOT EXISTS pine_script_id uuid REFERENCES pine_scripts(id) ON DELETE SET NULL;
ALTER TABLE backtests ADD COLUMN IF NOT EXISTS pine_revision bigint;
-- A Pine row exists only as a combination of a Pine search (its source is the parent's).
ALTER TABLE backtests DROP CONSTRAINT IF EXISTS backtests_native_or_pine_ck;
ALTER TABLE backtests ADD CONSTRAINT backtests_native_or_pine_ck
  CHECK ((strategy_id IS NOT NULL AND pine_revision IS NULL)
      OR (strategy_id IS NULL AND pine_revision IS NOT NULL AND optimization_run_id IS NOT NULL));
