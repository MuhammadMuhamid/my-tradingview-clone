/**
 * Pine strategy order emulator — TradingView Strategy Tester semantics for the
 * orders a Pine `strategy()` script places (PINE-04).
 *
 * The native strategies keep `engine/broker.ts` (long-only bracket model with
 * the platform's executable-fill corrections). A pasted Pine strategy is
 * instead expected to reproduce what TradingView's broker emulator reports, so
 * Pine runs use this emulator. Semantics, from the Pine "Strategies" concepts
 * page and the `strategy*()` reference:
 *
 *   - Orders are placed on a bar's close and processed from the NEXT bar:
 *     market orders fill at its open (`process_orders_on_close = true`: at the
 *     signal bar's close; `strategy.close(…, immediately = true)`: at once).
 *   - Intrabar path: "If the opening price of a bar is closer to the high than
 *     it is to the low" the emulator assumes open → high → low → close,
 *     otherwise open → low → high → close. A tie walks the low first
 *     (unverified against TradingView).
 *   - Limit orders fill at their price or better ("They cannot execute at a
 *     worse price"); stop orders at their price; an order the bar opens beyond
 *     fills at the open. `slippage` ticks are added against the trader on market
 *     and stop fills, never on limit fills.
 *   - `pyramiding` caps open entries in one direction (0 and 1 both mean one).
 *     `strategy.order` ignores it.
 *   - `strategy.exit` orders persist and attach to every open trade matching
 *     `from_entry` (all trades when empty), including trades from an entry
 *     placed on the same bar; `profit`/`loss`/`trail_points`/`trail_offset` are
 *     ticks from the trade's entry price; when both an absolute and a tick level
 *     are given, the level expected to trigger first is used. A call cannot
 *     exit quantity an earlier exit already reserved. The limit, stop and
 *     trailing stop of one exit are one-cancels-other.
 *   - Trailing stop: activates when price reaches `trail_price` (or entry +
 *     `trail_points` ticks), then trails `trail_offset` ticks behind the best
 *     price and never moves down.
 *   - `default_qty_type`: fixed contracts, cash, or percent of equity; cash and
 *     percent are converted to a quantity at order placement using that bar's
 *     close (and `strategy.equity` for percent).
 *   - `commission_type`: percent of fill value, cash per contract, cash per
 *     order — charged on every fill. A closed trade's profit is net of its exit
 *     commission and its share of the entry commission.
 *   - `oca_name`/`oca_type` on entry/order orders: cancel or reduce the other
 *     orders of the group when one fills.
 *
 * Platform boundary (explicit, never silent): this platform tests spot, long
 * only. A short `strategy.entry` therefore behaves as under
 * `strategy.risk.allow_entry_in(strategy.direction.long)` — it closes the open
 * long and opens nothing — and the run carries a warning saying so. An entry
 * the account cannot pay for at its fill price, commission included (spot, no
 * margin), is SKIPPED — TradingView "will not enter a trade if it does not have
 * sufficient capital" (support 43000478450; v6 margin 100 "does not open
 * entries that require more money than is available"). This includes a fixed
 * or cash-sized entry whose close-time quantity costs more at the next open
 * (gap) or at the ask (spread). One documented platform exception: an entry
 * sized as a percent of equity (no explicit qty) whose cost exceeds the cash —
 * e.g. 100 % of equity plus commission, or a gap up — is REDUCED to the
 * quantity the cash available buys, commission included. Every skip and
 * reduction is counted in the run's warnings.
 *
 * Market fill rules (PINEFIX-01) — set by the platform from the market the run
 * is on (`MarketFill`, from the backtest's BrokerOptions), never by the
 * script's strategy() declaration or a strategy override, and applied exactly
 * as the native broker (`engine/broker.ts`) applies them:
 *
 *   - Half-spread (OANDA FX, whose bars are mid prices): every buy fills half
 *     the spread above the price the rules above give (at the ask), every sell
 *     half below (at the bid), on top of slippage. The half-spread is the one in
 *     force at the bar's open for fills at the open or inside the bar, and at
 *     the bar's close time for fills at the close (process_orders_on_close,
 *     `immediately`). Limit, stop and trailing levels trigger on the MID bars —
 *     as the native broker's stop/target legs do — so a limit buy can fill half a
 *     spread above its limit and a limit sell half a spread below: the bid/ask
 *     path inside a bar is not known.
 *   - Whole-unit sizing (`entryQtyStep`: 1 share for a stock Alpaca does not
 *     trade in fractions, 1 unit of OANDA FX): a buy's quantity is floored to
 *     whole steps before the cash check, and again after a percent-of-equity
 *     entry is reduced to the cash available. A buy that floors to zero is
 *     skipped and counted (`stepSkippedEntries`).
 */
