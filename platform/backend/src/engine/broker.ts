/**
 * Broker emulator replicating TradingView's Strategy Tester fill model for the
 * subset this strategy uses (long-only, pyramiding 0, strategy.cash sizing):
 *
 *   - Market orders placed at a bar's close fill at the NEXT bar's open
 *     (calc_on_order_fills=false, process_orders_on_close=false), with
 *     slippage = slippageTicks × tickSize applied against the trader.
 *   - strategy.exit legs are limit+stop (OCO) orders that persist until filled,
 *     replaced (re-issued with the same id), or the position closes.
 *   - Intrabar fill sequence uses TV's documented OHLC heuristic: green bar
 *     (close >= open) assumes open→low→high→close; red bar open→high→low→close.
 *   - Stop fills at stop price − slippage (or open − slippage on a gap);
 *     limit fills at limit price exactly (or at open when it opens beyond).
 *   - Commission (percent) is charged per fill; per-leg trade PnL is net of
 *     the exit commission plus a pro-rata share of the entry commission,
 *     matching how TV reports per-trade profit.
 */
import type { TradeRecord } from "../types/backtest";
import type { Bars } from "./mtf";
import { ACTIVE_CORRECTIONS, type CorrectionSet } from "./corrections";

export interface BrokerOptions {
  initialCapital: number;
  commissionPct: number; // 0.05 = 0.05% per fill
  slippageTicks: number;
  tickSize: number;
  qtyCash: number; // strategy.cash default_qty_value — quote spent per entry
  /** >0 = TV "% of equity" sizing: quote spent = equity × pct/100 (compounding). */
  qtyPctEquity?: number;
  /** TV "Process orders on bar Close": market orders fill at the signal bar's
   *  close instead of the next bar's open. */
  fillOnBarClose?: boolean;

  /**
   * Exchange LOT_SIZE step. When `exchangeFilters` is on, an exit leg's
   * quantity is floored to this — `BE-07`: `stepSize` is fetched from
   * exchangeInfo and stored in the symbols table, and read by nothing, so the
   * broker books partial-take-profit legs the exchange would reject outright.
   */
  qtyStep?: number;
  /** Exchange NOTIONAL minimum. See `qtyStep`. */
  minNotional?: number;

  /** Which engine corrections this broker applies. Default: the process-wide set. */
  corrections?: CorrectionSet;

  /**
   * Finer-resolution path through a chart bar, for the `barMagnifier`
   * correction. Returns the sub-bars covering chart bar `i` in chronological
   * order, or null when no finer feed covers it.
   *
   * A function rather than a feed, so the broker never has to know how the
   * finer series is stored or aligned — and so a caller with no finer data
   * simply does not pass one.
   */
  magnifier?: (bars: Bars, i: number) => readonly SubBar[] | null;

  /**
   * RESBT-02: whole-unit sizing. When set (> 0), an entry's quantity is
   * floored to a multiple of this step: 1 for a stock Alpaca does not trade in
   * fractions, 1 for OANDA FX units. An entry that buys less than one step is
   * skipped and recorded in `rejectedEntries`. Unset (crypto, fractional
   * stocks): quantity is cash ÷ price, as before.
   */
  entryQtyStep?: number;

  /**
   * UNITSKIP-01: what one `entryQtyStep` is called (a share, an ounce of a
   * metal, a unit of an FX base currency), for the sentence that says why an
   * entry below one step was skipped. Words only: sizing and fills ignore it.
   * Unset: "unit".
   */
  entryUnit?: EntryUnit;

  /**
   * RESBT-02: half the bid/ask spread, in price units, by time — for markets
   * whose bars are MID prices (OANDA FX). A buy fills half a spread above the
   * mid (at the ask), a sell half a spread below (at the bid), using the value
   * at or before the fill time. `times` ascend. Plain arrays, so the options
   * cross a worker-thread boundary (Pine strategies). Unset: no spread.
   */
  halfSpread?: { times: number[]; values: number[] };
}

