-- OWNER17:CMP-04: a search's budget is the account's limit, not a fixed 200.
--
-- Migration 063 wrote the old fixed cap into the table (`budget` and `total`
-- BETWEEN 1 AND 200). The cap is now each account tier's limit
-- (`optimizer/searchLimits.ts`): 200 unless the owner raises it, and never
-- above that file's absolute ceiling of 10,000 settings per search
-- (`ABSOLUTE_MAX_COMBINATIONS`). The route enforces the account's limit; these
-- constraints keep the absolute ceiling in the database as the backstop.
--
-- Widening only: every existing row (1..200) still satisfies them. Idempotent.
ALTER TABLE optimization_runs DROP CONSTRAINT IF EXISTS optimization_runs_budget_check;
ALTER TABLE optimization_runs ADD CONSTRAINT optimization_runs_budget_check CHECK (budget BETWEEN 1 AND 10000);
ALTER TABLE optimization_runs DROP CONSTRAINT IF EXISTS optimization_runs_total_check;
ALTER TABLE optimization_runs ADD CONSTRAINT optimization_runs_total_check CHECK (total BETWEEN 1 AND 10000);