import { halfSpreadAt, type BrokerOptions, type ClosedLeg } from "../engine/broker";
import type { Bars } from "../engine/mtf";

export type QtyType = "fixed" | "cash" | "percent_of_equity";
export type CommissionType = "percent" | "cash_per_contract" | "cash_per_order";
export type OcaType = "cancel" | "reduce" | "none";

export interface StrategySettings {
  initialCapital: number;
  /** Max open entries in one direction (Pine 0 is stored as 1). */
  pyramiding: number;
  qtyType: QtyType;
  qtyValue: number;
  commissionType: CommissionType;
  commissionValue: number;
  slippageTicks: number;
  tickSize: number;
  processOrdersOnClose: boolean;
  /** Ticks a limit price must be exceeded by before it fills. */
  fillLimitsAssumption: number;
}

/** Platform market rules a script cannot change (see the header). */
export interface MarketFill {
  halfSpread?: BrokerOptions["halfSpread"];
  /** > 0: buy quantities are whole multiples of this. */
  entryQtyStep?: number;
}

/** A trade still open, for `strategy.opentrades.*`. */
export interface OpenTrade {
  entryId: string;
  entryComment: string;
  entryBar: number;
  entryTime: number;
  entryPrice: number;
  qty: number;
  /** Entry commission not yet attributed to a closing fill. */
  entryComm: number;
  /** Commission paid on entry, in full (strategy.opentrades.commission). */
  entryCommTotal: number;
  maxPrice: number;
  minPrice: number;
  key: number;
}

/** A closed trade leg with the ids TradingView's List of Trades shows. */
export interface PineClosedTrade extends ClosedLeg {
  entryId: string;
  exitId: string;
}

interface Order {
  seq: number;
  id: string;
  kind: "entry" | "order" | "close";
  /** +1 buy, −1 sell */
  side: 1 | -1;
  /** Absolute quantity; null = everything the order targets. */
  qty: number | null;
  /** close: fraction (0..1] of the targeted quantity when qty is null. */
  fraction: number;
  /** Sizing that may be reduced to the cash available (percent of equity). */
  pctSized: boolean;
  limit: number;
  stop: number;
  /** stop-limit order whose stop has been reached: now a plain limit. */
  stopHit: boolean;
  oca: { name: string; type: OcaType } | null;
  comment: string;
  /** close: entry id the order closes ("" = all). */
  fromEntry: string;
}

export interface ExitSpec {
  id: string;
  fromEntry: string;
  qty: number;
  qtyPercent: number;
  profit: number;
  limit: number;
  loss: number;
  stop: number;
  trailPrice: number;
  trailPoints: number;
  trailOffset: number;
  comment: string;
  commentProfit: string;
  commentLoss: string;
  commentTrailing: string;
}

interface Bracket {
  rule: ExitSpec;
  trade: OpenTrade;
  qty: number;
  trailActive: boolean;
  trailBest: number;
}

interface PathEvent {
  /** Price at which this event happens on the current segment. */
  at: number;
  seq: number;
  run: () => void;
}

const EPS = 1e-12;

