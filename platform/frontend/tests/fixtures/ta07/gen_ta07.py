"""TA-07 reference vectors: written by TA-Lib and pandas-ta-classic, NOT by our TypeScript.

Every study added by TA-07 (lib/ta/batches/ta07.ts) is checked against the output of an
independent, published library run on the same bars:

  primary   TA-Lib (C library, BSD-3-Clause; Python wrapper `TA-Lib` 0.8.4)
  cross     pandas-ta-classic 0.9.0 (MIT), called with talib=False so it runs its OWN code

The `cross` column is not what the test asserts; it records whether the two libraries agree,
so a reader can tell "our port matches the reference" from "the reference is one of several
conventions". Where they disagree the vector says which convention we follow and why.

Run with the campaign oracle venv (numpy, pandas, TA-Lib, pandas-ta-classic pinned in
ORACLE/requirements.lock.txt):

  <venv>/bin/python -I tests/fixtures/ta07/gen_ta07.py tests/fixtures/binance-btcusdt-4h.json tests/fixtures/ta07

Format is TA-06's: rows[0:300] of every plot (null = na), the value at the parity bar over all
2000 bars, and the first bar with a value.
"""
import datetime, hashlib, json, math, os, sys, warnings

import numpy as np
import pandas as pd
import talib
import pandas_ta_classic as pta

warnings.filterwarnings("ignore")
np.seterr(all="ignore")

N = 300
SPECS = []


def spec(study, name, params, plots, citation, notes="", cross=None, mask_before=0, primary=None, bars=N):
    """plots: {plot_id: callable(d) -> array}; cross: {plot_id: callable(d) -> array} (pandas-ta-classic).
    mask_before: bars the primary library fills with a placeholder inside its lookback (written as na).
    primary: name of the library `plots` calls, when it is not TA-Lib.
    bars: rows written; longer for a study whose early bars are a seeding convention, so the test can
          check a long converged stretch (the test says from which bar)."""
    SPECS.append(dict(study=study, name=name, params=params, plots=plots, citation=citation, notes=notes,
                      cross=cross or {}, mask_before=mask_before, bars=bars,
                      primary=primary or ("TA-Lib " + talib.__version__)))


TL = "TA-Lib " + talib.__version__ + " "
PT = "pandas-ta-classic " + pta.version + " (talib=False) "

# ── batch 1: adaptive and classic moving averages, bands, Hilbert cycle studies ─────────────
spec("t3", "T3 Moving Average", {"length": 5, "vfactor": 0.7, "source": "close"},
     {"t3": lambda d: talib.T3(d.c, 5, 0.7)}, [TL + "T3", "Tim Tillson, TASC Jan 1998"],
     "GD(x)=EMA(x)(1+v)-EMA(EMA(x))v applied three times; each EMA seeded by the SMA of its first window.",
     cross={"t3": lambda d: pta.t3(d.C, 5, 0.7, talib=False)})
spec("trima", "Triangular Moving Average", {"length": 20, "source": "close"},
     {"trima": lambda d: talib.TRIMA(d.c, 20)}, [TL + "TRIMA"],
     "SMA of an SMA: odd n -> SMA((n+1)/2) twice; even n -> SMA(n/2+1) of SMA(n/2).",
     cross={"trima": lambda d: pta.trima(d.C, 20, talib=False)})
spec("zlema", "Zero Lag EMA", {"length": 20, "source": "close"},
     {"zlema": lambda d: talib.ZLEMA(d.c, 20)}, [TL + "ZLEMA", "Ehlers & Way, Zero Lag (2010)"],
     "EMA(2*src - src[lag]), lag = floor((n-1)/2).", cross={"zlema": lambda d: pta.zlma(d.C, 20)})
spec("vidya", "Variable Index Dynamic Average", {"length": 20, "cmoLength": 9, "source": "close"},
     {"vidya": lambda d: talib.VIDYA(d.c, 20, 9)}, [TL + "VIDYA", "Tushar Chande, The New Technical Trader (1994)"],
     "alpha = 2/(n+1)*|CMO(9)|; CMO over a fixed 9 bars as in Chande and TradingView's published VIDYA.",
     cross={"vidya": lambda d: pta.vidya(d.C, 20)})
