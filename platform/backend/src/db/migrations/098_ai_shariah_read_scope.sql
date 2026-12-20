-- R23 S6: one more AI connection ability, 'shariah:read' — read the Shariah
-- status the account applies to a market (GET /api/shariah/status), nothing
-- else. Like the MCP-03 abilities it is never part of a preset: the person
-- ticks it when creating a connection, so no existing connection gains it.
--
-- The CHECK is only WIDENED: every row that satisfied the old one satisfies
-- this one. Additive only. Idempotent.
ALTER TABLE ai_tokens DROP CONSTRAINT IF EXISTS ai_tokens_scopes_check;
ALTER TABLE ai_tokens ADD CONSTRAINT ai_tokens_scopes_check CHECK (scopes <@ ARRAY[
  'market:read', 'workspace:read', 'workspace:write', 'scripts:read', 'scripts:write',
  'drawings:write', 'layouts:write', 'watchlists:write', 'alerts:write', 'research:read', 'research:run',
  'shariah:read',
  'compute:device'
]::text[]);