export class PineStrategy {
  settings: StrategySettings;
  readonly closed: PineClosedTrade[] = [];
  readonly open: OpenTrade[] = [];
  commissionPaid = 0;
  /** Sum of closed-trade profit (net of commission). */
  netProfit = 0;
  /** Counters reported as warnings at the end of a run. */
  reducedEntries = 0;
  skippedEntries = 0;
  /**
   * PINEXS-01 review MED-2 / LOW-7: fills whose size the script stated
   * (`qty=`) rather than the default percent of equity — a buy, or a sell
   * (close, exit, order) that takes a fixed quantity off part of the
   * position. A search scores a run's windows proportionally only when this
   * stays 0. A stated quantity that closes the whole position still scales.
   */
  fixedSizedFills = 0;
  /** Buys skipped because they floored to less than one `entryQtyStep`. */
  stepSkippedEntries = 0;
  /**
   * UNITSKIP-01: the first of `stepSkippedEntries` — its fill price, the
   * quantity it asked for, what one step cost then (fees included) and the
   * cash free — so the run can say the order size, not the account, was short.
   */
  firstStepSkip: { time: number; price: number; qty: number; unitCost: number; cashFree: number } | null = null;
  /** Half-spread paid across every fill, in quote currency (as Broker.spreadPaid). */
  spreadPaid = 0;

  private orders: Order[] = [];
  private exits: ExitSpec[] = [];
  private brackets = new Map<string, Bracket>();
  /** Bracket keys already filled (an exit id fills once per trade). */
  private bracketDone = new Set<string>();
  private seq = 0;
  private tradeKey = 0;
  private tradeNo = 0;
  private bars!: Bars;
  private bar = 0;
  /** Time whose half-spread the fills now being made pay: the bar's open or close time. */
  private fillTime = 0;
  private readonly market: Readonly<MarketFill>;

  constructor(settings: StrategySettings, market: MarketFill = {}) {
    this.settings = settings;
    this.market = market;
  }

  // ── position views ───────────────────────────────────────────────────────
  get positionSize(): number {
    let q = 0;
    for (const t of this.open) q += t.qty;
    return q < EPS ? 0 : q;
  }

  get avgPrice(): number {
    let q = 0, v = 0;
    for (const t of this.open) { q += t.qty; v += t.qty * t.entryPrice; }
    return q > EPS ? v / q : NaN;
  }

  /** Unrealised profit at `price`, net of the entry commission not yet booked. */
  openProfit(price: number): number {
    let p = 0;
    for (const t of this.open) p += (price - t.entryPrice) * t.qty - t.entryComm;
    return p;
  }

  equityAt(price: number): number {
    return this.settings.initialCapital + this.netProfit + (this.open.length ? this.openProfit(price) : 0);
  }

  /** Cash not tied up in open trades (spot, no margin). */
  private freeCash(): number {
    let cost = 0;
    for (const t of this.open) cost += t.entryPrice * t.qty + t.entryComm;
    return this.settings.initialCapital + this.netProfit - cost;
  }

  hasPendingEntry(): boolean {
    return this.orders.some((o) => o.kind === "entry");
  }

  // ── order placement (called while the script runs on bar `bar`) ──────────
  /** Quantity for an order without an explicit qty, sized at `close`. */
  defaultQty(close: number): number {
    const s = this.settings;
    switch (s.qtyType) {
      case "fixed": return s.qtyValue;
      case "cash": return s.qtyValue / close;
      default: return (this.equityAt(close) * s.qtyValue / 100) / close;
    }
  }

  private roundPrice(p: number): number {
    if (!Number.isFinite(p)) return p;
    const tick = this.settings.tickSize;
    const decimals = Math.max(0, Math.min(12, Math.ceil(-Math.log10(tick) - 1e-9)));
    return Number((Math.round(p / tick) * tick).toFixed(decimals));
  }