spec("frama", "Fractal Adaptive Moving Average", {"length": 16},
     {"frama": lambda d: talib.FRAMA(d.h, d.l, 16)}, [TL + "FRAMA", "John Ehlers, FRAMA (2005)"],
     "Ehlers' fractal dimension from the two half-window and full-window high/low ranges, on hl2. "
     "(pandas-ta-classic 0.9.0 has no FRAMA; its later source does, and ta07.ts follows that loop.)")
spec("mama", "MESA Adaptive Moving Average", {"fastLimit": 0.5, "slowLimit": 0.05, "source": "close"},
     {"mama": lambda d: talib.MAMA(d.c, 0.5, 0.05)[0], "fama": lambda d: talib.MAMA(d.c, 0.5, 0.05)[1]},
     [TL + "MAMA", "John Ehlers, MESA Adaptive Moving Averages, TASC Sep 2001"],
     "Hilbert-transform phase rate sets alpha between the limits; FAMA = MAMA smoothed at alpha/2.",
     cross={"mama": lambda d: pta.mama(d.C, talib=False).iloc[:, 0], "fama": lambda d: pta.mama(d.C, talib=False).iloc[:, 1]})
spec("ht_trendline", "Hilbert Instantaneous Trendline", {"source": "close"},
     {"trendline": lambda d: talib.HT_TRENDLINE(d.c)}, [TL + "HT_TRENDLINE", "John Ehlers, Rocket Science for Traders (2001)"],
     "WMA(4) of the SMA over the smoothed dominant cycle period.",
     cross={"trendline": lambda d: pta.ht_trendline(d.C, talib=False)})
spec("super_smoother", "Ehlers Super Smoother", {"length": 10, "source": "close"},
     {"ssf": lambda d: talib.SSF(d.c, 10)}, [TL + "SSF", "John Ehlers, Cycle Analytics for Traders (2013)"],
     "Two-pole filter a=exp(-1.414*pi/n), input (src+src[1])/2; TA-Lib seeding (pandas-ta-classic omits the input average).",
     cross={"ssf": lambda d: pta.ssf(d.C, 10)})
spec("accbands", "Acceleration Bands", {"length": 20, "factor": 4},
     {"upper": lambda d: talib.ACCBANDS(d.h, d.l, d.c, 20)[0], "middle": lambda d: talib.ACCBANDS(d.h, d.l, d.c, 20)[1],
      "lower": lambda d: talib.ACCBANDS(d.h, d.l, d.c, 20)[2]},
     [TL + "ACCBANDS", "Price Headley, Big Trends in Trading (2002)"],
     "upper = SMA(high*(1+4(h-l)/(h+l))), lower = SMA(low*(1-4(h-l)/(h+l))), middle = SMA(close).",
     cross={"upper": lambda d: pta.accbands(d.H, d.L, d.C, 20, talib=False).iloc[:, 2],
            "middle": lambda d: pta.accbands(d.H, d.L, d.C, 20, talib=False).iloc[:, 1],
            "lower": lambda d: pta.accbands(d.H, d.L, d.C, 20, talib=False).iloc[:, 0]})
spec("ht_dcperiod", "Hilbert Dominant Cycle Period", {"source": "close"},
     {"period": lambda d: talib.HT_DCPERIOD(d.c)}, [TL + "HT_DCPERIOD", "John Ehlers, Rocket Science for Traders (2001)"],
     cross={"period": lambda d: pta.ht_dcperiod(d.C, talib=False)})
spec("ht_dcphase", "Hilbert Dominant Cycle Phase", {"source": "close"},
     {"phase": lambda d: talib.HT_DCPHASE(d.c)}, [TL + "HT_DCPHASE", "John Ehlers, Rocket Science for Traders (2001)"],
     cross={"phase": lambda d: pta.ht_dcphase(d.C, talib=False)})
spec("ht_phasor", "Hilbert Phasor Components", {"source": "close"},
     {"inphase": lambda d: talib.HT_PHASOR(d.c)[0], "quadrature": lambda d: talib.HT_PHASOR(d.c)[1]},
     [TL + "HT_PHASOR", "John Ehlers, Rocket Science for Traders (2001)"],
     cross={"inphase": lambda d: pta.ht_phasor(d.C, talib=False).iloc[:, 0],
            "quadrature": lambda d: pta.ht_phasor(d.C, talib=False).iloc[:, 1]})