/**
 * RESBT-02: the half-spread in force at `time` in a `halfSpread` table — the
 * latest entry at or before it (the first entry for a time before the table).
 * 0 with no table. Shared with the Pine strategy emulator (`pine/strategy.ts`).
 */
export function halfSpreadAt(table: BrokerOptions["halfSpread"], time: number): number {
  if (!table) return 0;
  const { times, values } = table;
  let lo = 0;
  let hi = times.length - 1;
  if (time < times[0]!) return values[0]!;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (times[mid]! <= time) lo = mid; else hi = mid - 1;
  }
  return values[lo]!;
}

/** UNITSKIP-01: the name of one whole step of a whole-unit market. */
export type EntryUnit = "share" | "ounce" | "unit";

/**
 * UNITSKIP-01: the advice for an entry skipped because its order bought less
 * than one whole step — the smallest order size that buys one, fees included,
 * rounded UP so the figure it names is enough. When one step costs more than
 * the account held (`cashHeld`), a bigger order alone would be refused too,
 * and the sentence says so.
 */
export function oneUnitAdvice(unit: EntryUnit | undefined, unitCost: number, cashHeld?: number): string {
  const up = unitCost >= 100
    ? Math.ceil(unitCost - 1e-9).toLocaleString("en-US")
    : (Math.ceil(unitCost * 100 - 1e-9) / 100).toFixed(2);
  const one = `one ${unit ?? "unit"} at that price, fees included`;
  return cashHeld !== undefined && unitCost > cashHeld
    ? `One whole ${unit ?? "unit"} costs ${up} (fees included), more than the account held, so the account and the order size both need to be at least that.`
    : `Raise the order size to at least ${up} (${one}).`;
}

/** One finer-resolution step inside a chart bar. */
export interface SubBar {
  open: number;
  high: number;
  low: number;
  close: number;
}

interface ExitLeg {
  id: string;
  /** null = all remaining at fill time (Pine strategy.exit without qty). */
  qty: number | null;
  limit: number;
  stop: number;
  /** bar index the leg was (re)issued on; active from the NEXT bar. */
  issuedBar: number;
}

interface PendingMarket {
  action: "entry" | "close";
  reason: string;
}

export interface ClosedLeg extends TradeRecord {
  exitBar: number;
  entryBar: number;
  /** Total commission attributable to this leg (its exit fee plus its pro-rata
   *  share of the entry fee). Lets a sub-window report its own fee total. */
  commission: number;
  /** Stop/target that caused a close-time MARKET decision, distinct from fill. */
  intendedTriggerPrice?: number | null;
}

/**
 * An entry skipped because its cash exceeded the account's equity, or
 * (`belowOneUnit`) because it bought less than one whole `entryQtyStep`.
 */
export interface RejectedEntry {
  bar: number;
  /** Bar open time the entry would have filled at. */
  time: number;
  /** Quote the entry would have spent; for `belowOneUnit`, what one step costs, fees included. */
  cash: number;
  /** Equity the account held at that moment. */
  equity: number;
  /**
   * UNITSKIP-01: set when the account could pay but the order size bought
   * less than one whole step: the fill price, the step, and the order's cash.
   * Kept apart so the result never says the account "held less" for it.
   */
  belowOneUnit?: { price: number; step: number; orderCash: number };
}

export class Broker {
  readonly opts: BrokerOptions;
  private slip: number;
  private readonly corrections: CorrectionSet;
  /** Legs the exchange would have rejected, for the report. */
  readonly rejectedLegs: { bar: number; id: string; qty: number; reason: string }[] = [];
  /** Entries the account could not pay for (`affordableEntries`) or that bought less than one
   *  whole step (`belowOneUnit`), for the report. */
  readonly rejectedEntries: RejectedEntry[] = [];

