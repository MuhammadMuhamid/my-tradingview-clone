# MSB + VWAP + pivots: research (17 Nov 2024 to 17 Nov 2026)

Strategy key `msb_sr`, code in `platform/backend/src/engine/strategies/msb_sr/`. 25 coins (`coins.txt`),
1000 USDT per trade, 0.1% fee per side. Year 1 picks settings; year 2 checks them.

## Rules

- Entry: a bullish MSB on 15m (ZigZag 5 or 10), then a 15m close above the session VWAP and the 50 EMA,
  on the MSB candle or within 8 candles. Optionally only after a validated support test: a 15m, 1h or 4h
  pivot support (pivot length 15) that held one earlier test and was never closed below, tested within 8
  hours before the MSB.
- Targets by the 15m 200 EMA at entry. Below: 80% at 2%, 20% at 3%. Above: 75% at 3%, 25% at 5%. Or the
  closest / second-closest daily Fibonacci pivot (at least 0.5% away), or whichever is nearer.
- Stop: 0.5% below VWAP, 50 EMA, the lower of the two, the closest daily pivot or the last swing low; MSB
  line − 1 ATR; or 1.5 ATR below entry. Moves to entry after TP1.
- Fills: each setting was run twice. "candle close": a touched target or stop fills at that 15m close,
  as the live Bot executes today. "limit price": it fills at the order price.

## Result

**None of the 672 runs made money in either year.**

| | Year 1 | Year 2 |
|---|---:|---:|
| Smallest loss in both years (ZZ10, confirmed, after support test, close above VWAP+EMA on the MSB candle, pivot targets, stop 0.5% below closest daily pivot, candle-close fills) | −4.7% | −4.9% |
| Best of year 1 (ZZ10, early, after support test, within 8 candles, fixed % targets, stop 0.5% below lower of VWAP / 50 EMA) | −1.7% | −19.7% |

Average over all other choices (candle-close fills, year 1 / year 2):

| Choice | |
|---|---|
| After a support test vs every MSB | −9.9 / −16.2 vs −43.5 / −60.0 |
| ZigZag 10 vs 5 | −17.1 / −28.1 vs −36.3 / −48.1 |
| Close above VWAP+EMA on the MSB candle vs within 8 | −24.5 / −33.9 vs −29.0 / −42.3 |
| Targets: fixed %, pivots, nearer | −25.7 / −39.3, −27.6 / −38.3, −26.9 / −36.7 |
| Stops | all between −25.8 and −28.4 in year 1 |
| Exact-price fills instead of candle close | about 1 to 2 points worse |

The best settings win 45–50% of trades, but the average win (about 1.2–1.4% after fees) is smaller than
the average loss (about 2%), so the strategy loses about 0.3–0.4% per trade.

## Entry at the support itself (no MSB)

144 more settings (candle-close fills): buy at the close of the 15m candle on which a validated support
test completes. Support timeframes 15m+1h+4h or 1h+4h × 1 or 2 earlier tests × confirmation (none, green
candle, close above VWAP) × the three target types × 4 stops (0.5% below the support, support − 1 ATR,
1.5 ATR below entry, 0.5% below the closest daily pivot).

**Still none profitable, but the losses are the smallest of any version tested.**

| | Year 1 | Year 2 |
|---|---:|---:|
| Smallest loss in both years: at support, 1h+4h, 2 earlier tests, close above VWAP, nearer target, 1.5 ATR stop | −3.0% | −2.9% |
| Best MSB version (for comparison) | −4.7% | −4.9% |

Average over all other choices (year 1 / year 2):

| Choice | |
|---|---|
| Close above VWAP vs green candle vs none | −6.5 / −5.6 vs −25.8 / −22.9 vs −37.5 / −32.6 |
| 1h+4h supports vs 15m+1h+4h | −12.9 / −10.1 vs −33.7 / −30.7 |
| 2 earlier tests vs 1 | −17.1 / −15.9 vs −29.4 / −24.9 |
| Stops | −19.2 to −24.8 in year 1; the closest-pivot stop is best |

Each stricter filter cut the loss, which points at stronger supports (4h only, 3+ tests) as the next test.

## Stronger supports: 4h only, 3 earlier tests

108 more settings (`--grid strong`): 4h-only supports with 2 or 3 earlier tests, and 1h+4h with 3.

**Close to breakeven, still not profitable in both years.** 3 settings made a little money in year 2
(best +0.15%) but lost in year 1.

| | Year 1 | Year 2 | Trades / year |
|---|---:|---:|---:|
| Smallest loss in both years: 4h only, 3 earlier tests, green candle, pivot targets, support − 1 ATR stop | −0.45% | −0.44% | 75 / 94 |
| 4h only, 2 earlier tests, close above VWAP, pivot targets, stop 0.5% below closest pivot | −0.26% | −0.82% | 124 / 131 |

Average with the close-above-VWAP confirmation (year 1 / year 2, trades per year):

| Supports | |
|---|---|
| 15m+1h+4h, 1 earlier test | −8.4 / −7.7, ~790 trades |
| 1h+4h, 2 earlier tests | −4.8 / −4.2, ~320 |
| 1h+4h, 3 earlier tests | −3.2 / −2.1, ~190 |
| 4h only, 2 earlier tests | −1.0 / −1.9, ~130 |
| 4h only, 3 earlier tests | −1.1 / −0.8, ~70 |

With 65–160 trades a year across 25 coins (3–6 per coin), results this close to zero cannot be told
apart from zero: the strategy is near breakeven, not shown to have an edge.