spec("ht_sine", "Hilbert Sine Wave", {"source": "close"},
     {"sine": lambda d: talib.HT_SINE(d.c)[0], "leadsine": lambda d: talib.HT_SINE(d.c)[1]},
     [TL + "HT_SINE", "John Ehlers, Rocket Science for Traders (2001)"],
     cross={"sine": lambda d: pta.ht_sine(d.C, talib=False).iloc[:, 0],
            "leadsine": lambda d: pta.ht_sine(d.C, talib=False).iloc[:, 1]})
spec("ht_trendmode", "Hilbert Trend vs Cycle Mode", {"source": "close"},
     {"mode": lambda d: talib.HT_TRENDMODE(d.c).astype(float)}, [TL + "HT_TRENDMODE", "John Ehlers, Rocket Science for Traders (2001)"],
     "1 = trend, 0 = cycle. TA-Lib writes 0 inside its 63-bar lookback; the vector masks those bars as na.",
     cross={"mode": lambda d: pta.ht_trendmode(d.C, talib=False)}, mask_before=63)


# ── batch 2: momentum and trend oscillators ──────────────────────────────────────────────────
def _kdj(d, i): return talib.KDJ(d.h, d.l, d.c, 9, 3, 13, 3, 13)[i]
spec("kdj", "KDJ", {"length": 9, "kSmooth": 3, "dSmooth": 3},
     {"k": lambda d: _kdj(d, 0), "d": lambda d: _kdj(d, 1), "j": lambda d: _kdj(d, 2)},
     [TL + "KDJ", "Stochastic with J = 3K - 2D, smoothed with the 1/3 recursive average"],
     "RSV = stochastic %K raw (9); K and D are Wilder-style averages (alpha 1/3) seeded by an SMA; J = 3K - 2D.",
     cross={"k": lambda d: pta.kdj(d.H, d.L, d.C).iloc[:, 0], "d": lambda d: pta.kdj(d.H, d.L, d.C).iloc[:, 1],
            "j": lambda d: pta.kdj(d.H, d.L, d.C).iloc[:, 2]})
spec("stc", "Schaff Trend Cycle", {"cycleLength": 10, "fastLength": 23, "slowLength": 50, "source": "close"},
     {"stc": lambda d: talib.STC(d.c, 23, 50, 10)}, [TL + "STC", "Doug Schaff, Schaff Trend Cycle (1999)"],
     "A double stochastic of the MACD line, each pass smoothed by a 0.5 factor. The first ~300 bars depend on "
     "how a window with no range and the smoothing are seeded; TA-Lib, pandas-ta-classic and the common Pine form "
     "differ there and agree to 1e-12 after. 800 bars written; the test checks values from bar 240.",
     cross={"stc": lambda d: pta.stc(d.C, 10, 23, 50).iloc[:, 0]}, bars=800)
spec("squeeze_momentum", "Squeeze Momentum",
     {"bbLength": 20, "bbMult": 2, "kcLength": 20, "kcMult": 1.5, "source": "close"},
     {"momentum": lambda d: talib.SQZMOM(d.h, d.l, d.c, 20, 2.0, 20, 2.0, 1.5, 1.0)[0],
      "squeeze": lambda d: (lambda q: (q.iloc[:, 1] - q.iloc[:, 2]).where(q.iloc[:, 0].notna()))(
          pta.squeeze(d.H, d.L, d.C, 20, 2.0, 20, 1.5, lazybear=True))},
     [TL + "SQZMOM (momentum)", PT + "squeeze(lazybear=True) (squeeze state)", "LazyBear, Squeeze Momentum Indicator (TradingView)"],
     "momentum = linreg(close - avg(avg(HH20, LL20), SMA20), 20, 0) (TA-Lib). squeeze = 1 while the Bollinger "
     "Bands (20, 2) are inside the Keltner Channels (SMA20 +/- 1.5 SMA(TR,20)), -1 while outside, 0 otherwise "
     "(pandas-ta-classic: TA-Lib's state output is the three-level Squeeze Pro, a different convention).",
     cross={"momentum": lambda d: pta.squeeze(d.H, d.L, d.C, 20, 2.0, 20, 1.5, lazybear=True).iloc[:, 0]})
