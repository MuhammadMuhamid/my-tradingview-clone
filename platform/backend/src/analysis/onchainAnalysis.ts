/**
 * R25: historical analysis panels for a VERIFIED crypto asset — Financials
 * (valuation, supply, drawdown, MVRV, TVL), Network (activity, fees, mining)
 * and Ownership (addresses with balance, exchange holdings).
 *
 * Builders are pure: they take what each source answered and return panels
 * plus, for every family the brief asks about that cannot be shown, the
 * exact reason. Formulas are definitional and use ONE source's same-day
 * values; each is written in the panel's `definition`.
 *
 * Sources: Coin Metrics Community (coinMetrics.ts — licence and limits
 * there), DefiLlama (keyless free API; chain TVL and chain fees, chosen by
 * DefiLlama's own `gecko_id` equal to the verified CoinGecko id), CoinGecko
 * (current max supply, 365-day market-cap history for assets Coin Metrics'
 * community tier does not cover).
 */
import type { CmAsset, CmData } from "./coinMetrics";
import { CM_METRICS } from "./coinMetrics";
import { DAY_MS, joinDaily, series, trailingMean, type DailySeries, type Panel, type Point, type Unavailable } from "./panels";

const nonNull = <T>(x: T | null | undefined): x is T => x !== null && x !== undefined;
const CM = "coinmetrics", DL = "defillama", CG = "coingecko";

const NOT_COMMUNITY = "Coin Metrics publishes it only in its paid tier, and no other free source with terms that permit this use publishes it";

/** The price line drawn for context on a panel (right axis), when Coin Metrics has one. */
function priceSeries(cm: CmData | null, label = "Price"): DailySeries | null {
  const p = cm?.PriceUSD;
  return p ? series({ key: "price", label, unit: "USD", axis: "right", kind: "line", role: "price" }, p) : null;
}

/** Drawdown from the running maximum of a daily price series, in % (0 at a new high). */
export function drawdownFromHigh(points: readonly Point[]): Point[] {
  let peak = -Infinity;
  const out: Point[] = [];
  for (const [t, v] of [...points].sort((a, b) => a[0] - b[0])) {
    if (!(v > 0)) continue;
    if (v > peak) peak = v;
    out.push([t, (v / peak - 1) * 100]);
  }
  return out;
}

/**
 * R26 visual parity — MVRV Z-Score (the standard definition): (market cap − realized cap) ÷ the standard deviation
 * of market cap. Realized cap = market cap ÷ MVRV, the same day. The deviation is taken over every day UP TO that
 * day (expanding window, population σ) so no day uses later data; a day enters once `minDays` of history exist.
 */
export function mvrvZScore(cap: readonly Point[], mvrv: readonly Point[], minDays = 365): Point[] {
  const m = new Map<number, number>();
  for (const [t, v] of mvrv) m.set(Math.floor(t / DAY_MS) * DAY_MS, v);
  let n = 0, mean = 0, m2 = 0;
  const out: Point[] = [];
  for (const [t0, c] of [...cap].sort((a, b) => a[0] - b[0])) {
    if (!(c > 0)) continue;
    n++; const d = c - mean; mean += d / n; m2 += d * (c - mean); // Welford: running mean and variance
    const t = Math.floor(t0 / DAY_MS) * DAY_MS, r = m.get(t);
    if (n < minDays || !r || !(r > 0)) continue;
    const sd = Math.sqrt(m2 / n);
    if (sd > 0) out.push([t, (c - c / r) / sd]);
  }
  return out;
}

/** Ordinary least squares y = a + b·x; null under 30 points. */
function ols(xs: number[], ys: number[]): { a: number; b: number; r2: number; n: number } | null {
  const n = xs.length;
  if (n < 30) return null;
  const mx = xs.reduce((s, x) => s + x, 0) / n, my = ys.reduce((s, y) => s + y, 0) / n;
  let sxy = 0, sxx = 0, syy = 0;
  for (let i = 0; i < n; i++) { sxy += (xs[i]! - mx) * (ys[i]! - my); sxx += (xs[i]! - mx) ** 2; syy += (ys[i]! - my) ** 2; }
  if (sxx === 0 || syy === 0) return null;
  const b = sxy / sxx;
  return { a: my - b * mx, b, r2: (sxy * sxy) / (sxx * syy), n };
}

/** Bitcoin's genesis block, 2009-01-03 UTC — day 0 of the power-law model. */
export const BTC_GENESIS_MS = Date.UTC(2009, 0, 3);

/**
 * Power-law MODEL: log10(price) = a + b · log10(days since the genesis block), fitted here by least squares over every
 * daily price. A curve fitted to past prices — not a forecast and not a fair value.
 */
