-- 090: OWNER17:INVITE-01 — invitation codes for invite-only Google onboarding
-- (owner mission §8.2). Made, listed and revoked only by the audited
-- maintenance command (`npm run invitations`, src/scripts/invitations.ts);
-- redeemed once, together with the account it creates, in one transaction
-- (`repositories/invitations.ts`).
--
-- The code itself is never stored: only its SHA-256 (the code is 100 random
-- bits, so a fast hash is enough). It is printed once, when it is made.
-- A redeemed invitation keeps `redeemed_at` when its account is deleted, so it
-- can never be used again; only the link to the account goes.
--
-- Additive, idempotent. Down: DROP TABLE invitations.
CREATE TABLE IF NOT EXISTS invitations (
  id          uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  code_hash   text        NOT NULL UNIQUE CHECK (code_hash ~ '^[0-9a-f]{64}$'),
  -- A name for the batch it was made in ("friends-dec"), to list or revoke it by.
  label       text        CHECK (label IS NULL OR length(label) BETWEEN 1 AND 80),
  created_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz,
  revoked_at  timestamptz,
  redeemed_at timestamptz,
  redeemed_by uuid        REFERENCES users (id) ON DELETE SET NULL,
  CONSTRAINT invitations_redeemed_ck CHECK (redeemed_by IS NULL OR redeemed_at IS NOT NULL)
);

CREATE INDEX IF NOT EXISTS invitations_label_idx ON invitations (label) WHERE label IS NOT NULL;
