-- 080: OWNER17:CMP-08 review — bounds and an index for the account's computers.
--
-- 1. compute_releases: how many times a computer that was being stopped handed
--    this run back (`POST /api/compute/jobs/:id/release`). The first few
--    hand-backs do not count as a lost attempt; after that each one does, so a
--    runner stopped over and over (or a looping one) cannot make this server
--    prepare the same run's history for ever: it reaches the attempt limit and
--    ends Interrupted in words (review LOW-1).
-- 2. An index for the Computers list (runs held and results finished, per
--    computer), which 077's partial index (running rows only) does not cover
--    (review LOW-2).
--
-- Additive only. Idempotent.
ALTER TABLE backtests ADD COLUMN IF NOT EXISTS compute_releases integer NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS backtests_compute_device_idx ON backtests (compute_device_id)
  WHERE compute_device_id IS NOT NULL;