export function powerLawModel(price: readonly Point[], genesisMs = BTC_GENESIS_MS): { points: Point[]; a: number; b: number; r2: number; n: number } | null {
  const rows = price.filter(([t, p]) => p > 0 && t > genesisMs).map(([t, p]) => [Math.floor(t / DAY_MS) * DAY_MS, p] as Point);
  const fit = ols(rows.map(([t]) => Math.log10((t - genesisMs) / DAY_MS)), rows.map(([, p]) => Math.log10(p)));
  if (!fit) return null;
  return { ...fit, points: rows.map(([t]) => [t, 10 ** (fit.a + fit.b * Math.log10((t - genesisMs) / DAY_MS))] as Point) };
}

/**
 * Stock-to-flow MODEL: stock-to-flow = current supply ÷ the coins issued over the trailing 365 days; then
 * ln(market cap) = a + b · ln(stock-to-flow) fitted here by least squares, and the model price = e^(a + b·ln SF) ÷ supply.
 * A curve fitted to past market caps — not a forecast and not a fair value.
 */
export function stockToFlowModel(supply: readonly Point[], issuance: readonly Point[], cap: readonly Point[]): { points: Point[]; a: number; b: number; r2: number; n: number } | null {
  const iss = [...issuance].sort((x, y) => x[0] - y[0]);
  const flow = new Map<number, number>();
  let sum = 0, first = 0;
  for (let i = 0; i < iss.length; i++) {
    sum += iss[i]![1];
    while (iss[first]![0] <= iss[i]![0] - 365 * DAY_MS) sum -= iss[first++]![1];
    if (iss[i]![0] - iss[0]![0] >= 364 * DAY_MS && i - first + 1 >= 360) flow.set(Math.floor(iss[i]![0] / DAY_MS) * DAY_MS, sum);
  }
  const sf = joinDaily(supply, [...flow.entries()], (s, f) => f > 0 && s > 0 ? s / f : null);
  const capBy = new Map(cap.map(([t, c]) => [Math.floor(t / DAY_MS) * DAY_MS, c]));
  const fitRows = sf.filter(([t]) => (capBy.get(t) ?? 0) > 0);
  const fit = ols(fitRows.map(([, x]) => Math.log(x)), fitRows.map(([t]) => Math.log(capBy.get(t)!)));
  if (!fit) return null;
  const supplyBy = new Map(supply.map(([t, s]) => [Math.floor(t / DAY_MS) * DAY_MS, s]));
  const points = sf.map(([t, x]) => [t, Math.exp(fit.a + fit.b * Math.log(x)) / supplyBy.get(t)!] as Point).filter(([, v]) => Number.isFinite(v));
  return { ...fit, points };
}

export interface FinancialInputs {
  entryId: string; entryName: string; symbol: string;
  cmEntry: CmAsset | null;
  /** Null when Coin Metrics was not read (disabled, unmapped or failed: `cmWhy`). */
  cm: CmData | null; cmWhy: string | null;
  /** CoinGecko's 365-day daily market caps (used when Coin Metrics has none for the asset). */
  marketCap365: Point[] | null;
  maxSupply: number | null;
  tvl: { chain: string; points: Point[] } | null; tvlWhy: string | null;
  /** BGeometrics (Bitcoin only): SOPR, supply in profit (BTC), NVT ratio; null when not read (`bgWhy`). */
  bg?: { sopr?: Point[]; supplyProfit?: Point[]; nvt?: Point[]; dominance?: Point[] } | null; bgWhy?: string | null;
}

