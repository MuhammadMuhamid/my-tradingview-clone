-- 083: OWNER17:ACCT-A — known owner records get their owner; saved strategy
-- configs get one. One audited, reversible, one-time assignment.
--
-- Until now a Research row with no owner (owner_user_id NULL) was read as "the
-- administrator's" by every route (`api/optimizationOwnership.ts` ownedBy
-- `$2 = isAdmin`, `routes/runHistory.ts`). Each such row was created when only
-- the installation owner could create it (mission §8.1 "migrate known owner
-- records"; owner decision 2026-12-18, REPORTS/O17-ACCT-INVENTORY.md §4.1-3,
-- 4.6), so it is ASSIGNED to the owner account — the built-in account that
-- migration 050 gave every pre-account row (ADMIN_USER_ID) — and the "NULL is
-- the administrator's" reading is deleted from the code. Nothing is copied,
-- deleted or moved between accounts; no row that already has an owner changes.
--
--   stress_runs          NULL owner → the owner account (Stress was the
--                        administrator's only).
--   backtests            a Stress window (stress_run_id set) with no owner →
--                        its analysis's owner (§4.2); an ordinary run
--                        (no search, no analysis) with no owner → the owner
--                        account. A search's settings keep NULL: they are
--                        judged by their search, as before.
--   optimization_runs    NULL owner → the owner account.
--   research_recipe_runs NULL owner AND started_in_platform = false (a run the
--                        Research app started, recorded by a history read) →
--                        the owner account. NULL owner AND started_in_platform
--                        = true is a DELETED account's run: it stays nobody's,
--                        unreadable by every account (078; never adopted).
--   strategy_configs     gains owner_user_id (the account that saved it;
--                        deleting the account deletes its configs, as its own
--                        backtests and searches go). Every existing row → the
--                        owner account (§4.6). A name is unique per account
--                        and strategy, no longer installation-wide.
--
-- On a database without the owner account (a fresh test database before 050
-- seeded it) nothing is assigned. Idempotent: a second run finds no NULL row
-- to assign and records nothing.
--
-- ── Audit ────────────────────────────────────────────────────────────────────
-- `owner_assignments` records every row this migration gave an owner: which
-- table, which row, which owner, why. Its rows are the exact list the down
-- path reverses; nothing else ever writes it.
--
-- ── Down path (manual; documented, not automatic) ────────────────────────────
-- Code first: restore the `isAdmin` reading of NULL in ownedBy /
-- backtestVisibleTo / runHistory (the pre-ACCT-A head), or reverted rows read
-- as nobody's. Then, in one transaction:
--   UPDATE backtests b SET owner_user_id = NULL FROM owner_assignments a
--    WHERE a.migration = '083_known_owner_records' AND a.table_name = 'backtests' AND b.id::text = a.row_id;
--   (the same for optimization_runs, stress_runs, and research_recipe_runs on run_id)
--   ALTER TABLE strategy_configs DROP CONSTRAINT strategy_configs_owner_strategy_name_key;
--   ALTER TABLE strategy_configs ADD CONSTRAINT strategy_configs_strategy_id_name_key UNIQUE (strategy_id, name);
--     (fails if two accounts have since saved the same name: rename one first)
--   ALTER TABLE strategy_configs DROP COLUMN owner_user_id;
--   DELETE FROM schema_migrations WHERE filename = '083_known_owner_records.sql';
-- The audit rows may be kept as history.

CREATE TABLE IF NOT EXISTS owner_assignments (
  id            bigserial   PRIMARY KEY,
  migration     text        NOT NULL,
  table_name    text        NOT NULL CHECK (table_name IN
                  ('backtests', 'optimization_runs', 'stress_runs', 'research_recipe_runs', 'strategy_configs')),
  row_id        text        NOT NULL,
  -- No foreign key: the record outlives the account, as audit history does (074).
  owner_user_id uuid        NOT NULL,
  reason        text        NOT NULL,
  assigned_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (table_name, row_id)
);
COMMENT ON TABLE owner_assignments IS
  'Every row a one-time ownership migration (083) assigned to an account, and why: the audit and the exact list its documented down path reverses.';

-- ── strategy_configs: an owner ───────────────────────────────────────────────
ALTER TABLE strategy_configs ADD COLUMN IF NOT EXISTS owner_user_id uuid REFERENCES users (id) ON DELETE CASCADE;
COMMENT ON COLUMN strategy_configs.owner_user_id IS
  'The account that saved this config, from the session. Pre-083 rows: the owner account (owner_assignments).';

-- ── the assignment ───────────────────────────────────────────────────────────
WITH owner AS (SELECT id FROM users WHERE id = '00000000-0000-4000-8000-000000000001'),
moved AS (
  UPDATE stress_runs s SET owner_user_id = owner.id FROM owner
   WHERE s.owner_user_id IS NULL RETURNING s.id::text AS row_id, owner.id AS owner_id)
INSERT INTO owner_assignments (migration, table_name, row_id, owner_user_id, reason)
SELECT '083_known_owner_records', 'stress_runs', row_id, owner_id,
       'known owner: created when only the installation owner could run Stress' FROM moved
ON CONFLICT (table_name, row_id) DO NOTHING;

WITH moved AS (
  UPDATE backtests b SET owner_user_id = s.owner_user_id FROM stress_runs s
   WHERE b.stress_run_id = s.id AND b.owner_user_id IS NULL AND s.owner_user_id IS NOT NULL
  RETURNING b.id::text AS row_id, s.owner_user_id AS owner_id)
INSERT INTO owner_assignments (migration, table_name, row_id, owner_user_id, reason)
SELECT '083_known_owner_records', 'backtests', row_id, owner_id,
       'stress window: the owner of its stress analysis' FROM moved
ON CONFLICT (table_name, row_id) DO NOTHING;

WITH owner AS (SELECT id FROM users WHERE id = '00000000-0000-4000-8000-000000000001'),
moved AS (
  UPDATE backtests b SET owner_user_id = owner.id FROM owner
   WHERE b.owner_user_id IS NULL AND b.optimization_run_id IS NULL AND b.stress_run_id IS NULL
  RETURNING b.id::text AS row_id, owner.id AS owner_id)
INSERT INTO owner_assignments (migration, table_name, row_id, owner_user_id, reason)
SELECT '083_known_owner_records', 'backtests', row_id, owner_id,
       'known owner: a backtest from before ownership (072), when only the installation owner could run one' FROM moved
ON CONFLICT (table_name, row_id) DO NOTHING;

WITH owner AS (SELECT id FROM users WHERE id = '00000000-0000-4000-8000-000000000001'),
moved AS (
  UPDATE optimization_runs r SET owner_user_id = owner.id FROM owner
   WHERE r.owner_user_id IS NULL RETURNING r.id::text AS row_id, owner.id AS owner_id)
INSERT INTO owner_assignments (migration, table_name, row_id, owner_user_id, reason)
SELECT '083_known_owner_records', 'optimization_runs', row_id, owner_id,
       'known owner: a search from before ownership (065), when only the installation owner could run one' FROM moved
ON CONFLICT (table_name, row_id) DO NOTHING;

WITH owner AS (SELECT id FROM users WHERE id = '00000000-0000-4000-8000-000000000001'),
moved AS (
  UPDATE research_recipe_runs q SET owner_user_id = owner.id FROM owner
   WHERE q.owner_user_id IS NULL AND NOT q.started_in_platform RETURNING q.run_id AS row_id, owner.id AS owner_id)
INSERT INTO owner_assignments (migration, table_name, row_id, owner_user_id, reason)
SELECT '083_known_owner_records', 'research_recipe_runs', row_id, owner_id,
       'known owner: a run the Research app (the installation owner''s) started' FROM moved
ON CONFLICT (table_name, row_id) DO NOTHING;

WITH owner AS (SELECT id FROM users WHERE id = '00000000-0000-4000-8000-000000000001'),
moved AS (
  UPDATE strategy_configs c SET owner_user_id = owner.id FROM owner
   WHERE c.owner_user_id IS NULL RETURNING c.id::text AS row_id, owner.id AS owner_id)
INSERT INTO owner_assignments (migration, table_name, row_id, owner_user_id, reason)
SELECT '083_known_owner_records', 'strategy_configs', row_id, owner_id,
       'known owner: saved when only the installation owner could save configs' FROM moved
ON CONFLICT (table_name, row_id) DO NOTHING;

-- A name is unique per account and strategy (every existing row has one owner, so no existing pair collides).
ALTER TABLE strategy_configs DROP CONSTRAINT IF EXISTS strategy_configs_strategy_id_name_key;
ALTER TABLE strategy_configs DROP CONSTRAINT IF EXISTS strategy_configs_owner_strategy_name_key;
ALTER TABLE strategy_configs ADD CONSTRAINT strategy_configs_owner_strategy_name_key UNIQUE (owner_user_id, strategy_id, name);
CREATE INDEX IF NOT EXISTS strategy_configs_owner_idx ON strategy_configs (owner_user_id, strategy_id);