  positionQty = 0;
  avgPrice = NaN;
  entryTime = 0;
  entryBar = -1;
  private entryQty = 0;
  private entryCommission = 0;
  private maxHighSinceEntry = NaN;
  private minLowSinceEntry = NaN;
  /*
   * R23 (review HIGH): the price path walked on the CURRENT bar up to an exit
   * fill, on the engine's own OHLC assumption (green open → low → high, red
   * open → high → low, a gap at the open). A leg closed on its exit bar used
   * to record its excursion without that bar — a +5% target could store a
   * 0% run-up. The Pine engine already tracks the path to each fill
   * (`pine/strategy.ts`). Excursion fields only: no fill, price or P&L reads it.
   */
  private pathHigh = NaN;
  private pathLow = NaN;
  private visit(price: number): void {
    if (!Number.isFinite(price)) return;
    if (Number.isNaN(this.pathHigh) || price > this.pathHigh) this.pathHigh = price;
    if (Number.isNaN(this.pathLow) || price < this.pathLow) this.pathLow = price;
  }

  realizedNet = 0;
  commissionPaid = 0;
  /** RESBT-02: spread paid across every fill (half a spread per fill), in quote currency. */
  spreadPaid = 0;
  closed: ClosedLeg[] = [];

  private pending: PendingMarket | null = null;
  private legs: ExitLeg[] = [];
  private tradeNo = 0;

  constructor(opts: BrokerOptions) {
    if (!Number.isFinite(opts.initialCapital) || opts.initialCapital <= 0) {
      throw new Error("Initial capital must be positive and finite.");
    }
    if (!Number.isFinite(opts.commissionPct) || opts.commissionPct < 0) {
      throw new Error("Commission must be finite and nonnegative.");
    }
    if (!Number.isFinite(opts.slippageTicks) || opts.slippageTicks < 0) {
      throw new Error("Slippage must be finite and nonnegative.");
    }
    if (!Number.isFinite(opts.tickSize) || opts.tickSize <= 0) {
      throw new Error("Tick size must be positive and finite.");
    }
    const pct = opts.qtyPctEquity ?? 0;
    if (!Number.isFinite(pct) || pct < 0
      || (!(pct > 0) && (!Number.isFinite(opts.qtyCash) || opts.qtyCash <= 0))) {
      throw new Error("Position sizing must be finite and positive (or zero equity sizing with positive cash).");
    }
    const step = opts.entryQtyStep ?? 0;
    if (!Number.isFinite(step) || step < 0) throw new Error("Entry quantity step must be finite and nonnegative.");
    if (opts.halfSpread) {
      const { times, values } = opts.halfSpread;
      if (times.length !== values.length || times.length === 0
        || values.some((v) => !Number.isFinite(v) || v < 0)
        || times.some((t, k) => !Number.isFinite(t) || (k > 0 && t <= times[k - 1]!))) {
        throw new Error("Spread table must hold ascending times and finite nonnegative half-spreads.");
      }
    }
    this.opts = opts;
    this.slip = opts.slippageTicks * opts.tickSize;
    this.corrections = opts.corrections ?? ACTIVE_CORRECTIONS;
  }

  /**
   * Round a quantity down to the exchange lot step, or return null when the
   * result would be rejected.
   *
   * `BE-07`: `stepSize` and `minNotional` are fetched and stored and read by
   * nothing, so a partial take-profit leg for a quantity the exchange will not
   * accept was booked as if it had filled. Behind the `exchangeFilters` flag
   * because applying it changes the whole subsequent trade sequence: a rejected
   * leg means the position is still open when the next bar arrives.
   */
  private applyExchangeFilters(
    qty: number,
    price: number,
    bar: number,
    id: string
  ): number | null {
    if (!this.corrections.exchangeFilters) return qty;

    const step = this.opts.qtyStep ?? 0;
    let out = qty;
    if (step > 0) {
      // Integer step units, so the flooring does not accumulate float error.
      const decimals = Math.max(0, Math.ceil(-Math.log10(step)));
      const units = out / step;
      const tolerance = Math.max(1e-9, Math.abs(units) * 1e-12);
      const snapped = Math.abs(units - Math.round(units)) < tolerance
        ? Math.round(units)
        : Math.floor(units);
      out = parseFloat((snapped * step).toFixed(decimals));
    }
    if (out <= 0) {
      this.rejectedLegs.push({ bar, id, qty, reason: "below one lot step" });
      return null;
    }
    const minNotional = this.opts.minNotional ?? 0;
    if (minNotional > 0 && out * price < minNotional) {
      this.rejectedLegs.push({
        bar, id, qty: out,
        reason: `notional ${(out * price).toFixed(2)} below minimum ${minNotional.toFixed(2)}`,
      });
      return null;
    }
    return out;
  }

