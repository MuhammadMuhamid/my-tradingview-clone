"""PINE-04 correctness reference for tests/pineCorrectness/scripts/*.pine.

An INDEPENDENT re-implementation (plain Python, no shared code with the
TypeScript engine) of every script in ./scripts: the indicators follow the
Pine v5 reference definitions (ta.* "same on pine" listings and remarks), and
the strategy broker follows TradingView's documented broker emulator:

  * orders placed on a bar's close are processed from the next bar; market
    orders fill at its open (process_orders_on_close: at the signal close;
    strategy.close(immediately=true): at once, at the close);
  * intrabar path: open -> high -> low -> close when the open is closer to the
    high than to the low, else open -> low -> high -> close;
  * limit orders fill at their price or better, stops at their price, an
    order the bar opens beyond fills at the open; slippage (ticks) is added
    against the trader on market and stop fills only;
  * strategy.exit attaches to every open trade of `from_entry` (including one
    filled on the bar after the call), tick offsets are from the entry price,
    quantity already reserved by an earlier exit is not exited again, and the
    exit's limit / stop / trailing stop cancel each other;
  * cash / percent-of-equity sizing converts to a quantity at order placement
    with that bar's close; commission is charged on every fill;
  * long only: a short strategy.entry closes the long (allow_entry_in(long)).

Writes expected.json next to this file. Regenerate with
    <ORACLE venv>/bin/python -I tests/pineCorrectness/reference.py
When TA-Lib is importable (the campaign ORACLE venv) the core indicators are
also cross-checked against it before anything is written.
"""
import json
import math
import pathlib

HERE = pathlib.Path(__file__).resolve().parent
FIXTURE = HERE.parent / "fixtures" / "pineCorrectness-btcusdt-4h.json"
NA = float("nan")


def isna(v):
    return v is None or (isinstance(v, float) and math.isnan(v))


# ── data ─────────────────────────────────────────────────────────────────────
fx = json.loads(FIXTURE.read_text())
ROWS = fx["rows"]
TICK = fx["tickSize"]
N = len(ROWS)
T = [r[0] for r in ROWS]
O = [float(r[1]) for r in ROWS]
H = [float(r[2]) for r in ROWS]
L = [float(r[3]) for r in ROWS]
C = [float(r[4]) for r in ROWS]
V = [float(r[5]) for r in ROWS]
HL2 = [(h + l) / 2 for h, l in zip(H, L)]
HLC3 = [(h + l + c) / 3 for h, l, c in zip(H, L, C)]


# ── indicators (Pine reference semantics) ────────────────────────────────────
def sma(x, n):
    out = [NA] * len(x)
    for i in range(n - 1, len(x)):
        w = x[i - n + 1:i + 1]
        if any(isna(v) for v in w):
            continue
        out[i] = sum(w) / n
    return out


def _recursive(x, n, alpha):
    """ema/rma: seed = SMA of the first n non-na values; na input -> na output, state carries."""
    out = [NA] * len(x)
    seed, cnt, prev, seeded = 0.0, 0, NA, False
    for i, v in enumerate(x):
        if isna(v):
            continue
        if not seeded:
            seed += v
            cnt += 1
            if cnt == n:
                seeded = True
                prev = seed / n
                out[i] = prev
            continue
        prev = alpha * v + (1 - alpha) * prev
        out[i] = prev
    return out


def ema(x, n):
    return _recursive(x, n, 2 / (n + 1))


def rma(x, n):
    return _recursive(x, n, 1 / n)


def wma(x, n):
    out = [NA] * len(x)
    den = n * (n + 1) / 2
    for i in range(n - 1, len(x)):
        w = x[i - n + 1:i + 1]
        if any(isna(v) for v in w):
            continue
        out[i] = sum(v * (k + 1) for k, v in enumerate(w)) / den
    return out


def stdev(x, n):
    out = [NA] * len(x)
    for i in range(n - 1, len(x)):
        w = x[i - n + 1:i + 1]
        m = sum(w) / n
        out[i] = math.sqrt(sum((v - m) ** 2 for v in w) / n)
    return out


def change(x, k=1):
    return [NA if i < k or isna(x[i]) or isna(x[i - k]) else x[i] - x[i - k] for i in range(len(x))]


def tr(handle_na):
    out = []
    for i in range(N):
        if i == 0:
            out.append(H[0] - L[0] if handle_na else NA)
        else:
            out.append(max(H[i] - L[i], abs(H[i] - C[i - 1]), abs(L[i] - C[i - 1])))
    return out


def atr(n):
    return rma(tr(True), n)


def rsi(x, n):
    ch = change(x)
    up = rma([NA if isna(c) else max(c, 0.0) for c in ch], n)
    dn = rma([NA if isna(c) else max(-c, 0.0) for c in ch], n)
    out = []
    for u, d in zip(up, dn):
        if isna(u) or isna(d):
            out.append(NA)
        elif d == 0:
            out.append(100.0)
        elif u == 0:
            out.append(0.0)
        else:
            out.append(100 - 100 / (1 + u / d))
    return out


def _extreme(x, n, fn):
    """na before n bars; na values inside the window are skipped (engine convention,
    not stated by the Pine reference; unverified against TradingView)."""
    out = []
    for i in range(len(x)):
        w = [v for v in x[max(0, i - n + 1):i + 1] if not isna(v)]
        out.append(NA if i < n - 1 or not w else fn(w))
    return out


def highest(x, n):
    return _extreme(x, n, max)


def lowest(x, n):
    return _extreme(x, n, min)


def stoch(src, hi, lo, n):
    hh, ll = highest(hi, n), lowest(lo, n)
    out = []
    for s, h, l in zip(src, hh, ll):
        out.append(NA if isna(s) or isna(h) or isna(l) or h == l else 100 * (s - l) / (h - l))
    return out


def sub(a, b):
    return [NA if isna(x) or isna(y) else x - y for x, y in zip(a, b)]


def macd(x, f, s, g):
    line = sub(ema(x, f), ema(x, s))
    sig = ema(line, g)
    return line, sig, sub(line, sig)


