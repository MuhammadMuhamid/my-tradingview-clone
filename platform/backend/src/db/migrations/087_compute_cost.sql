-- 087: OWNER17:CMP-10 — limits follow the computer that runs the work.
-- A queued run's size as the claim measured it (`compute/deviceJobs.ts`):
-- candles over every feed for a native run or Stress window, bars for a Pine
-- search setting. NULL until a computer first claims it. A run larger than a
-- computer's own reported capacity is handed back once, with this set, and is
-- then offered only to the account's computers that can hold it.
-- Additive, idempotent. Down: ALTER TABLE backtests DROP COLUMN compute_cost.
ALTER TABLE backtests ADD COLUMN IF NOT EXISTS compute_cost bigint;