  /** strategy.entry (long) and strategy.order: a new or replaced pending order. */
  placeEntry(o: {
    kind: "entry" | "order"; id: string; side: 1 | -1; qty: number; pctSized: boolean;
    limit: number; stop: number; oca: Order["oca"]; comment: string;
  }): void {
    if (o.kind === "entry" && o.side === 1 && this.open.length >= this.settings.pyramiding) {
      // At the pyramiding limit: the call has no effect (Strategies page).
      this.orders = this.orders.filter((x) => !(x.kind === "entry" && x.id === o.id));
      return;
    }
    // A call with the id of a pending order modifies that order.
    this.orders = this.orders.filter((x) => !(x.kind === o.kind && x.id === o.id));
    this.orders.push({
      seq: ++this.seq, id: o.id, kind: o.kind, side: o.side, qty: o.qty, fraction: 1, pctSized: o.pctSized,
      limit: this.roundPrice(o.limit), stop: this.roundPrice(o.stop), stopHit: false,
      oca: o.oca, comment: o.comment, fromEntry: "",
    });
  }

  /** strategy.close / close_all / a short entry under the long-only boundary. */
  placeClose(fromEntry: string, qty: number | null, fraction: number, comment: string, now: boolean): void {
    if (!this.open.some((t) => fromEntry === "" || t.entryId === fromEntry)) return;
    const order: Order = {
      seq: ++this.seq, id: fromEntry, kind: "close", side: -1, qty, fraction, pctSized: false,
      limit: NaN, stop: NaN, stopHit: false, oca: null, comment, fromEntry,
    };
    if (now) {
      this.fillTime = this.closeTimeOf(this.bar);
      this.fillClose(order, this.bars.close[this.bar]!, this.bar);
      return;
    }
    // One pending close per target: a repeated call replaces it.
    this.orders = this.orders.filter((x) => !(x.kind === "close" && x.fromEntry === fromEntry));
    this.orders.push(order);
  }

  /** strategy.exit: creates or modifies the exit with this id. */
  placeExit(spec: ExitSpec): void {
    const i = this.exits.findIndex((x) => x.id === spec.id && x.fromEntry === spec.fromEntry);
    if (i >= 0) this.exits[i] = spec; else this.exits.push(spec);
    for (const b of this.brackets.values()) if (b.rule.id === spec.id && b.rule.fromEntry === spec.fromEntry) b.rule = spec;
  }

  cancel(id: string | null): void {
    if (id === null) {
      this.orders = this.orders.filter((o) => o.kind === "close");
      this.exits = [];
      this.brackets.clear();
      return;
    }
    this.orders = this.orders.filter((o) => o.kind === "close" || o.id !== id);
    this.exits = this.exits.filter((x) => x.id !== id);
    for (const [k, b] of this.brackets) if (b.rule.id === id) this.brackets.delete(k);
  }

  // ── bar processing ───────────────────────────────────────────────────────
  /** Bar open: market orders fill, then price orders along the intrabar path. */
  onBarOpen(bars: Bars, i: number): void {
    this.bars = bars;
    this.bar = i;
    const o = bars.open[i]!, h = bars.high[i]!, l = bars.low[i]!, c = bars.close[i]!;
    if (![o, h, l, c].every(Number.isFinite)) return;
    // Fills at the open and inside the bar pay the spread at the bar's open.
    this.fillTime = bars.time[i]!;
    if (!this.settings.processOrdersOnClose) this.fillMarketOrders(o, i);
    const highFirst = h - o < o - l;
    const path = highFirst ? [o, h, l, c] : [o, l, h, c];
    this.walk(o, o, i);
    for (let k = 1; k < path.length; k++) this.walk(path[k - 1]!, path[k]!, i);
  }

  /** The script has run on bar `i`: orders may now be placed. */
  beginBar(bars: Bars, i: number): void {
    this.bars = bars;
    this.bar = i;
  }

  /** Bar close: with process_orders_on_close, market orders fill here. */
  onBarClose(bars: Bars, i: number): void {
    if (this.settings.processOrdersOnClose) {
      const c = bars.close[i]!;
      this.fillTime = this.closeTimeOf(i);
      if (Number.isFinite(c)) this.fillMarketOrders(c, i);
    }
  }