def supertrend(factor, n):
    a = atr(n)
    up_b, lo_b, st, dirs = [NA] * N, [NA] * N, [NA] * N, [NA] * N
    for i in range(N):
        upper = HL2[i] + factor * a[i]
        lower = HL2[i] - factor * a[i]
        prev_lower = 0.0 if i == 0 or isna(lo_b[i - 1]) else lo_b[i - 1]
        prev_upper = 0.0 if i == 0 or isna(up_b[i - 1]) else up_b[i - 1]
        c1 = C[i - 1] if i > 0 else NA
        if not isna(lower):
            lower = lower if (lower > prev_lower or (not isna(c1) and c1 < prev_lower)) else prev_lower
        if not isna(upper):
            upper = upper if (upper < prev_upper or (not isna(c1) and c1 > prev_upper)) else prev_upper
        lo_b[i], up_b[i] = lower, upper
        prev_st = st[i - 1] if i > 0 else NA
        if i == 0 or isna(a[i - 1]):
            d = 1
        elif prev_st == prev_upper:
            d = -1 if C[i] > upper else 1
        else:
            d = 1 if C[i] < lower else -1
        dirs[i] = d
        st[i] = lower if d == -1 else upper
    return st, dirs


def fixnan(x):
    out, last = [], NA
    for v in x:
        if not isna(v):
            last = v
        out.append(last)
    return out


def dmi(n, adx_len):
    up = change(H)
    dn = [NA if isna(v) else -v for v in change(L)]
    plus_dm = [NA if isna(u) else (u if u > d and u > 0 else 0.0) for u, d in zip(up, dn)]
    minus_dm = [NA if isna(d) else (d if d > u and d > 0 else 0.0) for u, d in zip(up, dn)]
    trur = rma(tr(False), n)
    rp, rm = rma(plus_dm, n), rma(minus_dm, n)
    plus = fixnan([NA if isna(p) or isna(t) else 100 * p / t for p, t in zip(rp, trur)])
    minus = fixnan([NA if isna(m) or isna(t) else 100 * m / t for m, t in zip(rm, trur)])
    s = [NA if isna(p) or isna(m) else p + m for p, m in zip(plus, minus)]
    adx_in = [NA if isna(v) else abs(p - m) / (1 if v == 0 else v) for p, m, v in zip(plus, minus, s)]
    adx = [NA if isna(v) else 100 * v for v in rma(adx_in, adx_len)]
    return plus, minus, adx