  /**
   * A position remainder too small to sell: below one lot step, or below the
   * notional minimum at `price`. Zero is not dust — nothing is left.
   */
  private isDust(remainder: number, price: number): boolean {
    if (remainder <= 1e-12) return false;
    const step = this.opts.qtyStep ?? 0;
    if (step > 0 && remainder < step * (1 - 1e-9)) return true;
    const minNotional = this.opts.minNotional ?? 0;
    return minNotional > 0 && remainder * price < minNotional;
  }

  get isFlat(): boolean {
    return this.positionQty === 0;
  }

  /**
   * Read-only snapshot of the working exit legs, so callers can report the live
   * stop/target of a still-open position. Purely observational — it does not
   * touch order state or the fill sequence.
   */
  get workingLegs(): ReadonlyArray<{ id: string; limit: number; stop: number }> {
    return this.legs.map((l) => ({ id: l.id, limit: l.limit, stop: l.stop }));
  }

  /** strategy.entry("Long", strategy.long) at bar close. */
  queueEntry(reason: string): void {
    this.pending = { action: "entry", reason };
  }

  /**
   * RESBT-02: the half-spread in force at `time` — the latest table entry at
   * or before it (the first entry for a time before the table). 0 with no table.
   */
  private spreadAt(time: number): number {
    return halfSpreadAt(this.opts.halfSpread, time);
  }

  /** strategy.close("Long") at bar close. */
  queueClose(reason: string): void {
    this.pending = { action: "close", reason };
  }

  /** strategy.exit(id, ...) — creates or MODIFIES the working leg with this id.
   *  TV rounds order prices to the symbol's mintick; do the same. */
  setExitLeg(id: string, qty: number | null, limit: number, stop: number, bar: number): void {
    const tick = this.opts.tickSize;
    const rLimit = Math.round(limit / tick) * tick;
    const rStop = Math.round(stop / tick) * tick;
    const existing = this.legs.find((l) => l.id === id);
    if (existing) {
      existing.qty = qty;
      existing.limit = rLimit;
      existing.stop = rStop;
    } else {
      this.legs.push({ id, qty, limit: rLimit, stop: rStop, issuedBar: bar });
    }
  }

  /** Process the bar open: pending market orders fill here (open-fill mode). */
  processOpen(bars: Bars, i: number): void {
    if (this.opts.fillOnBarClose) return;
    this.fillPending(bars, i, bars.open[i]!);
  }

  /** TV process_orders_on_close: pending market orders fill at THIS bar's
   *  close. Call at the very end of the bar's strategy logic. */
  processClose(bars: Bars, i: number): void {
    if (!this.opts.fillOnBarClose) return;
    this.fillPending(bars, i, bars.close[i]!);
  }

