# MSB + 4h Supertrend: wider stops, 25 coins

The same strategy as `../msb_st_2025-11-17_to_2026-11-17/`, run on the 25-coin list
(`coins.txt`) with seven stop settings. Each folder name is `<sl_mode>_<ATR multiplier>`.

| Stop | What it is |
|---|---|
| `stop_0` | Stop order on the 50 EMA, moving with it (the first test) |
| `ema_atr_X` | Stop order at 50 EMA − X × ATR(14), moving with the EMA |
| `msb_line_X` | Fixed stop at the broken MSB level − X × ATR(14), set at entry |

Everything else is unchanged: TP1 takes 50% at +2.5%, the rest exits on a 15m close below the 21 EMA,
1000 USDT per trade, 0.1% fee per side.

## Last year, 17 Nov 2025 to 17 Nov 2026 (25 coins, 25,000 USDT staked)

| Stop | ZigZag 20: net | coins up | trades | win % | ZigZag 10: net | coins up | trades | win % |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| 50 EMA (first test) | −5.0% | 3 | 624 | 25 | −12.4% | 3 | 1469 | 27 |
| 50 EMA − 0.5 ATR | −8.6% | 2 | 816 | 24 | −15.7% | 3 | 1759 | 28 |
| 50 EMA − 1 ATR | −8.7% | 3 | 953 | 28 | −15.1% | 4 | 1971 | 30 |
| 50 EMA − 2 ATR | −8.9% | 5 | 1083 | 35 | −15.4% | 8 | 2146 | 37 |
| MSB line | −5.8% | 10 | 701 | 49 | **−5.6%** | 7 | 1213 | 39 |
| MSB line − 0.5 ATR | −7.2% | 9 | 752 | 49 | −6.9% | 9 | 1422 | 39 |
| MSB line − 1 ATR | −7.4% | 9 | 811 | 49 | −9.0% | 6 | 1611 | 39 |

## Year before, 17 Nov 2024 to 17 Nov 2025 (24 coins; NIGHT was not listed yet)

| Stop | ZigZag 20: net | coins up | ZigZag 10: net | coins up |
|---|---:|---:|---:|---:|
| 50 EMA | −8.3% | 1 | −9.8% | 5 |
| 50 EMA − 1 ATR | −10.0% | 4 | −11.7% | 6 |
| MSB line | **−4.0%** | 9 | −10.1% | 5 |

The median coin lost 57% buy and hold that year, so both years tested were falling markets for this list.

## What changed with a wider stop

- **The MSB-line stop is the best of the wider stops.** Win rate roughly doubles, to 49% on ZigZag 20, and ZigZag 10 loses less than half as much. It is still negative in both years.
- **50 EMA − ATR is worse than the plain 50 EMA.** Trade count goes up, not down, because signals that closed below the 50 EMA were skipped before and are now taken. Those extra trades are mostly losers.
- **Every setup loses about 1 to 2.5 USDT per 1000 USDT trade.** The two fees cost 2 USDT, so before fees the entry has about zero edge on these coins in these two years. Changing the stop moves the loss around but does not create an edge.

## Adding "15m close above the 50 EMA" to the entry

`above_ema/` reruns the wider stops with `entry_above_ema` on: a break only counts if its 15m bar
closes above the 50 EMA as well as the 4h Supertrend being green. In each cell, the first number is with
the filter and the number in brackets is the same stop without it.

| Stop | Last year, ZigZag 20 | Last year, ZigZag 10 | Year before, ZigZag 20 | Year before, ZigZag 10 |
|---|---:|---:|---:|---:|
| 50 EMA − 1 ATR | −6.4% (−8.7%) | −11.0% (−15.1%) | −8.4% (−10.0%) | −9.3% (−11.7%) |
| 50 EMA − 2 ATR | −6.2% (−8.9%) | −9.1% (−15.4%) | −9.1% | −13.0% |
| MSB line | −7.3% (−5.8%) | **−5.0%** (−5.6%) | **−4.0%** (−4.0%) | −10.0% (−10.1%) |
| MSB line − 0.5 ATR | −8.7% (−7.2%) | −5.4% (−6.9%) | −4.4% | −12.5% |
| MSB line − 1 ATR | −8.4% (−7.4%) | −6.3% (−9.0%) | −4.4% | −16.3% |

- The filter helps the `50 EMA − ATR` stops. It removes the breaks that closed below the 50 EMA, which
  were mostly losers, and cuts their loss by a quarter to two fifths.
- It does little for the MSB-line stop. It slightly helps ZigZag 10 and hurts ZigZag 20 last year.
- Nothing is profitable in either year. Losses are still 1 to 4 USDT per 1000 USDT trade, about the
  same as the 2 USDT that fees cost.
