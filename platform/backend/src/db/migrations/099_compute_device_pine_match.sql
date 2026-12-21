-- 099: R25 — the last claim's Pine engine check, beside engine_match (079).
--
--   pine_match   false = this computer runs the site's native engine but another
--                Pine engine: it takes native runs only (Pine search settings wait
--                for a computer on the site's Pine engine) until it is updated.
--                NULL before its first claim, or when its native engine differs.
--
-- Additive only. Idempotent.
ALTER TABLE compute_device_reports ADD COLUMN IF NOT EXISTS pine_match boolean;
