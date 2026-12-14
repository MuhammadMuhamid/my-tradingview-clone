# Resource Budget — MTF Indicator Suite

Both scripts compile in the Pine Editor with **zero errors and zero warnings** (Pine v6),
and both run together on one chart. Verified on BINANCE:ZECUSDT, 2026-08-27/28.

## Caps (verified against current documentation)

| Resource | Cap | Source |
|---|---|---|
| Unique `request.*()` executions | **40** non-professional plan; **64** on Professional (Expert/Ultimate) for v6 | TradingView support: "The script executes too many unique `request.*()` function calls" |
| Plot outputs (`plot`, `plotshape`, `plotchar`, `fill`, `hline`, `bgcolor`, `barcolor`, `alertcondition`) | **64** per script | TradingView Pine limitations |
| `max_lines_count` / `max_labels_count` / `max_boxes_count` | **500** each (default 50) | TradingView Pine limitations |
| `max_polylines_count` | 100 | TradingView Pine limitations |
| Compiled tokens | ~100,000 (1,000,000 including imported libraries) | Pine limits reference |
| Indicators per chart | **2** on the account's Basic plan | observed directly ("You've applied 2 indicators — the maximum available on your plan") |

Uniqueness rule: a request is unique per **(context, expression, scope)**, and the limit counts
calls *executed*, not compiled call sites. One call site looping over 3 timeframes costs **3**.

## Script A — `mtf_overlay_suite.pine` (1300 lines)

| Resource | Cap | Compiled sites | Worst case executed | % of cap |
|---|---|---|---|---|
| `request.security()` | 40 | 16 | **21** | 53% |
| Plot outputs | 64 | 25 plot + 6 plotshape + 10 fill = **41** | 41 | 64% |
| lines | 500 | — | **~254** | 51% |
| labels | 500 | — | **~212** | 42% |
| boxes | 500 | — | **~30** | 6% |
| `alertcondition` | — | 0 (two `alert()` calls instead) | — | — |
| `lookahead_on` | — | **1** (Pivot Points only, audited) | — | — |

Worst-case requests: 8 MA slots + 3 Supertrend + 1 VWAP + 1 Pivots + 3 S&R timeframes
+ 3 Trendlines timeframes + 1 Bollinger + 1 Auto fib = **21**. The three S&R requests are
now issued unconditionally at global scope, so S&R costs 3 whether or not all three
timeframe slots are ticked; the total is unchanged because 21 was already the worst case.

VWAP costs 10 plot outputs (line + 3 band pairs + 3 fills) and 1 request. The built-in's
Earnings / Dividends / Splits anchors were dropped: each is a separate `request.*()` call,
three more against the 40-call budget, and none fire on a crypto symbol.

### Drawing objects — MEASURED, not projected

The debug table (Engine → "Show drawing-object debug table") with **every module enabled** on a
1H chart, all at default caps:

| Module | lines | labels | boxes | cap |
|---|---|---|---|---|
| Pivots | 33 | 33 | 0 | 330/330/0 (30 sets) |
| S&R | 8 | 40 | 0 | 8/40/8 |
| Trendlines | 30 | 0 | 0 | 30/0/0 |
| Auto fib | 7 | 7 | 0 | 7/7/0 |
| **TOTAL** | **78** | **80** | **0** | **500 each** |

Auto Fib's cap rose to **12 lines / 11 labels** when the ZigZag anchor landed (2026-08-28): the
module now draws the built-in's 11 default levels plus the dashed zigzag leg, where the earlier
swing-anchored version drew 7. Measured total with everything on becomes **83 / 84 / 0** — still
17% of each pool. The module also creates up to 10 `linefill` objects between adjacent levels;
linefills are tied to their lines rather than to the 500-object pools, and the module deletes and
rebuilds its own on each redraw.

16% of the line pool and 16% of the label pool with everything on. Every module sits exactly at
its own cap, which is the eviction working rather than overflowing. Worst case with every input
cap maxed is bounded by design at ~254 / 212 / 30 — still under 500 on all three pools.

## Execution-time budget — the limit that actually bit

TradingView caps a script at **20 seconds of execution** and raises `RE10110` past it. This
is not in the documented limits table; it was found empirically, and the full message is
"The script takes too long to execute. The time limit is 20 seconds. To increase this
limit, upgrade your plan."

Widening S&R history to a month (3000 bars) hit it. The cost was not detection — that is a
handful of comparisons per bar — but the render cycle, which deleted and rebuilt every zone
on every confirmed bar, each rebuild walking a 5000-entry bar list in `srFindTime()` and an
O(n^2) overlap scan. S&R now **detects on every bar and draws once on the last bar**. Every
zone is placed with `xloc.bar_time`, so the picture is identical; only the number of times it
is built changed. Alerts are unaffected — `srRender()` only reports a break or retest stamped
on the current bar, and `barstate.islast` is true on every realtime tick.

Pivot Points history (30 sets) does not have this problem: it draws only when the pivot
period changes.

## Script B — `mtf_oscillator_suite.pine` (667 lines)

Rewritten 2026-09-26: ADX and VFI removed, all normalisation removed, trendlines and S/R
split into separate per-slot toggles.

| Resource | Cap | Compiled sites | Worst case executed | % of cap |
|---|---|---|---|---|
| `request.security()` | 40 | 4 | **4** | 10% |
| Plot outputs | 64 | 15 plot + 8 plotshape + 2 fill | **~43** | 67% |
| lines | 500 | — | **480** (4 slots x 120 cap) | 96% |
| labels | 500 | — | **480** | 96% |
| boxes | 500 | — | 0 | 0% |
| `lookahead_on` | — | **0** | — | — |

Four requests: RSI 1, RSI 2, MACD 1, MACD 2 — one per slot, each on its own timeframe.

Plot accounting, since it is the tightest number here: a plot whose colour is NOT a
compile-time constant costs two outputs. The eight pivot markers therefore use literal
hex colours rather than the S/R colour inputs — as inputs they would have cost 32 outputs
between them and pushed the script over 64 (RE10140).

The trendline/S-R pools are the other tight spot: four slots x (20 trendlines + 10 S/R
levels) by default, and the per-slot caps go to 60 + 60. That worst case is 480 lines
against 500, which is why seven of the eight structure toggles ship off.

## Plan constraint

Script A and Script B together consume the entire 2-indicator allowance of the Basic plan. No
other indicator can share the chart with them.


## Per-chart indicator slots — read this before splitting panes

The account's plan allows **2 indicators per chart**. A separate pane costs a separate
indicator, so the pane layout you can actually run is:

| Layout | Slots used | Fits in 2? |
|---|---|---|
| Overlay suite + all four oscillators in one pane | 2 | yes |
| Overlay suite + MACD alone in its own pane | 2 | yes |
| MACD pane + RSI pane, no overlay suite | 2 | yes |
| Overlay suite + MACD pane + RSI pane | 3 | **no** |

Each extra pane is one more copy of the oscillator script with "Show" set to a single
module.
