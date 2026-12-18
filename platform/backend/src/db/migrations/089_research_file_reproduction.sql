-- 089: OWNER17:SHARE-02 — Stress and recipe results in research files, and
-- "reproduce here".
--
--   * imported_research_results.kind also takes 'stress' and 'recipe' (an
--     account's own Stress analysis and recipe run, shared as a file).
--   * imported_research_results.reproduced_backtest_id: the importing
--     account's OWN ordinary backtest it started, by an explicit click, from
--     an imported backtest result's settings ("Reproduce here"). The imported
--     copy stays the source's figures ("source-generated, not reproduced
--     here"); this only links the account's independently computed run.
--     SET NULL when that backtest is deleted.
--
-- Additive, idempotent. Down: ALTER TABLE imported_research_results DROP
-- COLUMN reproduced_backtest_id; restore the CHECK to ('backtest','search').
ALTER TABLE imported_research_results DROP CONSTRAINT IF EXISTS imported_research_results_kind_check;
ALTER TABLE imported_research_results ADD CONSTRAINT imported_research_results_kind_check
  CHECK (kind IN ('backtest', 'search', 'stress', 'recipe'));
ALTER TABLE imported_research_results ADD COLUMN IF NOT EXISTS reproduced_backtest_id uuid
  REFERENCES backtests (id) ON DELETE SET NULL;
COMMENT ON COLUMN imported_research_results.reproduced_backtest_id IS
  'OWNER17:SHARE-02: this account''s own backtest started from the imported settings (independently reproduced here). The imported figures are never replaced.';
