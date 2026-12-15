-- 067: AI connections can be given more abilities, and the objects those
-- abilities change carry a revision (ticket MCP-03).
--
-- 1. New connection scopes. A connection only ever holds the scopes the person
--    ticked when it was created (Profile -> Connected applications); existing
--    rows keep exactly the scopes they have, so no existing connection gains
--    anything from this migration. The CHECK is only WIDENED: every row that
--    satisfied the old list satisfies the new one.
--
--      drawings:write    add, change and delete chart drawings
--      layouts:write     rename a saved layout, switch its symbol / timeframe
--      watchlists:write  create and rename watchlists, add / remove symbols
--      alerts:write      create, change and delete chart alerts
--      research:read     read the account's optimization / backtest results
--      research:run      run scripts on market data, start / cancel searches
--
-- 2. A revision on layouts, watchlists and alerts, counting every edit made
--    by a person or an AI connection (not the alert runner's own bookkeeping).
--    An AI connection must name the revision it read when it changes one of
--    them, so it can never overwrite an edit it has not seen (the same rule
--    066 gave Pine scripts). Browser saves keep their existing behaviour and
--    bump the revision.
ALTER TABLE ai_tokens DROP CONSTRAINT IF EXISTS ai_tokens_scopes_check;
ALTER TABLE ai_tokens ADD CONSTRAINT ai_tokens_scopes_check CHECK (scopes <@ ARRAY[
  'market:read', 'workspace:read', 'workspace:write', 'scripts:read', 'scripts:write',
  'drawings:write', 'layouts:write', 'watchlists:write', 'alerts:write', 'research:read', 'research:run'
]::text[]);

ALTER TABLE chart_layouts ADD COLUMN IF NOT EXISTS revision bigint NOT NULL DEFAULT 1;
ALTER TABLE watchlists ADD COLUMN IF NOT EXISTS revision bigint NOT NULL DEFAULT 1;
ALTER TABLE ma_alerts ADD COLUMN IF NOT EXISTS revision bigint NOT NULL DEFAULT 1;