  private fillPending(bars: Bars, i: number, px: number): void {
    const order = this.pending;
    if (!order) return;
    this.pending = null;
    if (order.action === "entry" && this.positionQty === 0) {
      const half = this.spreadAt(this.opts.fillOnBarClose ? bars.closeTime[i]! : bars.time[i]!);
      const fillPx = px + this.slip + half;
      if (!Number.isFinite(fillPx) || fillPx <= 0) {
        throw new Error("Entry fill price must be positive and finite; check the price and slippage.");
      }
      const pct = this.opts.qtyPctEquity ?? 0;
      // Flat when entering, so realised equity is all the account holds.
      const equity = this.opts.initialCapital + this.realizedNet;
      let cash = pct > 0
        ? equity * (pct / 100)
        : this.opts.qtyCash;
      const feeRate = this.opts.commissionPct / 100;
      if (this.corrections.feeInclusiveAffordability && pct > 0 && pct <= 100 && equity > 0) {
        cash = Math.min(cash, equity / (1 + feeRate));
      }
      const requiredCash = this.corrections.feeInclusiveAffordability ? cash * (1 + feeRate) : cash;
      // C-01: spot has no margin — an order larger than the account is not a
      // trade anyone could have placed, and an empty account places none.
      if ((this.corrections.affordableEntries || this.corrections.feeInclusiveAffordability)
        && (!Number.isFinite(requiredCash) || requiredCash > equity * (1 + 1e-12) || cash <= 0)) {
        this.rejectedEntries.push({ bar: i, time: bars.time[i]!, cash: requiredCash, equity });
        // Brackets issued for an entry that never filled belong to nothing.
        this.legs = [];
        return;
      }
      let qty = cash / fillPx;
      const step = this.opts.entryQtyStep ?? 0;
      if (step > 0) {
        // Whole steps only; the tolerance keeps an exact multiple from flooring down.
        qty = Math.floor(qty / step + 1e-9) * step;
        if (qty <= 0) {
          this.rejectedEntries.push({ bar: i, time: bars.time[i]!, cash: fillPx * step * (1 + feeRate), equity,
            belowOneUnit: { price: fillPx, step, orderCash: cash } });
          this.legs = [];
          return;
        }
      }
      const commission = fillPx * qty * feeRate;
      this.spreadPaid += half * qty;
      this.positionQty = qty;
      this.avgPrice = fillPx;
      this.entryQty = qty;
      this.entryTime = bars.time[i]!;
      this.entryBar = i;
      this.entryCommission = commission;
      this.commissionPaid += commission;
      this.realizedNet -= commission;
      // A close-time entry was not exposed to the candle's earlier extremes.
      // Open fills were, so they continue to seed from the whole bar.
      this.maxHighSinceEntry = this.opts.fillOnBarClose ? fillPx : bars.high[i]!;
      this.minLowSinceEntry = this.opts.fillOnBarClose ? fillPx : bars.low[i]!;
    } else if (order.action === "close" && this.positionQty > 0) {
      this.pathHigh = NaN; this.pathLow = NaN;
      // An open fill reached this bar's open; a close fill's bar was already walked (processIntrabar).
      if (!this.opts.fillOnBarClose) this.visit(px);
      this.fillExit(this.positionQty, px - this.slip, bars.time[i]!, i, order.reason);
      this.legs = [];
    }
  }

