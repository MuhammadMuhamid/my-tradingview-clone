-- OWNER17 SH-01: research identities for exact crypto spot listings on venues
-- other than Binance (Coinbase, Kraken, ...).
--
-- Additive only. No existing row is read, rewritten or moved:
-- shariah_asset_binance_mappings keeps the Binance Spot USDT identities exactly
-- as they are, and every reader of it (sync, snapshots, the Bot floor, the
-- registry page) is unchanged.
--
-- One row = one exact listing: venue + base + quote + type (spot), with the
-- canonical instrument id the market layer uses. Each row owns its OWN
-- shariah_assets identity, so a decision published for Coinbase SOL-USD is a
-- decision about that listing only. Nothing joins two listings by ticker: a
-- Kraken SOL/USD or the Binance SOLUSDT listing is a different asset_id with
-- its own record (UNSCREENED until researched and approved).
--
-- `available` is the venue's own listing state as last read from its catalogue
-- (never Binance's). `reactivated_at` mirrors the Binance mapping column: when
-- the listing reappeared after being unavailable, so research exported before
-- that moment is refused on import.

CREATE TABLE IF NOT EXISTS shariah_asset_listing_mappings (
  asset_id       bigint      PRIMARY KEY REFERENCES shariah_assets (asset_id),
  venue          text        NOT NULL CHECK (venue ~ '^[A-Z][A-Z0-9_]{1,23}$' AND venue <> 'BINANCE'),
  base_asset     text        NOT NULL CHECK (base_asset ~ '^[A-Z0-9][A-Z0-9._-]{0,31}$'),
  quote_asset    text        NOT NULL CHECK (quote_asset ~ '^[A-Z0-9][A-Z0-9._-]{0,31}$'),
  -- The venue's own spelling (SOL-USD, SOL/USD), for display and order matching.
  symbol         text        NOT NULL CHECK (length(symbol) BETWEEN 1 AND 64),
  instrument_id  text        NOT NULL UNIQUE,
  available      boolean     NOT NULL DEFAULT true,
  first_seen_at  timestamptz NOT NULL DEFAULT now(),
  last_seen_at   timestamptz NOT NULL DEFAULT now(),
  reactivated_at timestamptz,
  UNIQUE (venue, base_asset, quote_asset),
  -- The id IS the identity columns, spelled the market layer's way (spot settles in its quote).
  CONSTRAINT shariah_asset_listing_mappings_instrument_ck CHECK (
    instrument_id = 'instrument:v1:' || venue || ':spot:' || base_asset || ':' || quote_asset || ':' || quote_asset || ':spot'
  )
);
