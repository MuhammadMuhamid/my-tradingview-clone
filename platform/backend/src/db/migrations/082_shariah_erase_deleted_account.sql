-- OWNER17:ACCT-B (review L6) — deleting an account deletes its own Shariah work,
-- the same rule as its other personal work (scripts, layouts, backtests,
-- optimisation and stress runs: ON DELETE CASCADE, migration 054).
--
-- The account's history (publications and the evidence they cite, snapshots,
-- research batches, their files, assets and decisions, evidence notes, Mode
-- changes) is append-only and has no foreign key to users, so the cascade
-- cannot reach it. src/repositories/accountDeletion.ts removes it in the same
-- transaction, after the users row is gone, naming the account in the
-- transaction-local setting `shariah.erasing_account`.
--
-- The append-only guard stays absolute for everything else. It lets a DELETE
-- through only when ALL of these hold:
--   - the setting names an account that no longer exists in `users` (so it
--     works only inside the deleting transaction, after the row is deleted);
--   - the row belongs to that account (shared legacy rows have no owner and
--     can never match);
-- and it never allows an UPDATE. Every living account's history, and the
-- shared legacy history, remain immutable exactly as before.
CREATE OR REPLACE FUNCTION shariah_append_only_guard() RETURNS trigger AS $$
DECLARE
  erasing text := nullif(current_setting('shariah.erasing_account', true), '');
  owner   text;
  row_json jsonb;
BEGIN
  IF TG_OP = 'DELETE' AND erasing IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM users WHERE id::text = erasing) THEN
    -- to_jsonb(OLD): one function serves tables with different columns.
    row_json := to_jsonb(OLD);
    owner := CASE TG_TABLE_NAME
      WHEN 'shariah_publications' THEN row_json ->> 'owner_user_id'
      WHEN 'shariah_universe_snapshots' THEN row_json ->> 'owner_user_id'
      WHEN 'shariah_publication_evidence' THEN
        (SELECT p.owner_user_id::text FROM shariah_publications p
          WHERE p.publication_id = (row_json ->> 'publication_id')::bigint)
      WHEN 'shariah_universe_snapshot_entries' THEN
        (SELECT s.owner_user_id::text FROM shariah_universe_snapshots s
          WHERE s.snapshot_id = (row_json ->> 'snapshot_id')::bigint)
      WHEN 'shariah_research_decisions' THEN
        (SELECT b.created_by_user FROM shariah_research_batches b WHERE b.batch_id = row_json ->> 'batch_id')
      ELSE NULL
    END;
    IF owner IS NOT NULL AND owner = erasing THEN
      RETURN OLD;
    END IF;
  END IF;
  RAISE EXCEPTION
    'shariah append-only violation: % on % is not permitted (published decisions and snapshots are immutable)',
    TG_OP, TG_TABLE_NAME
    USING ERRCODE = 'restrict_violation';
END;
$$ LANGUAGE plpgsql;