  /**
   * Evaluate working exit legs against this bar's OHLC.
   * Legs become active the bar AFTER they were issued (TV order timing).
   */
  processIntrabar(bars: Bars, i: number, exitReasons: { tp: Record<string, string>; sl: string }): void {
    if (this.positionQty <= 0) return;
    const active = this.legs.filter((l) => l.issuedBar < i);
    if (active.length === 0) {
      this.trackExcursion(bars, i);
      return;
    }
    const open = bars.open[i]!;
    const high = bars.high[i]!;
    const low = bars.low[i]!;
    const close = bars.close[i]!;
    // Under the executable non-native protection model, a touch is knowable
    // only once the candle is complete. Legacy reproduction keeps its original
    // intrabar timestamp identity; corrected results use the same decision
    // boundary as LiveRunner (`bar open + interval`, i.e. closeTime + 1 ms).
    const t = this.corrections.executableCloseFills
      ? bars.closeTime[i]! + 1
      : bars.time[i]!;
    const green = close >= open;
    this.pathHigh = NaN; this.pathLow = NaN;
    this.visit(open);

    const fillLeg = (
      leg: ExitLeg, legacyFillPx: number, reason: string,
      intendedTriggerPx = legacyFillPx,
      /** Where the walked path was when this leg filled (the trigger; the open for a gap). */
      reached = intendedTriggerPx,
    ): void => {
      if (this.positionQty <= 0) return;
      // The path reached the trigger (or, at the open, the open) before this fill; a close
      // fill under the executable model comes after the whole candle.
      if (this.corrections.executableCloseFills) { this.visit(high); this.visit(low); }
      else this.visit(reached);
      const requested = Math.min(leg.qty ?? this.positionQty, this.positionQty);
      if (requested <= 0) return;

      /*
       * BE-07: the exchange would reject a leg below the lot step or the
       * notional minimum, and the old code booked it as filled regardless.
       *
       * A rejected leg is DROPPED, not retried, and the position stays open —
       * which is what the exchange would have produced. It is recorded in
       * `rejectedLegs` so a report can say how often this happens rather than
       * leaving the difference unexplained.
       */
      const executablePx = this.corrections.executableCloseFills
        ? close - this.slip
        : legacyFillPx;
      let qty = this.applyExchangeFilters(requested, executablePx, i, leg.id);
      if (qty === null) {
        this.legs = this.legs.filter((l) => l.id !== leg.id);
        return;
      }
      // C-01: never leave a remainder no exchange would let anyone sell.
      if (this.corrections.lotDustExit && this.isDust(this.positionQty - qty, executablePx)) {
        qty = this.positionQty;
      }
      this.fillExit(qty, executablePx, t, i, reason,
        this.corrections.executableCloseFills ? intendedTriggerPx : null);
      this.legs = this.legs.filter((l) => l.id !== leg.id);
    };

    // 1. Gap fills at the open (open beyond the trigger fills at open).
    for (const leg of [...active]) {
      if (this.positionQty <= 0) break;
      if (open <= leg.stop) fillLeg(leg, open - this.slip, exitReasons.sl, leg.stop, open);
      else if (open >= leg.limit) fillLeg(leg, open, exitReasons.tp[leg.id] ?? "TP", leg.limit, open);
    }

    // 2. Intrabar path.
    const remaining = (): ExitLeg[] =>
      this.legs.filter((l) => l.issuedBar < i);
    const runStops = (): void => {
      for (const leg of remaining()) {
        if (this.positionQty <= 0) break;
        if (low <= leg.stop) fillLeg(leg, leg.stop - this.slip, exitReasons.sl, leg.stop);
      }
    };
    const runLimits = (): void => {
      // Rising path fills lower limits first.
      const legsAsc = remaining().sort((a, b) => a.limit - b.limit);
      for (const leg of legsAsc) {
        if (this.positionQty <= 0) break;
        if (high >= leg.limit) fillLeg(
          leg, leg.limit, exitReasons.tp[leg.id] ?? "TP", leg.limit);
      }
    };
    /*
     * Which of a stop and a target filled first, when the bar touched both, is
     * unknowable from OHLC alone. TradingView's heuristic — green bar walked
     * open → low → high, red bar open → high → low — is what runs by default,
     * and on a partial-TP configuration it decides whether the trade booked
     * +2R or −1R.
     *
     * `barMagnifier`: walk the ACTUAL finer path when one is available. The
     * ambiguity shrinks to a single sub-bar rather than disappearing, and what
     * remains inside that sub-bar is resolved by the same heuristic — now over
     * a minute instead of an hour. With no finer feed the behaviour is
     * bit-for-bit the old one.
     */
    const walk = (h: number, l: number, rising: boolean): void => {
      const stops = (): void => {
        for (const leg of remaining()) {
          if (this.positionQty <= 0) break;
          if (l <= leg.stop) fillLeg(leg, leg.stop - this.slip, exitReasons.sl, leg.stop);
        }
      };
      const limits = (): void => {
        const legsAsc = remaining().sort((a, b) => a.limit - b.limit);
        for (const leg of legsAsc) {
          if (this.positionQty <= 0) break;
          if (h >= leg.limit) fillLeg(
            leg, leg.limit, exitReasons.tp[leg.id] ?? "TP", leg.limit);
        }
      };
      // The path between phases: a rising walk reaches its low before the limits, a falling one its high before the stops.
      if (rising) { stops(); this.visit(l); limits(); } else { limits(); this.visit(h); stops(); }
      this.visit(h); this.visit(l);
    };

    const subBars = this.corrections.barMagnifier
      ? this.opts.magnifier?.(bars, i) ?? null
      : null;
    if (subBars && subBars.length > 0) {
      for (const sub of subBars) {
        if (this.positionQty <= 0) break;
        walk(sub.high, sub.low, sub.close >= sub.open);
      }
    } else if (green) {
      runStops();   // open → low first
      this.visit(low);
      runLimits();  // then low → high
    } else {
      runLimits();  // open → high first
      this.visit(high);
      runStops();   // then high → low
    }

    if (this.positionQty === 0) this.legs = [];
    this.trackExcursion(bars, i);
  }