spec("wavetrend", "WaveTrend", {"channelLength": 10, "averageLength": 21, "signalLength": 4},
     {"wt1": lambda d: talib.WAVETREND(d.h, d.l, d.c, 10, 21, 4)[0], "wt2": lambda d: talib.WAVETREND(d.h, d.l, d.c, 10, 21, 4)[1]},
     [TL + "WAVETREND", "LazyBear, WaveTrend Oscillator (TradingView)"],
     "esa = EMA(hlc3,10); d = EMA(|hlc3-esa|,10); ci = (hlc3-esa)/(0.015 d); wt1 = EMA(ci,21); wt2 = SMA(wt1,4).")
spec("accelerator", "Accelerator Oscillator", {"fast": 5, "slow": 34, "signal": 5},
     {"ac": lambda d: talib.AC(d.h, d.l, 5, 34, 5)}, [TL + "AC", "Bill Williams, Trading Chaos (1995)"],
     "AO = SMA(hl2,5) - SMA(hl2,34); AC = AO - SMA(AO,5).")
spec("imi", "Intraday Momentum Index", {"length": 14},
     {"imi": lambda d: talib.IMI(d.o, d.c, 14)}, [TL + "IMI", "Tushar Chande"],
     "100 * sum(close-open on up bars) / (sum up + sum |close-open| on down bars) over 14 bars.")
spec("forecast_osc", "Chande Forecast Oscillator", {"length": 14, "source": "close"},
     {"fosc": lambda d: talib.FOSC(d.c, 14)}, [TL + "FOSC", "Tushar Chande, Forecast Oscillator"],
     "100 * (close - TSF[1]) / close: the previous bar's linear-regression forecast for this bar (TA-Lib/Tulip form; "
     "pandas-ta-classic's cfo uses the current bar's regression endpoint instead).",
     cross={"fosc": lambda d: pta.cfo(d.C, 14)})
spec("psychological_line", "Psychological Line", {"length": 12, "source": "close"},
     {"psy": lambda d: talib.PSY(d.c, 12)}, [TL + "PSY"],
     "Percent of the last 12 bars that closed up.", cross={"psy": lambda d: pta.psl(d.C, length=12)})
spec("qstick", "QStick", {"length": 10},
     {"qstick": lambda d: talib.QSTICK(d.o, d.c, 10)}, [TL + "QSTICK", "Tushar Chande, The New Technical Trader (1994)"],
     "SMA(close - open, 10).", cross={"qstick": lambda d: pta.qstick(d.O, d.C, 10)})
spec("efficiency_ratio", "Kaufman Efficiency Ratio", {"length": 10, "source": "close"},
     {"er": lambda d: talib.ER(d.c, 10)}, [TL + "ER", "Perry Kaufman, Smarter Trading (1995)"],
     "|close - close[10]| / sum(|close - close[1]|, 10).", cross={"er": lambda d: pta.er(d.C, 10)})
spec("vhf", "Vertical Horizontal Filter", {"length": 28, "source": "close"},
     {"vhf": lambda d: talib.VHF(d.c, 28)}, [TL + "VHF", "Adam White, Futures (1991)"],
     "(HH - LL of close over 28) / sum(|close - close[1]|, 28).", cross={"vhf": lambda d: pta.vhf(d.C, 28)})
spec("center_of_gravity", "Center of Gravity", {"length": 10, "source": "close"},
     {"cg": lambda d: talib.CG(d.c, 10)}, [TL + "CG", "John Ehlers, Cybernetic Analysis (2004)"],
     "-sum((i+1) * price[i]) / sum(price[i]) over 10 bars.", cross={"cg": lambda d: pta.cg(d.C, 10)})
spec("derivative_osc", "Derivative Oscillator", {"rsiLength": 14, "firstLength": 5, "secondLength": 3, "signalLength": 9, "source": "close"},
     {"dosc": lambda d: talib.DOSC(d.c, 14, 5, 3, 9)}, [TL + "DOSC", "Constance Brown, Technical Analysis for the Trading Professional (1999)"],
     "Wilder RSI(14) double-smoothed by EMA(5) and EMA(3), minus its SMA(9).")
spec("macd_v", "MACD-V", {"fast": 12, "slow": 26, "signal": 9},
     {"macdv": lambda d: talib.MACDV(d.h, d.l, d.c, 12, 26, 9)[0], "signal": lambda d: talib.MACDV(d.h, d.l, d.c, 12, 26, 9)[1],
      "hist": lambda d: talib.MACDV(d.h, d.l, d.c, 12, 26, 9)[2]},
     [TL + "MACDV", "Alex Spiroglou, MACD-V: Volatility Normalised Momentum (2022)"],
     "100 * (EMA12 - EMA26) / ATR(26); signal EMA9; histogram the difference. TA-Lib seeds its averages "
     "differently in the first ~300 bars; ours are SMA-seeded EMAs (as Pine's) over TA-Lib's Wilder ATR (true range "
     "from bar 1; Pine's ta.atr also counts bar 0's high-low). 800 bars "
     "written; the test checks values from bar 320.", bars=800)
