-- R20-07: one research subject per confirmed underlying asset in a research batch.
--
-- A batch exported from now on (pack TS_SHARIAH_REVIEW_PACK_V2) researches each
-- venue asset ONCE: the exact listings of the same venue asset that differ only
-- in quote currency (XRP/USD, XRP/EUR, XRP/USDT on one venue) form one research
-- subject. `subject_asset_id` names the subject a listing row belongs to — the
-- registry asset id the returned result is keyed by (the subject's first
-- listing). Each listing keeps its own row, state, decision and publication:
-- a returned subject result applies to a listing only through the account's
-- explicit approval of that file, and any listing can still be rejected alone.
--
-- Additive and nullable: every row exported before this migration keeps NULL,
-- which means exactly what it meant then — each listing is its own result
-- (TS_SHARIAH_REVIEW_PACK_V1). No existing row is rewritten.
ALTER TABLE shariah_research_batch_assets
  ADD COLUMN IF NOT EXISTS subject_asset_id bigint REFERENCES shariah_assets (asset_id);
