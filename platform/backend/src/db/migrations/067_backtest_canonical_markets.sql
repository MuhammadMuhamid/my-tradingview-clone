-- RESBT-01 (067, renumbered from 068 at integration): native backtests and settings searches on crypto spot markets
-- other than Binance (Coinbase, Kraken, ...), read through the canonical
-- candle service.
--
-- `backtests.symbol` and `optimization_runs.symbol` referenced `symbols`, the
-- table of registered Binance Spot pairs, so a run on Coinbase BTC-USD could
-- not be stored. The column now holds either a Binance ticker (as before,
-- unchanged for every existing row) or the instrument's exact canonical id
-- (`instrument:v1:COINBASE:spot:BTC:USD:USD:spot`). The routes check it
-- (`api/backtestMarket.ts`) before a row is written: a ticker must be a
-- registered pair, a canonical id must resolve to a crypto spot listing.
--
-- Only the foreign keys are dropped; no row is rewritten.
DO $$
DECLARE c record;
BEGIN
  FOR c IN
    SELECT con.conname, con.conrelid::regclass AS tbl
      FROM pg_constraint con
      JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ANY (con.conkey)
     WHERE con.contype = 'f'
       AND con.confrelid = 'symbols'::regclass
       AND con.conrelid IN ('backtests'::regclass, 'optimization_runs'::regclass)
       AND att.attname = 'symbol'
  LOOP
    EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I', c.tbl, c.conname);
  END LOOP;
END $$;

COMMENT ON COLUMN backtests.symbol IS
  'A Binance Spot ticker (BTCUSDT), or the exact canonical id of another crypto spot market (instrument:v1:COINBASE:spot:BTC:USD:USD:spot).';
COMMENT ON COLUMN optimization_runs.symbol IS
  'A Binance Spot ticker, or the exact canonical id of another crypto spot market. Every combination runs on this market.';
