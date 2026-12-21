# Indicator & strategy compatibility ledger

R25 COMPAT, 2026-12-21; R26-D1 updates 2026-12-21 (MA default, +DI/−DI warm-up, Pivot Auto, calendar pivot alerts, library strategy titles, tester fill help — §E-1…6). The authority for what each built-in computes, how it trades, and how far that has been checked against its documented reference definition. Owner rule (R25 §2): no silently simplified implementations, different default periods, arbitrary thresholds or different formulas; no parity claims for proprietary or undocumented calculations.

**Scope of any "TradingView" or "Pine" statement here.** It is a per-row claim, backed by the row's evidence, about one study or strategy definition. There is no blanket Pine or TradingView parity: the Pine interpreter implements the subset of Pine v5/v6 its tests cover, the native engine's broker deliberately fills differently from TradingView's (§B2, §E-6), and rows marked *Checked against definition* or *Not independently verified* carry no numeric claim.

**Verification status legend**

- **Verified numerically.** Every bar matches an independent implementation of the published definition on identical real candles, na/warm-up positions included, within 1e-9 relative. Some rows also match a TradingView chart-model read-out.
- **Checked against definition (not numerically).** The code was compared with the reference formula or script, but no independent number was produced.
- **Not independently verified numerically.** Implemented from a published definition, with self-consistency and unit tests only.
- **Differs.** It knowingly departs from the reference; the row says how.
- **Not available.**

**Sources of the requested list**
- `platform/indicators.rtf`, `platform/indicators2.rtf` and `platform/screener.rtf`: the owner's reference Pine scripts.
- The chart's built-in catalogue (`frontend/lib/native/catalog.ts`, 220 studies; see the appendix).
- The shipped Pine library (`backend/src/pine/library.ts`: 8 community and owner indicators, 13 platform strategies, and the MIT mihakralj set).
- The 5 native engine strategies (`backend/src/engine/strategies/*`).
- Prior requirements P-24…P-37 in `C/R25/LEDGER_PRIOR_REQUIREMENTS.md`.

**Fixture for every numeric check:** `frontend/tests/fixtures/binance-btcusdt-4h.json`. It holds 2,000 real Binance BTCUSDT 4h klines, 2025-10-14 20:00 → 2026-09-13 00:00 UTC, verified bar-for-bar against TradingView's chart model (`tradingViewNumericParity.test.ts`).

## A. Requested indicators

Common conventions for every native study (`frontend/lib/native/registry.ts`, `lib/ta/core.ts`). They follow the Pine v5 reference:
- **Smoothing.** EMA and RMA seed from the SMA of the first `length` values; na before that.
- **Bollinger deviation.** Population σ (`ta.stdev`).
- **True range.** `ta.tr` is na on bar 0 (no previous close); ATR uses `ta.tr(true)`, which takes high − low there. ADX/DMI uses `ta.tr` (R26-D1).
- **Missing data.** A gap is never filled or interpolated. A value whose window holds na is na. A zero range or zero volume gives na rather than ±∞.
- **Price source and timeframe.** A study computes on the chart's own bars at the chart timeframe. Pine-library scripts with `timeframe=""` likewise use the chart timeframe.
- **Warm-up.** The `warmup` declared per study is the lead-in for a windowed computation to equal a full-history computation (`nativeStudies.test.ts`). "Full history" studies (unbounded state) always compute over every loaded bar.

R25 measured max |difference| comes from `frontend/tests/r25IndicatorCompatibility.test.ts`. It runs the catalogue study with its defaults over all 2,000 bars against textbook formulas written in the test.