  private closeTimeOf(i: number): number {
    const t = this.bars.closeTime?.[i];
    return t !== undefined && Number.isFinite(t) ? t : this.bars.time[i]!;
  }

  /** Half the bid/ask spread charged on the fill being made (0 off spread markets). */
  private half(): number {
    return halfSpreadAt(this.market.halfSpread, this.fillTime);
  }

  /** Floor a buy quantity to whole `entryQtyStep`s (unchanged with no step). */
  private floorStep(qty: number): number {
    const step = this.market.entryQtyStep ?? 0;
    if (!(step > 0)) return qty;
    // Same rule as Broker: the tolerance keeps an exact multiple from flooring down.
    return Math.floor(qty / step + 1e-9) * step;
  }

  private isMarket(o: Order): boolean {
    return Number.isNaN(o.limit) && Number.isNaN(o.stop);
  }

  private fillMarketOrders(px: number, i: number): void {
    const market = this.orders.filter((o) => this.isMarket(o)).sort((a, b) => a.seq - b.seq);
    for (const o of market) {
      if (!this.orders.includes(o)) continue; // cancelled by an earlier fill (OCA)
      this.orders = this.orders.filter((x) => x !== o);
      if (o.kind === "close") this.fillClose(o, px, i);
      else this.fillOrder(o, o.side === 1 ? px + this.slip() : px - this.slip(), i);
    }
  }

  private slip(): number {
    return this.settings.slippageTicks * this.settings.tickSize;
  }

  /** Brackets for every (exit, open trade) pair, reserving quantity in exit order. */
  private syncBrackets(): void {
    for (const [k, b] of this.brackets) {
      if (!this.open.includes(b.trade)) this.brackets.delete(k);
    }
    for (const t of this.open) {
      for (const rule of this.exits) {
        if (rule.fromEntry !== "" && rule.fromEntry !== t.entryId) continue;
        const key = `${rule.id}\u0000${rule.fromEntry}\u0000${t.key}`;
        if (this.brackets.has(key) || this.bracketDone.has(key)) continue;
        let reserved = 0;
        for (const b of this.brackets.values()) if (b.trade === t) reserved += b.qty;
        const available = t.qty - reserved;
        if (available <= EPS) continue;
        const want = Number.isFinite(rule.qty) ? rule.qty
          : Number.isFinite(rule.qtyPercent) ? t.qty * rule.qtyPercent / 100 : available;
        const qty = Math.min(want, available);
        if (!(qty > EPS)) continue;
        this.brackets.set(key, { rule, trade: t, qty, trailActive: false, trailBest: NaN });
      }
    }
  }

  /** Limit, stop and trailing activation levels of a bracket (NaN = none). */
  private levels(b: Bracket): { limit: number; stop: number; act: number; offset: number } {
    const r = b.rule;
    const tick = this.settings.tickSize;
    const e = b.trade.entryPrice;
    const pick = (abs: number, ticks: number, lowest: boolean): number => {
      const fromTicks = Number.isFinite(ticks) ? e + (lowest ? ticks : -ticks) * tick : NaN;
      if (Number.isFinite(abs) && Number.isFinite(fromTicks)) {
        return lowest ? Math.min(abs, fromTicks) : Math.max(abs, fromTicks);
      }
      return Number.isFinite(abs) ? abs : fromTicks;
    };
    const limit = this.roundPrice(pick(r.limit, r.profit, true));
    const stop = this.roundPrice(pick(r.stop, r.loss, false));
    const hasTrail = Number.isFinite(r.trailOffset) && (Number.isFinite(r.trailPrice) || Number.isFinite(r.trailPoints));
    const act = hasTrail ? this.roundPrice(pick(r.trailPrice, r.trailPoints, true)) : NaN;
    return { limit, stop, act, offset: hasTrail ? r.trailOffset * tick : NaN };
  }

