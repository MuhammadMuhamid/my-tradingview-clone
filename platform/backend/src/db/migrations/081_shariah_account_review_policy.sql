-- OWNER17:ACCT-B — each account owns its advisory Shariah re-review interval
-- (owner decision 2026-12-18: the review policy becomes PER ACCOUNT, and
-- today's installation-wide value is every account's starting value).
--
-- Additive and idempotent. `shariah_review_policy` (043) is not changed or
-- deleted: from here on it is FROZEN — nothing writes it — and is only the
-- starting value of an account created later (src/shariah/freshness.ts), the
-- same rule the account's Shariah Mode follows (074).
--
-- Advisory only, as before: nothing demotes a decision by age, and the
-- exposure gate never reads either table.
CREATE TABLE IF NOT EXISTS shariah_account_review_policies (
  user_id             uuid        PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
  -- Null: this account turned time-based re-review off.
  review_max_age_days integer     CHECK (review_max_age_days IS NULL OR review_max_age_days > 0),
  updated_at          timestamptz NOT NULL DEFAULT now()
);

-- Every existing account starts from today's installation value. An account
-- that already has a row (re-run) keeps its own.
INSERT INTO shariah_account_review_policies (user_id, review_max_age_days)
SELECT u.id, g.review_max_age_days
  FROM users u CROSS JOIN shariah_review_policy g
 WHERE g.id = true
ON CONFLICT (user_id) DO NOTHING;

COMMENT ON TABLE shariah_account_review_policies IS
  'Each account''s advisory re-review interval (OWNER17:ACCT-B). Surfaces aged decisions as due; never demotes, never read by the exposure gate.';
COMMENT ON TABLE shariah_review_policy IS
  'Frozen installation-wide re-review interval from before accounts owned it (migration 081): only the starting value of an account without its own row. Nothing writes it.';
