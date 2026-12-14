-- 064: AI connections (ticket MCP-01).
--
-- A signed-in person creates a personal connection token in Profile ->
-- Connected applications, so an app on their own computer (Claude Code,
-- Codex) can use THEIR account through the local Trading Scene MCP server.
--
-- Only the SHA-256 of the token is stored: a read of this table cannot be
-- replayed as a credential. The token itself is shown once, at creation.
--
-- A token is honoured only while every one of these still holds at the moment
-- it is used (`security/aiTokens.ts`): not revoked, not expired, and the
-- account's session_version unchanged since it was created, so "Sign out
-- everywhere", a password change or a role change also disconnects every app.
-- What a token may reach is an explicit allowlist of routes mapped to the
-- scopes below; everything else is refused, for administrators too.
--
-- Added without IF NOT EXISTS on purpose, as 052 explains: a clash with an
-- unshipped production migration must fail the deploy's dry run.

CREATE TABLE ai_tokens (
  id              uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id         uuid        NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  -- What the person called it ("Claude Code on my laptop").
  name            text        NOT NULL CHECK (char_length(name) BETWEEN 1 AND 60),
  -- sha256 (hex) of the token. Never the token itself.
  token_hash      text        NOT NULL UNIQUE,
  scopes          text[]      NOT NULL CHECK (scopes <@ ARRAY[
                    'market:read', 'workspace:read', 'workspace:write', 'scripts:read', 'scripts:write'
                  ]::text[]),
  -- users.session_version when created; any bump ends the token.
  session_version integer     NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  last_used_at    timestamptz,
  expires_at      timestamptz NOT NULL,
  revoked_at      timestamptz,
  CHECK (expires_at > created_at)
);
CREATE INDEX ai_tokens_user_idx ON ai_tokens (user_id, created_at DESC);
