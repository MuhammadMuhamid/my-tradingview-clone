-- 084: OWNER17:ACCT-A review L5 — the claim order's turn-taking reads each
-- account's latest ordinary start (`repositories/backtests.claimNextQueued`:
-- max(started_at) per owner among rows with no search). An index for exactly
-- that read; additive, idempotent. Down: DROP INDEX backtests_owner_started_idx.
CREATE INDEX IF NOT EXISTS backtests_owner_started_idx
  ON backtests (owner_user_id, started_at DESC) WHERE optimization_run_id IS NULL;
