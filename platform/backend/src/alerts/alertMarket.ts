/**
 * OWNER17 AL-01: which markets the notification alert engine evaluates.
 *
 * The runner began as a Binance Spot websocket consumer, and an alert's
 * `symbol` was the bare Binance ticker it streams (`BTCUSDT`). From a host
 * where Binance answers HTTP 451 that meant no alert could ever fire, and the
 * chart said so in one toast. The engine is unchanged — same conditions, same
 * planner, same delivery and dedupe — but it now reads its bars from one of
 * two sources:
 *
 *   - Binance Spot: the existing websocket + candle store path, untouched.
 *     Its rows keep the bare ticker in `symbol`.
 *   - Any other market the shared market layer can serve with session
 *     semantics — crypto spot on any venue the registry reaches (Coinbase,
 *     Kraken, …), U.S. stocks and ETFs (Alpaca, raw prices, regular session)
 *     and OANDA FX and metals (mid prices) — read through `resolveSpotMarket`
 *     and `readSpotFeed`, the functions the canonical backtest and the chart's
 *     candles route already use. Their rows store the canonical id (upper-cased,
 *     like every alert symbol) in `symbol`, so one user's Coinbase BTC/USD and
 *     Kraken BTC/USD alerts are two alerts under the existing unique indexes.
 *
 * Identity is exact: an alert on Coinbase BTC/USD reads Coinbase BTC/USD bars
 * and nothing else. No other venue is ever tried in its place.
 *
 * Off Binance there is no live stream in this process, so those alerts are
 * evaluated when each bar CLOSES (`once_per_bar_close`, and `once_only` on the
 * same cadence). The intrabar frequencies are refused in words rather than
 * accepted and quietly evaluated at bar close.
 */
import type { InstrumentType } from "../market/model";
import { canonicalizeLegacySpotSymbol, normalizeCanonicalInstrumentId } from "../market/model";
import type { ProviderRegistry } from "../market/registry";
import { assertSymbol } from "../data/binanceRest";
import {
  BacktestMarketError, marketWords, resolveSpotMarket, spotFeedPlan, type ResolvedSpotMarket,
} from "../engine/marketSource";
import { INTERVAL_MS, isInterval, type Interval } from "../types/market";
import { dailyBarsForAnchor, isCalendarPivotAnchor, pivotAnchorLabel } from "../engine/pivotLevels";
import { describeFrequency, isIntrabar, type AlertFrequency } from "./alertFrequency";

/** What an alert can be armed on, in one phrase, for refusals. */
export const ALERT_MARKETS_WORDS = "crypto spot markets, U.S. stocks and ETFs, and OANDA FX and metals";

const CLASS_WORDS: Record<InstrumentType, string> = {
  spot: "a spot market",
  perpetual: "a perpetual futures contract",
  future: "a dated futures contract",
  continuous_future: "a continuous futures series",
  stock: "a stock",
  etf: "an ETF",
  fx_pair: "an FX pair",
  commodity: "a commodity",
  index: "an index",
};

const ALERTABLE_TYPES: ReadonlySet<string> = new Set(["spot", "stock", "etf", "fx_pair", "commodity"]);

export type AlertPriceBasis = "last" | "mid";

export type AlertMarket =
  /** The existing Binance Spot websocket path; `symbol` is the bare ticker. */
  | { path: "binance"; symbol: string; canonicalInstrumentId: string | null; priceBasis: "last" }
  /** The shared market layer; `symbol` is the upper-cased canonical id. */
  | { path: "canonical"; symbol: string; canonicalInstrumentId: string; type: InstrumentType; venueId: string;
    priceBasis: AlertPriceBasis };

const BINANCE_SPOT = /^instrument:v1:BINANCE:spot:([A-Z0-9]+):([A-Z0-9]+):[A-Z0-9]+:spot$/i;

/**
 * Which path an alert symbol takes, or why it cannot be armed. Pure: reads
 * nothing, so list filters and the runner's feed split can call it freely.
 */