export function buildFinancialPanels(i: FinancialInputs): { panels: Panel[]; unavailable: Unavailable[] } {
  const panels: Panel[] = [];
  const unavailable: Unavailable[] = [];
  const price = priceSeries(i.cm);
  const cmName = i.cmWhy ?? `Coin Metrics' free tier does not cover ${i.entryName} for this metric`;

  // Market capitalization — Coin Metrics' full history where it has one, else CoinGecko's last 365 days.
  const cmCap = i.cm?.CapMrktCurUSD ? series({ key: "market_cap", label: "Market cap", unit: "USD", axis: "left", kind: "area", role: "metric" }, i.cm.CapMrktCurUSD) : null;
  // Next best: Coin Metrics' market cap on the ESTIMATED circulating supply (Solana), labelled as such; then CoinGecko's last 365 days.
  const estCap = !cmCap && i.cm?.CapMrktEstUSD ? series({ key: "market_cap", label: "Market cap (estimated supply)", unit: "USD", axis: "left", kind: "area", role: "metric" }, i.cm.CapMrktEstUSD) : null;
  const cgCap = !cmCap && !estCap && i.marketCap365 ? series({ key: "market_cap", label: "Market cap", unit: "USD", axis: "left", kind: "area", role: "metric" }, i.marketCap365) : null;
  if (cmCap || estCap || cgCap) {
    panels.push({ key: "market_cap", title: "Market capitalization", logAllowed: true, scale: cmCap || estCap ? "log" : "linear",
      description: "The asset's total value at the market price, day by day.",
      definition: cmCap ? `${CM_METRICS.CapMrktCurUSD} (Coin Metrics, daily, full history).`
        : estCap ? `${CM_METRICS.CapMrktEstUSD} (Coin Metrics, daily). Coin Metrics publishes no exact current-supply series for ${i.entryName} in its free tier, so this uses its supply ESTIMATE; CoinGecko's figure in the summary uses CoinGecko's circulating supply and can differ.`
          : `CoinGecko's daily market capitalization (circulating supply × aggregate price). CoinGecko's free API serves the last 365 days only; longer history is a paid plan.`,
      defaultRange: cmCap || estCap ? "5Y" : "1Y", series: [cmCap ?? estCap ?? cgCap!], sources: [cmCap || estCap ? CM : CG] });
  } else unavailable.push({ key: "market_cap", title: "Market-cap history", reason: "Neither Coin Metrics nor CoinGecko answered with a history." });

  // Supply over time, against the protocol's maximum where one exists.
  const supply = i.cm?.SplyCur ? series({ key: "supply", label: "Current supply", unit: i.symbol, axis: "left", kind: "area", role: "metric" }, i.cm.SplyCur) : null;
  if (supply) {
    panels.push({ key: "supply", title: "Supply", logAllowed: false, scale: "linear", defaultRange: "All",
      description: i.maxSupply ? `Units in existence, approaching the ${i.maxSupply.toLocaleString("en-US")} maximum.` : "Units in existence; no maximum supply is reported.",
      definition: `${CM_METRICS.SplyCur} (Coin Metrics). Maximum supply: CoinGecko's reported max_supply${i.maxSupply ? "" : " — none reported"}.`,
      ...(i.maxSupply ? { refLines: [{ value: i.maxSupply, label: "Maximum supply", axis: "left" as const }] } : {}),
      series: [supply], sources: i.maxSupply ? [CM, CG] : [CM] });
  } else unavailable.push({ key: "supply", title: "Supply history", reason: `${cmName}. Current circulating, total and maximum supply are in the summary.` });

  // Drawdown from the all-time high (daily closes), with the price.
  if (i.cm?.PriceUSD && price) {
    const dd = series({ key: "drawdown", label: "Drawdown from high", unit: "%", axis: "left", kind: "area", role: "metric", tone: "loss" }, drawdownFromHigh(i.cm.PriceUSD));
    if (dd) panels.push({ key: "drawdown", title: "Drawdown from all-time high", logAllowed: false, scale: "linear", defaultRange: "All",
      description: "How far the price sits below its highest daily close so far, and how long it stayed there.",
      definition: `(price ÷ highest earlier daily price − 1) × 100, over Coin Metrics' daily reference rate (${CM_METRICS.PriceUSD}) since its first priced day. Daily closes: the intraday all-time high in the summary (CoinGecko) can be higher.`,
      refLines: [{ value: 0, label: "At the high", axis: "left" }],
      series: [dd, price], sources: [CM] });
  } else unavailable.push({ key: "drawdown", title: "Drawdown history", reason: `${cmName}. The current distance from the all-time high is in the summary.` });

  // Valuation vs. holders' cost basis (R26 visual parity): MVRV Z-Score | MVRV, each with realized price and price.
  if (i.cm?.CapMVRVCur && i.cm.PriceUSD && price) {
    const mvrv = series({ key: "mvrv", label: "MVRV", unit: "ratio", axis: "left", kind: "line", role: "metric" }, i.cm.CapMVRVCur);
    const realized = series({ key: "realized_price", label: "Realized price", unit: "USD", axis: "right", kind: "line", role: "metric" },
      joinDaily(i.cm.PriceUSD, i.cm.CapMVRVCur, (p, m) => m > 0 ? p / m : null));
    const z = i.cm.CapMrktCurUSD ? series({ key: "mvrv_z", label: "MVRV Z-Score", unit: "ratio", axis: "left", kind: "line", role: "metric" },
      mvrvZScore(i.cm.CapMrktCurUSD, i.cm.CapMVRVCur)) : null;
    const title = "Valuation vs. holders' cost basis";
    const realizedDef = "Realized price = price ÷ MVRV, the same day — equal to realized capitalization ÷ supply, since MVRV = (price × supply) ÷ realized cap.";
    if (z && realized) panels.push({ key: "mvrv_z", group: "cost_basis", tab: "MVRV Z-Score", title, logAllowed: false, scale: "linear", defaultRange: "All",
      description: "Compares the market's value with what holders paid on average, scaled by how far market value usually swings.",
      definition: `MVRV Z-Score = (market cap − realized cap) ÷ standard deviation of market cap (the standard definition). Market cap = Coin Metrics CapMrktCurUSD (current supply × reference price); realized cap = market cap ÷ MVRV (Coin Metrics CapMVRVCur), the same day. The deviation is the population σ of every daily market cap up to that day (no later data); a day enters once a year of history exists. ${realizedDef} Descriptive history, not a fair value or a signal.`,
      refLines: [{ value: 0, label: "", axis: "left" }],
      series: [z, realized, { ...price, axis: "right" }], sources: [CM] });
    // Opens on 5 years, linear: the 0.5–4 band that matters is readable; Log + All shows the early years (MVRV past 100).
    if (mvrv && realized) panels.push({ key: "mvrv", ...(z ? { group: "cost_basis", tab: "MVRV" } : {}), title, logAllowed: true, scale: "linear", defaultRange: "5Y",
      description: "Market value against the value at which each coin last moved — above 1, the average holder is in profit.",
      definition: `MVRV = ${CM_METRICS.CapMVRVCur} (Coin Metrics). ${realizedDef} Descriptive history, not a fair value.`,
      refLines: [{ value: 1, label: "MVRV = 1", axis: "left" }],
      series: [mvrv, realized, { ...price, axis: "right" }], sources: [CM] });
  } else unavailable.push({ key: "mvrv", title: "Valuation vs. holders' cost basis (MVRV, MVRV Z-Score, realized price)", reason: cmName });

  // Network TVL (DeFi on the chain — not the asset's value).
  const tvl = i.tvl ? series({ key: "tvl", label: `DeFi TVL on ${i.tvl.chain}`, unit: "USD", axis: "left", kind: "area", role: "metric" }, i.tvl.points) : null;
  if (tvl && i.tvl) {
    panels.push({ key: "tvl", title: "Total value locked (TVL)", logAllowed: true, scale: "linear", defaultRange: "1Y",
      description: `The value currently deposited in the DeFi protocols running on ${i.tvl.chain}.`,
      definition: `DefiLlama's chain TVL for ${i.tvl.chain}: the sum of the DeFi protocols it tracks on that chain, excluding liquid staking and double-counted deposits by DefiLlama's default. It is not the value of ${i.entryName} itself.`,
      series: [tvl, ...(price ? [price] : [])], sources: price ? [DL, CM] : [DL] });
  } else unavailable.push({ key: "tvl", title: "Network TVL history", reason: i.tvlWhy ?? "DefiLlama reports no TVL history for this chain." });

  const dom = i.bg?.dominance ? series({ key: "dominance", label: "Market-cap dominance", unit: "%", axis: "left", kind: "line", role: "metric" }, i.bg.dominance) : null;
  if (dom) panels.push({ key: "dominance", title: "Market cap dominance", logAllowed: false, scale: "linear", defaultRange: "All",
    description: "Bitcoin's share of the whole crypto market's value, against its price.",
    definition: "BGeometrics' Bitcoin dominance: Bitcoin's market capitalization ÷ total crypto market capitalization, daily, from 2022-12-22. Today's figure in the summary is CoinGecko's and can differ slightly (different coin universes).",
    series: [dom, ...(price ? [price] : [])], sources: price ? ["bgeometrics", CM] : ["bgeometrics"] });
  else unavailable.push({ key: "dominance_history", title: "Market-cap dominance history", reason: i.entryId === "BTC" && i.bgWhy ? i.bgWhy
    : "Needs the total crypto market cap's history: CoinGecko serves it only on paid plans (global/market_cap_chart); BGeometrics publishes it for Bitcoin only and needs a registered key. The free keyless aggregators (CoinPaprika, CoinLore, Alternative.me) give only today's share, and their definitions disagree (measured 2026-12-21: 51%, 54%, 60%), so no history is stitched from them or derived from an incomplete total. Today's dominance is in the summary." });
  unavailable.push(
    { key: "fdv_history", title: "Fully diluted valuation history", reason: "No free source publishes FDV history; today's FDV is in the summary." },
  );
  // BGeometrics free tier (Bitcoin): supply in profit, SOPR, NVT — history from 2022-12-21, latest 7 days withheld by the source.
  // Delay per metric as observed 2026-12-21: SOPR ends 7 days back; supply in profit is current.
  const bgNote = "BGeometrics' free data starts 2022-12-21.";
  const bgWhy = i.bgWhy ?? `No free source with suitable terms publishes it for ${i.entryName} (Coin Metrics: paid tier; BGeometrics: Bitcoin only)`;
  const sip = i.bg?.supplyProfit && i.cm?.SplyCur
    ? series({ key: "supply_in_profit", label: "Supply in profit", unit: "%", axis: "left", kind: "line", role: "metric" },
      joinDaily(i.bg.supplyProfit, i.cm.SplyCur, (p, s) => s > 0 ? (p / s) * 100 : null)) : null;
  if (sip) panels.push({ key: "supply_in_profit", title: "Supply in profit", logAllowed: false, scale: "linear", defaultRange: "All",
    description: "The share of coins worth more now than when they last moved.",
    definition: `Supply in profit (BTC, BGeometrics) ÷ current supply (Coin Metrics SplyCur), the same day × 100. Bitcoin's supply is one well-defined quantity, so the two sources measure the same thing. ${bgNote}`,
    series: [sip, ...(price ? [price] : [])], sources: ["bgeometrics", CM] });
  else unavailable.push({ key: "supply_in_profit", title: "Supply in profit", reason: bgWhy });
  const sopr = i.bg?.sopr ? series({ key: "sopr", label: "SOPR", unit: "ratio", axis: "left", kind: "line", role: "metric" }, i.bg.sopr) : null;
  if (sopr) panels.push({ key: "sopr", title: "Spent output profit ratio (SOPR)", logAllowed: false, scale: "linear", defaultRange: "All",
    description: "Whether coins moved each day were, on average, sold at a profit (above 1) or a loss (below 1).",
    definition: `SOPR as BGeometrics publishes it: value of spent outputs at spending ÷ their value when created, per UTC day. ${bgNote} Its free tier withholds the latest 7 days of this series.`,
    refLines: [{ value: 1, label: "Break-even", axis: "left" }],
    series: [sopr, ...(price ? [price] : [])], sources: price ? ["bgeometrics", CM] : ["bgeometrics"] });
  else unavailable.push({ key: "sopr", title: "Spent output profit ratio (SOPR)", reason: bgWhy });
  // NVT is not shown: BGeometrics' series (0.3–4.3, latest ≈ 0.78) is not market cap ÷ on-chain volume (that ratio is ≈ 30–90 for
  // Bitcoin) and its API does not publish the formula — a number with an unknown definition is not drawn (R25 re-review).
  unavailable.push({ key: "nvt", title: "Valuation vs. network activity (NVT, RVT)", reason: "Both divide a valuation by on-chain transfer value in USD, which Coin Metrics publishes only in its paid tier (TxTfrValAdjUSD — checked against its community catalogue 2026-12-21) and no other free source with suitable terms publishes. BGeometrics publishes an 'NVT ratio' whose definition is not documented and whose values do not match market cap ÷ on-chain volume, so it is not shown. NVT is never computed here from unrelated volumes (exchange volume or transaction counts)." });
  // Stock-to-flow and power-law MODELS (R26: the owner asked for the reference's content; shown as labelled models).
  const s2f = i.entryId === "BTC" && i.cm?.SplyCur && i.cm.IssTotNtv && i.cm.CapMrktCurUSD ? stockToFlowModel(i.cm.SplyCur, i.cm.IssTotNtv, i.cm.CapMrktCurUSD) : null;
  const pl = i.entryId === "BTC" && i.cm?.PriceUSD ? powerLawModel(i.cm.PriceUSD) : null;
  const s2fS = s2f ? series({ key: "s2f_model", label: "Stock-to-flow model (fitted here)", unit: "USD", axis: "left", kind: "line", role: "metric" }, s2f.points) : null;
  const plS = pl ? series({ key: "power_law_model", label: "Power law model (fitted here)", unit: "USD", axis: "left", kind: "line", role: "metric" }, pl.points) : null;
  if ((s2fS || plS) && price) {
    const through = new Date(Math.max(...(i.cm?.PriceUSD ?? []).map(([t]) => t))).toISOString().slice(0, 10);
    const f = (x: number) => x.toFixed(3);
    panels.push({ key: "models", title: "Stock-to-Flow and Power law models", logAllowed: true, scale: "log", defaultRange: "All",
      description: "The price against two popular model curves — models fitted to past data, not forecasts or fair values.",
      definition: [
        "MODELS, not forecasts or fair values: both curves are fitted here to the whole past history (so they fit the past by construction) and say nothing about future prices.",
        s2f ? `Stock-to-flow model price: stock-to-flow = current supply (Coin Metrics SplyCur) ÷ coins issued over the trailing 365 days (Coin Metrics IssTotNtv); ln(market cap) = ${f(s2f.a)} + ${f(s2f.b)} × ln(stock-to-flow), least squares over ${s2f.n.toLocaleString("en-US")} days to ${through} (R² ${s2f.r2.toFixed(2)}); model price = that market cap ÷ supply. It steps up at each halving.` : "",
        pl ? `Power law model: log10(price) = ${f(pl.a)} + ${f(pl.b)} × log10(days since the genesis block, 2009-01-03), least squares over ${pl.n.toLocaleString("en-US")} daily prices (Coin Metrics reference rate) to ${through} (R² ${pl.r2.toFixed(2)}).` : "",
      ].filter(Boolean).join(" "),
      series: [s2fS, plS, { ...price, axis: "left" as const }].filter(nonNull), sources: [CM] });
  } else unavailable.push({ key: "valuation_models", title: "Stock-to-Flow and Power law models",
    reason: i.entryId === "BTC" ? `${cmName} (the models are fitted to Coin Metrics' supply, issuance and price).`
      : `Both models are defined for Bitcoin's fixed issuance schedule and price history; they are not fitted to ${i.entryName}.` });
  // R26 visual parity: the reference's order, then this product's extra charts (market cap, supply).
  const ORDER = ["dominance", "drawdown", "mvrv_z", "mvrv", "supply_in_profit", "sopr", "tvl", "models", "market_cap", "supply"];
  panels.sort((a, b) => ORDER.indexOf(a.key) - ORDER.indexOf(b.key));
  return { panels, unavailable };
}

