-- 101: R26 owner decisions M-4 and M-1 (2026-12-21). Additive only.
--
-- M-4: an account's STRICT COMPLIANCE setting. Off by default (no row = off):
-- the advisory re-review interval (migration 081) stays advisory. With strict
-- ON, the account's own exposure gate treats a settled decision as REVIEW for
-- new exposure when it is older than `hard_expiry_days` (age >= N days counts
-- as expired, measured from reviewed_at, else published_at), when its age is
-- unknown, or when it conflicts with another of the account's own settled
-- decisions for the same verified underlying asset or with its own frozen
-- pre-account decision. Nothing is ever demoted or rewritten: the decision,
-- its methodology and citations stay as published; only BUY admission reads it.
CREATE TABLE IF NOT EXISTS shariah_account_compliance_policies (
  user_id          uuid        PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
  strict           boolean     NOT NULL DEFAULT false,
  hard_expiry_days integer     CHECK (hard_expiry_days IS NULL OR (hard_expiry_days > 0 AND hard_expiry_days <= 3650)),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT strict_needs_expiry CHECK (NOT strict OR hard_expiry_days IS NOT NULL)
);
COMMENT ON TABLE shariah_account_compliance_policies IS
  'R26 M-4: per-account strict compliance (hard expiry / unknown age / conflicting sources block new exposure under Shariah Mode). Read by the exposure gate through repositories/shariah.ts; never demotes a decision.';

-- M-1: an explicit, scoped owner attestation that a THIRD-PARTY or custom
-- automation receiver trades only Spot, the same pair, unleveraged and long
-- only. Under Shariah Mode a BUY delivered to such a receiver needs a current
-- attestation whose scope still matches the deployment exactly (delivery mode,
-- symbol and a hash of the receiver target: URL and/or 3Commas bot UUID). Any
-- edit of those fields makes it stale; revocation is an explicit row update.
-- The receiver itself is never trusted: the attestation is the owner's word,
-- recorded, versioned and auditable, nothing more.
CREATE TABLE IF NOT EXISTS automation_shariah_attestations (
  id                 bigserial   PRIMARY KEY,
  deployment_id      uuid        NOT NULL REFERENCES deployments (id) ON DELETE CASCADE,
  user_id            uuid        NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  statement_version  text        NOT NULL,
  delivery           text        NOT NULL,
  symbol             text        NOT NULL,
  target_fingerprint text        NOT NULL,
  attested_at        timestamptz NOT NULL DEFAULT now(),
  revoked_at         timestamptz
);
CREATE INDEX IF NOT EXISTS automation_shariah_attestations_dep_idx
  ON automation_shariah_attestations (deployment_id, attested_at DESC);
COMMENT ON TABLE automation_shariah_attestations IS
  'R26 M-1: owner attestations scoping a third-party/custom automation receiver to Spot, same pair, no leverage, long only. Append-only apart from revoked_at.';