spec("premier_stoch", "Premier Stochastic Oscillator", {"length": 8, "smoothing": 5},
     {"pso": lambda d: talib.PSO(d.h, d.l, d.c, 8, 5)}, [TL + "PSO", "Lee Leibfarth, TASC Aug 2008"],
     "Normalised stochastic 0.1*(K-50), double EMA-smoothed (5), mapped by (e^x - 1)/(e^x + 1).")


# ── batch 3: volatility, volume, statistics, Ehlers filters ──────────────────────────────────
spec("chaikin_volatility", "Chaikin Volatility", {"length": 10, "rocLength": 10},
     {"cv": lambda d: talib.CVI(d.h, d.l, 10, 10)}, [TL + "CVI", "Marc Chaikin"],
     "100 * (EMA10(high-low) / EMA10(high-low)[10] - 1).",
     cross={"cv": lambda d: pta.cvi(d.H, d.L, 10) if hasattr(pta, "cvi") else d.C * np.nan})
spec("rogers_satchell", "Rogers-Satchell Volatility", {"length": 10, "annualFactor": 365},
     {"rs": lambda d: 100 * talib.ROGERSSATCHELL(d.o, d.h, d.l, d.c, 10, 365.0)},
     [TL + "ROGERSSATCHELL (x100, annualisation 365)", "Rogers & Satchell, Annals of Applied Probability (1991)"],
     "100 * sqrt(365 * mean(ln(h/c)ln(h/o) + ln(l/c)ln(l/o), 10)): a drift-independent volatility from OHLC. "
     "The x100 (percent) and 365 match this product's Historical Volatility.")
spec("market_facilitation", "Market Facilitation Index", {},
     {"mfi": lambda d: talib.MARKETFI(d.h, d.l, d.v)}, [TL + "MARKETFI", "Bill Williams, Trading Chaos (1995)"],
     "(high - low) / volume.", cross={"mfi": lambda d: pta.marketfi(d.H, d.L, d.V)})
spec("williams_ad", "Williams Accumulation/Distribution", {},
     {"wad": lambda d: talib.WAD(d.h, d.l, d.c)}, [TL + "WAD", "Larry Williams"],
     "Running sum of close - min(low, close[1]) on up closes and close - max(high, close[1]) on down closes; bar 0 is 0.",
     cross={"wad": lambda d: pta.wad(d.H, d.L, d.C)})
spec("kurtosis", "Rolling Kurtosis", {"length": 30, "source": "close"},
     {"kurtosis": lambda d: talib.KURTOSIS(d.c, 30)}, [TL + "KURTOSIS"],
     "Sample excess kurtosis (bias-corrected, the Excel/pandas KURT) over 30 bars.",
     cross={"kurtosis": lambda d: pta.kurtosis(d.C, 30)})
spec("skewness", "Rolling Skewness", {"length": 30, "source": "close"},
     {"skew": lambda d: talib.SKEW(d.c, 30)}, [TL + "SKEW"],
     "Sample skewness (adjusted Fisher-Pearson, the Excel/pandas SKEW) over 30 bars.",
     cross={"skew": lambda d: pta.skew(d.C, 30)})
spec("mean_deviation", "Mean Absolute Deviation", {"length": 20, "source": "close"},
     {"mad": lambda d: talib.AVGDEV(d.c, 20)}, [TL + "AVGDEV"],
     "Mean of |price - SMA| over 20 bars.", cross={"mad": lambda d: pta.mad(d.C, 20)})
spec("rolling_percentile", "Rolling Percentile", {"length": 100, "percentile": 50, "source": "close"},
     {"value": lambda d: talib.PERCENTILE(d.c, 100, 50.0)}, [TL + "PERCENTILE (nearest rank)", "Pine ta.percentile_nearest_rank"],
     "Nearest-rank percentile of the last 100 values: the ceil(p/100 * n)-th smallest.")