export interface NetworkInputs {
  entryName: string; symbol: string; cmEntry: CmAsset | null;
  cm: CmData | null; cmWhy: string | null;
  fees: { chain: string; points: Point[] } | null; feesWhy: string | null;
  /** Bitcoin difficulty (mempool.space, else BGeometrics), the id of the source that supplied it, or why it is missing. */
  difficulty?: Point[] | null; difficultyWhy?: string | null; difficultySource?: "mempool" | "bgeometrics";
  /** mempool.space daily mean hash rate in TH/s, used only when Coin Metrics' is not available. */
  hashrateFallback?: Point[] | null;
}

export function buildNetworkPanels(i: NetworkInputs): { panels: Panel[]; unavailable: Unavailable[] } {
  const panels: Panel[] = [];
  const unavailable: Unavailable[] = [];
  const price = priceSeries(i.cm);
  const cmWhy = i.cmWhy ?? `Coin Metrics' free tier carries no network data for ${i.entryName}`;
  const s = (key: string, label: string, unit: string, pts: Point[] | undefined, kind: DailySeries["kind"] = "line", axis: "left" | "right" = "left") =>
    pts ? series({ key, label, unit, axis, kind, role: "metric" }, pts) : null;

  const active = s("active_addresses", "Active addresses", "count", i.cm?.AdrActCnt);
  if (active) panels.push({ key: "address_activity", title: "Address activity", logAllowed: false, scale: "linear", defaultRange: "1Y",
    description: "Unique addresses that sent or received in each day.",
    definition: `${CM_METRICS.AdrActCnt} (Coin Metrics). Addresses are not users: one person can use many addresses, and one exchange address can serve thousands of people.`,
    series: [active, ...(price ? [price] : [])], sources: [CM] });
  else unavailable.push({ key: "address_activity", title: "Address activity", reason: cmWhy });

  const tx = s("transactions", "Transactions", "count", i.cm?.TxCnt);
  const tfr = s("transfers", "Transfers", "count", i.cm?.TxTfrCnt);
  if (tx || tfr) panels.push({ key: "transactions", title: "Transaction count", logAllowed: false, scale: "linear", defaultRange: "1Y",
    description: "How many transactions the network confirmed each day, and how many value transfers they contained.",
    definition: `Transactions: ${CM_METRICS.TxCnt}. Transfers: ${CM_METRICS.TxTfrCnt}. (Coin Metrics.) Counts, not value moved: transfer VALUE in USD is paid-tier only.`,
    series: [tx, tfr].filter(nonNull), sources: [CM] });
  else unavailable.push({ key: "transactions", title: "Transactions", reason: cmWhy });

  const fees = i.fees ? s("fees", "Total fees", "USD", i.fees.points, "bar") : null;
  // R26 visual parity: the reference pairs total fees with the MEDIAN fee per transfer — paid-tier at Coin Metrics
  // (FeeMedUSD); the MEAN fee per transaction is computable from its free series and is labelled as a mean.
  const meanFee = i.cm?.FeeTotNtv && i.cm.PriceUSD && i.cm.TxCnt
    ? s("mean_fee", "Average fee per transaction", "USD", joinDaily(joinDaily(i.cm.FeeTotNtv, i.cm.PriceUSD, (f, p) => f * p), i.cm.TxCnt, (usd, n) => n > 0 ? usd / n : null), "line", "right") : null;
  if (fees && i.fees) panels.push({ key: "fees", title: "Network fees", logAllowed: true, scale: "linear", defaultRange: "1Y",
    description: `What users paid in network fees on ${i.fees.chain} each day, and the average fee per transaction.`,
    definition: `Total fees: DefiLlama's daily chain fees for ${i.fees.chain} (transaction fees paid by users, valued in USD at the day's price; DefiLlama methodology linked in the source).` +
      (meanFee ? ` Average fee per transaction = fees in native units (${CM_METRICS.FeeTotNtv}) × the day's reference price ÷ transactions (${CM_METRICS.TxCnt}), all Coin Metrics, the same day — a MEAN; the median fee per transfer is Coin Metrics paid-tier (FeeMedUSD), so it is not shown.` : ""),
    series: [fees, ...(meanFee ? [meanFee] : price ? [price] : [])], sources: meanFee || price ? [DL, CM] : [DL] });
  else unavailable.push({ key: "fees", title: "Network fees", reason: i.feesWhy ?? "DefiLlama reports no fee history for this chain." });

  // Mining — proof-of-work chains only.
  if (i.cmEntry?.proofOfWork && i.cm?.IssTotUSD && i.cm.FeeTotNtv && i.cm.PriceUSD) {
    const feesUsd = joinDaily(i.cm.FeeTotNtv, i.cm.PriceUSD, (f, p) => f * p);
    const revenue = joinDaily(i.cm.IssTotUSD, feesUsd, (iss, f) => iss + f);
    const revS = s("miner_revenue", "Miner revenue", "USD", revenue, "area");
    // The fee part is drawn on its own: the subsidy line would sit almost on top of the total.
    const feeS = s("miner_fees", "Of which fees", "USD", feesUsd);
    if (revS) panels.push({ key: "miner_revenue", group: "miners", tab: "Daily revenue", title: "Miner revenue", logAllowed: true, scale: "log", defaultRange: "5Y",
      description: "What miners earned each day: newly issued coins plus the fees users paid.",
      definition: `Revenue = ${CM_METRICS.IssTotUSD} + fees (${CM_METRICS.FeeTotNtv} × the day's reference price). All Coin Metrics, same day.`,
      series: [revS, ...(feeS ? [feeS] : [])], sources: [CM] });
    const puell = trailingMean(i.cm.IssTotUSD, 365);
    const puellS = s("puell", "Puell multiple", "ratio", joinDaily(i.cm.IssTotUSD, puell, (d, m) => m > 0 ? d / m : null));
    if (puellS) panels.push({ key: "puell", group: "miners", tab: "Puell multiple", title: "Miner revenue", logAllowed: false, scale: "linear", defaultRange: "5Y",
      description: "Today's issuance value against its one-year average — high when miners earn unusually much.",
      definition: "Puell multiple = the day's issuance in USD ÷ the mean daily issuance in USD over the trailing 365 days (Coin Metrics IssTotUSD; the original definition uses issuance only, not fees). A day enters once a full year of history exists.",
      refLines: [{ value: 1, label: "Yearly average", axis: "left" }],
      series: [puellS, ...(price ? [price] : [])], sources: [CM] });
    if (i.cm.HashRate) {
      const hashprice = joinDaily(revenue, i.cm.HashRate, (r, h) => h > 0 ? r / (h / 1000) : null);
      const hpS = s("hashprice", "Hashprice", "USD/PH/s/day", hashprice);
      if (hpS) panels.push({ key: "hashprice", group: "miners", tab: "Hashprice", title: "Miner revenue", logAllowed: true, scale: "log", defaultRange: "5Y",
        description: "What one petahash per second of mining power earned per day.",
        definition: "Hashprice = miner revenue (above) ÷ the day's mean hash rate in PH/s (Coin Metrics HashRate, TH/s ÷ 1,000). USD per PH/s per day.",
        series: [hpS, ...(price ? [price] : [])], sources: [CM] });
    }
  } else if (i.cmEntry?.proofOfWork) unavailable.push({ key: "miners", title: "Miner revenue", reason: cmWhy });

  const hashFromMempool = !i.cm?.HashRate && !!i.hashrateFallback && i.difficultySource === "mempool";
  const hash = i.cmEntry?.proofOfWork ? s("hashrate", "Hash rate", "TH/s", i.cm?.HashRate ?? (hashFromMempool ? i.hashrateFallback! : undefined)) : null;
  const diff = i.cmEntry?.proofOfWork && i.difficulty ? s("difficulty", "Difficulty", "difficulty", i.difficulty, "line", "right") : null;
  if (hash) panels.push({ key: "hashrate", title: diff ? "Hashrate and difficulty" : "Hashrate", logAllowed: true, scale: "log", defaultRange: "5Y",
    description: diff ? "The computing power securing the network, and how hard the protocol makes finding a block." : "The computing power securing the network (estimated).",
    definition: `${hashFromMempool ? "Mean hash rate of the day, terahashes per second (mempool.space)" : `${CM_METRICS.HashRate} (Coin Metrics)`}. Estimated from the difficulty and the time between blocks, so day-to-day noise is expected.` +
      (diff ? (i.difficultySource === "mempool"
      ? " Difficulty: mempool.space — the Bitcoin difficulty in effect at the end of each UTC day (a step: it changes every 2,016 blocks, ≈ two weeks), every retarget since 2009, never interpolated."
      : " Difficulty: BGeometrics' daily Bitcoin difficulty (it changes every 2,016 blocks, ≈ two weeks), from 2022-12-21.") : ""),
    series: diff ? [hash, diff] : [hash, ...(price ? [price] : [])], sources: diff ? [...(hashFromMempool ? [] : [CM]), i.difficultySource ?? "bgeometrics"] : [CM] });

  if (i.cmEntry?.proofOfWork && !diff) {
    unavailable.push({ key: "difficulty", title: "Mining difficulty", reason: i.difficultyWhy ?? "Coin Metrics' free tier does not include difficulty (DiffMean is paid-tier) and BGeometrics did not answer. mempool.space publishes it (read only with ANALYSIS_PERSONAL_USE=1); blockchain.com's API terms forbid caching, so it is not used." });
  }
  unavailable.push(
    { key: "new_addresses", title: "New addresses", reason: "Coin Metrics publishes new-address counts (AdrNewCnt) only in its paid tier (community catalogue checked 2026-12-21); no other free source with suitable terms publishes them. Active addresses are shown." },
    { key: "transfer_volume", title: "Transaction volume (USD)", reason: "Adjusted transfer value (TxTfrValAdjUSD) is paid-tier only at Coin Metrics (checked 2026-12-21); no free source with suitable terms publishes it. Transaction counts are shown instead under their own name." },
    { key: "large_transactions", title: "Large transactions (over $100K)", reason: "Counts and volume of transfers over a USD threshold need a paid on-chain provider (Coin Metrics TxTfrValAdjUSD-based bands, IntoTheBlock); nothing is estimated." },
  );
  return { panels, unavailable };
}