  /**
   * Move price from `a` to `b` (a === b checks what is marketable at `a`),
   * filling every order the move triggers in the order the price reaches it.
   */
  private walk(a: number, b: number, i: number): void {
    const up = b >= a;
    let cur = a;
    for (let guard = 0; guard < 10_000; guard++) {
      this.syncBrackets();
      const events: PathEvent[] = [];
      // Price p is reached on this segment when it lies between cur and b.
      const reach = (level: number, buyLike: boolean): number => {
        // buyLike: the order triggers when price is AT OR BELOW level (buy limit,
        // sell stop); otherwise AT OR ABOVE (buy stop, sell limit, activation).
        if (Number.isNaN(level)) return NaN;
        if (buyLike ? cur <= level : cur >= level) return cur;
        if (buyLike && !up && level >= b) return level;
        if (!buyLike && up && level <= b) return level;
        return NaN;
      };
      const fla = this.settings.fillLimitsAssumption * this.settings.tickSize;
      for (const o of this.orders) {
        if (this.isMarket(o)) continue;
        const buy = o.side === 1;
        if (!Number.isNaN(o.stop) && !o.stopHit) {
          const at = reach(o.stop, !buy);
          if (Number.isNaN(at)) continue;
          if (!Number.isNaN(o.limit)) {
            events.push({ at, seq: o.seq, run: () => { o.stopHit = true; } });
          } else {
            events.push({ at, seq: o.seq, run: () => this.triggerOrder(o, buy ? at + this.slip() : at - this.slip(), i) });
          }
          continue;
        }
        const trig = buy ? o.limit - fla : o.limit + fla;
        const at = reach(trig, buy);
        if (Number.isNaN(at)) continue;
        const px = at === cur ? (buy ? Math.min(cur, o.limit) : Math.max(cur, o.limit)) : o.limit;
        events.push({ at, seq: o.seq, run: () => this.triggerOrder(o, px, i) });
      }
      for (const [key, br] of this.brackets) {
        const lv = this.levels(br);
        const seq = -1; // exits before entries at one price
        if (!Number.isNaN(lv.limit)) {
          const at = reach(lv.limit + fla, false);
          if (!Number.isNaN(at)) {
            const px = at === cur ? Math.max(cur, lv.limit) : lv.limit;
            events.push({ at, seq, run: () => this.fillBracket(key, br, px, i, br.rule.commentProfit || br.rule.comment) });
          }
        }
        if (!Number.isNaN(lv.stop)) {
          const at = reach(lv.stop, true);
          if (!Number.isNaN(at)) events.push({ at, seq, run: () => this.fillBracket(key, br, at - this.slip(), i, br.rule.commentLoss || br.rule.comment) });
        }
        if (!Number.isNaN(lv.act)) {
          if (!br.trailActive) {
            const at = reach(lv.act, false);
            if (!Number.isNaN(at)) events.push({ at, seq, run: () => { br.trailActive = true; br.trailBest = at; } });
          } else {
            const level = this.roundPrice(br.trailBest - lv.offset);
            const at = reach(level, true);
            if (!Number.isNaN(at)) events.push({ at, seq, run: () => this.fillBracket(key, br, at - this.slip(), i, br.rule.commentTrailing || br.rule.comment) });
          }
        }
      }
      if (events.length === 0) break;
      events.sort((x, y) => Math.abs(x.at - cur) - Math.abs(y.at - cur) || x.seq - y.seq);
      const ev = events[0]!;
      this.trackExcursion(cur, ev.at);
      cur = ev.at;
      ev.run();
    }
    this.trackExcursion(cur, b);
    if (up) {
      for (const br of this.brackets.values()) if (br.trailActive && b > br.trailBest) br.trailBest = b;
    }
  }

  private trackExcursion(from: number, to: number): void {
    const hi = Math.max(from, to), lo = Math.min(from, to);
    for (const t of this.open) {
      if (hi > t.maxPrice) t.maxPrice = hi;
      if (lo < t.minPrice) t.minPrice = lo;
    }
    for (const br of this.brackets.values()) if (br.trailActive && hi > br.trailBest) br.trailBest = hi;
  }