export function classifyAlertMarket(raw: string): AlertMarket | { error: string; status: number } {
  const value = String(raw ?? "").trim();
  const canonical = normalizeCanonicalInstrumentId(value);
  if (canonical) {
    const binance = BINANCE_SPOT.exec(canonical);
    if (binance) {
      return { path: "binance", symbol: `${binance[1]}${binance[2]}`.toUpperCase(), canonicalInstrumentId: canonical,
        priceBasis: "last" };
    }
    const parts = canonical.split(":");
    const venueId = parts[2]!;
    const type = parts[3] as InstrumentType;
    if (!ALERTABLE_TYPES.has(type) || (type === "commodity" && venueId !== "OANDA")) {
      const what = type === "commodity"
        ? "a commodity, and only OANDA metals come with the trading hours an alert needs here"
        : CLASS_WORDS[type] ?? "not one of them";
      return { error: `Alerts run on ${ALERT_MARKETS_WORDS}; ${marketWords(canonical)} is ${what}.`, status: 422 };
    }
    return {
      path: "canonical", symbol: canonical.toUpperCase(), canonicalInstrumentId: canonical, type, venueId,
      // OANDA publishes no last trade: its bars are mid prices.
      priceBasis: type === "fx_pair" || type === "commodity" ? "mid" : "last",
    };
  }
  let symbol: string;
  try { symbol = assertSymbol(value); } catch { return { error: "symbol must be 2-24 uppercase letters or digits", status: 400 }; }
  return { path: "binance", symbol, canonicalInstrumentId: canonicalizeLegacySpotSymbol(symbol), priceBasis: "last" };
}

/** The canonical id a stored alert symbol names, when it is not a Binance ticker; else null. */
export function canonicalAlertId(symbol: string): string | null {
  const market = classifyAlertMarket(symbol);
  return "path" in market && market.path === "canonical" ? market.canonicalInstrumentId : null;
}

/** "Coinbase BTC/USD", "Nasdaq AAPL" — for sentences and notification titles. Never identity. */
export function alertMarketLabel(symbol: string): string {
  const canonical = canonicalAlertId(symbol);
  return canonical ? marketWords(canonical) : symbol;
}

/**
 * Bars a condition reads before its first value, where lengths stack: the
 * longest of its own lengths. Gate lengths are not counted (a gate with no
 * reading shuts the alert, it never opens it).
 */
export function historyNeed(columns: Readonly<Record<string, unknown>>): number {
  const n = (key: string): number => {
    const value = columns[key];
    return typeof value === "number" && Number.isFinite(value) ? value : 0;
  };
  return Math.max(
    n("maLength"), n("ma2Length"),
    n("rsiLength") + n("rsiMaLength"),
    n("macdSlow") + n("macdSignal"),
    n("stPeriod"), n("bbLength"),
    n("stochKLength") + n("stochKSmooth") + n("stochDSmooth"),
    n("adxDiLength") + n("adxSmoothing"),
  );
}

export interface CanonicalAlertCheck {
  timeframe: Interval;
  frequency: AlertFrequency;
  conditionKind: string;
  /** The condition's columns (`toColumns`), for the pivot anchor and the warm-up. */
  columns: Readonly<Record<string, unknown>>;
  /** Every other timeframe a gate reads. */
  gateTimeframes: readonly string[];
}

export type CanonicalAlertAdmission =
  | { ok: true; providerId: string; market: ResolvedSpotMarket }
  | { ok: false; status: 404 | 422; error: string };

const refuse = (error: string, status: 404 | 422 = 422): CanonicalAlertAdmission => ({ ok: false, status, error });

/**
 * Whether an alert on a non-Binance market can be evaluated here, asked of the
 * provider registry before anything is stored. Every refusal is a sentence the
 * dialog shows as it is.
 */