spec("sharpe_ratio", "Rolling Sharpe Ratio", {"length": 20, "annualFactor": 365, "source": "close"},
     {"sharpe": lambda d: talib.SHARPE(d.c, 20, 0.0, 365.0)}, [TL + "SHARPE (risk-free 0, annualisation 365)"],
     "mean(simple return) / sample stdev(simple return) over 20 bars, x sqrt(365).")
spec("sortino_ratio", "Rolling Sortino Ratio", {"length": 20, "annualFactor": 365, "source": "close"},
     {"sortino": lambda d: talib.SORTINO(d.c, 20, 0.0, 365.0)}, [TL + "SORTINO (target 0, annualisation 365)"],
     "mean(simple return) / sqrt(mean(min(return, 0)^2)) over 20 bars, x sqrt(365).")
spec("butterworth", "Ehlers Butterworth Filter", {"length": 20, "source": "close"},
     {"filter": lambda d: talib.SWAK_BUTTER(d.c, 20)}, [TL + "SWAK_BUTTER", "John Ehlers, Swiss Army Knife Indicator, TASC Jan 2006"],
     "Two-pole Butterworth low-pass from Ehlers' Swiss Army Knife.")
spec("gaussian_filter", "Ehlers Gaussian Filter", {"length": 20, "source": "close"},
     {"filter": lambda d: talib.SWAK_GAUSS(d.c, 20)}, [TL + "SWAK_GAUSS", "John Ehlers, Swiss Army Knife Indicator, TASC Jan 2006"],
     "Two-pole Gaussian low-pass from Ehlers' Swiss Army Knife.")
spec("bandpass", "Ehlers Band-Pass Filter", {"length": 20, "bandwidth": 0.1, "source": "close"},
     {"bp": lambda d: talib.SWAK_BP(d.c, 20, 0.1)}, [TL + "SWAK_BP", "John Ehlers, Swiss Army Knife Indicator, TASC Jan 2006"],
     "Band-pass filter centred on a 20-bar cycle, bandwidth 0.1, from Ehlers' Swiss Army Knife.")

# ── batch 4: studies whose reference is pandas-ta-classic (no TA-Lib equivalent) ────────────────
# For these the independent corroboration is OpenAlgo's MIT JavaScript port of mihakralj's Pine
# (a third implementation), run on the same bars by EVIDENCE/ta07/oa_crosscheck.mjs; its agreement is
# stated in each note. IBS is TA-Lib's.
spec("laguerre_rsi", "Laguerre RSI", {"gamma": 0.5, "source": "close"},
     {"lrsi": lambda d: pta.lrsi(d.C, gamma=0.5)}, [PT + "lrsi", "John Ehlers, Time Warp - Without Space Travel (2004)"],
     "Four-stage Laguerre filter seeded at the first close; LRSI = 100*CU/(CU+CD) of its stage differences, from bar 1; "
     "0 when the stages are equal. OpenAlgo's port (0..1 scale) agrees to 1e-9 from bar 51 (it seeds differently).",
     primary=PT.strip())
spec("brar", "BRAR", {"length": 26},
     {"ar": lambda d: pta.brar(d.O, d.H, d.L, d.C, 26).iloc[:, 0], "br": lambda d: pta.brar(d.O, d.H, d.L, d.C, 26).iloc[:, 1]},
     [PT + "brar"],
     "AR = 100*sum(high-open)/sum(open-low); BR = 100*sum(max(high-close[1],0))/sum(max(close[1]-low,0)), 26 bars. "
     "OpenAlgo's port agrees exactly.", primary=PT.strip())
spec("ebsw", "Even Better Sinewave", {"length": 40, "bars": 10, "source": "close"},
     {"ebsw": lambda d: pta.ebsw(d.C, 40, 10)}, [PT + "ebsw", "John Ehlers, Cycle Analytics for Traders (2013)"],
     "High-pass (length 40) then Super Smoother (10), normalised by its power to -1..1; recursion from bar 11, reported "
     "from bar 40 (the prorealcode listing). OpenAlgo's port agrees to 1e-9 from bar 157.", primary=PT.strip())
spec("gann_hilo", "Gann HiLo Activator", {"highLength": 13, "lowLength": 21},
     {"hilo": lambda d: pta.hilo(d.H, d.L, d.C, 13, 21).iloc[:, 0]}, [PT + "hilo", "Robert Krausz, TASC Feb 1998"],
     "SMA13(high) and SMA21(low); after a close above the previous bar's high average the line is the low average, "
     "after a close below the previous low average it is the high average, otherwise it holds. Our code is written "
     "from that definition, not ported.", primary=PT.strip())