def hma(x, n):
    a = wma(x, n // 2)
    b = wma(x, n)
    return wma([NA if isna(p) or isna(q) else 2 * p - q for p, q in zip(a, b)], int(math.floor(math.sqrt(n))))


def vwma(x, n):
    num = sma([a * v for a, v in zip(x, V)], n)
    den = sma(V, n)
    return [NA if isna(p) or isna(q) else p / q for p, q in zip(num, den)]


def cci(x, n):
    m = sma(x, n)
    out = [NA] * len(x)
    for i in range(n - 1, len(x)):
        w = x[i - n + 1:i + 1]
        md = sum(abs(v - m[i]) for v in w) / n
        out[i] = 0.0 if md == 0 else (x[i] - m[i]) / (0.015 * md)
    return out


def msum(x, n):
    return [NA if i < n - 1 or any(isna(v) for v in x[i - n + 1:i + 1]) else sum(x[i - n + 1:i + 1]) for i in range(len(x))]


def mfi(x, n):
    """Money flow over the last n price CHANGES (first value on bar n). The Pine
    listing would also count bar 0 (its change is na and na comparisons are false),
    one bar earlier; TA-Lib (cross-checked below) and the engine start on bar n.
    Which one TradingView's built-in plots on that single warm-up bar is unverified."""
    ch = change(x)
    upper = msum([NA if isna(c) else v * (0.0 if c <= 0 else s) for v, c, s in zip(V, ch, x)], n)
    lower = msum([NA if isna(c) else v * (0.0 if c >= 0 else s) for v, c, s in zip(V, ch, x)], n)
    return [NA if isna(u) or isna(lw) else (100.0 if lw == 0 else 100 - 100 / (1 + u / lw)) for u, lw in zip(upper, lower)]


def crossover(a, b, i):
    return i > 0 and not any(isna(v) for v in (a[i], b[i], a[i - 1], b[i - 1])) and a[i] > b[i] and a[i - 1] <= b[i - 1]


def crossunder(a, b, i):
    return i > 0 and not any(isna(v) for v in (a[i], b[i], a[i - 1], b[i - 1])) and a[i] < b[i] and a[i - 1] >= b[i - 1]


# ── broker emulator ─────────────────────────────────────────────────────────
class Trade:
    serial = 0

    def __init__(self, eid, bar, price, qty, comm):
        Trade.serial += 1
        self.key = Trade.serial
        self.eid, self.bar, self.price, self.qty = eid, bar, price, qty
        self.comm_left = comm


class Broker:
    def __init__(self, capital, qty_type="fixed", qty_value=1.0, comm_type="percent", comm_value=0.0,
                 slippage=0, pyramiding=1, poc=False, fill_assume=0):
        self.capital, self.qty_type, self.qty_value = capital, qty_type, qty_value
        self.comm_type, self.comm_value = comm_type, comm_value
        self.slip = slippage * TICK
        self.pyr = max(1, pyramiding)
        self.poc = poc
        self.fla = fill_assume * TICK
        self.trades = []          # open
        self.closed = []          # [entryBar, exitBar, entryPx, exitPx, qty, pnl, commission, entryId, exitId]
        self.net = 0.0
        self.orders = []          # pending entry/order/close orders (dicts)
        self.exits = []           # exit specs (dicts)
        self.brackets = {}        # (exit id, from_entry, id(trade)) -> {qty, active, best}
        self.done = set()
        self.seq = 0
        self.bar = 0

    # helpers
    def rp(self, p):
        if isna(p):
            return p
        return round(math.floor(p / TICK + 0.5) * TICK, 8)

    def comm(self, px, q):
        if self.comm_type == "percent":
            return px * q * self.comm_value / 100
        if self.comm_type == "cash_per_contract":
            return q * self.comm_value
        return self.comm_value

    def pos(self):
        return sum(t.qty for t in self.trades)

    def avg(self):
        q = self.pos()
        return sum(t.qty * t.price for t in self.trades) / q if q > 0 else NA

    def equity(self, px):
        return self.capital + self.net + sum((px - t.price) * t.qty - t.comm_left for t in self.trades)

    def default_qty(self, close):
        if self.qty_type == "fixed":
            return self.qty_value
        if self.qty_type == "cash":
            return self.qty_value / close
        return self.equity(close) * self.qty_value / 100 / close

    # script-side calls (bar i, at its close)
    def entry(self, eid, qty=None, limit=NA, stop=NA, oca=None):
        if len(self.trades) >= self.pyr:
            self.orders = [o for o in self.orders if not (o["kind"] == "entry" and o["id"] == eid)]
            return
        self._place("entry", eid, +1, qty, limit, stop, oca)

    def order(self, oid, side, qty):
        self._place("order", oid, side, qty, NA, NA, None)

    def _place(self, kind, oid, side, qty, limit, stop, oca):
        pct = qty is None and self.qty_type == "percent_of_equity"
        if qty is None:
            qty = self.default_qty(C[self.bar])
        self.orders = [o for o in self.orders if not (o["kind"] == kind and o["id"] == oid)]
        self.seq += 1
        self.orders.append(dict(kind=kind, id=oid, side=side, qty=qty, pct=pct, limit=self.rp(limit),
                                stop=self.rp(stop), stop_hit=False, oca=oca, seq=self.seq))

    def close(self, eid, comment="", immediately=False):
        if not any(eid in ("", t.eid) for t in self.trades):
            return
        o = dict(kind="close", id=eid, side=-1, comment=comment, limit=NA, stop=NA, seq=self.seq + 1)
        self.seq += 1
        if immediately:
            self._fill_close(o, C[self.bar])
            return
        self.orders = [x for x in self.orders if not (x["kind"] == "close" and x["id"] == eid)]
        self.orders.append(o)

    def short_entry(self, comment):
        self.close("", comment)

    def exit(self, xid, from_entry, qty=NA, qty_percent=NA, profit=NA, limit=NA, loss=NA, stop=NA,
             trail_price=NA, trail_points=NA, trail_offset=NA):
        spec = dict(id=xid, fe=from_entry, qty=qty, qp=qty_percent, profit=profit, limit=limit, loss=loss,
                    stop=stop, tp=trail_price, tpts=trail_points, toff=trail_offset)
        has_trail = not isna(trail_offset) and (not isna(trail_price) or not isna(trail_points))
        if all(isna(v) for v in (profit, limit, loss, stop)) and not has_trail:
            return
        self.exits = [x for x in self.exits if not (x["id"] == xid and x["fe"] == from_entry)] + [spec]
        for k, b in self.brackets.items():
            if b["spec"]["id"] == xid and b["spec"]["fe"] == from_entry:
                b["spec"] = spec

    def cancel(self, oid):
        self.orders = [o for o in self.orders if o["kind"] == "close" or o["id"] != oid]
        self.exits = [x for x in self.exits if x["id"] != oid]
        self.brackets = {k: b for k, b in self.brackets.items() if b["spec"]["id"] != oid}

    # fills
    def _open_trade(self, o, px, i):
        if o["side"] == -1:
            self._close_qty(list(self.trades), o["qty"], px, i, o["id"])
            return
        if o["kind"] == "entry" and len(self.trades) >= self.pyr:
            return
        q = o["qty"]
        cash = self.capital + self.net - sum(t.price * t.qty + t.comm_left for t in self.trades)
        if px * q + self.comm(px, q) > cash * (1 + 1e-9):
            if o["pct"] and cash > 0:
                q = cash / (px * (1 + self.comm_value / 100)) if self.comm_type == "percent" else NA
            else:
                return
        c = self.comm(px, q)
        self.trades.append(Trade(o["id"], i, px, q, c))
        if o.get("oca") and o["oca"][1] == "cancel":
            self.orders = [x for x in self.orders if not (x.get("oca") and x["oca"][0] == o["oca"][0])]

    def _fill_close(self, o, px):
        targets = [t for t in self.trades if o["id"] in ("", t.eid)]
        self._close_qty(targets, sum(t.qty for t in targets), px - self.slip, self.bar,
                        o["comment"] or o["id"] or "close")

    def _close_qty(self, trades, qty, px, i, exit_id):
        left = qty
        for t in trades:
            if left <= 1e-12 or t not in self.trades:
                continue
            q = min(left, t.qty)
            left -= q
            ec = self.comm(px, q)
            share = t.comm_left * q / t.qty
            pnl = (px - t.price) * q - ec - share
            t.comm_left -= share
            t.qty -= q
            self.net += pnl
            self.closed.append([t.bar, i, t.price, px, q, pnl, ec + share, t.eid, exit_id])
            if t.qty <= 1e-12 * max(1, q):
                self.trades.remove(t)
        if not self.trades:
            self.exits = []
            self.brackets = {}
            self.orders = [o for o in self.orders if o["kind"] != "close" and not (o["kind"] == "order" and o["side"] == -1)]

    def _sync(self):
        self.brackets = {k: b for k, b in self.brackets.items() if b["trade"] in self.trades}
        for t in self.trades:
            for s in self.exits:
                if s["fe"] not in ("", t.eid):
                    continue
                key = (s["id"], s["fe"], t.key)
                if key in self.brackets or key in self.done:
                    continue
                reserved = sum(b["qty"] for b in self.brackets.values() if b["trade"] is t)
                avail = t.qty - reserved
                if avail <= 1e-12:
                    continue
                want = s["qty"] if not isna(s["qty"]) else (t.qty * s["qp"] / 100 if not isna(s["qp"]) else avail)
                q = min(want, avail)
                if q > 1e-12:
                    self.brackets[key] = dict(spec=s, trade=t, qty=q, active=False, best=NA)

    def _levels(self, b):
        s, e = b["spec"], b["trade"].price

        def pick(absolute, ticks, lowest):
            frm = NA if isna(ticks) else e + (ticks if lowest else -ticks) * TICK
            if not isna(absolute) and not isna(frm):
                return min(absolute, frm) if lowest else max(absolute, frm)
            return frm if isna(absolute) else absolute
        lim = self.rp(pick(s["limit"], s["profit"], True))
        stp = self.rp(pick(s["stop"], s["loss"], False))
        trail = not isna(s["toff"]) and (not isna(s["tp"]) or not isna(s["tpts"]))
        act = self.rp(pick(s["tp"], s["tpts"], True)) if trail else NA
        return lim, stp, act, (s["toff"] * TICK if trail else NA)

    def on_open(self, i):
        self.bar = i
        if not self.poc:
            self._market(O[i], i)
        o, h, l, c = O[i], H[i], L[i], C[i]
        path = [o, h, l, c] if (h - o) < (o - l) else [o, l, h, c]
        self._segment(o, o, i)
        for a, b in zip(path, path[1:]):
            self._segment(a, b, i)

    def on_close(self, i):
        if self.poc:
            self._market(C[i], i)

    def _market(self, px, i):
        for o in sorted([o for o in self.orders if isna(o["limit"]) and isna(o["stop"])], key=lambda x: x["seq"]):
            if o not in self.orders:
                continue
            self.orders.remove(o)
            if o["kind"] == "close":
                self._fill_close(o, px)
            else:
                self._open_trade(o, px + self.slip if o["side"] == 1 else px - self.slip, i)

    def _segment(self, a, b, i):
        up = b >= a
        cur = a
        while True:
            self._sync()
            ev = []

            def reach(level, below):
                # below: triggers when price is at or under the level (buy limit, sell stop)
                if isna(level):
                    return NA
                if (cur <= level) if below else (cur >= level):
                    return cur
                if below and not up and level >= b:
                    return level
                if not below and up and level <= b:
                    return level
                return NA
            for o in self.orders:
                if isna(o["limit"]) and isna(o["stop"]):
                    continue
                buy = o["side"] == 1
                if not isna(o["stop"]) and not o["stop_hit"]:
                    at = reach(o["stop"], not buy)
                    if isna(at):
                        continue
                    if not isna(o["limit"]):
                        ev.append((abs(at - cur), o["seq"], at, ("stophit", o)))
                    else:
                        ev.append((abs(at - cur), o["seq"], at, ("fill", o, at + self.slip if buy else at - self.slip)))
                    continue
                trig = o["limit"] - self.fla if buy else o["limit"] + self.fla
                at = reach(trig, buy)
                if isna(at):
                    continue
                px = (min(cur, o["limit"]) if buy else max(cur, o["limit"])) if at == cur else o["limit"]
                ev.append((abs(at - cur), o["seq"], at, ("fill", o, px)))
            for key, br in self.brackets.items():
                lim, stp, act, off = self._levels(br)
                if not isna(lim):
                    at = reach(lim + self.fla, False)
                    if not isna(at):
                        ev.append((abs(at - cur), -1, at, ("exit", key, max(cur, lim) if at == cur else lim)))
                if not isna(stp):
                    at = reach(stp, True)
                    if not isna(at):
                        ev.append((abs(at - cur), -1, at, ("exit", key, at - self.slip)))
                if not isna(act):
                    if not br["active"]:
                        at = reach(act, False)
                        if not isna(at):
                            ev.append((abs(at - cur), -1, at, ("activate", key)))
                    else:
                        at = reach(self.rp(br["best"] - off), True)
                        if not isna(at):
                            ev.append((abs(at - cur), -1, at, ("exit", key, at - self.slip)))
            if not ev:
                break
            ev.sort(key=lambda e: (e[0], e[1]))
            _, _, at, act_ = ev[0]
            self._trail_best(max(cur, at))
            cur = at
            if act_[0] == "stophit":
                act_[1]["stop_hit"] = True
            elif act_[0] == "fill":
                o = act_[1]
                if o in self.orders:
                    self.orders.remove(o)
                    self._open_trade(o, act_[2], i)
            elif act_[0] == "activate":
                self.brackets[act_[1]]["active"] = True
                self.brackets[act_[1]]["best"] = at
            else:
                key = act_[1]
                br = self.brackets.pop(key)
                self.done.add(key)
                if br["trade"] in self.trades:
                    self._close_qty([br["trade"]], min(br["qty"], br["trade"].qty), act_[2], i, br["spec"]["id"])
        self._trail_best(max(cur, b))

    def _trail_best(self, hi):
        for br in self.brackets.values():
            if br["active"] and hi > br["best"]:
                br["best"] = hi


# ── the scripts ──────────────────────────────────────────────────────────────
def run_strategy(broker, logic):
    for i in range(N):
        broker.on_open(i)
        broker.bar = i
        logic(i)
        broker.on_close(i)
    return broker


def s01():
    f, s = ema(C, 9), ema(C, 21)
    b = Broker(10000, "percent_of_equity", 50, "percent", 0.1)
    eq = []

    def logic(i):
        if crossover(f, s, i):
            b.entry("Long")
        if crossunder(f, s, i):
            b.close("Long")
        eq.append(b.equity(C[i]))
    run_strategy(b, logic)
    return {"fast": f, "slow": s, "equity": eq}, b


def s02():
    f, s = sma(C, 10), sma(C, 30)
    b = Broker(100000, "fixed", 0.5, "cash_per_order", 2)
    pos = []

    def logic(i):
        if crossover(f, s, i):
            b.entry("Long")
        if crossunder(f, s, i):
            b.short_entry("Short")
        pos.append(b.pos())
    run_strategy(b, logic)
    return {"pos": pos}, b


def s03():
    r = rsi(C, 14)
    b = Broker(10000, "cash", 5000, "percent", 0.075)

    def logic(i):
        if crossover(r, [30.0] * N, i) and b.pos() == 0:
            b.entry("Long")
            b.exit("TP/SL", "Long", stop=C[i] * (1 - 0.03), limit=C[i] * (1 + 0.06))
        if crossunder(r, [70.0] * N, i):
            b.close("Long", "RSI overbought")
    run_strategy(b, logic)
    return {"rsi": r}, b


def s04():
    r = rsi(C, 14)
    b = Broker(50000, "fixed", 0.2, "percent", 0.04, slippage=3)

    def logic(i):
        if not isna(r[i]) and r[i] < 35 and b.pos() == 0:
            b.entry("Buy")
        b.exit("Exit", "Buy", profit=150000, loss=100000)
    run_strategy(b, logic)
    return {"rsi": r}, b


def bb(x, n, mult):
    basis = sma(x, n)
    sd = stdev(x, n)
    up = [NA if isna(m) else m + mult * d for m, d in zip(basis, sd)]
    lo = [NA if isna(m) else m - mult * d for m, d in zip(basis, sd)]
    return basis, up, lo


def s05():
    basis, up, _ = bb(C, 20, 2)
    b = Broker(20000, "percent_of_equity", 30, "percent", 0.1)

    def logic(i):
        if b.pos() == 0 and not isna(basis[i]) and C[i] > basis[i]:
            b.entry("BB Long", stop=up[i])
        else:
            b.cancel("BB Long")
        if not isna(basis[i]) and C[i] < basis[i]:
            b.close("BB Long")
    run_strategy(b, logic)
    return {"basis": basis, "upper": up}, b


def s06():
    st, d = supertrend(3.0, 10)
    ch = change([float(v) for v in d])
    b = Broker(10000, "percent_of_equity", 50, "cash_per_order", 1.5)

    def logic(i):
        if not isna(ch[i]) and ch[i] < 0:
            b.entry("ST Long")
        if not isna(ch[i]) and ch[i] > 0:
            b.close("ST Long")
    run_strategy(b, logic)
    return {"st": st}, b


def s07():
    m, s, _ = macd(C, 12, 26, 9)
    b = Broker(10000, "percent_of_equity", 100, "percent", 0.05)

    def logic(i):
        if crossover(m, s, i) and m[i] < 0:
            b.entry("MACD Long")
        b.exit("Trail", "MACD Long", trail_points=80000, trail_offset=40000, loss=150000)
        if crossunder(m, s, i) and m[i] > 0:
            b.close("MACD Long")
    run_strategy(b, logic)
    return {"macd": m}, b


def s08():
    a = atr(14)
    e = ema(C, 50)
    b = Broker(25000, comm_type="cash_per_contract", comm_value=3)

    def logic(i):
        if i > 0 and not isna(e[i - 1]) and C[i] > e[i] and C[i - 1] <= e[i - 1] and b.pos() == 0:
            dist = a[i] * 2
            b.entry("ATR Long", qty=250 / dist)
            b.exit("ATR Exit", "ATR Long", stop=C[i] - dist, limit=C[i] + dist * 3)
    run_strategy(b, logic)
    return {"atr": a, "ema50": e}, b


def s09():
    s = sma(C, 50)
    b = Broker(30000, "cash", 3000, "percent", 0.1, pyramiding=3)
    opn, avg = [], []

    def logic(i):
        dip = i >= 2 and not isna(s[i]) and C[i] < C[i - 1] and C[i - 1] < C[i - 2] and C[i] > s[i]
        if dip:
            b.entry("Dip")
        if b.trades and i - b.trades[0].bar >= 12:
            b.close("", "time exit")
        opn.append(len(b.trades))
        avg.append(b.avg())
    run_strategy(b, logic)
    return {"open": opn, "avg": avg}, b


def s10():
    e = ema(C, 20)
    b = Broker(10000, "percent_of_equity", 90, "percent", 0.02)
    st = {"placed": None}

    def logic(i):
        if b.pos() == 0 and crossover(C, e, i):
            b.entry("PB", limit=e[i])
            st["placed"] = i
        if st["placed"] is not None and i - st["placed"] >= 5 and b.pos() == 0:
            b.cancel("PB")
            st["placed"] = None
        b.exit("PB TP", "PB", profit=200000, loss=120000)
    run_strategy(b, logic)
    return {"ema": e}, b


def s11():
    f, s = ema(C, 9), ema(C, 21)
    b = Broker(10000, "percent_of_equity", 50, "percent", 0.1, poc=True)
    pos = []

    def logic(i):
        if crossover(f, s, i):
            b.entry("Long")
        if crossunder(f, s, i):
            b.close("Long")
        pos.append(b.pos())
    for i in range(N):
        b.on_open(i)
        b.bar = i
        logic(i)
        b.on_close(i)
    return {"pos": pos}, b


def s12():
    f, s = ema(C, 12), ema(C, 26)
    a = atr(14)
    b = Broker(10000, "percent_of_equity", 50, "percent", 0.1)
    pos = []

    def logic(i):
        if crossover(f, s, i):
            b.entry("L")
        if b.pos() > 0:
            sl = b.avg() - a[i] * 1.5
            b.exit("TP1", "L", qty_percent=50, limit=b.avg() + a[i], stop=sl)
            b.exit("TP2", "L", limit=b.avg() + a[i] * 3, stop=sl)
        pos.append(b.pos())
    run_strategy(b, logic)
    return {"pos": pos}, b


def s13():
    r = rsi(C, 14)
    b = Broker(50000, comm_type="percent", comm_value=0.1)
    pos, net = [], []

    def logic(i):
        if not isna(r[i]) and r[i] < 40 and b.pos() < 0.3:
            b.order("buy", +1, 0.1)
        if not isna(r[i]) and r[i] > 60 and b.pos() > 0:
            b.order("sell", -1, 0.1)
        pos.append(b.pos())
        net.append(b.net)
    run_strategy(b, logic)
    return {"pos": pos, "net": net}, b


def s14():
    m = [NA if i < 10 else C[i] - C[i - 10] for i in range(N)]
    zero = [0.0] * N
    b = Broker(10000, "fixed", 0.05, "percent", 0.1, slippage=5)

    def logic(i):
        if crossover(m, zero, i):
            b.entry("Mom")
        if crossunder(m, zero, i):
            b.close("Mom", immediately=True)
    run_strategy(b, logic)
    return {"mom": m}, b


def s15():
    hi, lo = highest(H, 10), lowest(L, 10)
    b = Broker(10000, "fixed", 0.05, "percent", 0.1)

    def logic(i):
        if b.pos() == 0:
            b.entry("Breakout", stop=hi[i] + 100 if not isna(hi[i]) else NA, oca=("entry", "cancel"))
            b.entry("Pullback", limit=lo[i] - 100 if not isna(lo[i]) else NA, oca=("entry", "cancel"))
        b.exit("X1", "Breakout", profit=300000, loss=150000)
        b.exit("X2", "Pullback", profit=300000, loss=150000)
    run_strategy(b, logic)
    return {"hi": hi, "lo": lo}, b


def s16():
    hh = highest(H, 20)
    upper = [NA] + hh[:-1]
    b = Broker(10000, "percent_of_equity", 40, "percent", 0.1)
    pos = []

    def logic(i):
        if not isna(upper[i]) and C[i] > upper[i] and b.pos() == 0:
            b.entry("DC")
        if b.pos() > 0:
            b.exit("DC trail", "DC", trail_price=b.avg() * 1.02, trail_offset=100000, stop=b.avg() * 0.96)
        pos.append(b.pos())
    run_strategy(b, logic)
    return {"upper": upper, "pos": pos}, b


def s17():
    r = rsi(C, 14)
    k = sma(stoch(r, r, r, 14), 3)
    d = sma(k, 3)
    b = Broker(10000, "percent_of_equity", 25, "percent", 0.1)

    def logic(i):
        if crossover(k, d, i) and k[i] < 20:
            b.entry("SR")
        if crossunder(k, d, i) and k[i] > 80:
            b.close("SR")
    run_strategy(b, logic)
    return {"k": k, "d": d}, b


def s18():
    hh = highest(H, 5)
    b = Broker(10000, "fixed", 0.05, "percent", 0.1, fill_assume=2)

    def logic(i):
        if b.pos() == 0:
            b.entry("SL", stop=hh[i], limit=NA if isna(hh[i]) else hh[i] + 50)
        b.exit("SLX", "SL", profit=100000, loss=100000)
    run_strategy(b, logic)
    return {"hh": hh}, b


DAY = 86_400_000
H4 = 4 * 3_600_000


def daily():
    """Fold the 4h bars into UTC days; the last (incomplete) day is dropped, as the
    platform feeds only completed higher-timeframe bars."""
    days = []
    for i in range(N):
        d = T[i] // DAY
        if days and days[-1]["d"] == d:
            x = days[-1]
            x["h"] = max(x["h"], H[i]); x["l"] = min(x["l"], L[i]); x["c"] = C[i]; x["ct"] = T[i] + H4 - 1
        else:
            days.append({"d": d, "o": O[i], "h": H[i], "l": L[i], "c": C[i], "ct": T[i] + H4 - 1})
    return days[:-1]


def security(values, days):
    """request.security(lookahead_off) on history: the value of the last
    higher-timeframe bar that has closed by this chart bar's close."""
    out, k = [], -1
    for i in range(N):
        ct = T[i] + H4 - 1
        while k + 1 < len(days) and days[k + 1]["ct"] <= ct:
            k += 1
        out.append(NA if k < 0 else values[k])
    return out


def s19():
    days = daily()
    htf = security(ema([d["c"] for d in days], 10), days)
    f, s = ema(C, 8), ema(C, 21)
    b = Broker(10000, "percent_of_equity", 50, "percent", 0.1)

    def logic(i):
        if crossover(f, s, i) and not isna(htf[i]) and C[i] > htf[i]:
            b.entry("Trend")
            b.exit("Stop", "Trend", loss=200000)
        if crossunder(f, s, i):
            b.close("Trend")
    run_strategy(b, logic)
    return {"htf_ema": htf}, b



# ── R23 B2: generic long-only examples (MACD, channel, Keltner, slow stochastic,
# momentum, consecutive closes) ─────────────────────────────────────────────
def _pct50():
    return Broker(10000, "percent_of_equity", 50, "percent", 0.1)


def s20():
    m, sg, _ = macd(C, 12, 26, 9)
    b = _pct50()

    def logic(i):
        if crossover(m, sg, i):
            b.entry("MACD Long")
        if crossunder(m, sg, i):
            b.close("MACD Long")
    run_strategy(b, logic)
    return {"macd": m, "signal": sg}, b


def s21():
    up, lo = highest(H, 20), lowest(L, 20)
    b = _pct50()

    def logic(i):
        if b.pos() == 0 and not isna(up[i]):
            b.entry("Breakout", stop=up[i])
        b.exit("Channel Exit", "Breakout", stop=lo[i])
    run_strategy(b, logic)
    return {"upper": up, "lower": lo}, b


def s22():
    basis = ema(C, 20)
    a = atr(10)
    up = [NA if isna(x) or isna(y) else x + 2.0 * y for x, y in zip(basis, a)]
    b = _pct50()

    def logic(i):
        if crossover(C, up, i):
            b.entry("KC Long")
        if crossunder(C, basis, i):
            b.close("KC Long")
    run_strategy(b, logic)
    return {"basis": basis, "upper": up}, b


def s23():
    k = sma(stoch(C, H, L, 14), 3)
    d = sma(k, 3)
    b = _pct50()

    def logic(i):
        if crossover(k, d, i) and k[i] < 20:
            b.entry("Stoch Long")
        if crossunder(k, d, i) and k[i] > 80:
            b.close("Stoch Long")
    run_strategy(b, logic)
    return {"k": k, "d": d}, b


def s24():
    m0 = [NA if i < 12 else C[i] - C[i - 12] for i in range(N)]
    m1 = [NA if i < 1 or isna(m0[i]) or isna(m0[i - 1]) else m0[i] - m0[i - 1] for i in range(N)]
    b = _pct50()

    def logic(i):
        if not isna(m0[i]) and not isna(m1[i]) and m0[i] > 0 and m1[i] > 0:
            b.entry("Mom Long")
        if not isna(m0[i]) and not isna(m1[i]) and m0[i] < 0 and m1[i] < 0:
            b.close("Mom Long")
    run_strategy(b, logic)
    return {"mom": m0}, b


def s25():
    ups, downs = [], []
    b = _pct50()

    def logic(i):
        u = (ups[-1] + 1 if ups else 1) if i > 0 and C[i] > C[i - 1] else 0
        d = (downs[-1] + 1 if downs else 1) if i > 0 and C[i] < C[i - 1] else 0
        ups.append(float(u))
        downs.append(float(d))
        if u >= 3:
            b.entry("Up Long")
        if d >= 3:
            b.close("Up Long")
    run_strategy(b, logic)
    return {"ups": ups, "downs": downs}, b



def sar(start, inc, mx):
    """ta.sar as the Pine v5 reference manual lists it (bar_index 1 seed)."""
    out = [NA] * N
    result, max_min, acc, below = NA, NA, NA, False
    for i in range(N):
        first = False
        if i == 1:
            if C[1] > C[0]:
                below, max_min, result = True, H[1], L[0]
            else:
                below, max_min, result = False, L[1], H[0]
            first = True
            acc = start
        if isna(result):
            continue
        result = result + acc * (max_min - result)
        if below:
            if result > L[i]:
                first, below = True, False
                result = max(H[i], max_min)
                max_min, acc = L[i], start
        elif result < H[i]:
            first, below = True, True
            result = min(L[i], max_min)
            max_min, acc = H[i], start
        if not first:
            if below and H[i] > max_min:
                max_min, acc = H[i], min(acc + inc, mx)
            elif not below and L[i] < max_min:
                max_min, acc = L[i], min(acc + inc, mx)
        if below:
            result = min(result, L[i - 1])
            if i > 1:
                result = min(result, L[i - 2])
        else:
            result = max(result, H[i - 1])
            if i > 1:
                result = max(result, H[i - 2])
        out[i] = result
    return out


def s26():
    s = sar(0.02, 0.02, 0.2)
    b = _pct50()

    def logic(i):
        if crossover(C, s, i):
            b.entry("SAR Long")
        if crossunder(C, s, i):
            b.close("SAR Long")
    run_strategy(b, logic)
    return {"sar": s}, b


def indicators():
    out = {}
    out["i01_sma_ema"] = {"ema": ema(C, 9), "sma": sma(C, 21), "ema_hl2_50": ema(HL2, 50)}
    r = rsi(C, 14)
    out["i02_rsi"] = {"rsi": r, "rsi_ma": sma(r, 14)}
    m, s, h = macd(C, 12, 26, 9)
    out["i03_macd"] = {"macd": m, "signal": s, "hist": h}
    basis, up, lo = bb(C, 20, 2.0)
    out["i04_bollinger"] = {"basis": basis, "upper": up, "lower": lo,
                            "percent_b": [NA if isna(u) else (c - l_) / (u - l_) for c, u, l_ in zip(C, up, lo)],
                            "stdev": stdev(C, 20)}
    out["i05_atr_rma"] = {"atr": atr(14), "rma": rma(C, 10), "tr": tr(True), "wma": wma(C, 10)}
    k = sma(stoch(C, H, L, 14), 1)
    out["i06_stoch"] = {"k": k, "d": sma(k, 3)}
    st, d = supertrend(3.0, 10)
    out["i07_supertrend"] = {"up": [s_ if dd < 0 else NA for s_, dd in zip(st, d)],
                             "down": [NA if dd < 0 else s_ for s_, dd in zip(st, d)], "dir": [float(x) for x in d]}
    p, mi, adx = dmi(14, 14)
    out["i08_dmi"] = {"plus": p, "minus": mi, "adx": adx}
    out["i09_hma_vwma"] = {"hma": hma(C, 16), "vwma": vwma(C, 20), "cci": cci(HLC3, 20), "mfi": mfi(HLC3, 14),
                           "mom": [NA if i < 10 else C[i] - C[i - 10] for i in range(N)],
                           "roc": [NA if i < 9 else 100 * (C[i] - C[i - 9]) / C[i - 9] for i in range(N)]}
    hh, ll = highest(H, 20), lowest(L, 20)
    ups, downs, u_, d_ = [], [], 0, 0
    prev_hh = [NA] + hh[:-1]
    prev_ll = [NA] + ll[:-1]
    for i in range(N):
        if crossover(C, prev_hh, i):
            u_ += 1
        if crossunder(C, prev_ll, i):
            d_ += 1
        ups.append(float(u_))
        downs.append(float(d_))
    e9, e21 = ema(C, 9), ema(C, 21)
    since, last = [], None
    for i in range(N):
        if crossover(e9, e21, i):
            last = i
        since.append(NA if last is None else float(i - last))
    out["i10_donchian_cross"] = {"upper": hh, "lower": ll,
                                 "mid": [NA if isna(a) else (a + b_) / 2 for a, b_ in zip(hh, ll)],
                                 "ups": ups, "downs": downs, "since_cross": since, "chg3": change(C, 3)}
    mean20, sd20, my, streak = [], [], [], []
    prev = NA
    alpha = 2.0 / 11
    for i in range(N):
        w = C[max(0, i - 19):i + 1]
        if len(w) == 20:
            m_ = sum(w) / 20
            mean20.append(m_)
            sd20.append(math.sqrt(sum((v - m_) ** 2 for v in w) / 20))
        else:
            mean20.append(NA)
            sd20.append(NA)
        prev = C[i] if isna(prev) else alpha * C[i] + (1 - alpha) * prev
        my.append(prev)
        n = 0
        while n < 50 and n < i and C[i - n] > C[i - n - 1]:
            n += 1
        streak.append(float(n))
    out["i11_udt_arrays"] = {"mean20": mean20, "sd20": sd20, "my_ema": my, "up_streak": streak}
    arr = {"amax": [], "amin": [], "amedian": [], "aavg": [], "astdev": [], "sorted_first": [], "asum": [], "argmax": []}
    for i in range(N):
        w = list(reversed(C[max(0, i - 29):i + 1]))  # newest first (unshift)
        if len(w) < 30:
            for k_ in arr:
                arr[k_].append(NA)
            continue
        srt = sorted(w)
        mean = sum(w) / 30
        arr["amax"].append(max(w))
        arr["amin"].append(min(w))
        arr["amedian"].append((srt[14] + srt[15]) / 2)
        arr["aavg"].append(mean)
        arr["astdev"].append(math.sqrt(sum((v - mean) ** 2 for v in w) / 30))
        arr["sorted_first"].append(srt[0])
        arr["asum"].append(sum(w))
        arr["argmax"].append(float(w.index(max(w))))
    out["i12_arrays"] = arr
    out["m01_dema"] = {"DEMA": mk_dema(C, 10)}
    out["m02_kama"] = {"KAMA": mk_kama(C, 10, 2.0 / 3.0, 2.0 / 31.0)}
    out["m03_alma"] = {"ALMA": mk_alma(C, 50)}
    days = daily()
    out["i13_mtf_security"] = {
        "d_close": security([d["c"] for d in days], days),
        "d_high": security([d["h"] for d in days], days),
        "d_ema5": security(ema([d["c"] for d in days], 5), days),
        "new_day": [0.0 if i == 0 else (1.0 if T[i] // DAY != T[i - 1] // DAY else 0.0) for i in range(N)],
    }
    return out


# ── MIT corpus scripts (mihakralj/pinescript, MIT; scripts/m0*.pine), re-implemented
#    from their own Pine source ─────────────────────────────────────────────────
def mk_dema(src, period):
    a = 2.0 / (period + 1)
    beta = 1.0 - a
    warm, e, r1, r2 = True, 1.0, 0.0, 0.0
    out = []
    for x in src:
        r1 = a * (x - r1) + r1
        if warm:
            e *= beta
            c = 1.0 / (1.0 - e)
            e1 = c * r1
            r2 = a * (e1 - r2) + r2
            e2 = c * r2
            warm = e > 1e-10
        else:
            e1 = r1
            r2 = a * (e1 - r2) + r2
            e2 = r2
        out.append(2 * e1 - e2)
    return out


def mk_kama(src, period, fast_alpha, slow_alpha):
    state, out = NA, []
    for i, x in enumerate(src):
        change_val = abs(x - src[i - period]) if i >= period else NA
        vol = sum(abs(src[k] - src[k - 1]) for k in range(i - period + 1, i + 1)) if i >= period else NA
        er = change_val / vol if not isna(change_val) and not isna(vol) and vol != 0 else 0.0
        sc = (er * (fast_alpha - slow_alpha) + slow_alpha) ** 2
        state = x if isna(state) else state + sc * (x - state)
        out.append(state)
    return out


def mk_alma(src, period, offset=0.85, sigma=6.0):
    out = []
    for i, x in enumerate(src):
        p = min(i + 1, period)
        if p <= 1:
            out.append(x)
            continue
        m = (1.0 - offset) * (p - 1)
        s = p / sigma
        s2 = 2.0 * s * s
        num = den = 0.0
        for k in range(p):
            w = math.exp(-((k - m) ** 2) / s2)
            num += src[i - k] * w
            den += w
        out.append(num / den if den else x)
    return out


def cross_check_talib(ind):
    try:
        import numpy as np
        import talib
    except ImportError:
        print("TA-Lib not importable: cross-check skipped")
        return
    c, h, lo = np.array(C), np.array(H), np.array(L)

    def same(name, ours, theirs, tol=1e-8, start=0):
        for i in range(start, N):
            a, b_ = ours[i], float(theirs[i])
            if isna(a) and math.isnan(b_):
                continue
            if isna(a) or math.isnan(b_) or abs(a - b_) > tol * max(1.0, abs(b_)):
                raise SystemExit(f"cross-check {name} differs at bar {i}: ours {a} talib {b_}")
        print(f"cross-check {name}: matches TA-Lib")
    same("sma(21)", ind["i01_sma_ema"]["sma"], talib.SMA(c, 21))
    same("ema(9)", ind["i01_sma_ema"]["ema"], talib.EMA(c, 9))
    same("rsi(14)", ind["i02_rsi"]["rsi"], talib.RSI(c, 14))
    same("wma(10)", ind["i05_atr_rma"]["wma"], talib.WMA(c, 10))
    up, mid, low_ = talib.BBANDS(c, 20, 2, 2)
    same("bb upper", ind["i04_bollinger"]["upper"], up)
    # TA-Lib seeds ATR from bar 1 (no bar-0 TR); compare once both have converged.
    same("atr(14) (converged)", ind["i05_atr_rma"]["atr"], talib.ATR(h, lo, c, 14), tol=1e-6, start=200)
    m, s, hst = talib.MACD(c, 12, 26, 9)
    same("macd signal (converged)", ind["i03_macd"]["signal"], s, tol=1e-6, start=200)
    same("cci(20)", ind["i09_hma_vwma"]["cci"], talib.CCI(h, lo, c, 20), tol=1e-6)
    same("mom(10)", ind["i09_hma_vwma"]["mom"], talib.MOM(c, 10))
    same("mfi(14)", ind["i09_hma_vwma"]["mfi"], talib.MFI(h, lo, c, np.array(V), 14), tol=1e-6)


def clean(v):
    if isinstance(v, (int, float)) and not isna(v):
        return float(f"{float(v):.12g}")
    return None


def main():
    ind = indicators()
    cross_check_talib(ind)
    result = {}
    for name, series in ind.items():
        result[name] = {"plots": {k: [clean(x) for x in v] for k, v in series.items()}}
    strategies = {
        "s01_ema_cross": s01, "s02_sma_cross_longshort": s02, "s03_rsi_sl_tp": s03, "s04_rsi_ticks": s04,
        "s05_bb_breakout_stop": s05, "s06_supertrend": s06, "s07_macd_trail": s07, "s08_atr_sizing": s08,
        "s09_pyramiding": s09, "s10_limit_entry_cancel": s10, "s11_poc_ema_cross": s11, "s12_partial_tp": s12,
        "s13_order_buy_sell": s13, "s14_close_immediately_slippage": s14, "s15_oca_breakout": s15,
        "s16_trail_price": s16, "s17_stoch_rsi": s17, "s18_stop_limit_entry": s18, "s19_mtf_trend_filter": s19,
        "s20_macd_cross": s20, "s21_channel_breakout": s21, "s22_keltner_breakout": s22,
        "s23_stochastic_slow": s23, "s24_momentum": s24, "s25_consecutive_up": s25,
        "s26_parabolic_sar": s26,
    }
    for name, fn in strategies.items():
        plots, b = fn()
        result[name] = {
            "plots": {k: [clean(x) for x in v] for k, v in plots.items()},
            "trades": [[t[0], t[1], clean(t[2]), clean(t[3]), clean(t[4]), clean(t[5]), clean(t[6]), t[7], t[8]]
                       for t in b.closed],
        }
        print(f"{name}: {len(b.closed)} closed trades, net {b.net:.2f}")
    (HERE / "expected.json").write_text(json.dumps(result, separators=(",", ":")))


if __name__ == "__main__":
    main()