| Built-in (UI name) | Where in UI | Default inputs | Methodology (reference) | Default display | Warm-up / na | Status, measured difference |
|---|---|---|---|---|---|---|
| Moving Average (SMA / EMA / WMA / HMA / VWMA / DEMA / TEMA / RMA) — `ma` | Chart → Indicators → Moving averages (search "SMA", "EMA", "Moving Average Exponential" all find it) | maType=EMA, **length=9** (R26-D1; was 50), source=close | SMA = mean of last n; EMA α=2/(n+1) SMA-seeded | price pane, one line | na for first n−1 bars | **Verified numerically**: SMA 9/20/50/200 max abs 3.2e-10 (float sum order), EMA 9/20/50/200 0.0, default EMA 9 0.0; hand fixture in `r26IndicatorDefaults.test.ts`; TradingView read-out parity EMA 21/50/100/200. Default length 9 = TradingView's "Moving Average Exponential" and "Moving Average Simple" (owner's `indicators2.rtf`); ours is one study for both, default type EMA. Saved studies keep their stored length (§E-1) |
| Relative Strength Index — `rsi` | Indicators → Momentum | length=14, source=close; bands 70/50/30 | Wilder: RMA(gain,14)/RMA(loss,14); 100 if loss=0, 0 if gain=0 | own pane | first value at bar 14 | **Verified numerically**: max abs 0.0; TradingView parity RSI(50). The owner's script also offers a smoothing MA and divergence; the separate `rsi_divergence` study and the Pine-library copy carry those |
| MACD — `macd` | Indicators → Momentum | fast=12, slow=26, signal=9, close, EMA/EMA | line = EMA12 − EMA26; signal = EMA9(line); hist = line − signal | own pane: histogram + 2 lines | line from bar 25, signal from bar 33 | **Verified numerically**: line, signal and histogram max abs 0.0; TradingView parity MACD(14,21,7) |
| Bollinger Bands — `bb` | Indicators → Volatility & channels | length=20, mult=2, basis SMA, close | basis ± 2·σ_pop(20) | price pane, 3 lines + fill | from bar 19 | **Verified numerically**: max abs 2.1e-10; TradingView parity BB(20,2) |
| Average True Range — `atr` | Indicators → Volatility & channels | length=14 | RMA(TR,14), TR₀ = H−L | own pane | from bar 13 | **Verified numerically**: max abs 0.0 |
| Stochastic — `stoch` | Indicators → Momentum | %K length 14, %K smoothing **1**, %D smoothing 3 (TradingView's defaults) | raw = 100·(C−LL14)/(HH14−LL14); %K = SMA(raw, smoothK); %D = SMA(%K, 3) | own pane, 80/20 bands | from bar 13 | **Verified numerically**: (14,1,3) max abs 2.8e-13; slow (14,3,3) 3.0e-13. Zero range gives na (Pine gives na too) |
| VWAP — `vwap` | Indicators → Volume & flow | source hlc3, anchor Session (UTC day), bands σ×1/2/3 | Σ(hlc3·V)/ΣV, reset each anchor period | price pane | full history; first bar of the session = hlc3 | **Verified numerically**: max abs 2.9e-11; TradingView parity session VWAP. The session is the **UTC** day by default (crypto convention); stocks use the instrument's session settings |
| Supertrend — `supertrend` (also Pine library "Supertrend") | Indicators → Trend; Pine → Library | ATR period 10, multiplier 3, ATR method RMA ("Change ATR Calculation Method" on) | the owner's `indicators.rtf` v4 "Supertrend" script: hl2 ± 3·ATR, ratchet on close[1], flip on close vs the previous bar's band | price pane: green up line, red down line | full history (state machine); line from bar 9 | **Verified numerically** against the owner's v4 script: max abs 0.0. **Note:** Pine v5 `ta.supertrend` is a different definition (it compares close with the current band); on this fixture 5/1991 bars differ near flips. We follow the owner's script. The native study has no Source input (always hl2, the script's default) |
| ADX / DMI — `adx` | Indicators → Trend (search "ADX", "DMI") | DI length 14, ADX smoothing 14 | the owner's `indicators2.rtf` "Average Directional Index" (Wilder DM/TR RMA) | own pane: ADX + DI lines | +DI/−DI from bar 14, ADX from bar 27 | **Verified numerically** (R26-D1): ADX max abs 3.6e-14, +DI/−DI 7.1e-15 on every bar from bar 14, against the Pine `ta.dmi` definition (`ta.rma(ta.tr)` with `ta.tr` na on bar 0, `fixnan`, `sum == 0 ? 1 : sum`); hand fixture in `r26IndicatorDefaults.test.ts`; TradingView parity ADX(14,14). Technical Ratings, the ADX alert and the screener read the same definition (§E-2) |
| Pivot Points Standard — `pivots` (also Pine library) | Indicators → Levels & structure; Technicals → Pivots | **R25 fix:** Type **Traditional**, Pivots timeframe **Auto**, 15 back (was Fibonacci / Daily) | P = (H+L+C)/3 of the previous completed period; Traditional/Fibonacci/Woodie/Classic/Camarilla per TradingView help 43000521824 | orange segments per period, labels left | no warm-up; needs one completed period | **Checked against definition**: levels vs a hand computation in `pivotPointsStandard.test.ts`; P-37 evidence ±0.02. **Differs**: DeMark is offered only in the Technicals pivot table; the chart study offers 5 types, as the Pine library copy does. The library copy's timeframe choices are Daily/12h/6h/4h, with no Auto **Auto (R26-D1):** ≤15m → Daily, >15m intraday → Weekly, 1D → Monthly, 1W/2W and 1M…12M charts → **Yearly**, as TradingView's built-in source (`autoAnchor` in the owner's `indicators2.rtf` copy of `indicator("Pivot Points Standard", "Pivots")`) defines it; the help page's "1M from 1 day and above" is its summary. Weekly/monthly charts used to fall back to Daily (calendar intervals were read as 1 minute) — fixed. **Pivot alerts** watch the period the study draws, Weekly/Monthly/Quarterly/Yearly included (§E-3). **Other "pivots" are different things**: the Pine-library "Pivot Points" copy offers Daily/12h/6h/4h and no Auto; the Technicals table (Classic, Fibonacci, Camarilla, Woodie, DeMark; same Auto rule) is a read-out, not drawn; the `msb_sr` strategy's targets are its own daily Fibonacci pivots; Flux S/R, swing-pivot S/R alerts and Williams Fractals use *swing* pivots (local highs/lows), not period pivot points. |
| Support & Resistance (MTF) \| Flux Charts — `flux_sr_mtf` | Indicators → Levels & structure | pivot length 15, strength 1, invalidation Close, TF1 chart, TF2 D off, TF3 W off | port of the owner's `indicators2.rtf` script | price pane boxes + labels | full history | **Checked against definition (not numerically)**: proprietary community script, no published reference values; no parity claim |
| Auto Fib Retracement — `auto_fib` | Indicators → Levels & structure | Deviation 3, **Depth 30**, Extend Right | zig-zag swing (deviation × ATR-relative, depth bars) → Fibonacci levels | 0 – 1 on (0.65 off), extensions off | full history | **Checked against definition**. **Differs (owner-chosen default)**: the reference script default is Depth **10**; `AUTO_FIB_DEFAULTS` documents Depth 30 as "the owner's chart settings". Left as is |
| Trendlines – JD | — | — | — | — | — | **Not available** as that script. The nearest built-in is "Auto Trendlines" (`auto_trendlines`, pivots left/right 10, 2 lines), a different algorithm: no break signals, no wick/body option |
| Volume Flow Indicator [LazyBear] — `vfi` | Indicators → Volume & flow | **R25 fix:** VFI length 130, Coef 0.2, Max. vol. cutoff 2.5, Signal length 5, Smooth VFI off (the reference script's inputs) | LazyBear: σ_pop(log Δhlc3, 30)·coef·close cutoff; volume capped at 2.5·SMA(V,130)[1]; Σvcp(130)/vave; signal EMA(5) | own pane: green VFI + orange EMA of VFI, zero line | declared warm-up 490 bars (130×3 + 5×20). On the fixture the first VFI value is at bar 259 and the first signal at 263 (130-bar flow window over the previous bar's 130-bar volume average). Identical first bars in the Screener's `vfi.py` | **Verified numerically** against a transcription of the reference script: VFI max abs 1.8e-13, signal 1.6e-13. **Fixed in R25**: the study was a different variant (σ over 130, log-return cutoff, EMA-3 always on, no signal line) that disagreed with the Screener's VFI (`screener/backend/app/indicators/vfi.py`). Not included: the optional histogram (`showHisto`, off by default) |
| UT Bot Alerts | Pine → Library | Key value 1, ATR period 10, Heikin Ashi off | community v4 script, run unmodified through the Pine interpreter | Buy/Sell labels, bar colours | ATR(10) | **Checked against definition** (verbatim script; only the v4→v5 namespace port). Heikin Ashi = on uses `security(heikinashi…)`; check that path before relying on it |
| Humble LinReg Candles | Pine → Library | signal 11 (SMA), linreg length 11 | verbatim script | LinReg candles + signal line | 11 bars | **Checked against definition** (verbatim) |
| Matrix Series | Pine → Library | Smoother 5, S/R period 50, %100, price period 16, OB/OS ±200 | verbatim script | own pane candles + zones | – | **Checked against definition** (verbatim). Proprietary community script, no parity claim |
| RSI / MACD / Bollinger Bands / Supertrend (Pine library copies) | Pine → Library | TradingView's own v6 sources (RSI, MACD, BB) and the owner's v4 Supertrend, verbatim | as above | as TradingView | as TradingView | **Verified numerically**: every plotted bar equals the built-in study (≤1e-9 rel) — `backend/tests/r25PineLibraryParity.test.ts` |
| Technical Ratings — `technical_ratings` | Indicators; Instrument → Technicals | the versioned public 26-input method (TECHNICALS_CONTRACT.md) | `technicalRatingsReference.test.ts` | gauge | – | **Verified** in R23 against the reference capture. **Unchanged in R25** (inputs and weighting untouched) |

All 220 catalogue studies, with defaults, warm-up and evidence, are in the appendix. After R25, 190 rows carry numeric evidence or a documented difference: the R25 tests, the TA-01 Python reference, or the TA-06…TA-09 TA-Lib / pandas-ta / OpenAlgo vectors. The other 30 are implemented from a published definition with no independent numeric reference in the repo. Most of those 30 are drawing, profile, session and structure tools whose output is geometry, not a series.

### A1. Measured differences (R25 tests, BINANCE:BTCUSDT 4h, 2,000 bars)

**Batch 1** comes from `frontend/tests/r25IndicatorCompatibility.test.ts`. It checks default inputs, and every bar against textbook formulas.

| Series (defaults unless stated) | Bars compared | Max abs diff | Max rel diff |
|---|---|---|---|
| SMA(9, close)|1992|1.89e-10|2.84e-15|
| EMA(9, close)|1992|0.00e+0|0.00e+0|
| SMA(20, close)|1981|2.11e-10|3.33e-15|
| EMA(20, close)|1981|0.00e+0|0.00e+0|
| SMA(50, close)|1951|1.60e-10|1.82e-15|
| EMA(50, close)|1951|0.00e+0|0.00e+0|
| SMA(200, close)|1801|3.20e-10|3.59e-15|
| EMA(200, close)|1801|0.00e+0|0.00e+0|
| MA default (EMA 9, R26-D1)|1992|0.00e+0|0.00e+0|
| RSI(14) default|1986|0.00e+0|0.00e+0|
| MACD line default|1975|0.00e+0|0.00e+0|
| MACD signal default|1967|0.00e+0|0.00e+0|
| MACD histogram default|1967|0.00e+0|0.00e+0|
| BB basis default|1981|2.11e-10|3.33e-15|
| BB upper default|1981|2.11e-10|3.29e-15|
| BB lower default|1981|2.11e-10|3.37e-15|
| ATR(14) default|1987|0.00e+0|0.00e+0|
| Stoch %K (14,1,3) default|1987|1.43e-13|1.15e-13|
| Stoch %D (14,1,3) default|1985|2.84e-13|5.08e-14|
| Stoch %K (14,3,3)|1985|2.42e-13|3.44e-14|
| Stoch %D (14,3,3)|1983|2.98e-13|2.81e-14|
| VWAP session default|2000|2.91e-11|4.31e-16|
| Supertrend(10,3) line default|1991|0.00e+0|0.00e+0|
| ADX(14,14) default|1973|3.55e-14|1.08e-15|
| +DI(14) every bar (R26-D1)|1986|7.11e-15|2.65e-16|
| −DI(14) every bar (R26-D1)|1986|7.11e-15|2.84e-16|
| VFI(130) default|1741|1.78e-13|6.78e-14|
| VFI signal EMA(5) default|1737|1.56e-13|6.46e-14|

- (info) vs Pine v5 ta.supertrend: 5/1991 bars differ
- (R25, before R26-D1) +DI/−DI warm-up differed by up to 1.10e-2 relative, converging from bar 230; now exact from the first DI bar.

**Batch 2** comes from `frontend/tests/r25IndicatorCompatibility2.test.ts`. Every bar is compared against definitions transcribed from TradingView's built-in scripts. Aroon, TRIX, Bollinger BandWidth and Envelope were corrected in R25 to those definitions (§E-9…12).

| Series (defaults unless stated) | Bars compared | Max abs diff | Max rel diff |
|---|---|---|---|
| StochRSI %K|1971|2.27e-13|2.17e-13|
| StochRSI %D|1969|3.27e-13|3.01e-13|
| CCI(20)|1981|1.74e-10|3.55e-11|
| Williams %R(14)|1987|1.42e-14|2.22e-16|
| ROC(9)|1991|3.55e-15|2.23e-16|
| Momentum(10)|1990|0.00e+0|0.00e+0|
| CMO(9)|1991|1.42e-14|2.37e-16|
| AO(5,34)|1967|2.26e-10|4.99e-11|
| PPO line|1975|0.00e+0|0.00e+0|
| PPO signal|1967|0.00e+0|0.00e+0|
| PPO histogram|1967|0.00e+0|0.00e+0|
| TSI line|1963|0.00e+0|0.00e+0|
| TSI signal|1951|0.00e+0|0.00e+0|
| UO(7,14,28)|1972|2.84e-14|4.38e-16|
| EFI(13)|1987|0.00e+0|0.00e+0|
| DPO(21)|1969|1.02e-10|2.41e-11|
| Coppock(10,14,11)|1977|1.07e-14|7.60e-16|
| OBV|1999|0.00e+0|0.00e+0|
| MFI(14)|1985|2.56e-13|5.58e-14|
| CMF(20)|1981|1.30e-15|1.30e-15|
| Accumulation/Distribution|2000|9.09e-11|2.27e-12|
| PVT|1999|0.00e+0|0.00e+0|
| Volume Oscillator(5,10)|1991|7.11e-15|2.83e-16|
| Donchian upper|1981|0.00e+0|0.00e+0|
| Donchian lower|1981|0.00e+0|0.00e+0|
| Donchian basis|1981|0.00e+0|0.00e+0|
| Keltner basis|1981|0.00e+0|0.00e+0|
| Keltner upper|1981|0.00e+0|0.00e+0|
| Keltner lower|1981|0.00e+0|0.00e+0|
| Bollinger %B|1981|3.07e-13|3.07e-13|
| Bollinger BandWidth|1981|7.11e-14|1.88e-14|
| StdDev(20)|1981|9.09e-13|4.22e-16|
| Z-Score(20)|1981|1.23e-12|1.12e-12|
| Envelope basis|1981|2.11e-10|3.33e-15|
| Envelope upper|1981|2.33e-10|3.34e-15|
| Envelope lower|1981|1.89e-10|3.32e-15|
| VI+(14)|1986|0.00e+0|0.00e+0|
| VI−(14)|1986|0.00e+0|0.00e+0|
| Choppiness(14)|1986|0.00e+0|0.00e+0|
| Ichimoku Conversion(9)|1992|0.00e+0|0.00e+0|
| Ichimoku Base(26)|1975|0.00e+0|0.00e+0|
| LinReg Curve(100)|1901|2.11e-10|3.27e-15|
| Aroon Up(14)|1986|7.11e-15|1.24e-16|
| Aroon Down(14)|1986|7.11e-15|1.24e-16|
| TRIX(18)|1948|0.00e+0|0.00e+0|

**Batch 3** comes from `frontend/tests/r25IndicatorCompatibility3.test.ts`. It covers the stateful and statistical studies against TradingView or Pine definitions. Parabolic SAR and Fisher Transform were corrected in R25 (§E-13).

| Series (defaults unless stated) | Bars compared | Max abs diff | Max rel diff |
|---|---|---|---|
| Parabolic SAR|1999|0.00e+0|0.00e+0|
| McGinley(14)|1987|0.00e+0|0.00e+0|
| HV(10)|1990|1.42e-14|6.36e-16|
| Fisher(9)|1992|0.00e+0|0.00e+0|
| Fisher trigger|1991|0.00e+0|0.00e+0|
| LinReg Slope(100)|1901|0.00e+0|0.00e+0|
| R-Squared(100)|1901|2.50e-12|2.50e-12|
| Percentile Rank(100) [mid-rank]|1901|0.00e+0|0.00e+0|
| TWAP session|2000|0.00e+0|0.00e+0|
| Volume|2000|0.00e+0|0.00e+0|
| Volume MA(20)|1981|8.19e-12|4.72e-15|
| Ichimoku Lead A (unshifted)|1975|0.00e+0|0.00e+0|
| Ichimoku Lead B (unshifted)|1949|0.00e+0|0.00e+0|
| Ichimoku Lagging (unshifted)|2000|0.00e+0|0.00e+0|

## B. Strategies — properties and execution semantics

### B0. Where the defaults come from (precedence)

Pine run: **user override (request) > script `strategy()` declaration > platform route default**
(`backend/src/pine/strategyRun.ts:11-15,45-58`, `backend/src/pine/interpreter.ts:3381-3446` `declareStrategy`, `settingsFromBroker` `interpreter.ts:4353-4367`).

| Property | TradingView documented default | Platform default for an UNDECLARED property in a real run | Source | Differs? |
|---|---|---|---|---|
| initial_capital | 1,000,000 | **1,000** | `strategyRun.ts:211` `DEFAULT_PINE_INITIAL_CAPITAL`; `api/routes/backtests.ts:39` | **YES** |
| default_qty_type / value | strategy.fixed, 1 | **strategy.cash, 930** | `strategyRun.ts:34` `DEFAULT_PINE_QTY_CASH`, `interpreter.ts:4358` | **YES** |
| commission | 0 | **venue taker %**: BINANCE 0.1, COINBASE 0.6, KRAKEN 0.8 (percent) | `backtests.ts:37`, `engine/marketSource.ts:155-175` | **YES** |
| slippage | 0 ticks | **2 ticks** | `strategyRun.ts:212`, `backtests.ts:38` | **YES** |
| pyramiding | 0 (= 1 entry) | 1 (0 and 1 both mean one) | `interpreter.ts:3401,4357`; `strategy.ts:22` | no |
| process_orders_on_close | false (next bar open) | false | `interpreter.ts:3422,4364` | no |
| backtest_fill_limits_assumption | 0 | 0 | `interpreter.ts:3424,4365` | no |
| calc_on_every_tick | false | parsed, ignored (bar-close only) | `interpreter.ts:3391` | no (no realtime) |
| calc_on_order_fills | false | false; `true` **throws** | `interpreter.ts:3425-3428` | rejects `true` |
| close_entries_rule | "FIFO" | FIFO; "ANY" → warning, not modelled | `interpreter.ts:3429-3432` | partial |
| margin / shorts | margin 100, long+short | spot, cash, **long-only** | `strategy.ts:43-56` | **YES** |
| bar magnifier | off (Premium opt-in) | Pine: none | `strategy.ts:14-17` | no |
| Inert (declaration pass / no broker) | — | 1,000,000 / fixed 1 / 0 / 0 (= TV) | `interpreter.ts:3366-3369` | — |

Note: the inert defaults equal TradingView's, but a real `/api/pine/run` always supplies a broker, so the **route defaults (1,000 / cash 930 / venue % / 2 ticks) are what an undeclared property gets**. All 13 built-ins declare capital, sizing and commission, so for them only **slippage (2 vs 0)** and **margin/shorts** differ from a TV run with the script's own Properties.

#### Pine emulator execution semantics (`backend/src/pine/strategy.ts:1-80`)
- Orders placed at bar close; market orders fill at **next bar open** (POC=true → signal bar close; `strategy.close(immediately=true)` → now).
- Intrabar path: open closer to high → O→H→L→C, else O→L→H→C (TV documented rule); exact tie walks low first (**unverified vs TV**) (`strategy.ts:14-17`, `onBarOpen` `strategy.ts:352-357`).
- Limit fills at price or better; stop at its price; gap beyond → open. Slippage on market & stop fills only, never limits.
- percent_of_equity/cash converted to qty at placement using that bar's close.
- Commission charged every fill; closed-trade P&L net of exit fee + pro-rata entry fee.
- Insufficient cash → entry **skipped** (TV: "will not enter"), except %-of-equity entries, which are **reduced** to affordable qty (documented platform exception, counted in warnings) (`strategy.ts:46-56`).
- FX (OANDA mid bars): half-spread added to buys / subtracted from sells; Alpaca/OANDA whole-unit sizing floors qty (`strategy.ts:58-80`).
- Missing bars: run is refused when the venue published no candle in the range (no gap filling) (`strategyRun.ts:150-158`). Warm-up: `WARMUP_BARS = 1500` bars loaded before start (`strategyRun.ts:32`).

#### Long-only / Shariah enforcement
- **Pine**: `strategy.entry(…, strategy.short)` = `strategy.risk.allow_entry_in(strategy.direction.long)`: closes the open long, opens nothing, run carries a warning (`interpreter.ts:3490`). Short entry with limit/stop → warning, ignored (`:3487`). `strategy.order(short)` while flat → ignored (`:3478`). `allow_entry_in(short)` → warning, no positions (`:2713`). Search/backtest margin metadata `{model:"cash", leverage:1, position:"long_only"}` (`engine/backtester.ts:696`, `pine/searchCombination.ts:274`).
- **Shariah**: not applied in backtests at all (no hits in `backend/src/pine`, `backend/src/engine/backtester.ts`). Only live/paper: `engine/liveRunner.ts:716-745` refuses a BUY into a non-ELIGIBLE asset when Shariah Mode is on; SELL never refused; never liquidates.

### B1. The 13 Pine built-in strategies (`backend/src/pine/library.ts:82-133`, entry `name` line / `source` line+1)

**Signal and trade verification (controlled dataset).** Each of the 13 library strategies is byte-identical to a script in `backend/tests/pineCorrectness/scripts`. `librarySeed.test.ts` asserts this. Each script's plots and full closed-trade list (entry/exit bar, price, qty, profit, commission, ids) are compared bar by bar with an independent Python implementation (`tests/pineCorrectness/reference.py`: Pine reference indicator definitions plus TradingView's documented broker emulator). The fixture is 600 real BTCUSDT 4h bars. Mapping, all **PASS** in R25 (`pineCorrectness.test.ts`):

| Library strategy | Corpus script | Trades on the fixture |
|---|---|---|
| EMA Crossover Strategy | s01_ema_cross | 13 |
| RSI Mean Reversion Strategy (SL/TP) | s03_rsi_sl_tp | 11 |
| Bollinger Breakout Strategy | s05_bb_breakout_stop | 16 |
| Supertrend Strategy | s06_supertrend | 8 |
| EMA Cross Partial Take-Profit Strategy | s12_partial_tp | 28 |
| MTF Trend Filter Strategy | s19_mtf_trend_filter | 10 |
| MACD Crossover Strategy | s20_macd_cross | 17 |
| Channel Breakout Strategy | s21_channel_breakout | 10 |
| Keltner Channel Breakout Strategy | s22_keltner_breakout | 8 |
| Slow Stochastic Strategy | s23_stochastic_slow | 7 |
| Momentum Strategy | s24_momentum | 40 |
| Consecutive Up/Down Strategy | s25_consecutive_up | 18 |
| Parabolic SAR Strategy | s26_parabolic_sar | 24 |

The same corpus also verifies the emulator features those strategies rely on: pyramiding (s09), limit-entry cancel (s10), process-orders-on-close (s11), `strategy.order` (s13), close-immediately with slippage (s14), OCA (s15), trail price (s16) and stop-limit entries (s18).

Common to all 13 unless stated: `//@version=5`; long-only (no short entries); **market** orders unless stated; fill **next bar open** (no POC declared); pyramiding undeclared → 1; slippage undeclared → **2 ticks platform default (TV 0)**; source = `close` unless stated.

| # (line) | Canonical name (strategy() title) | Default inputs | Entry | Exit | Init cap | Sizing | Commission |
|---|---|---|---|---|---|---|---|
| 1 (82) | EMA Crossover Strategy | fastLength=9, slowLength=21 (EMA, close) | `ta.crossover(EMA9,EMA21)` → entry "Long" | `ta.crossunder` → `strategy.close` (market, next open) | 10,000 | %equity 50 | percent 0.1 |
| 2 (86) | RSI Mean Reversion Strategy (SL/TP) — title "RSI Mean Reversion with SL/TP" ⚠ name≠title | rsiLength=14, oversold=30, overbought=70, SL%=3.0, TP%=6.0 | `crossover(RSI,30)` and flat | bracket `strategy.exit` stop=close×0.97, limit=close×1.06 (signal-bar close, fixed); or `crossunder(RSI,70)` → close | 10,000 | **cash 5,000** | percent **0.075** |
| 3 (90) | Bollinger Breakout Strategy — title "Bollinger Breakout" ⚠ | BB(20, 2) hard-coded (no inputs) | flat and close>basis → **buy-stop at upper band** (re-placed each bar; cancelled otherwise) | close<basis → close (market) | **20,000** | %equity **30** | percent 0.1 |
| 4 (94) | Supertrend Strategy | atrPeriod=10, factor=3.0 | `ta.change(dir) < 0` (flip to up) | `ta.change(dir) > 0` → close | 10,000 | %equity 50 | **cash_per_order 1.5** |
| 5 (98) | EMA Cross Partial Take-Profit Strategy — title "Partial take profit" ⚠ | EMA12/EMA26, ATR14 hard-coded | `crossover(EMA12,EMA26)` | TP1: 50% limit avg+1×ATR; TP2: rest limit avg+3×ATR; both stop avg−1.5×ATR; re-issued every bar | 10,000 | %equity 50 | percent 0.1 |
| 6 (102) | MTF Trend Filter Strategy — title "MTF trend filter" ⚠ | EMA8/EMA21, daily EMA10 via `request.security(…,"D",…)` hard-coded | crossover(EMA8,EMA21) and close > daily EMA10 | stop `loss=200000` **ticks** (=$2,000 at tick 0.01); crossunder → close | 10,000 | %equity 50 | percent 0.1 |
| 7 (107) | MACD Crossover Strategy | fast=12, slow=26, signal=9 | `crossover(macd,signal)` | `crossunder` → close | 10,000 | %equity 50 | percent 0.1 |
| 8 (111) | Channel Breakout Strategy | length=20 (highest high / lowest low) | flat and upper not na → **buy-stop at 20-bar high** | `strategy.exit` **stop at 20-bar low** (trails each bar) | 10,000 | %equity 50 | percent 0.1 |
| 9 (115) | Keltner Channel Breakout Strategy | EMA length=20, ATR length=10, mult=2.0 | `crossover(close, EMA20+2×ATR10)` | `crossunder(close, EMA20)` → close | 10,000 | %equity 50 | percent 0.1 |
| 10 (119) | Slow Stochastic Strategy | %K=14, smoothK=3, smoothD=3, OS=20, OB=80 | crossover(K,D) and K<20 | crossunder(K,D) and K>80 → close | 10,000 | %equity 50 | percent 0.1 |
| 11 (123) | Momentum Strategy | length=12 | mom0>0 and mom(mom0,1)>0 | mom0<0 and mom1<0 → close | 10,000 | %equity 50 | percent 0.1 |
| 12 (127) | Consecutive Up/Down Strategy | barsUp=3, barsDown=3 | ≥3 consecutive higher closes | ≥3 consecutive lower closes → close | 10,000 | %equity 50 | percent 0.1 |
| 13 (131) | Parabolic SAR Strategy | start=0.02, increment=0.02, max=0.2 | `crossover(close, SAR)` | `crossunder(close, SAR)` → close | 10,000 | %equity 50 | percent 0.1 |

Fill detail per order type (Pine emulator): market → next open (+slippage against trader); stop entries (#3, #8) → stop price, or open if gapped through (+slippage); limit TP legs (#2, #5) → limit price or better, no slippage; stop/limit OCO in one `strategy.exit` walk the intrabar path above.

**vs TradingView defaults / its own built-ins**: these are platform-authored examples (header comment "written for this platform (no third-party code)"), so they are NOT TradingView's built-in strategy scripts of the same name — e.g. TV's "MACD Strategy", "Supertrend Strategy", "Bollinger Bands Strategy", "Channel Breakout Strategy", "Keltner Channels Strategy", "Momentum Strategy", "Consecutive Up/Down Strategy", "Parabolic SAR Strategy", "Stochastic Slow Strategy" are long/short stop-order reversal systems with TV-default properties (1,000,000, fixed 1 contract, 0 commission). Ours are long-only, %-of-equity, 0.1% commission, mostly market-on-next-open. **A side-by-side TV comparison must paste OUR source into TV**, not use TV's same-named built-in. Every library strategy's `strategy()` title now equals its library name (R26-D1, §E-5).

### B2. The 5 native engine strategies (`backend/src/engine/strategies/*`, broker `backend/src/engine/broker.ts`)

**Verification status: checked against definition (not numerically vs TradingView).**
- Each native strategy is a port of a Pine source (`ma_riskreward_strategy.pine`, `MTF_Confluence_Lean.pine` and others).
- `strategyGolden.test.ts` pins its exact trades on a synthetic fixture. That is a regression net and, as its header says, not evidence about the strategy.
- `liveParity.test.ts` and `mtfLeanLiveEvaluator.test.ts` show that the backtest and the live evaluator agree.
- No native run has been compared trade-for-trade with a TradingView run of the original script. Use §C with the caveats in the native-broker list below.

Common: **long-only** spot (no short path); one position at a time (pyramiding 1); sizing `qty_cash` (strategy.cash) or `qty_pct_equity>0` (compounding %equity) (`nativeRun.ts:241-247`); initial capital / commission % / slippage ticks come from the backtest row, route defaults **1,000 / 0.1 % per fill (venue default) / 2 ticks** (`api/routes/backtests.ts:37-39`); commission type always percent.

Native broker semantics (`broker.ts:1-30`, `corrections.ts`; default `ENGINE_CORRECTIONS` unset = **ALL corrections on**, `corrections.ts:216-218,237`):
- Market entries placed at bar close fill next bar open (+slippage), or at signal-bar close when `fill_bar_close=true`.
- Intrabar path: **green bar (close≥open) O→L→H→C, red O→H→L→C** (`broker.ts:10-11,457`) — **differs from TV's documented rule** used by the Pine emulator (open nearer high → O→H→L→C).
- **`executableCloseFills` (on by default)**: a stop/target touch fills at **that candle's close** (+adverse slippage), not at the stop/limit price (`corrections.ts:35-43`, `broker.ts:450-456`). **Major difference from TV** (TV fills at the stop/limit price). It is the live bot's executable model (it can only act once the candle has closed) and is deliberately not changed. The Strategy Tester says so under *Capital and execution → How orders fill*, from the shown run's recorded corrections (`fillModelNotes`, R26-D1).
- **`barMagnifier` (on by default)**: if a feed finer than the chart is already loaded (e.g. 1m MA feed), intrabar order is resolved on it (`backtester.ts:617-625`); TV's default is magnifier **off**.
- Stop fill = stop − slippage (gap: open − slippage); limit = limit exactly (gap: open) when executableCloseFills is off.

| Key (params.ts line) | Canonical name | Key defaults | Entry | Exit (SL/TP/trail/signal) | Fill timing | Sizing default |
|---|---|---|---|---|---|---|
| `ma_rr_v9` (`ma_rr_v9/params.ts:22-199`) | MA Risk-Reward v9 (port of `ma_riskreward_strategy.pine`) | useBarConfirm, ordersOnConfirmedBar; choppy filter (2 losses → 20-bar pause); MA1 SMA200 on 1m, MA3 SMA400 on 60m (useMaTrend=false); long_en=true; atrLenExit=7; useRR=false (rrRatio 2.0, swingLb 10); exits: useExitLongMa (SMA100 4h), below ST/MA1/LinReg, HL-break (15m piv 9) | composite `longSignal` (enabled families × filters) → `strategy.entry` | indicator/soft exits at close (market next open); optional R:R bracket (off by default), partial TP & trail SL off | next open (`fill_bar_close=false`, `:199`) | cash **930** (`:195`) |
| `msb_sr` (`msb_sr/params.ts:14-65`, doc `msb_sr/index.ts:1-40`) | MSB + VWAP/EMA with daily Fib pivot targets | zigzag_len=10, fib 0.33, entry_mode=confirmed, entry_type=msb, arm_bars=8, EMA50/EMA200; tp_mode=pct: below EMA200 TP1 2% (80%) TP2 3%; above TP1 3% (75%) TP2 5%; sl_mode=vwap, buffer 0.5%; be_after_tp1=true | bullish MSB then, within 8 bars, first close above session VWAP and EMA50 | stop at VWAP−0.5% (fixed at signal); TP1/TP2 limits; stop → breakeven after TP1 | next open (`:65`) | cash 1,000 (`:63`) |
| `msb_st` (`msb_st/params.ts:9-47`, doc `msb_st/index.ts:1-33`) | MSB + HTF Supertrend | zigzag_len=20, fib 0.33, Supertrend 4h (10, 3, changeATR), sl_mode=stop on EMA50 (buffer 0), TP1 2.5% for 50%, trail EMA21 after TP1 | bullish MSB while 4h Supertrend green | stop follows EMA50 each bar; TP1 limit; rest exits on close below EMA21 (market next open) | next open (`:47`) | cash 1,000 (`:45`) |
| `mtf_lean` (`mtf_lean/params.ts:18-154`) | MTF Confluence Lean (port of `MTF_Confluence_Lean.pine`) | G1–G4 gates (15m), volume filter 5m MA100×1.4, S1/S4/S5/S6 signals; body filter 0.3 ATR; R:R bracket rrRatio=3.75, swingLb 10, buf 1.0 ATR, minSlDist 3.0 ATR; partial TP/trail/BE off | `longSignal` → entry | R:R stop/target bracket re-issued per bar; optional signal flips/max bars (off) | **signal-bar CLOSE** (`fill_bar_close=true`, `:154`) ⚠ = TV POC on | cash 1,000 (`:152`) |
| `srtrend_v10` (`srtrend_v10/params.ts:7-52`, loop `srtrend_v10/index.ts:10-85`) | S/R Trend v10 | multi-TF pivots (5/15/60/240), touch band ATR×0.85, MA trend (SMA200 1m, SMA400 60m, slope), Supertrend 5m (15, 2.5), LinReg, VWMA 4h 200, local EMA21/34, vol filter, ATR-spike filter; short_en=false; tpMode "Risk multiple (R)" tpR=2; break-even at 0.75R; ATR trail (trigger 0.5R, 1.8 ATR ratchet); HTF break trail; indicator exits | retest/bounce of validated support with all filters | SL/TP bracket (`"Long X"` TP / `"SL"`), BE, trail, indicator exits | next open (`:52`) | cash **930** (`:52`) |

Native defaults vs TV: native strategies are TV *ports* whose Pine source declares `default_qty_type=strategy.cash` (930 / 1000) — matched. Differences to flag: (1) route capital/commission/slippage are platform defaults (1,000 / 0.1 % / 2 ticks), must be set equal in TV; (2) **executableCloseFills** + **barMagnifier** on by default; (3) green/red intrabar heuristic; (4) `mtf_lean` fills on bar close by default. A TV-faithful native run needs `ENGINE_CORRECTIONS` that excludes `executableCloseFills` and `barMagnifier` (not verified here which other keys are TV-neutral).

## C. Owner comparison recipe (TradingView Strategy Tester → "Properties")

For a **Pine built-in**: open Pine Editor, paste OUR source (from `library.ts`, or the app's "copy source"), Add to chart. Then Strategy → Settings → Properties:

| TV field | Enter | Our value |
|---|---|---|
| Initial capital | script value (10,000; 20,000 for Bollinger Breakout), or the run's capital if overridden | `effective settings.initialCapital` |
| Base currency | Default (USDT for BINANCE:BTCUSDT) | — |
| Order size | script value: "50 % of equity" (Bollinger: 30 %; RSI: 5,000 USDT) | qtyType/qtyValue |
| Pyramiding | 1 order | 1 |
| Commission | 0.1 % (RSI: 0.075 %; Supertrend: 1.5 USDT per order) — or the run's override / venue default if script undeclared | commissionType/value |
| Verify price for limit orders | 0 ticks | fillLimitsAssumption 0 |
| Slippage | **2 ticks** (our platform default when the script does not declare it) — or set our run to 0 | slippageTicks |
| Margin for long / short | 100 % / 100 % (spot, no leverage; we have no shorts) | — |
| Recalculate: After order is filled | **off** | not supported |
| Recalculate: On every tick | **off** | — |
| Fill orders: Using bar magnifier | **off** | Pine: none |
| Fill orders: On bar close | **off** (on only if our run had fill-on-close / `mtf_lean`) | processOrdersOnClose |
| Fill orders: Using standard OHLC | **on** (when shown) | — |
| Date range (v6 "Date range" / deep backtesting) | start = our trading-range start, end = last bar | startIdx bar |

Caveats:
- **Same venue data**: chart symbol must be the same venue (BINANCE:BTCUSDT, not BINANCE:BTCUSDT.P / COINBASE / index). Check a few OHLC values at identical UTC timestamps first.
- **Timezone**: set chart timezone to UTC (our times are UTC; a 4h bar opens 00/04/08/… UTC). Daily `request.security` bars close 00:00 UTC on crypto.
- **Warm-up**: we run `WARMUP_BARS=1500` bars before the start (indicators + EMA seeding), and no trades happen before start. TV computes from the first loaded bar and **trades in the warm-up too** unless the script/Date range restricts it — so either use TV's Date range to start trading at our start, or compare only trades whose entry ≥ our start. EMAs/RMA-based values converge after warm-up; with <~5×length bars of history values differ.
- **Long-only**: our built-ins never short; TV's same-named built-ins do — paste ours.
- **Capital-limited entries**: we reduce %-equity entries that exceed cash (TV would skip) — only matters near 100 % sizing.
- **Rounding**: our slippage-adjusted fill prices show float noise (e.g. 64211.219999999994 = 64211.20 + 2 ticks); compare to 2 dp.
- **Natives**: TV comparison needs the original Pine port and `ENGINE_CORRECTIONS` without `executableCloseFills`/`barMagnifier`; otherwise exits differ by design.

### C1. Worked example (real engine run, pinned by `backend/tests/r25WorkedExample.test.ts`)

Reproduce: from `platform/backend`, `node --no-maglev --import tsx --test tests/r25WorkedExample.test.ts` (asserts every trade below). The run uses the production `WARMUP_BARS` and route defaults; the constants are mirrored from `src/pine/strategyRun.ts`.
Data: `frontend/tests/fixtures/binance-btcusdt-4h.json` (2,000 real BINANCE:BTCUSDT 4h klines, 2025-10-14 20:00 → 2026-09-13 00:00 UTC; fixture note says verified bar-for-bar vs TV's chart model). Engine: `PineInterpreter.run` + `Broker` with the route defaults (capital 1,000, cash 930, 0.1 %, 2 ticks, tick 0.01); the script's declaration overrides the first three.
Warm-up 1,500 bars (2025-10-14 20:00 → 2026-06-21 16:00); **trading range 2026-06-21 20:00 → 2026-09-13 00:00 UTC** (500 bars).

**EMA Crossover Strategy**, effective: capital 10,000; 50 % of equity; percent 0.1; slippage 2 ticks; pyramiding 1; next-bar-open fills. **Order size basis:** percent-of-equity quantity = 50 % × equity ÷ the **close of the signal bar** (the bar the order is placed on), before slippage. Trade 1: 5,000 ÷ 64,211.19 = 0.07786805 BTC, filled at the next open 64,211.20 + 2 ticks. TradingView's emulator also sizes on the order bar's close, so quantities should match to the last digit when equity matches.

| # | Dir | Entry (UTC) | Entry px | Exit (UTC) | Exit px | Qty BTC | P&L USDT | P&L % |
|---|---|---|---|---|---|---|---|---|
| 1 | long | 2026-06-22 08:00 | 64211.22 | 2026-06-23 08:00 | 62886.02 | 0.07786805 | −113.0876 | −2.064 |
| 2 | long | 2026-07-02 04:00 | 61058.01 | 2026-07-08 16:00 | 61703.99 | 0.08096328 | 42.3614 | 1.058 |
| 3 | long | 2026-07-10 00:00 | 63230.03 | 2026-07-13 08:00 | 62985.51 | 0.07851711 | −29.1091 | −0.387 |
| 4 | long | 2026-07-14 20:00 | 64569.61 | 2026-07-17 08:00 | 62828.09 | 0.07666275 | −143.2764 | −2.697 |
| 5 | long | 2026-07-18 20:00 | 64552.82 | 2026-07-23 20:00 | 64846.91 | 0.07557294 | 12.4461 | 0.456 |
| 6 | long | 2026-07-27 04:00 | 65284.02 | 2026-07-28 00:00 | 63755.84 | 0.07482181 | −123.9962 | −2.341 |
| 7 | long | 2026-07-30 16:00 | 64730.31 | 2026-07-31 12:00 | 63805.48 | 0.07450405 | −78.4800 | −1.429 |
| 8 | long | 2026-08-04 04:00 | 63800.03 | 2026-08-10 20:00 | 64045.68 | 0.07497537 | 8.8324 | 0.385 |
| 9 | long | 2026-08-17 12:00 | 63631.13 | 2026-08-29 00:00 | 77845.86 | 0.07524379 | 1058.9250 | 22.339 |
| 10 | long | 2026-08-31 20:00 | 78898.08 | 2026-09-01 16:00 | 77919.05 | 0.06739466 | −76.5500 | −1.241 |
| 11 | long | 2026-09-03 16:00 | 81348.02 | 2026-09-07 16:00 | 78821.98 | 0.06489444 | −174.3201 | −3.105 |

Summary: 11 closed trades, 4 wins (36.36 %), net profit **+383.7456 USDT**, commission 109.7166, no open position at end, final equity 10,383.7456; max drawdown on the close-marked equity curve 570.0582 (5.631 %); engine `drawdownPct` field max 5.804 % (low-marked, intrabar).
With slippage 0 (TV default): same 11 trades/times, net +383.7799, MDD 570.0405 — slippage moves each fill by exactly 2 ticks (0.02).

Same harness, **MACD Crossover Strategy** (not pinned) on the same range — 14 closed trades, 6 wins (42.86 %), net closed +924.5612, commission 147.3785, one open position at end (0.0707 BTC @ 77268.09), close-marked MDD 387.5898 (3.823 %), final equity 10,913.7206 (both slippage variants printed).

To verify in TV: chart BINANCE:BTCUSDT, 4h, timezone UTC; paste the EMA Crossover source; Properties as in §B with slippage 2; compare trades with entry ≥ 2026-06-21 20:00 UTC (TV will also show earlier trades from the warm-up bars unless a date filter is applied, and its %-equity sizing then compounds from a different equity — so compare **entry/exit times and prices**, and P&L only if TV trading starts at the same bar).

### Not determined
- Whether TradingView's tie rule (open exactly mid-range) matches our "low first" (flagged unverified in code).
- Which `ENGINE_CORRECTIONS` keys besides `executableCloseFills`/`barMagnifier` change TV parity for natives; no native run was executed here.
- No live TradingView side-by-side was performed in this lane (no network).

## D. Terminology — canonical names

The established name always wins. Use TradingView's study title where one exists, otherwise the name in the published source. A short form is used only where TradingView uses it too (MACD, VWAP, ADX / DMI, BBTrend).

| Kind | Canonical | Notes |
|---|---|---|
| Instrument (display) | **Ticker** (`BTCUSDT`, `AAPL`, `EURUSD`) plus the venue as a separate field (`Binance`, `Coinbase`, `Kraken`, `Alpaca`, `OANDA`) | Never show the canonical `instrument:v1:…` id. In comparisons, write `VENUE:TICKER` (`BINANCE:BTCUSDT`), TradingView's own notation |
| Timeframes | `1m 5m 15m 30m 1h 4h 1D 1W 1M` | as the chart's interval picker |
| Indicator categories | Moving averages · Trend · Momentum · Volatility & channels · Volume & flow · Levels & structure · Statistics · Cycles · Candlestick patterns | `CATEGORY_LABELS` in `frontend/lib/native/catalog.ts` |
| Instrument analysis views | Chart · Technicals · Seasonality · Financials · Network · Derivatives · Ownership · Social · News · Community | `frontend/lib/analysis/workspace.ts`. TradingView labels its view "Seasonals"; we keep the standard term **Seasonality** |
| Strategy testing | Strategy Tester (chart) · Backtest (Research) · Optimizer · Walk-forward · Stress test | Report tabs follow TradingView: Overview, Performance, Trades analysis, Risk/performance ratios, List of trades. Property names follow the TradingView Properties tab (Initial capital, Order size, Pyramiding, Commission, Slippage, Verify price for limit orders) |
| Strategy names | the library `name`, which is what the picker shows | the library `name` equals the script's own `strategy()` title (R26-D1; four were different before, §E-5) |

**Labels renamed in R25** (string-only changes; persisted ids unchanged):

| Before | After | Files |
|---|---|---|
| Auto fib retracement | **Auto Fib Retracement** | `frontend/lib/native/levels.ts`, `components/tv/MaPanel.tsx`, `components/tv/LevelAlertModal.tsx` (option text and help copy), `tests/dom/studyMixStability.test.tsx` |
| Auto fib extension | **Auto Fib Extension** | `frontend/lib/native/batches/structureBatchStudies.ts` |
| Accumulation / Distribution | **Accumulation/Distribution** | `frontend/lib/native/volatility.ts` |
| Bollinger Band Width | **Bollinger BandWidth** | `frontend/lib/native/volatility.ts` (with the ×100 fix, §E-11) |
| Bollinger %B | **Bollinger Bands %b** | `frontend/lib/native/volatility.ts` |
| Envelopes | **Envelope** | `frontend/lib/native/trend.ts` |
| On-Balance Volume | **On Balance Volume** | `frontend/lib/native/tier1.ts` |
| Auto fib levels / Auto fib level (alert type labels) | **Auto Fib levels / Auto Fib level** | `frontend/lib/alertManagement.ts`, `frontend/lib/alertEditing.ts` |

`backend/src/mcp/nativeCatalog.json` was regenerated (`frontend/scripts/generate-mcp-catalog.ts`). Search already matches the old spellings, case-insensitively.

## E. Known differences and open items (owner decisions)

1. **Moving Average default (resolved, R26-D1).** The one "Moving Average" study now defaults to EMA **9**, the default length of TradingView's "Moving Average Exponential" and "Moving Average Simple" built-ins (owner's `indicators2.rtf`). Type stays EMA. **Migration:** none was needed or done. Every study this app saves stores all of its inputs (`defaultParams` when added, `normalizeParams` when loaded), so a saved EMA 50 — chosen, or the old default — stays EMA 50; only a stored study with no `length` key would take 9. The fixed chart MA lines (SMA/EMA 200/100/50/21/15) and MA alerts are separate and unchanged.
2. **+DI/−DI warm-up (resolved, R26-D1).** `lib/ta/core.adx` (FE and BE byte-identical) now follows the Pine `ta.dmi` definition: the true-range RMA is seeded from bars 1…14 (`ta.tr` is na on bar 0), DI is `fixnan`-ed and a zero DI sum divides by 1. +DI/−DI equal the reference on every bar from bar 14; ADX is unchanged (from bar 27). Technical Ratings' ADX vote and the ADX alert read the same function, so their warm-up bars move with it (their pinned references were updated to the same definition, not loosened); the screener's Python ADX already followed the script.
3. **Pivot Points Standard default and Auto (resolved, R26-D1).** Default Traditional / Auto (R25). Auto follows TradingView's built-in source: ≤15m Daily, >15m Weekly, 1D Monthly, weekly and monthly charts **Yearly** (R25 had Monthly from the help page's summary; weekly/monthly charts had actually drawn Daily, because calendar intervals were looked up as one minute). Saved studies keep their saved type and period. **Pivot alerts** follow the study: a new alert opens on the study's type and the period it draws, and alerts can now watch **Weekly** (ISO week, Monday 00:00 UTC), **Monthly**, **Quarterly** and **Yearly** pivots besides Daily/12h/6h/4h. Calendar periods are folded by the alert runner from closed 1d bars on the chart's own UTC edges (`pivotPeriodBounds`); a period counts once it has ended and, on 24/7 markets, once its last day's bar is in. **Evaluation:** the level is fixed for the period; the alert runs on its own timeframe (≤1D) and frequency — *once per bar close* on closed bars, *once per bar / per minute* intrabar (flagged). There is no weekly- or monthly-*close* alert: 1W/1M are chart resolutions, not alert intervals (docs/ALERTS.md).
4. **Auto Fib Retracement Depth 30.** This is the owner's chart setting; the reference default is 10. It is kept, as documented in `AUTO_FIB_DEFAULTS`.
5. **Strategy library names (resolved, R26-D1).** Four library strategies showed a different `strategy()` title on the chart legend and in the tester: "RSI Mean Reversion with SL/TP", "Bollinger Breakout", "Partial take profit", "MTF trend filter". Their titles now equal their library names ("RSI Mean Reversion Strategy (SL/TP)", "Bollinger Breakout Strategy", "EMA Cross Partial Take-Profit Strategy", "MTF Trend Filter Strategy"); trading logic, names and ids are unchanged, and the pineCorrectness corpus copies changed with them. `LIBRARY_VERSION` 6: the seed refreshes unedited library rows and keeps user-edited copies. The old titles still find the scripts in the chart's script search and MCP `study_search` (`FORMER_LIBRARY_TITLES`). A test asserts every library strategy's title equals its name.
6. **Native broker vs TradingView fills (documented, not changed).**
   - The default `ENGINE_CORRECTIONS` (unset = all on) includes `executableCloseFills`: a stop or target touch fills at that candle's close plus adverse slippage. TradingView fills at the order price. This is the live bot's executable model and is kept.
   - `barMagnifier` is also on by default.
   - The native intrabar path is green/red. The Pine emulator uses TradingView's open-nearer-high rule and fills stops/limits at their price.
   - The Strategy Tester states the model under *Capital and execution → How orders fill*, from the run's recorded engine corrections (or "engine default" before a run); Pine runs state the emulator's rules instead.

   A native-strategy comparison with TradingView therefore differs by design unless those corrections are off.
7. **Not available:** "Trendlines – JD", the owner's script (see §A).
8. **No live TradingView side-by-side was run in this lane.** The TradingView-read-out parity rows date from 2026-09-13, `tradingViewNumericParity.test.ts`.

9. **Aroon (fixed in R25).** It now uses TradingView's built-in definition, `100 × (ta.highestbars(high, length + 1) + length) / length` (window `length + 1`, range 0…100). The earlier code used `length` bars on a mistaken belief about the built-in. The source was confirmed from public copies of TradingView's built-in script. **Interpretation, not verified:** ties go to the newest bar (strict comparison scanning from the newest). That is the runtime behaviour of Pine `ta.highestbars`/`lowestbars`, which the script source does not show. On this fixture, 23 of 1,986 windows hold a tied extreme, so those bars are the ones to check in a TradingView read-out.
10. **TRIX (fixed in R25).** It now uses TradingView's `10000 × change(EMA³(ln close))`. The earlier form was Hutson's 100 × ROC₁(EMA³(close)), about 1/100 of TradingView's values. The optional Signal plot (EMA 9) stays hidden by default, as TradingView shows none.
11. **Bollinger BandWidth (fixed in R25).** It now plots TradingView's `((upper − lower) / basis) × 100` and is renamed from "Bollinger Band Width" to TradingView's title. Not added: TradingView's "Highest Expansion" and "Lowest Contraction" (125) reference lines.
12. **Envelope default (fixed in R25).** Percent is 10, TradingView's default (was 2). Saved studies keep their saved value.

   For 9–12: only the chart studies consume these functions. No alert, rating or screener path reads them; this was checked with grep across `frontend/lib`, `frontend/components` and `backend/src`. **Source of the definitions:** public copies of TradingView's built-in scripts (the built-ins' Pine source is viewable in TradingView's editor; support article 43000481659). These copies are TWODS-CAPITAL/Trading-View-Indicators (MIT), forexr.com, and TradingView's own Envelope help, 43000502260 ("20 Period SMA with 10 % Envelopes"). Confirm with one TradingView read-out at integration if any doubt remains.
13. **Parabolic SAR and Fisher Transform (fixed in R25).**
    - **Parabolic SAR** now follows Pine `ta.sar`, the Pine v5 manual's `pine_sar`, which TradingView's built-in uses. That is also what the Pine interpreter, and the "Parabolic SAR Strategy", already used (`pineCorrectness` s26). Before, the classic Wilder variant (direction from the first highs, clamp before the flip test) disagreed by up to 5.5 % of price on this fixture.
    - **Fisher Transform** now applies TradingView's `round_`: values beyond ±0.99 become ±0.999. The old clamp at ±0.999 left (0.99, 0.999) untouched. Remaining difference: a zero hl2 range gives 0 here, where the script gives na.
    - Only the chart studies consume either function. `backend/tests/r25PineLibraryParity.test.ts` now asserts that Pine `ta.sar` (the interpreter) and the chart's Parabolic SAR agree on every bar.
13a. **Tests that pinned the old definitions were updated, not deleted** (`backend/tests/taParity.test.ts`):
     - The Fisher reference quoted TradingView's `round_` but applied a clamp.
     - The Aroon and TRIX references had been written from a misremembered TradingView source.
     - The BBW fraction is now a percentage.
     - The VFI source-text check now asserts that one `vave` series feeds both the cap and the normaliser.

     Each now pins the published built-in definition that the FE R25 tests verify bar by bar.
14. **Percentile Rank (Differs, documented).** It is the statistical mid-rank, `(below + equal/2) / n`, over the window including the current bar. It is not Pine's `ta.percentrank` (the share of the PREVIOUS n values ≤ current). There is no TradingView built-in of this name to match, so it was left unchanged.
15. **Still not numerically verified:**
    - KAMA (seeding conventions vary between TA-Lib and other references).
    - Williams Fractals tie rules.
    - Linear Regression Channel deviation lines.
    - The drawing, profile, session and structure tools listed in the appendix.

## Appendix — every built-in study in the chart catalogue

Generated from `NATIVE_STUDIES` (`frontend/lib/native/catalog.ts`) with `defaultParams` and `warmup(defaults)`.
- **Pane** = overlay (price pane) or pane (own pane).
- **State**: "full history" means the study is unbounded and computed over every loaded bar.
- **Evidence** names the test fixture family: TA-06…TA-09 vectors are TA-Lib / pandas-ta-classic / OpenAlgo references in `frontend/tests/fixtures/ta0*`; TA-01 is the stdlib-Python reference `tests/fixtures/ta01/ref_ta.py`.

| id | Name (UI) | Category | Pane | Default inputs | Warm-up bars | State | Evidence |
|---|---|---|---|---|---|---|---|
| `ma` | Moving Average | moving-average | overlay | maType=EMA, length=9, source=close | 180 | windowed | **Verified numerically** (R25, every bar vs textbook ref); TradingView read-out parity: EMA 21/50/100/200 |
| `rsi` | Relative Strength Index | momentum | pane | length=14, source=close | 280 | windowed | **Verified numerically** (R25, every bar vs textbook ref); TradingView read-out parity: RSI(50) |
| `macd` | MACD | momentum | pane | fast=12, slow=26, signal=9, source=close | 700 | windowed | **Verified numerically** (R25, every bar vs textbook ref); TradingView read-out parity: MACD(14,21,7) |
| `bb` | Bollinger Bands | volatility | overlay | length=20, mult=2, maType=SMA, source=close | 400 | windowed | **Verified numerically** (R25, every bar vs textbook ref); TradingView read-out parity: BB(20,2) |
| `atr` | Average True Range | volatility | pane | length=14 | 280 | windowed | **Verified numerically** (R25, every bar vs textbook ref) |
| `vwap` | VWAP | volume | overlay | source=hlc3, anchor=session, sessionStart=00:00, tz=UTC, bandMode=stdev, mult1=1, mult2=2, mult3=3 | 0 | full history | **Verified numerically** (R25, every bar vs textbook ref); TradingView read-out parity: VWAP session |
| `supertrend` | Supertrend | trend | overlay | period=10, multiplier=3, atrMethod=rma | 200 | full history | **Verified numerically** (R25, every bar vs textbook ref) |
| `stoch` | Stochastic | momentum | pane | kLength=14, kSmooth=1, dSmooth=3 | 54 | windowed | **Verified numerically** (R25, every bar vs textbook ref) |
| `stochrsi` | Stochastic RSI | momentum | pane | rsiLength=14, stochLength=14, kSmooth=3, dSmooth=3, source=close | 560 | windowed | **Verified numerically** (R25 batch 2, every bar vs TradingView definition) |
| `volume` | Volume | volume | pane | showMa=true, maLength=20 | 60 | windowed | **Verified numerically** (R25 batch 3, every bar vs TradingView/Pine definition) |
| `obv` | On Balance Volume | volume | pane | showMa=false, maLength=20 | 0 | full history | **Verified numerically** (R25 batch 2, every bar vs TradingView definition) |
| `adx` | ADX / DMI | trend | pane | diLength=14, adxLength=14 | 560 | windowed | **Verified numerically** (R25 ADX; R26-D1 +DI/−DI every bar vs the Pine `ta.dmi` definition); TradingView read-out parity: ADX(14,14) |
| `kama` | Kaufman's Adaptive Moving Average | moving-average | overlay | length=10, fast=2, slow=30, source=close | 50 | full history | Implemented from the published definition; not independently verified numerically |
| `mcginley` | McGinley Dynamic | moving-average | overlay | length=14, source=close | 70 | full history | **Verified numerically** (R25 batch 3, every bar vs TradingView/Pine definition) |
| `ichimoku` | Ichimoku Cloud | trend | overlay | conversion=9, base=26, spanB=52, displacement=26 | 234 | windowed | **Verified numerically** (R25 batch 3, every bar vs TradingView/Pine definition) |
| `aroon` | Aroon | trend | pane | length=14 | 42 | windowed | **Verified numerically** (R25 batch 2, every bar vs TradingView definition) |
| `psar` | Parabolic SAR | trend | overlay | start=0.02, increment=0.02, maximum=0.2 | 0 | full history | **Verified numerically** (R25 batch 3, every bar vs TradingView/Pine definition) |
| `vortex` | Vortex Indicator | trend | pane | length=14 | 42 | windowed | **Verified numerically** (R25 batch 2, every bar vs TradingView definition) |
| `linregcurve` | Linear Regression Curve | trend | overlay | length=100, source=close | 200 | windowed | **Verified numerically** (R25 batch 2, every bar vs TradingView definition) |
| `linregchannel` | Linear Regression Channel | trend | overlay | length=100, mult=2, source=close | 200 | windowed | Implemented from the published definition; not independently verified numerically |
| `envelopes` | Envelope | trend | overlay | length=20, percent=10, maType=SMA, source=close | 400 | windowed | **Verified numerically** (R25 batch 2, every bar vs TradingView definition) |
| `alma` | Arnaud Legoux Moving Average | moving-average | overlay | length=9, offset=0.85, sigma=6, source=close | 18 | windowed | Verified numerically (TA-01 independent Python ref) |
| `alligator` | Williams Alligator | trend | overlay | jawLength=13, jawOffset=8, teethLength=8, teethOffset=5, lipsLength=5, lipsOffset=3 | 260 | windowed | Verified numerically (TA-01 independent Python ref) |
| `chandelier` | Chandelier Exit | trend | overlay | length=22, mult=3 | 440 | windowed | Verified numerically (TA-01 independent Python ref) |
| `chande_kroll` | Chande Kroll Stop | trend | overlay | p=10, x=1, q=9 | 380 | windowed | Verified numerically (TA-01 independent Python ref) |
| `volatility_stop` | Volatility Stop | trend | overlay | length=20, factor=2, source=close | 400 | full history | Verified numerically (TA-01 independent Python ref) |
| `cci` | Commodity Channel Index | momentum | pane | length=20, source=hlc3 | 60 | windowed | **Verified numerically** (R25 batch 2, every bar vs TradingView definition) |
| `willr` | Williams %R | momentum | pane | length=14 | 42 | windowed | **Verified numerically** (R25 batch 2, every bar vs TradingView definition) |
| `roc` | Rate of Change | momentum | pane | length=9, source=close | 27 | windowed | **Verified numerically** (R25 batch 2, every bar vs TradingView definition) |
| `momentum` | Momentum | momentum | pane | length=10, source=close | 30 | windowed | **Verified numerically** (R25 batch 2, every bar vs TradingView definition) |
| `trix` | TRIX | momentum | pane | length=18, signal=9, source=close | 720 | windowed | **Verified numerically** (R25 batch 2, every bar vs TradingView definition) |
| `ppo` | Percentage Price Oscillator | momentum | pane | fast=12, slow=26, signal=9, source=close | 700 | windowed | **Verified numerically** (R25 batch 2, every bar vs TradingView definition) |
| `tsi` | True Strength Index | momentum | pane | long=25, short=13, signal=13, source=close | 760 | windowed | **Verified numerically** (R25 batch 2, every bar vs TradingView definition) |
| `uo` | Ultimate Oscillator | momentum | pane | len1=7, len2=14, len3=28 | 84 | windowed | **Verified numerically** (R25 batch 2, every bar vs TradingView definition) |
| `ao` | Awesome Oscillator | momentum | pane | fast=5, slow=34 | 102 | windowed | **Verified numerically** (R25 batch 2, every bar vs TradingView definition) |
| `fisher` | Fisher Transform | momentum | pane | length=9 | 45 | full history | **Verified numerically** (R25 batch 3, every bar vs TradingView/Pine definition) |
| `cmo` | Chande Momentum Oscillator | momentum | pane | length=9, source=close | 27 | windowed | **Verified numerically** (R25 batch 2, every bar vs TradingView definition) |
| `dpo` | Detrended Price Oscillator | momentum | pane | length=21, source=close, centered=false | 63 | windowed | **Verified numerically** (R25 batch 2, every bar vs TradingView definition) |
| `coppock` | Coppock Curve | momentum | pane | longRoc=14, shortRoc=11, wmaLength=10, source=close | 72 | windowed | **Verified numerically** (R25 batch 2, every bar vs TradingView definition) |
| `efi` | Elder Force Index | volume | pane | length=13 | 260 | windowed | **Verified numerically** (R25 batch 2, every bar vs TradingView definition) |
| `smi` | Stochastic Momentum Index | momentum | pane | kLength=10, dLength=3, emaLength=3 | 320 | windowed | Verified numerically (TA-01 independent Python ref) |
| `connors_rsi` | Connors RSI | momentum | pane | rsiLength=3, streakLength=2, rankLength=100, source=close | 421 | windowed | Verified numerically (TA-01 independent Python ref) |
| `kst` | Know Sure Thing | momentum | pane | roc1=10, roc2=15, roc3=20, roc4=30, sma1=10, sma2=10, sma3=10, sma4=15, signal=9, source=close | 108 | windowed | Verified numerically (TA-01 independent Python ref) |
| `rvgi` | Relative Vigor Index | momentum | pane | length=10 | 32 | windowed | Verified numerically (TA-01 independent Python ref) |
| `bop` | Balance of Power | momentum | pane |  | 1 | windowed | Verified numerically (TA-01 independent Python ref) |
| `bull_bear_power` | Bull Bear Power | momentum | pane | length=13 | 260 | windowed | Verified numerically (TA-01 independent Python ref) |
| `bbpercent` | Bollinger Bands %b | volatility | pane | length=20, mult=2, source=close | 80 | windowed | **Verified numerically** (R25 batch 2, every bar vs TradingView definition) |
| `bbwidth` | Bollinger BandWidth | volatility | pane | length=20, mult=2, source=close | 80 | windowed | **Verified numerically** (R25 batch 2, every bar vs TradingView definition) |
| `keltner` | Keltner Channels | volatility | overlay | length=20, mult=2, atrLength=10 | 400 | windowed | **Verified numerically** (R25 batch 2, every bar vs TradingView definition) |
| `donchian` | Donchian Channels | volatility | overlay | length=20 | 40 | windowed | **Verified numerically** (R25 batch 2, every bar vs TradingView definition) |
| `chop` | Choppiness Index | volatility | pane | length=14 | 42 | windowed | **Verified numerically** (R25 batch 2, every bar vs TradingView definition) |
| `ulcer` | Ulcer Index | volatility | pane | length=14, source=close | 42 | windowed | Verified numerically (TA-01 independent Python ref) |
| `mass_index` | Mass Index | volatility | pane | length=10, emaLength=9 | 370 | windowed | Verified numerically (TA-01 independent Python ref) |
| `mfi` | Money Flow Index | volume | pane | length=14 | 42 | windowed | **Verified numerically** (R25 batch 2, every bar vs TradingView definition) |
| `cmf` | Chaikin Money Flow | volume | pane | length=20 | 40 | windowed | **Verified numerically** (R25 batch 2, every bar vs TradingView definition) |
| `ad` | Accumulation/Distribution | volume | pane |  | 0 | full history | **Verified numerically** (R25 batch 2, every bar vs TradingView definition) |
| `volosc` | Volume Oscillator | volume | pane | fast=5, slow=10 | 200 | windowed | **Verified numerically** (R25 batch 2, every bar vs TradingView definition) |
| `pvt` | Price Volume Trend | volume | pane |  | 0 | full history | **Verified numerically** (R25 batch 2, every bar vs TradingView definition) |
| `vfi` | Volume Flow Indicator | volume | pane | length=130, coef=0.2, volumeCoef=2.5, signalLength=5, smoothVFI=false | 490 | windowed | **Verified numerically** (R25, every bar vs textbook ref) |
| `chaikin_osc` | Chaikin Oscillator | volume | pane | fast=3, slow=10 | 200 | windowed | Verified numerically (TA-01 independent Python ref) |
| `eom` | Ease of Movement | volume | pane | length=14, divisor=10000 | 30 | windowed | Verified numerically (TA-01 independent Python ref) |
| `stdev` | Standard Deviation | statistics | pane | length=20, output=stdev, source=close | 40 | windowed | **Verified numerically** (R25 batch 2, every bar vs TradingView definition) |
| `zscore` | Z-Score | statistics | pane | length=20, source=close | 40 | windowed | **Verified numerically** (R25 batch 2, every bar vs TradingView definition) |
| `percentile` | Percentile Rank | statistics | pane | length=100, source=close | 200 | windowed | **Differs (documented)**: statistical mid-rank incl. current bar, not ta.percentrank (§E-14) |
| `linregslope` | Linear Regression Slope | statistics | pane | length=100, source=close | 200 | windowed | **Verified numerically** (R25 batch 3, every bar vs TradingView/Pine definition) |
| `rsquared` | R-Squared | statistics | pane | length=100, source=close | 200 | windowed | **Verified numerically** (R25 batch 3, every bar vs TradingView/Pine definition) |
| `hv` | Historical Volatility | statistics | pane | length=10 | 30 | windowed | **Verified numerically** (R25 batch 3, every bar vs TradingView/Pine definition) |
| `pivots` | Pivot Points Standard | levels | overlay | type=Traditional, anchor=auto, lookBack=15, showLabels=true, showPrices=true, labelsPosition=Left | 0 | full history | Checked against definition (levels vs hand computation, pivotPointsStandard.test.ts; P-37 ±0.02); R25 default → Traditional/Auto; R26-D1 Auto ≥1W → Yearly (golden periods in r26IndicatorDefaults.test.ts) |
| `swings` | Swing Highs / Lows | levels | overlay | left=15, right=15 | 120 | full history | Implemented from the published definition; not independently verified numerically |
| `srzones` | Support / Resistance Zones | levels | overlay | pivotLength=15, invalidation=close, maxZones=3 | 90 | full history | Implemented from the published definition; not independently verified numerically |
| `prevperiod` | Previous Period High / Low / Close | levels | overlay | anchor=1d | 0 | full history | Implemented from the published definition; not independently verified numerically |
| `auto_fib` | Auto Fib Retracement | levels | overlay | deviation=3, depth=30, reverse=false, extendLeft=false, extendRight=true | 0 | full history | Implemented from the published definition; not independently verified numerically |
| `flux_sr_mtf` | Support & Resistance (MTF) \| Flux Charts | levels | overlay | pivotLength=15, strength=1, invalidation=Close, expand=Only Valid, showInvalidated=true, tf1On=true, tf1=, tf2On=false, tf2=D, tf3On=false, tf3=W, showBreaks=true, showRetests=true, avoidFalseBreaks=false, breakVolumeThreshold=0.3, inverseBrokenLineColor=false, styleMode=Lines, lineStyle=____, lineWidth=2, zoneSize=1, supportColor=#08998180, resistanceColor=#f2364580, breakColor=#2196f3, textColor=#ffffff80 | 0 | full history | Implemented from the published definition; not independently verified numerically |
| `msb_ob` | Market Structure Break & Order Block | levels | overlay | zigzagLength=9, showZigzag=true, fibFactor=0.33, textSize=tiny, deleteBoxes=false, zigzagColor=#2962ff, msbBullColor=#4caf50, msbBearColor=#f23645, msbWidth=2, buObColor=#4caf504d, buObBorder=#4caf50, buObText=#4caf50, beObColor=#f236454d, beObBorder=#f23645, beObText=#f23645, buBbColor=#4caf504d, buBbBorder=#4caf50, buBbText=#4caf50, beBbColor=#f236454d, beBbBorder=#f23645, beBbText=#f23645 | 0 | full history | Implemented from the published definition; not independently verified numerically |
| `liquidity_swings` | Liquidity Swings [LuxAlgo] | levels | overlay | length=20, area=full, filterBy=count, filterValue=0, showTop=true, topColor=#f23645, topArea=#f2364580, showBtm=true, btmColor=#089981, btmArea=#08998180, labelSize=tiny | 0 | full history | Implemented from the published definition; not independently verified numerically |
| `vrvp` | Visible Range Volume Profile | volume | overlay | rowSize=24, valueArea=70, width=30, layout=rows, allocation=range, split=total, side=right, showValueArea=true, showPoc=true | 0 | windowed | Implemented from the published definition; not independently verified numerically |
| `periodic_vp` | Periodic Volume Profile | volume | overlay | period=1d, maxProfiles=10, rowSize=24, valueArea=70, width=70, layout=rows, allocation=range, split=total, side=left, showValueArea=true, showPoc=true | 0 | full history | Implemented from the published definition; not independently verified numerically |
| `auto_anchored_vp` | Auto Anchored Volume Profile | volume | overlay | anchor=highestHigh, length=100, rowSize=24, valueArea=70, width=70, layout=rows, allocation=range, split=total, side=left, showValueArea=true, showPoc=true | 0 | full history | Implemented from the published definition; not independently verified numerically |
| `twap` | TWAP | moving-average | overlay | source=ohlc4, anchor=session, sessionStart=00:00, tz=UTC | 0 | full history | **Verified numerically** (R25 batch 3, every bar vs TradingView/Pine definition) |
| `trading_sessions` | Trading Sessions | levels | overlay | asiaStart=09:00, asiaEnd=15:00, asiaTz=Asia/Tokyo, londonStart=08:00, londonEnd=16:30, londonTz=Europe/London, nyStart=09:30, nyEnd=16:00, nyTz=America/New_York | 0 | full history | Implemented from the published definition; not independently verified numerically |
| `opening_range` | Opening Range | levels | overlay | sessionStart=09:30, tz=America/New_York, minutes=30 | 0 | full history | Implemented from the published definition; not independently verified numerically |
| `rvol_at_time` | Relative Volume at Time | volume | pane | length=10, mode=cumulative, sessionStart=00:00, tz=UTC | 0 | full history | Implemented from the published definition; not independently verified numerically |
| `adr` | Average Daily Range | volatility | pane | length=14, unit=price, tz=UTC | 0 | full history | Implemented from the published definition; not independently verified numerically |
| `mtp_ohl` | Current Period Open / High / Low | levels | overlay | anchor=day, tz=UTC | 0 | full history | Implemented from the published definition; not independently verified numerically |
| `prev_session_hlc` | Previous Session High / Low / Close | levels | overlay | sessionStart=09:30, sessionEnd=16:00, tz=America/New_York | 0 | full history | Implemented from the published definition; not independently verified numerically |
| `zigzag` | Zig Zag | levels | overlay | deviation=3, depth=10, showPrice=true, showChange=true | 0 | full history | Implemented from the published definition; not independently verified numerically |
| `williams_fractals` | Williams Fractals | levels | overlay | periods=2 | 9 | windowed | Implemented from the published definition; not independently verified numerically |
| `auto_fib_ext` | Auto Fib Extension | levels | overlay | deviation=3, depth=10, extendLeft=false, showSwings=true | 0 | full history | Implemented from the published definition; not independently verified numerically |
| `auto_trendlines` | Auto Trendlines | levels | overlay | left=10, right=10, count=2 | 0 | full history | Implemented from the published definition; not independently verified numerically |
| `auto_pitchfork` | Auto Pitchfork | levels | overlay | deviation=3, depth=10 | 0 | full history | Implemented from the published definition; not independently verified numerically |
| `rsi_divergence` | RSI Divergence | momentum | pane | length=14, source=close, left=5, right=5, rangeLower=5, rangeUpper=60 | 357 | windowed | Implemented from the published definition; not independently verified numerically |
| `net_volume` | Net Volume | volume | pane |  | 2 | windowed | Verified numerically (TA06 reference vectors) |
| `nvi` | Negative Volume Index | volume | pane | emaLength=255 | 0 | full history | Verified numerically (TA06 reference vectors) |
| `pvi` | Positive Volume Index | volume | pane | emaLength=255 | 0 | full history | Verified numerically (TA06 reference vectors) |
| `klinger` | Klinger Oscillator | volume | pane | fast=34, slow=55, signal=13 | 1360 | windowed | Verified numerically (TA06 reference vectors) |
| `pvo` | Percentage Volume Oscillator | volume | pane | fast=12, slow=26, signal=9 | 700 | windowed | Verified numerically (TA06 reference vectors) |
| `trend_strength` | Trend Strength Index | trend | pane | length=14, source=close | 42 | windowed | Verified numerically (TA06 reference vectors) |
| `relative_volatility` | Relative Volatility Index | volatility | pane | length=10, emaLength=14, source=close | 480 | windowed | Verified numerically (TA06 reference vectors) |
| `bbtrend` | BBTrend | volatility | pane | shortLength=20, longLength=50, mult=2, source=close | 150 | windowed | Verified numerically (TA06 reference vectors) |
| `chop_zone` | Chop Zone | trend | pane |  | 710 | windowed | Verified numerically (TA06 reference vectors) |
| `pmo` | Price Momentum Oscillator | momentum | pane | firstLength=35, secondLength=20, signal=10, source=close | 1300 | windowed | Verified numerically (TA06 reference vectors) |
| `rci` | Rank Correlation Index | momentum | pane | length=10, source=close | 30 | windowed | Verified numerically (TA06 reference vectors) |
| `rci_ribbon` | RCI Ribbon | momentum | pane | shortLength=10, middleLength=30, longLength=50, source=close | 150 | windowed | Verified numerically (TA06 reference vectors) |
| `smi_ergodic` | SMI Ergodic Indicator | momentum | pane | longLength=20, shortLength=5, signal=5, source=close | 600 | windowed | Verified numerically (TA06 reference vectors) |
| `smi_ergodic_osc` | SMI Ergodic Oscillator | momentum | pane | longLength=20, shortLength=5, signal=5, source=close | 600 | windowed | Verified numerically (TA06 reference vectors) |
| `woodies_cci` | Woodies CCI | momentum | pane | turboLength=6, length=14, source=close | 48 | windowed | Verified numerically (TA06 reference vectors) |
| `ma_cross` | MA Cross | moving-average | overlay | shortLength=9, longLength=21, maType=SMA, source=close | 44 | windowed | Verified numerically (TA06 reference vectors) |
| `ma_ribbon` | Moving Average Ribbon | moving-average | overlay | ma1Type=SMA, ma1Length=20, ma2Type=SMA, ma2Length=50, ma3Type=SMA, ma3Length=100, ma4Type=SMA, ma4Length=200 | 400 | windowed | Verified numerically (TA06 reference vectors) |
| `median` | Median | moving-average | overlay | source=hl2, length=3, atrLength=14, atrMult=2 | 280 | windowed | Verified numerically (TA06 reference vectors) |
| `t3` | T3 Moving Average | moving-average | overlay | length=5, vfactor=0.7, source=close | 130 | windowed | Verified numerically (TA07 reference vectors) |
| `trima` | Triangular Moving Average | moving-average | overlay | length=20, source=close | 22 | windowed | Verified numerically (TA07 reference vectors) |
| `zlema` | Zero Lag EMA | moving-average | overlay | length=20, source=close | 420 | windowed | Verified numerically (TA07 reference vectors) |
| `vidya` | Variable Index Dynamic Average | moving-average | overlay | length=20, cmoLength=9, source=close | 0 | full history | Verified numerically (TA07 reference vectors) |
| `frama` | Fractal Adaptive Moving Average | moving-average | overlay | length=16 | 0 | full history | Verified numerically (TA07 reference vectors) |
| `mama` | MESA Adaptive Moving Average | moving-average | overlay | fastLimit=0.5, slowLimit=0.05, source=close | 0 | full history | Verified numerically (TA07 reference vectors) |
| `super_smoother` | Ehlers Super Smoother | moving-average | overlay | length=10, source=close | 130 | windowed | Verified numerically (TA07 reference vectors) |
| `ht_trendline` | Hilbert Instantaneous Trendline | moving-average | overlay | source=close | 400 | windowed | Verified numerically (TA07 reference vectors) |
| `accbands` | Acceleration Bands | volatility | overlay | length=20, factor=4 | 21 | windowed | Verified numerically (TA07 reference vectors) |
| `ht_dcperiod` | Hilbert Dominant Cycle Period | cycles | pane | source=close | 400 | windowed | Verified numerically (TA07 reference vectors) |
| `ht_dcphase` | Hilbert Dominant Cycle Phase | cycles | pane | source=close | 400 | windowed | Verified numerically (TA07 reference vectors) |
| `ht_phasor` | Hilbert Phasor Components | cycles | pane | source=close | 400 | windowed | Verified numerically (TA07 reference vectors) |
| `ht_sine` | Hilbert Sine Wave | cycles | pane | source=close | 400 | windowed | Verified numerically (TA07 reference vectors) |
| `ht_trendmode` | Hilbert Trend vs Cycle Mode | cycles | pane | source=close | 400 | windowed | Verified numerically (TA07 reference vectors) |
| `kdj` | KDJ | momentum | pane | length=9, kSmooth=3, dSmooth=3 | 129 | windowed | Verified numerically (TA07 reference vectors) |
| `stc` | Schaff Trend Cycle | momentum | pane | cycleLength=10, fastLength=23, slowLength=50, source=close | 1060 | windowed | Verified numerically (TA07 reference vectors) |
| `squeeze_momentum` | Squeeze Momentum | momentum | pane | bbLength=20, bbMult=2, kcLength=20, kcMult=1.5 | 42 | windowed | Verified numerically (TA07 reference vectors) |
| `wavetrend` | WaveTrend | momentum | pane | channelLength=10, averageLength=21, signalLength=4 | 824 | windowed | Verified numerically (TA07 reference vectors) |
| `accelerator` | Accelerator Oscillator | momentum | pane | fast=5, slow=34, signal=5 | 40 | windowed | Verified numerically (TA07 reference vectors) |
| `imi` | Intraday Momentum Index | momentum | pane | length=14 | 15 | windowed | Verified numerically (TA07 reference vectors) |
| `forecast_osc` | Chande Forecast Oscillator | momentum | pane | length=14, source=close | 16 | windowed | Verified numerically (TA07 reference vectors) |
| `psychological_line` | Psychological Line | momentum | pane | length=12, source=close | 14 | windowed | Verified numerically (TA07 reference vectors) |
| `qstick` | QStick | trend | pane | length=10 | 11 | windowed | Verified numerically (TA07 reference vectors) |
| `efficiency_ratio` | Kaufman Efficiency Ratio | trend | pane | length=10, source=close | 12 | windowed | Verified numerically (TA07 reference vectors) |
| `vhf` | Vertical Horizontal Filter | trend | pane | length=28, source=close | 30 | windowed | Verified numerically (TA07 reference vectors) |
| `center_of_gravity` | Center of Gravity | cycles | pane | length=10, source=close | 12 | windowed | Verified numerically (TA07 reference vectors) |
| `derivative_osc` | Derivative Oscillator | momentum | pane | rsiLength=14, firstLength=5, secondLength=3, signalLength=9, source=close | 449 | windowed | Verified numerically (TA07 reference vectors) |
| `macd_v` | MACD-V | momentum | pane | fast=12, slow=26, signal=9 | 700 | windowed | Verified numerically (TA07 reference vectors) |
| `premier_stoch` | Premier Stochastic Oscillator | momentum | pane | length=8, smoothing=5 | 208 | windowed | Verified numerically (TA07 reference vectors) |
| `chaikin_volatility` | Chaikin Volatility | volatility | pane | length=10, rocLength=10 | 210 | windowed | Verified numerically (TA07 reference vectors) |
| `rogers_satchell` | Rogers-Satchell Volatility | volatility | pane | length=10, annualFactor=0 | 11 | windowed | Verified numerically (TA07 reference vectors) |
| `market_facilitation` | Market Facilitation Index | volume | pane |  | 2 | windowed | Verified numerically (TA07 reference vectors) |
| `williams_ad` | Williams Accumulation/Distribution | volume | pane |  | 0 | full history | Verified numerically (TA07 reference vectors) |
| `kurtosis` | Rolling Kurtosis | statistics | pane | length=30, source=close | 31 | windowed | Verified numerically (TA07 reference vectors) |
| `skewness` | Rolling Skewness | statistics | pane | length=30, source=close | 31 | windowed | Verified numerically (TA07 reference vectors) |
| `mean_deviation` | Mean Absolute Deviation | statistics | pane | length=20, source=close | 21 | windowed | Verified numerically (TA07 reference vectors) |
| `rolling_percentile` | Rolling Percentile | statistics | overlay | length=100, percentile=50, source=close | 101 | windowed | Verified numerically (TA07 reference vectors) |
| `sharpe_ratio` | Rolling Sharpe Ratio | statistics | pane | length=20, annualFactor=0, source=close | 22 | windowed | Verified numerically (TA07 reference vectors) |
| `sortino_ratio` | Rolling Sortino Ratio | statistics | pane | length=20, annualFactor=0, source=close | 22 | windowed | Verified numerically (TA07 reference vectors) |
| `butterworth` | Ehlers Butterworth Filter | moving-average | overlay | length=20, source=close | 210 | windowed | Verified numerically (TA07 reference vectors) |
| `gaussian_filter` | Ehlers Gaussian Filter | moving-average | overlay | length=20, source=close | 210 | windowed | Verified numerically (TA07 reference vectors) |
| `bandpass` | Ehlers Band-Pass Filter | cycles | pane | length=20, bandwidth=0.1, source=close | 0 | full history | Verified numerically (TA07 reference vectors) |
| `laguerre_rsi` | Laguerre RSI | momentum | pane | gamma=0.5, source=close | 41 | windowed | Verified numerically (TA07 reference vectors) |
| `brar` | BRAR | momentum | pane | length=26 | 28 | windowed | Verified numerically (TA07 reference vectors) |
| `ebsw` | Even Better Sinewave | cycles | pane | length=40, bars=10, source=close | 500 | windowed | Verified numerically (TA07 reference vectors) |
| `ibs` | Internal Bar Strength | momentum | pane |  | 1 | windowed | Verified numerically (TA07 reference vectors) |
| `gann_hilo` | Gann HiLo Activator | trend | overlay | highLength=13, lowLength=21 | 0 | full history | Verified numerically (TA07 reference vectors) |
| `pgo` | Pretty Good Oscillator | momentum | pane | length=14 | 560 | windowed | Verified numerically (TA07 reference vectors) |
| `asi` | Accumulative Swing Index | momentum | pane | limitMove=3 | 0 | full history | Verified numerically (TA08 reference vectors) |
| `bias` | BIAS | momentum | pane | length=26, source=close | 26 | windowed | Verified numerically (TA08 reference vectors) |
| `gator` | Gator Oscillator | momentum | pane | jawLength=13, jawShift=8, teethLength=8, teethShift=5, lipsLength=5, lipsShift=3 | 276 | windowed | Verified numerically (TA08 reference vectors) |
| `ttm_trend` | TTM Trend | trend | pane | length=6 | 7 | windowed | Verified numerically (TA08 reference vectors) |
| `coral_trend` | Coral Trend | trend | overlay | length=21, cd=0.4, source=close | 420 | windowed | Verified numerically (TA08 reference vectors) |
| `bbi` | Bull and Bear Index | moving-average | overlay | p1=3, p2=6, p3=12, p4=24, source=close | 24 | windowed | Verified numerically (TA08 reference vectors) |
| `decycler` | Ehlers Decycler | moving-average | overlay | period=60, source=close | 720 | windowed | Verified numerically (TA08 reference vectors) |
| `ultimate_smoother` | Ehlers Ultimate Smoother | moving-average | overlay | length=20, source=close | 243 | windowed | Verified numerically (TA08 reference vectors) |
| `laguerre_filter` | Ehlers Laguerre Filter | moving-average | overlay | gamma=0.8, source=close | 218 | windowed | Verified numerically (TA08 reference vectors) |
| `apz` | Adaptive Price Zone | volatility | overlay | length=20, bandPct=2, source=close | 179 | windowed | Verified numerically (TA08 reference vectors) |
| `standard_error_bands` | Standard Error Bands | volatility | overlay | length=21, mult=2, smoothing=3, source=close | 24 | windowed | Verified numerically (TA08 reference vectors) |
| `relative_volume` | Relative Volume (Prior Bars) | volume | pane | length=20 | 21 | windowed | Verified numerically (TA08 reference vectors) |
| `volume_roc` | Volume Rate of Change | volume | pane | length=12 | 13 | windowed | Verified numerically (TA08 reference vectors) |
| `ehlers_highpass` | Ehlers High-Pass Filter | cycles | pane | length=20, poles=1, source=close | 250 | windowed | Verified numerically (TA08 reference vectors) |
| `reflex` | Ehlers Reflex | cycles | pane | length=20, source=close | 840 | windowed | Verified numerically (TA08 reference vectors) |
| `trendflex` | Ehlers Trendflex | cycles | pane | length=20, source=close | 840 | windowed | Verified numerically (TA08 reference vectors) |
| `cyber_cycle` | Ehlers Cyber Cycle | cycles | pane | alpha=0.07, source=hl2 | 646 | windowed | Verified numerically (TA08 reference vectors) |
| `voss` | Ehlers Voss Predictive Filter | cycles | pane | period=20, predict=3, bandwidth=0.25, source=close | 980 | windowed | Verified numerically (TA08 reference vectors) |
| `cdl_doji` | Doji | patterns | overlay |  | 10 | windowed | Verified numerically (TA09 candlestick_patterns vectors, TA-Lib CDL*) |
| `cdl_doji_star` | Doji Star | patterns | overlay |  | 11 | windowed | Verified numerically (TA09 candlestick_patterns vectors, TA-Lib CDL*) |
| `cdl_dragonfly_doji` | Dragonfly Doji | patterns | overlay |  | 10 | windowed | Verified numerically (TA09 candlestick_patterns vectors, TA-Lib CDL*) |
| `cdl_gravestone_doji` | Gravestone Doji | patterns | overlay |  | 10 | windowed | Verified numerically (TA09 candlestick_patterns vectors, TA-Lib CDL*) |
| `cdl_long_legged_doji` | Long-Legged Doji | patterns | overlay |  | 10 | windowed | Verified numerically (TA09 candlestick_patterns vectors, TA-Lib CDL*) |
| `cdl_hammer` | Hammer | patterns | overlay |  | 11 | windowed | Verified numerically (TA09 candlestick_patterns vectors, TA-Lib CDL*) |
| `cdl_hanging_man` | Hanging Man | patterns | overlay |  | 11 | windowed | Verified numerically (TA09 candlestick_patterns vectors, TA-Lib CDL*) |
| `cdl_inverted_hammer` | Inverted Hammer | patterns | overlay |  | 11 | windowed | Verified numerically (TA09 candlestick_patterns vectors, TA-Lib CDL*) |
| `cdl_shooting_star` | Shooting Star | patterns | overlay |  | 11 | windowed | Verified numerically (TA09 candlestick_patterns vectors, TA-Lib CDL*) |
| `cdl_engulfing` | Engulfing | patterns | overlay |  | 2 | windowed | Verified numerically (TA09 candlestick_patterns vectors, TA-Lib CDL*) |
| `cdl_harami` | Harami | patterns | overlay |  | 11 | windowed | Verified numerically (TA09 candlestick_patterns vectors, TA-Lib CDL*) |
| `cdl_harami_cross` | Harami Cross | patterns | overlay |  | 11 | windowed | Verified numerically (TA09 candlestick_patterns vectors, TA-Lib CDL*) |
| `cdl_piercing` | Piercing Line | patterns | overlay |  | 11 | windowed | Verified numerically (TA09 candlestick_patterns vectors, TA-Lib CDL*) |
| `cdl_dark_cloud_cover` | Dark Cloud Cover | patterns | overlay | penetration=0.5 | 11 | windowed | Verified numerically (TA09 candlestick_patterns vectors, TA-Lib CDL*) |
| `cdl_morning_star` | Morning Star | patterns | overlay | penetration=0.3 | 12 | windowed | Verified numerically (TA09 candlestick_patterns vectors, TA-Lib CDL*) |
| `cdl_evening_star` | Evening Star | patterns | overlay | penetration=0.3 | 12 | windowed | Verified numerically (TA09 candlestick_patterns vectors, TA-Lib CDL*) |
| `cdl_morning_doji_star` | Morning Doji Star | patterns | overlay | penetration=0.3 | 12 | windowed | Verified numerically (TA09 candlestick_patterns vectors, TA-Lib CDL*) |
| `cdl_evening_doji_star` | Evening Doji Star | patterns | overlay | penetration=0.3 | 12 | windowed | Verified numerically (TA09 candlestick_patterns vectors, TA-Lib CDL*) |
| `cdl_three_white_soldiers` | Three White Soldiers | patterns | overlay |  | 12 | windowed | Verified numerically (TA09 candlestick_patterns vectors, TA-Lib CDL*) |
| `cdl_three_black_crows` | Three Black Crows | patterns | overlay |  | 13 | windowed | Verified numerically (TA09 candlestick_patterns vectors, TA-Lib CDL*) |
| `cdl_three_inside` | Three Inside Up/Down | patterns | overlay |  | 12 | windowed | Verified numerically (TA09 candlestick_patterns vectors, TA-Lib CDL*) |
| `cdl_three_outside` | Three Outside Up/Down | patterns | overlay |  | 3 | windowed | Verified numerically (TA09 candlestick_patterns vectors, TA-Lib CDL*) |
| `cdl_marubozu` | Marubozu | patterns | overlay |  | 10 | windowed | Verified numerically (TA09 candlestick_patterns vectors, TA-Lib CDL*) |
| `cdl_spinning_top` | Spinning Top | patterns | overlay |  | 10 | windowed | Verified numerically (TA09 candlestick_patterns vectors, TA-Lib CDL*) |
| `cdl_kicking` | Kicking | patterns | overlay |  | 11 | windowed | Verified numerically (TA09 candlestick_patterns vectors, TA-Lib CDL*) |
| `cdl_abandoned_baby` | Abandoned Baby | patterns | overlay | penetration=0.3 | 12 | windowed | Verified numerically (TA09 candlestick_patterns vectors, TA-Lib CDL*) |
| `cdl_tristar` | Tri-Star | patterns | overlay |  | 12 | windowed | Verified numerically (TA09 candlestick_patterns vectors, TA-Lib CDL*) |
| `cdl_three_methods` | Rising/Falling Three Methods | patterns | overlay |  | 14 | windowed | Verified numerically (TA09 candlestick_patterns vectors, TA-Lib CDL*) |
| `cdl_tasuki_gap` | Tasuki Gap | patterns | overlay |  | 7 | windowed | Verified numerically (TA09 candlestick_patterns vectors, TA-Lib CDL*) |
| `cdl_belt_hold` | Belt-hold | patterns | overlay |  | 10 | windowed | Verified numerically (TA09 candlestick_patterns vectors, TA-Lib CDL*) |
| `cdl_three_line_strike` | Three-Line Strike | patterns | overlay |  | 8 | windowed | Verified numerically (TA09 candlestick_patterns vectors, TA-Lib CDL*) |
| `cdl_on_neck` | On-Neck | patterns | overlay |  | 11 | windowed | Verified numerically (TA09 candlestick_patterns vectors, TA-Lib CDL*) |
| `cpr` | Central Pivot Range | levels | overlay | anchor=1d | 0 | full history | Verified numerically (TA09 reference vectors) |
| `cti` | Correlation Trend Indicator | trend | pane | length=20, source=close | 20 | windowed | Verified numerically (TA09 reference vectors) |
| `natr` | Normalized ATR | volatility | pane | length=14 | 280 | windowed | Verified numerically (TA09 reference vectors) |
| `adxr` | ADX Rating | trend | pane | length=14 | 574 | windowed | Verified numerically (TA09 reference vectors) |
| `tsf` | Time Series Forecast | trend | overlay | length=14, source=close | 14 | windowed | Verified numerically (TA09 reference vectors) |
| `ravi` | Range Action Verification Index | trend | pane | shortLength=7, longLength=65, source=close | 65 | windowed | Verified numerically (TA09 reference vectors) |
| `technical_ratings` | Technical Ratings | trend | pane | basedOn=all | 0 | full history | Verified (R23: votes/counts/scores vs the reference capture, technicalRatingsReference.test.ts); unchanged in R25 |
| `pring_special_k` | Pring's Special K | momentum | pane | signal1=100, signal2=100, source=close | 925 | windowed | Implemented from the published definition; not independently verified numerically |
| `adr_bars` | Advance/Decline Ratio (Bars) | momentum | pane | length=9 | 9 | windowed | Implemented from the published definition; not independently verified numerically |
| `gaps` | Gaps | levels | overlay | deviation=30, partial=false, maxTrail=300 | 15 | full history | Implemented from the published definition; not independently verified numerically |
| `volume_24h` | 24-hour Volume | volume | pane |  | 0 | full history | Implemented from the published definition; not independently verified numerically |
| `visible_average_price` | Visible Average Price | levels | overlay | source=close | 0 | windowed | Implemented from the published definition; not independently verified numerically |
| `vwap_auto_anchored` | VWAP Auto Anchored | volume | overlay | anchor=highestHigh, length=100, source=hlc3 | 0 | full history | Implemented from the published definition; not independently verified numerically |