export async function admitCanonicalAlert(registry: ProviderRegistry, canonicalId: string,
  check: CanonicalAlertCheck): Promise<CanonicalAlertAdmission> {
  const label = marketWords(canonicalId);
  if (check.conditionKind === "candlestick_pattern") {
    return refuse(`Candlestick pattern alerts run on Binance Spot only; ${label} is not, so this alert cannot be armed here.`);
  }
  if (isIntrabar(check.frequency)) {
    return refuse(`Alerts on ${label} are evaluated when each bar closes. "${describeFrequency(check.frequency)}" `
      + "needs a live price stream this server keeps only for Binance Spot. Choose Once per bar close or Once only.");
  }
  let market: ResolvedSpotMarket;
  try {
    market = await resolveSpotMarket(registry, canonicalId);
  } catch (error) {
    if (error instanceof BacktestMarketError) {
      return refuse(error.message.replace(/^Backtests run on [^;]*;/, `Alerts run on ${ALERT_MARKETS_WORDS};`), error.statusCode);
    }
    return refuse(`The market list for ${label} could not be read just now. Try again.`);
  }
  if (market.kind === "equity") {
    // Alpaca's free plan serves IEX bars 15 minutes after they close.
    const embargoMs = (market.instrument.equity?.marketData.historicalEmbargoSeconds ?? 0) * 1000;
    const shortest = Math.max(INTERVAL_MS["1h"], embargoMs * 4);
    if (INTERVAL_MS[check.timeframe] < shortest) {
      return refuse(`Alerts on ${label} run on 1h bars or longer: ${market.providerLabel} serves its bars to this server `
        + `${Math.round(embargoMs / 60_000)} minutes after they close, too late for a ${check.timeframe} alert to mean anything.`);
    }
  }
  const intervals: Interval[] = [check.timeframe];
  for (const tf of check.gateTimeframes) if (isInterval(tf) && !intervals.includes(tf)) intervals.push(tf);
  const anchor = check.columns.pivotAnchor;
  if (typeof anchor === "string" && anchor) {
    if (isCalendarPivotAnchor(anchor)) {
      // R26-D1: a calendar anchor is folded from closed 1d bars, so the venue
      // must serve 1d bars and hold enough of them for the period.
      if (!intervals.includes("1d")) intervals.push("1d");
      let window: number | undefined;
      try {
        window = spotFeedPlan(registry, market, "1d").provider.candles.pagination.maximumBars;
      } catch (error) {
        if (error instanceof BacktestMarketError) return refuse(error.message);
        throw error;
      }
      const need = dailyBarsForAnchor(anchor);
      if (window !== undefined && window - 1 < need) {
        return refuse(`${market.providerLabel} keeps only its most recent ${window.toLocaleString("en-US")} daily bars, `
          + `and ${pivotAnchorLabel(anchor)} pivots need ${need.toLocaleString("en-US")}. Choose a shorter pivot period.`);
      }
    } else {
      if (!isInterval(anchor)) return refuse(`${anchor} is not a pivot period this server can read for ${label}.`);
      if (!intervals.includes(anchor)) intervals.push(anchor);
    }
  }
  for (const interval of intervals) {
    let provider;
    let plan;
    try {
      ({ provider, plan } = spotFeedPlan(registry, market, interval));
    } catch (error) {
      if (error instanceof BacktestMarketError) return refuse(error.message);
      throw error;
    }
    if (interval !== check.timeframe) continue;
    // A venue with a recent-history window (Kraken: 720 bars) must still hold the warm-up.
    const window = provider.candles.pagination.maximumBars;
    const need = historyNeed(check.columns);
    if (window !== undefined && need > 0) {
      // The window counts the bar still forming, which an alert never reads
      // (live probe 2026-12-17: Kraken 1h served 719 closed bars).
      const available = Math.floor((window * INTERVAL_MS[plan.source]) / plan.ms) - 1;
      if (need > available) {
        return refuse(`${market.providerLabel} keeps only its most recent ${window.toLocaleString("en-US")} ${plan.source} bars `
          + `(${available.toLocaleString("en-US")} closed ${check.timeframe} bars), and this alert needs ${need.toLocaleString("en-US")} `
          + "to warm up. Choose a shorter length or a longer timeframe.");
      }
    }
  }
  return { ok: true, providerId: market.providerId, market };
}
