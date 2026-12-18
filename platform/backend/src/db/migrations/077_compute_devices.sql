-- 077: OWNER17:CMP-06 — research runs on the account's own computers.
--
-- 1. A computer is enrolled by its signed-in account as a connection token
--    (the AI-connection machinery of 064/069: only the sha256 is stored, it is
--    bound to the account's session version, it expires and is revocable).
--    Its one scope, 'compute:device', lets it claim and run that account's
--    queued research and nothing else. The CHECK is only WIDENED: every
--    existing row satisfies the new list, and no existing token gains it.
--
-- 2. A backtest row (an ordinary run, or one setting of a search) held by a
--    computer carries the attempt that holds it:
--      compute_device_id     the computer's token (who may report on it)
--      compute_attempt_id    this attempt; a new one on every claim, cleared
--                            when the attempt ends, so a late or duplicate
--                            result from an earlier attempt is refused
--      compute_attempts      how many times a computer has taken it (a lost
--                            computer's run is re-queued, at most 3 times)
--      compute_stage         the computer's last reported stage, or why the
--                            row is waiting again
--      compute_envelope      the result's provenance, prepared at claim time
--                            (bounded metadata, cleared when the run ends)
--      compute_input_sha256  the hash of the exact input sent to the computer;
--                            its result must name it
--    compute_device_id is kept after the run finishes: it is the result's
--    "computed on" label.
--
-- Additive only. Idempotent.
ALTER TABLE ai_tokens DROP CONSTRAINT IF EXISTS ai_tokens_scopes_check;
ALTER TABLE ai_tokens ADD CONSTRAINT ai_tokens_scopes_check CHECK (scopes <@ ARRAY[
  'market:read', 'workspace:read', 'workspace:write', 'scripts:read', 'scripts:write',
  'drawings:write', 'layouts:write', 'watchlists:write', 'alerts:write', 'research:read', 'research:run',
  'compute:device'
]::text[]);

ALTER TABLE backtests ADD COLUMN IF NOT EXISTS compute_device_id uuid REFERENCES ai_tokens (id) ON DELETE SET NULL;
ALTER TABLE backtests ADD COLUMN IF NOT EXISTS compute_attempt_id uuid;
ALTER TABLE backtests ADD COLUMN IF NOT EXISTS compute_attempts integer NOT NULL DEFAULT 0;
ALTER TABLE backtests ADD COLUMN IF NOT EXISTS compute_stage text;
ALTER TABLE backtests ADD COLUMN IF NOT EXISTS compute_envelope jsonb;
ALTER TABLE backtests ADD COLUMN IF NOT EXISTS compute_input_sha256 text;

CREATE INDEX IF NOT EXISTS backtests_compute_attempt_idx ON backtests (compute_device_id)
  WHERE status = 'running' AND compute_attempt_id IS NOT NULL;