  private trackExcursion(bars: Bars, i: number): void {
    if (this.positionQty <= 0) return;
    const h = bars.high[i]!;
    const l = bars.low[i]!;
    if (Number.isNaN(this.maxHighSinceEntry) || h > this.maxHighSinceEntry) this.maxHighSinceEntry = h;
    if (Number.isNaN(this.minLowSinceEntry) || l < this.minLowSinceEntry) this.minLowSinceEntry = l;
  }

  private fillExit(
    qty: number, px: number, time: number, bar: number, reason: string,
    intendedTriggerPrice: number | null = null
  ): void {
    // RESBT-02: a sell on mid-price bars fills at the bid, half a spread lower.
    const half = this.spreadAt(time);
    px -= half;
    this.spreadPaid += half * qty;
    if (!Number.isFinite(px) || px <= 0) {
      throw new Error("Exit fill price must be positive and finite; check the price and slippage.");
    }
    const exitCommission = px * qty * (this.opts.commissionPct / 100);
    const entryCommShare = this.entryQty > 0 ? this.entryCommission * (qty / this.entryQty) : 0;
    const pnl = (px - this.avgPrice) * qty - exitCommission - entryCommShare;
    this.commissionPaid += exitCommission;
    // Entry commission was already booked into realizedNet at entry; add back
    // gross minus exit commission here so realizedNet stays consistent.
    this.realizedNet += (px - this.avgPrice) * qty - exitCommission;
    this.tradeNo += 1;
    const entryPx = this.avgPrice;
    // R23: the bars held before this one, and this bar's path up to the fill.
    const maxHigh = Number.isFinite(this.pathHigh) ? Math.max(this.maxHighSinceEntry, this.pathHigh) : this.maxHighSinceEntry;
    const minLow = Number.isFinite(this.pathLow) ? Math.min(this.minLowSinceEntry, this.pathLow) : this.minLowSinceEntry;
    this.closed.push({
      tradeNo: this.tradeNo,
      direction: "long",
      entryTime: this.entryTime,
      entryPrice: entryPx,
      exitTime: time,
      exitPrice: px,
      qty,
      pnl,
      pnlPct: entryPx !== 0 ? ((px - entryPx) / entryPx) * 100 : null,
      exitReason: reason,
      runUpPct: entryPx !== 0 ? ((maxHigh - entryPx) / entryPx) * 100 : null,
      drawdownPct: entryPx !== 0 ? ((entryPx - minLow) / entryPx) * 100 : null,
      cumProfit: null, // filled by the backtester at the end
      entryBar: this.entryBar,
      exitBar: bar,
      commission: exitCommission + entryCommShare,
      intendedTriggerPrice,
    });
    this.positionQty -= qty;
    if (this.positionQty < 1e-12) {
      this.positionQty = 0;
      this.avgPrice = NaN;
      this.legs = [];
    }
  }

  /** Mark-to-market equity (TV: initial + net profit + open profit). */
  equityAt(price: number): number {
    const open = this.positionQty > 0 ? this.positionQty * (price - this.avgPrice) : 0;
    return this.opts.initialCapital + this.realizedNet + open;
  }
}