spec("pgo", "Pretty Good Oscillator", {"length": 14},
     {"pgo": lambda d: pta.pgo(d.H, d.L, d.C, 14)}, [PT + "pgo", "Mark Johnson"],
     "(close - SMA14(close)) / EMA14(ATR14), ATR as TA-Lib's (Wilder, true range from bar 1). Written from the "
     "definition, not ported.", primary=PT.strip())
spec("ibs", "Internal Bar Strength", {},
     {"ibs": lambda d: talib.IBS(d.h, d.l, d.c)}, [TL + "IBS"],
     "(close - low) / (high - low): where the bar closed within its own range.")

# ── driver ───────────────────────────────────────────────────────────────────────────────────
class Data:
    def __init__(self, rows):
        self.t = [r[0] for r in rows]
        for k, j in (("o", 1), ("h", 2), ("l", 3), ("c", 4), ("v", 5)):
            arr = np.array([float(r[j]) for r in rows], dtype=float)
            setattr(self, k, arr)
            setattr(self, k.upper(), pd.Series(arr))


def as_array(x):
    if isinstance(x, (pd.Series, pd.DataFrame)):
        x = x.to_numpy(dtype=float)
    return np.asarray(x, dtype=float)


def first_valid(a):
    idx = np.flatnonzero(~np.isnan(a))
    return int(idx[0]) if idx.size else None


def main():
    fixture_path, out_dir = sys.argv[1], sys.argv[2]
    only = set(sys.argv[3].split(",")) if len(sys.argv) > 3 else None
    raw = open(fixture_path, "rb").read()
    d = Data(json.loads(raw)["rows"])
    parity_ms = int(datetime.datetime(2026, 9, 13, tzinfo=datetime.timezone.utc).timestamp() * 1000)
    at = d.t.index(parity_ms)
    meta = {"path": "platform/frontend/tests/fixtures/binance-btcusdt-4h.json",
            "sha256": hashlib.sha256(raw).hexdigest(), "bars_in_fixture": len(d.t),
            "vector_bars": "rows[0:bars], computed causally from row 0",
            "parity_bar": {"index": at, "openTime": parity_ms}}
    summary = {}
    for s in SPECS:
        if only and s["study"] not in only:
            continue
        plots = {}
        for pid, fn in s["plots"].items():
            a = as_array(fn(d)).copy()
            a[np.isinf(a)] = np.nan
            a[: s["mask_before"]] = np.nan
            plots[pid] = a
        cross = {}
        for pid, fn in s["cross"].items():
            b = as_array(fn(d))
            a = plots[pid]
            both = ~np.isnan(a) & ~np.isnan(b)
            tail = both.copy()
            tail[: len(a) // 2] = False
            rel = np.abs(a - b) / np.maximum(1, np.abs(a))
            cross[pid] = {"library": PT.strip(), "first_valid": first_valid(b),
                          "max_rel_diff_all": float(rel[both].max()) if both.any() else None,
                          "max_rel_diff_second_half": float(rel[tail].max()) if tail.any() else None}
        doc = {"study": s["study"], "name": s["name"], "reference": s["primary"], "citation": s["citation"],
               "params": s["params"], "notes": s["notes"], "fixture": dict(meta, vector_bars=f"rows[0:{s['bars']}], computed causally from row 0"),
               "first_valid_index": {p: first_valid(a) for p, a in plots.items()},
               "at_parity_bar": {p: (None if math.isnan(a[at]) else float(a[at])) for p, a in plots.items()},
               "cross_check": cross,
               "tolerance": "1e-9 relative (Hilbert-transform studies 1e-8); null = na",
               "plots": {p: [None if math.isnan(x) else float(x) for x in a[:s["bars"]]] for p, a in plots.items()}}
        with open(os.path.join(out_dir, f"{s['study']}.json"), "w") as f:
            json.dump(doc, f, indent=0)
        summary[s["study"]] = {"first": doc["first_valid_index"],
                               "cross": {p: (c["first_valid"], c["max_rel_diff_all"], c["max_rel_diff_second_half"])
                                         for p, c in cross.items()}}
    for k, v in summary.items():
        print(k, json.dumps(v))


if __name__ == "__main__":
    main()
