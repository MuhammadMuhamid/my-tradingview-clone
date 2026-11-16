# MSB + 4h Supertrend: which TP and SL work best?

1,296 complete versions of the strategy were tested on the 25-coin list (`coins.txt`) over two years,
with 1000 USDT per trade and a 0.1% fee per side. `all_settings.csv` has every one.

- **Year 1 (17 Nov 2024 to 17 Nov 2025)**: used to choose the best settings.
- **Year 2 (17 Nov 2025 to 17 Nov 2026)**: used only to check them. The settings never saw it.

## What was varied

| Part | Options |
|---|---|
| ZigZag length | 10, 20 |
| Entry timing | confirmed (the bar the indicator flips to bullish) · early (first 15m close above the level the flip needs) · early + 4h Supertrend read from the forming candle |
| Extra filter | none · 15m close above the 50 EMA |
| Stop | 50 EMA · 50 EMA − 1 / 2 ATR · MSB line · MSB line − 0.5 / 1 ATR · fixed 2% / 3% / 5% |
| Take profit | +1.5%, +2.5%, +4%, +6%, either all out there, or 50% there and the rest trailing the 21 or the 50 EMA |

## Result

**No setting made money in both years.** 14 were profitable in year 1, and one in year 2
(+0.4%, a setting that lost 11.7% in year 1). None of the 14 year-1 winners made money in year 2.

| Choice | Year 1 | Year 2 |
|---|---:|---:|
| Best of year 1: ZZ20, early + live 4h, 3% stop, all out at +2.5% | +4.8% | −10.9% |
| Smallest loss across both years: ZZ20, early, MSB line − 1 ATR, 50% at +2.5% + rest on the 50 EMA | −3.6% | −2.2% |
| First version: ZZ20, confirmed, 50 EMA stop, 50% at +2.5% + rest on the 21 EMA | −8.3% | −5.0% |

Effect of each choice, averaged over all the others (year 1 / year 2 net %):

| | |
|---|---|
| ZigZag 20 vs 10 | −6.3 / −6.5 vs −11.3 / −15.8: **20 is clearly better** |
| Stop | MSB line −7.7 / −9.4 is best; fixed 5% −12.8 / −13.0 and 50 EMA − 2 ATR are worst |
| TP level | +2.5% −7.0 / −11.1 and +1.5% −8.5 / −10.7 are best; +6% is worst |
| TP style | 50% + rest on the 50 EMA −8.7 / −9.9 beats all out and the 21 EMA trail |
| 50 EMA entry filter | small help (about +0.5 to +1 point) |
| Entry timing | no consistent winner: early is better in year 1, confirmed in year 2 |

## Conclusion

Changing TP and SL moves the loss around but does not create a profit. The entry signal (MSB with the 4h
Supertrend) has no edge after fees on these coins in these two years, both of which were falling markets.
If it is used, the least bad configuration is ZigZag 20, early entry, stop at the MSB line − 1 ATR, and 50%
at +2.5% with the rest trailing the 50 EMA.

Re-run from `platform/backend`:

```bash
node --import tsx scripts/research_msb_st.ts --coins-file ../../docs/backtests/msb_st_tp_sl_research/coins.txt
```
