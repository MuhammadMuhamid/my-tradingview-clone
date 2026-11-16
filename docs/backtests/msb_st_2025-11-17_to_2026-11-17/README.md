# MSB + 4h Supertrend — first backtest (17 Nov 2025 to 17 Nov 2026)

Strategy key `msb_st`, code in `platform/backend/src/engine/strategies/msb_st/`.

## Rules as tested

| Rule | Setting |
|---|---|
| Chart | 15m, long only, spot |
| Entry | Bullish market structure break (EmreKb MSB-OB, Fib factor 0.33), order at the bar's close, filled at the next bar's open |
| Filter | 4h Supertrend (ATR 10, multiplier 3) green, using closed 4h bars only |
| Stop | 50 EMA on 15m. Two readings tested: a stop order that follows the EMA (`stop_order/`), and an exit after a 15m close below it (`close_below/`) |
| TP1 | 50% of the position at +2.5% from the fill |
| TP2 | The other 50% exits when a 15m bar closes below the 21 EMA (only after TP1; before that only the 50 EMA stop applies) |
| System 1 / 2 | ZigZag length 20 / 10 |
| Size | 1000 USDT on every signal, each coin on its own, no compounding |
| Costs | 0.1% fee per side, no extra slippage. A touched stop or target fills at that 15m bar's close, which is how the live Bot executes |
| Coins | All 39 in the Main Watchlist (`coins.txt`) |

## Results (all 39 coins)

| | Stop order on 50 EMA | Close below 50 EMA |
|---|---|---|
| **System 1, ZigZag 20** | −4.2% total, 8 of 39 coins profitable, 987 trades, 26% win | −3.9% total, 6 of 39 profitable |
| **System 2, ZigZag 10** | −12.6% total, 7 of 39 coins profitable, 2352 trades, 28% win | −10.8% total, 8 of 39 profitable |

"Total" is net profit across all coins as a percentage of the 39 × 1000 USDT staked.

## What the numbers say

- TP1 is reached on only about 1 trade in 5 (about 16% for ZigZag 20 and 19% for ZigZag 10). Most trades end at the 50 EMA stop before +2.5%. At a bullish break the 50 EMA is usually close below price, so the stop is tight and noise hits it.
- When TP1 is hit the trade pays well: TP1 plus the 21 EMA runner bring in about +3,800 USDT (ZigZag 20). The many small stop-outs cost about −5,400 USDT.
- ZigZag 10 fires about 2.4 times as often and loses about three times as much. The extra breaks are mostly noise.
- This year was a falling market: 33 of 39 coins lost more than 10% (up to 84%) buy and hold. The 4h filter kept losses small, but did not turn them into profit.

## Files

- `*/summary.md`: per-coin tables for both systems
- `*/per_coin.csv`: the same, machine-readable
- `*/trades.csv`: every exit leg (TP1 and the runner are separate rows)

Re-run (from `platform/backend`, takes about 5 minutes the first time and seconds once candles are cached):

```bash
node --import tsx scripts/backtest_msb_st.ts --coins-file ../../docs/backtests/msb_st_2025-11-17_to_2026-11-17/coins.txt --from 2025-11-17 --to 2026-11-17 --sl-mode stop
```