export function buildOwnershipPanels(i: { entryName: string; symbol: string; cm: CmData | null; cmWhy: string | null }): { panels: Panel[]; unavailable: Unavailable[] } {
  const panels: Panel[] = [];
  const unavailable: Unavailable[] = [];
  const price = priceSeries(i.cm);
  const cmWhy = i.cmWhy ?? `Coin Metrics' free tier carries no holder data for ${i.entryName}`;
  const withBal = i.cm?.AdrBalCnt ? series({ key: "addresses_with_balance", label: "Addresses with balance", unit: "count", axis: "left", kind: "line", role: "metric" }, i.cm.AdrBalCnt) : null;
  if (withBal) panels.push({ key: "addresses_with_balance", title: "Addresses with balance", logAllowed: false, scale: "linear", defaultRange: "5Y",
    description: "How many addresses hold any amount, and how fast that number grows.",
    definition: `${CM_METRICS.AdrBalCnt} (Coin Metrics). Addresses are not holders: one person can hold many addresses and one custodian address can hold coins for many people, so this is not a count of owners.`,
    series: [withBal, ...(price ? [price] : [])], sources: [CM] });
  else unavailable.push({ key: "addresses_with_balance", title: "Addresses with balance", reason: cmWhy });

  if (i.cm?.SplyExNtv && i.cm.SplyCur) {
    const share = series({ key: "exchange_share", label: "Share of supply on exchanges", unit: "%", axis: "left", kind: "area", role: "metric" },
      joinDaily(i.cm.SplyExNtv, i.cm.SplyCur, (ex, sup) => sup > 0 ? (ex / sup) * 100 : null));
    const held = series({ key: "exchange_supply", label: "Held on exchanges", unit: i.symbol, axis: "right", kind: "line", role: "metric" }, i.cm.SplyExNtv);
    if (share) panels.push({ key: "exchange_supply", title: "Supply held on exchanges", logAllowed: false, scale: "linear", defaultRange: "5Y",
      description: "How much of the supply sits at the exchanges Coin Metrics tracks.",
      definition: `Share = ${CM_METRICS.SplyExNtv} ÷ ${CM_METRICS.SplyCur}, the same day (Coin Metrics). Covers only the exchanges whose addresses Coin Metrics has attributed; the latest values can be preliminary ("flash") and revised.`,
      series: [share, ...(held ? [held] : [])], sources: [CM] });
  } else unavailable.push({ key: "exchange_supply", title: "Supply held on exchanges", reason: cmWhy });

  if (i.cm?.FlowInExUSD && i.cm.FlowOutExUSD) {
    const net = series({ key: "exchange_netflow", label: "Net flow to exchanges", unit: "USD", axis: "left", kind: "bar", role: "metric" },
      joinDaily(i.cm.FlowInExUSD, i.cm.FlowOutExUSD, (a, b) => a - b));
    if (net) panels.push({ key: "exchange_netflow", title: "Exchange net flow", logAllowed: false, scale: "linear", defaultRange: "3M",
      description: "Value sent to exchanges minus value withdrawn, each day — positive means coins moved onto exchanges.",
      definition: `Net flow = ${CM_METRICS.FlowInExUSD} − ${CM_METRICS.FlowOutExUSD}, the same day (Coin Metrics, tracked exchanges only; recent days can be preliminary).`,
      refLines: [{ value: 0, label: "", axis: "left" }],
      series: [net, ...(price ? [price] : [])], sources: [CM] });
  }

  unavailable.push(
    { key: "active_supply", title: "1-year active supply", reason: NOT_COMMUNITY + " (Coin Metrics SplyAct1yr)." },
    { key: "balance_bands", title: "Supply distribution by balance", reason: NOT_COMMUNITY + " (Coin Metrics AdrBal*/SplyAdrBal* bands)." },
    { key: "concentration", title: "Supply concentration (top 100 addresses)", reason: NOT_COMMUNITY + " (Coin Metrics SplyAdrTop*). Holder concentration is never estimated from address counts." },
  );
  return { panels, unavailable };
}

/** DefiLlama `summary/fees/{chain}` → its chain and daily USD fees; refuses a record for another coin. */
export function normalizeChainFees(raw: unknown, coingeckoId: string): { chain: string; points: Point[] } {
  const r = raw && typeof raw === "object" ? raw as Record<string, unknown> : null;
  if (!r || !Array.isArray(r.totalDataChart)) throw new Error("DefiLlama sent no fee history");
  if (r.gecko_id !== coingeckoId) throw new Error(`DefiLlama's fee record is for “${String(r.gecko_id)}”, not ${coingeckoId}`);
  const points: Point[] = [];
  for (const row of r.totalDataChart) {
    if (!Array.isArray(row)) continue;
    const t = Number(row[0]) * 1000, v = Number(row[1]);
    if (Number.isFinite(t) && Number.isFinite(v) && v >= 0) points.push([Math.floor(t / DAY_MS) * DAY_MS, v]);
  }
  return { chain: typeof r.name === "string" ? r.name : coingeckoId, points };
}
