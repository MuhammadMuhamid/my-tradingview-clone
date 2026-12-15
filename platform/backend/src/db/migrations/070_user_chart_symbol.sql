-- JOURNEYS-C: the chart symbol an account last opened, so a new session (another
-- browser or device) opens on it instead of the built-in default. A preference,
-- not state an order depends on; NULL means "never chosen". 067-069 belong to
-- RESBT-01, SHARIAH-02 and MCP-03. Removed with the account (a column of its row).
ALTER TABLE users ADD COLUMN IF NOT EXISTS chart_symbol text;
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_chart_symbol_ck;
ALTER TABLE users ADD CONSTRAINT users_chart_symbol_ck
  CHECK (chart_symbol IS NULL OR (length(chart_symbol) BETWEEN 1 AND 200));