  private triggerOrder(o: Order, px: number, i: number): void {
    if (!this.orders.includes(o)) return;
    this.orders = this.orders.filter((x) => x !== o);
    this.fillOrder(o, px, i);
  }

  private commission(px: number, qty: number): number {
    const s = this.settings;
    switch (s.commissionType) {
      case "percent": return px * qty * s.commissionValue / 100;
      case "cash_per_contract": return qty * s.commissionValue;
      default: return s.commissionValue;
    }
  }

  /** Fill an entry/order order at `px`. */
  private fillOrder(o: Order, px: number, i: number): void {
    if (!Number.isFinite(px) || px <= 0) return;
    if (o.side === -1) {
      // strategy.order sell: reduces the long position, first in first out.
      const qty = o.qty ?? 0;
      if (!o.pctSized && qty < this.open.reduce((s, t) => s + t.qty, 0) - EPS) this.fixedSizedFills++;
      this.closeQty(this.open.slice(), qty, px, i, o.comment || o.id, o.id);
      this.applyOca(o, qty);
      return;
    }
    if (o.kind === "entry" && this.open.length >= this.settings.pyramiding) return;
    // A buy on mid-price bars fills at the ask, half a spread higher.
    const half = this.half();
    px += half;
    let qty = o.qty ?? 0;
    if (!(qty > EPS)) return;
    const asked = qty;
    qty = this.floorStep(qty);
    if (!(qty > EPS)) {
      this.stepSkippedEntries++;
      if (!this.firstStepSkip) {
        const step = this.market.entryQtyStep ?? 0;
        this.firstStepSkip = { time: this.bars.time[i]!, price: px, qty: asked,
          unitCost: px * step + this.commission(px, step), cashFree: this.freeCash() };
      }
      return;
    }
    // Spot, no margin: an entry must be paid for, commission included.
    const free = this.freeCash();
    const cost = px * qty + this.commission(px, qty);
    if (cost > free * (1 + 1e-9)) {
      // TradingView skips an entry it cannot pay for; percent-of-equity sizing
      // is the documented exception, reduced to the cash available (header).
      if (o.pctSized && free > 0) {
        const s = this.settings;
        qty = s.commissionType === "percent" ? free / (px * (1 + s.commissionValue / 100))
          : s.commissionType === "cash_per_contract" ? free / (px + s.commissionValue)
            : (free - s.commissionValue) / px;
        this.reducedEntries++;
        qty = this.floorStep(qty);
        if (!(qty > EPS)) { this.skippedEntries++; return; }
      } else {
        this.skippedEntries++;
        return;
      }
    }
    const comm = this.commission(px, qty);
    if (!o.pctSized) this.fixedSizedFills++;
    this.commissionPaid += comm;
    this.spreadPaid += half * qty;
    this.open.push({
      entryId: o.id, entryComment: o.comment, entryBar: i, entryTime: this.bars.time[i]!,
      entryPrice: px, qty, entryComm: comm, entryCommTotal: comm, maxPrice: px, minPrice: px, key: ++this.tradeKey,
    });
    this.applyOca(o, qty);
  }

  private applyOca(o: Order, filled: number): void {
    if (!o.oca || o.oca.type === "none" || o.oca.name === "") return;
    for (const x of [...this.orders]) {
      if (!x.oca || x.oca.name !== o.oca.name) continue;
      if (o.oca.type === "cancel") this.orders = this.orders.filter((y) => y !== x);
      else if (x.qty !== null) {
        x.qty -= filled;
        if (x.qty <= EPS) this.orders = this.orders.filter((y) => y !== x);
      }
    }
  }

