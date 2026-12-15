-- SHARIAH-01: the venue listing catalog and the research-batch record.
--
-- Additive only. Nothing here changes the registry (shariah_assets,
-- shariah_asset_binance_mappings, shariah_records), the immutable publication
-- history, the policy, the gate or the Bot floor.
--
-- 1. shariah_venue_listings — every Binance Spot USDT pair as last seen in
--    exchangeInfo, independent of the chart's tracked `symbols`. A catalog row
--    is NOT a registry entry and carries no status: an asset joins the registry
--    (UNSCREENED, i.e. REVIEW) only when someone selects it for research.
--
-- 2. shariah_research_batches / _files / _assets — what was exported, to whom
--    it belongs, the exact file bytes (so a re-download is identical), and the
--    returned result per file, kept as a server-side DRAFT. A draft is never
--    enforced: publication still happens only through the existing
--    publication path, on an administrator's explicit approval.
--
-- 3. shariah_asset_binance_mappings.reactivated_at — when the base asset last
--    reappeared on Binance after being unavailable, for EVERY lifecycle (not
--    only SCREENED -> STALE). A research file exported before that moment may
--    describe a different project reusing the ticker, so its results are
--    refused on upload and on approval. One nullable column; nothing else on
--    the registry changes.

CREATE TABLE IF NOT EXISTS shariah_venue_listings (
  venue          text        NOT NULL,
  base_asset     text        NOT NULL,
  quote_asset    text        NOT NULL,
  symbol         text        NOT NULL,
  -- Binance's status as last seen, or NOT_LISTED once a refresh no longer sees the pair.
  status         text        NOT NULL,
  first_seen_at  timestamptz NOT NULL DEFAULT now(),
  last_seen_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (venue, base_asset, quote_asset)
);

CREATE TABLE IF NOT EXISTS shariah_research_batches (
  batch_id         text        PRIMARY KEY CHECK (batch_id ~ '^SB-[0-9]{4}-[0-9]{2}-[0-9]{2}-[0-9]{2,}$'),
  -- The account that created it (visibility), and the audit identity shown to admins.
  created_by_user  text        NOT NULL,
  created_by       text        NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  venue            text        NOT NULL,
  policy_version   text        NOT NULL CHECK (policy_version = 'TS_SHARIAH_V1'),
  asset_count      integer     NOT NULL CHECK (asset_count > 0),
  file_count       integer     NOT NULL CHECK (file_count > 0),
  status           text        NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed'))
);
CREATE INDEX IF NOT EXISTS shariah_research_batches_creator_idx
  ON shariah_research_batches (created_by_user, created_at DESC);

CREATE TABLE IF NOT EXISTS shariah_research_batch_files (
  batch_id          text        NOT NULL REFERENCES shariah_research_batches (batch_id),
  file_no           integer     NOT NULL CHECK (file_no > 0),
  file_id           text        NOT NULL UNIQUE,
  asset_count       integer     NOT NULL CHECK (asset_count > 0 AND asset_count <= 100),
  -- The exact bytes handed out. Text, not jsonb: jsonb would reorder keys and
  -- a re-download would no longer match its recorded sha256.
  pack_text         text        NOT NULL,
  pack_sha256       text        NOT NULL,
  -- The returned file, once it passed every check (the draft).
  result_text       text,
  result_sha256     text,
  returned_at       timestamptz,
  returned_by       text,
  -- The last upload that did NOT pass, so its reasons survive a reload.
  last_issues       jsonb,
  last_attempt_at   timestamptz,
  approved_at       timestamptz,
  approved_by       text,
  PRIMARY KEY (batch_id, file_no)
);

CREATE TABLE IF NOT EXISTS shariah_research_batch_assets (
  batch_id    text    NOT NULL,
  file_no     integer NOT NULL,
  asset_id    bigint  NOT NULL REFERENCES shariah_assets (asset_id),
  -- The ticker at export time, so a later relisting/rename is detectable.
  base_asset  text    NOT NULL,
  state       text    NOT NULL DEFAULT 'outstanding'
                      CHECK (state IN ('outstanding', 'returned', 'approved')),
  PRIMARY KEY (batch_id, asset_id),
  FOREIGN KEY (batch_id, file_no) REFERENCES shariah_research_batch_files (batch_id, file_no)
);
CREATE INDEX IF NOT EXISTS shariah_research_batch_assets_asset_idx
  ON shariah_research_batch_assets (asset_id);

ALTER TABLE shariah_asset_binance_mappings
  ADD COLUMN IF NOT EXISTS reactivated_at timestamptz;
