-- X-11 / P-10: a backtest can no longer sit "running" forever.
--
-- A process killed mid-run left its row `running` for ever: nothing wrote a
-- terminal state, the delete refuses a running row, and every page polled it
-- indefinitely. There was also no way to stop a run you no longer wanted.
--
-- Three nullable columns, all additive. The status column and its CHECK are
-- unchanged: an interrupted or cancelled run is `error` (it did not produce a
-- result), and `end_reason` says which kind of ending it was, so every reader
-- that knows only `queued|running|done|error` keeps working.
--
--   heartbeat_at         the worker writes this every few seconds while it
--                        owns the run; a running row whose heartbeat (or, for
--                        a row from before this column, whose start) is older
--                        than the bound in `engine/worker.ts` is marked
--                        interrupted, by the worker or by the next read.
--   cancel_requested_at  set by "Cancel"; the worker checks it cooperatively
--                        and stops without saving a result.
--   end_reason           NULL for an ordinary ending (done, or an engine
--                        failure); 'cancelled' or 'interrupted' otherwise.
ALTER TABLE backtests ADD COLUMN IF NOT EXISTS heartbeat_at timestamptz;
ALTER TABLE backtests ADD COLUMN IF NOT EXISTS cancel_requested_at timestamptz;
ALTER TABLE backtests ADD COLUMN IF NOT EXISTS end_reason text
  CHECK (end_reason IN ('cancelled', 'interrupted'));

COMMENT ON COLUMN backtests.heartbeat_at IS
  'Last time the worker that owns this running backtest reported in. A stale heartbeat marks the run interrupted.';
COMMENT ON COLUMN backtests.cancel_requested_at IS
  'When someone asked to stop this run. The worker stops at its next check and saves nothing.';
COMMENT ON COLUMN backtests.end_reason IS
  'Why a run ended without a result when that was not an engine failure: cancelled or interrupted. NULL otherwise.';

-- RES-01: "Find better settings" on the native engine.
--
-- One row per optimization run: the strategy, market, dates, which settings
-- were varied over which values, the objective, and the hard budget. Every
-- combination it tests is an ORDINARY backtest row (queued for the existing
-- worker, simulated by the existing engine) that points back here through
-- `backtests.optimization_run_id` — the same shape Stress already uses with
-- `stress_run_id`. Results therefore belong to the run that asked for them;
-- nothing is shared or merged across runs.
CREATE TABLE IF NOT EXISTS optimization_runs (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  strategy_id      integer NOT NULL REFERENCES strategies(id),
  symbol           text NOT NULL REFERENCES symbols(symbol),
  timeframe        text NOT NULL,
  start_time       timestamptz NOT NULL,
  end_time         timestamptz NOT NULL,
  base_params      jsonb NOT NULL,
  varied           jsonb NOT NULL,
  objective        jsonb NOT NULL,
  budget           integer NOT NULL CHECK (budget BETWEEN 1 AND 200),
  grid_size        bigint NOT NULL CHECK (grid_size >= 1),
  total            integer NOT NULL CHECK (total BETWEEN 1 AND 200),
  sampled          boolean NOT NULL,
  seed             integer,
  initial_capital  numeric NOT NULL,
  commission_pct   numeric NOT NULL,
  slippage_ticks   numeric NOT NULL,
  holdout_fraction numeric NOT NULL,
  status           text NOT NULL DEFAULT 'running'
                   CHECK (status IN ('running', 'done', 'cancelled', 'error')),
  error            text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  finished_at      timestamptz
);
CREATE INDEX IF NOT EXISTS optimization_runs_created_idx ON optimization_runs (created_at DESC);

ALTER TABLE backtests ADD COLUMN IF NOT EXISTS optimization_run_id uuid
  REFERENCES optimization_runs(id) ON DELETE CASCADE;
CREATE INDEX IF NOT EXISTS backtests_optimization_run_idx ON backtests (optimization_run_id)
  WHERE optimization_run_id IS NOT NULL;

COMMENT ON TABLE optimization_runs IS
  'A bounded settings search on the native engine. Each tested combination is a backtests row with optimization_run_id set; ranking reads only the in-sample window of each.';
COMMENT ON COLUMN backtests.optimization_run_id IS
  'The optimization run this backtest is one tested combination of. NULL for an ordinary backtest. Hidden from the Backtest list; shown in the run''s ranked results.';