  private fillClose(o: Order, px: number, i: number): void {
    const targets = this.open.filter((t) => o.fromEntry === "" || t.entryId === o.fromEntry);
    if (targets.length === 0) return;
    const total = targets.reduce((s, t) => s + t.qty, 0);
    const qty = o.qty !== null ? Math.min(o.qty, total) : total * o.fraction;
    if (o.qty !== null && qty < total - EPS) this.fixedSizedFills++;
    const slipPx = px - this.slip();
    const label = o.comment || (o.fromEntry === "" ? "Close position order" : `Close entry(s) order ${o.fromEntry}`);
    this.closeQty(targets, qty, slipPx, i, label, o.comment || o.fromEntry || "close");
  }

  private fillBracket(key: string, br: Bracket, px: number, i: number, comment: string): void {
    if (!this.brackets.has(key)) return;
    this.brackets.delete(key);
    this.bracketDone.add(key);
    if (!this.open.includes(br.trade)) return;
    const qty = Math.min(br.qty, br.trade.qty);
    if (Number.isFinite(br.rule.qty) && qty < br.trade.qty - EPS) this.fixedSizedFills++;
    this.closeQty([br.trade], qty, px, i, comment || br.rule.id, br.rule.id);
  }

  /** Close `qty` from `trades` in order (first in, first out). */
  private closeQty(trades: OpenTrade[], qty: number, px: number, i: number, reason: string, exitId: string): void {
    // Every close is a sell: on mid-price bars it fills at the bid, half a spread lower.
    const half = this.half();
    px -= half;
    if (!Number.isFinite(px) || px <= 0) return;
    // One closing order: cash_per_order is charged once for the whole order
    // ("imposes a commission on each order"), shared by the legs it closes.
    const orderQty = Math.min(qty, trades.reduce((s, t) => s + (this.open.includes(t) ? t.qty : 0), 0));
    let left = qty;
    for (const t of trades) {
      if (left <= EPS) break;
      if (!this.open.includes(t)) continue;
      const q = Math.min(left, t.qty);
      left -= q;
      this.spreadPaid += half * q;
      const exitComm = this.settings.commissionType === "cash_per_order"
        ? this.settings.commissionValue * (orderQty > 0 ? q / orderQty : 1)
        : this.commission(px, q);
      const share = t.qty > 0 ? t.entryComm * (q / t.qty) : 0;
      const pnl = (px - t.entryPrice) * q - exitComm - share;
      t.entryComm -= share;
      this.commissionPaid += exitComm;
      this.netProfit += pnl;
      t.qty -= q;
      this.closed.push({
        tradeNo: ++this.tradeNo,
        direction: "long",
        entryTime: t.entryTime,
        entryPrice: t.entryPrice,
        exitTime: this.bars.time[i]!,
        exitPrice: px,
        qty: q,
        pnl,
        pnlPct: t.entryPrice !== 0 ? ((px - t.entryPrice) / t.entryPrice) * 100 : null,
        exitReason: reason,
        runUpPct: t.entryPrice !== 0 ? ((t.maxPrice - t.entryPrice) / t.entryPrice) * 100 : null,
        drawdownPct: t.entryPrice !== 0 ? ((t.entryPrice - t.minPrice) / t.entryPrice) * 100 : null,
        cumProfit: null,
        entryBar: t.entryBar,
        exitBar: i,
        commission: exitComm + share,
        intendedTriggerPrice: null,
        entryId: t.entryId,
        exitId,
      });
      if (t.qty <= EPS * Math.max(1, q)) {
        const k = this.open.indexOf(t);
        if (k >= 0) this.open.splice(k, 1);
      }
    }
    if (this.open.length === 0) {
      // Flat: exits and closes belonged to the position that just ended —
      // except an exit naming a still-pending entry, which waits for that
      // entry to fill (strategy.exit reference).
      const pending = new Set(this.orders.filter((o) => o.kind !== "close" && o.side === 1).map((o) => o.id));
      this.exits = this.exits.filter((x) => x.fromEntry !== "" && pending.has(x.fromEntry));
      this.brackets.clear();
      this.orders = this.orders.filter((o) => o.kind !== "close" && !(o.kind === "order" && o.side === -1));
    }
  }
}
