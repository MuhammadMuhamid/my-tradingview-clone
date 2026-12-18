-- 079: OWNER17:CMP-08 — what each of the account's computers last reported.
--
-- ONE row per computer (its connection token, 077), replaced in place: never
-- a history, never one row per evaluation. The runner sends a small sample on
-- the calls it already makes (its claim poll and its job heartbeat); the
-- server stores it at most once every 15 seconds per computer
-- (`compute/telemetry.ts`, an upsert conditional on the stored time).
--
--   reported_at        when this server stored the sample (this server's clock)
--   sample             bounded, validated figures: cpuPct, load1, cores,
--                      memFreeMb, memTotalMb, lanes, busyLanes
--   runner             the runner's own version words (node, platform), ≤ 80 chars
--   engine_match       the last claim's engine check: false = this computer runs
--                      a different engine and is refused until it is updated
--   engine_checked_at  when that check was made
--
-- A computer's row goes with its token (account deletion cascades to tokens).
-- Additive only. Idempotent.
CREATE TABLE IF NOT EXISTS compute_device_reports (
  device_id         uuid PRIMARY KEY REFERENCES ai_tokens (id) ON DELETE CASCADE,
  reported_at       timestamptz NOT NULL DEFAULT now(),
  sample            jsonb,
  runner            text CHECK (runner IS NULL OR length(runner) <= 80),
  engine_match      boolean,
  engine_checked_at timestamptz
);
