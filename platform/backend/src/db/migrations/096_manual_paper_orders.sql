-- 096: R20-Q1 (owner decision 2026-12-20 §3) — manual PAPER orders from the
-- chart's order ticket, per account.
--
-- One row is one manual paper order intent AND its simulated outcome, written
-- in one transaction by `repositories/manualPaperOrders.ts` after the pure
-- Platform paper engine (`engine/paperBroker.ts`, via `engine/manualPaper.ts`)
-- has decided it. Nothing here can reach an exchange, broker, testnet or the
-- Execution Bot: it is a separate table from `executions` (what an exchange
-- did), from Bot dry-run records, and from `paper_fills` (paper AUTOMATIONS,
-- keyed by deployment), so a simulated manual order can never be read as any
-- of those.
--
-- Identity: (user_id, idempotency_key) — a retry of the same ticket submission
-- returns the stored outcome; the same key with different terms is refused
-- (`terms_hash`). The reference price and its provenance (which closed bar,
-- which basis, which source, how old at submission) are stored with the order
-- so the Journal can state exactly what the simulation assumed.
--
-- A refused order (stale/missing data, market closed, Shariah, nothing held)
-- writes NO row. `not_filled` is a LIMIT that was not crossed at submission:
-- it never rests and never fills later.
--
-- Additive, idempotent. Down: DROP TABLE manual_paper_orders.
CREATE TABLE IF NOT EXISTS manual_paper_orders (
  id                     bigserial PRIMARY KEY,
  user_id                uuid        NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  idempotency_key        text        NOT NULL CHECK (idempotency_key ~ '^[A-Za-z0-9_-]{16,128}$'),
  terms_hash             text        NOT NULL,
  instrument_id          text        NOT NULL,
  instrument_type        text        NOT NULL
                         CHECK (instrument_type IN ('spot', 'stock', 'etf', 'fx_pair', 'commodity')),
  provider_id            text        NOT NULL,
  side                   text        NOT NULL CHECK (side IN ('BUY', 'SELL')),
  order_type             text        NOT NULL CHECK (order_type IN ('MARKET', 'LIMIT')),
  quantity               numeric     NOT NULL CHECK (quantity > 0),
  limit_price            numeric     CHECK (limit_price > 0),
  reference_price        numeric     NOT NULL CHECK (reference_price > 0),
  reference_basis        text        NOT NULL CHECK (reference_basis IN ('last_close', 'ask_close', 'bid_close')),
  reference_bar_open_at  timestamptz NOT NULL,
  reference_bar_close_at timestamptz NOT NULL,
  reference_age_ms       integer     NOT NULL CHECK (reference_age_ms >= 0),
  reference_source       text        NOT NULL,
  fee_rate_pct           numeric     NOT NULL CHECK (fee_rate_pct >= 0),
  status                 text        NOT NULL CHECK (status IN ('filled', 'not_filled')),
  fill_price             numeric,
  fill_quantity          numeric,
  quote_amount           numeric,
  fee                    numeric,
  -- Null on a buy; net of BOTH sides' fee on a sell (the paper engine's rule).
  realised_pnl           numeric,
  -- The account's paper position in this instrument AFTER this order.
  position_qty_after     numeric     NOT NULL DEFAULT 0,
  cost_basis_after       numeric     NOT NULL DEFAULT 0,
  entry_price_after      numeric,
  detail                 text,
  created_at             timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, idempotency_key),
  CHECK ((order_type = 'LIMIT') = (limit_price IS NOT NULL)),
  CHECK (status = 'not_filled'
         OR (fill_price IS NOT NULL AND fill_quantity IS NOT NULL AND quote_amount IS NOT NULL AND fee IS NOT NULL))
);

-- The current position is the newest row for (account, instrument).
CREATE INDEX IF NOT EXISTS manual_paper_orders_position
  ON manual_paper_orders (user_id, instrument_id, id DESC);
CREATE INDEX IF NOT EXISTS manual_paper_orders_by_time
  ON manual_paper_orders (user_id, created_at DESC);
