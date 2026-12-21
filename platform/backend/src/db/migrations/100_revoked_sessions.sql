-- 100: R25 security audit F-PLAT-4 — signing out revokes THIS browser's session
-- on the server, not only its cookie.
--
-- Sessions are stateless HMAC tokens; a copied cookie used to stay valid after
-- "Sign out" until it expired (90 days) or until sign-out-everywhere. A `u3`
-- token carries a per-sign-in session id that survives renewal; sign-out
-- records it here and the session gate refuses it from then on. The account's
-- other devices stay signed in.
--
-- A row is needed only while a token of that sign-in could still verify: no
-- new token is minted for a revoked id, so `expires_at` = revocation time +
-- the session lifetime, after which the row is pruned. Deleting the account
-- deletes its rows. Additive only.
CREATE TABLE IF NOT EXISTS revoked_sessions (
  session_id  text        PRIMARY KEY,
  user_id     uuid        NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  revoked_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS revoked_sessions_user_idx ON revoked_sessions (user_id, expires_at);
