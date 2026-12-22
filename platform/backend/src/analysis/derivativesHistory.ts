/**
 * R25 Derivatives history for a VERIFIED underlying (BTC, ETH, SOL): open
 * interest, volume, funding and liquidations over time, from venues' own
 * keyless public market-data endpoints. Read-only market context: nothing
 * here can place, size or lever an order, and the Shariah screen still
 * excludes derivatives.
 *
 * ── Honest aggregation ───────────────────────────────────────────────────────
 * Each venue's series stays that venue's, in USD as the VENUE states it (OKX
 * rubik, Gate contract_stats and HTX publish USD/USDT values; Kraken's coin
 * figure is converted with Kraken's own daily mark). R26 (reference layout):
 * the venues are stacked ("Exchanges breakdown") and their sum is drawn as
 * "Historical trend" — only on days EVERY drawn venue reports, with each
 * venue's scope named in the definition; it is the covered venues' total,
 * never called the market's. Funding is normalised before it is compared:
 * each venue's interval is measured from its own timestamps, and every rate
 * is annualised (rate × periods per year). A venue that fails is listed with
 * its reason; its line is missing, not zero.
 *
 * ── Sources (all keyless public market data, read 2026-12-21) ───────────────
 *  OKX   /api/v5/rubik/stat/contracts/open-interest-volume?ccy=…&period=1D
 *        (OI and volume in USD across OKX futures + perpetuals on the coin;
 *        ~180 days), /api/v5/public/funding-rate-history (100 per page) and
 *        /api/v5/public/liquidation-orders (filled, newest first, 100 per page;
 *        summed over the last 24 complete hours).
 *  Gate  /api/v4/futures/usdt/contract_stats?interval=1d (USD-margined
 *        perpetual: OI in USD, long/short liquidations in USD; ≤180 days;
 *        interval=1h for the 24-hour breakdown) and /futures/usdt/funding_rate.
 *  HTX   /linear-swap-api/v1/swap_his_open_interest (daily, value in USDT).
 *  Kraken /derivatives/api/v4/historicalfundingrates (hourly, ~1 year);
 *        /api/charts/v1/analytics/<symbol>/open-interest (daily, in the coin)
 *        and /api/charts/v1/mark/<symbol>/1d (its mark-price candles).
 *  Hyperliquid POST /info {type:"fundingHistory"} (hourly, 500 per call).
 *  Deribit /api/v2/public/get_funding_rate_history (hourly interest_1h, ≤744 rows per call).
 * Binance and Bybit refuse this server's location (HTTP 451 / 403) and are
 * listed as unavailable. Cache: 1 h; a failed refresh serves the last copy
 * marked stale.
 */
import { SourceCache, getJson, type Cached, type Fetcher } from "./sourceCache";
import { DAY_MS, series, utcDay, joinDaily, type DailySeries, type Panel, type Point, type Unavailable } from "./panels";
import type { AnalysisSource } from "./cryptoFundamentals";

/** Curated contract per venue for each verified underlying (venue codes as each venue lists them). */
export const DERIVATIVE_HISTORY_CONTRACTS: Readonly<Record<string, {
  okx: { ccy: string; swap: string; family: string }; gate: string; kraken: string; hyperliquid: string; deribit: string; htx: string;
}>> = Object.freeze({
  BTC: { okx: { ccy: "BTC", swap: "BTC-USDT-SWAP", family: "BTC-USDT" }, gate: "BTC_USDT", kraken: "PF_XBTUSD", hyperliquid: "BTC", deribit: "BTC-PERPETUAL", htx: "BTC-USDT" },
  ETH: { okx: { ccy: "ETH", swap: "ETH-USDT-SWAP", family: "ETH-USDT" }, gate: "ETH_USDT", kraken: "PF_ETHUSD", hyperliquid: "ETH", deribit: "ETH-PERPETUAL", htx: "ETH-USDT" },
  SOL: { okx: { ccy: "SOL", swap: "SOL-USDT-SWAP", family: "SOL-USDT" }, gate: "SOL_USDT", kraken: "PF_SOLUSD", hyperliquid: "SOL", deribit: "SOL_USDC-PERPETUAL", htx: "SOL-USDT" },
});

const YEAR_MS = 365 * DAY_MS;
const num = (v: unknown): number => typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;

export interface FundingEvent { at: number; rate: number }

/** The venue's funding interval, measured as the median gap between its own consecutive events. */
export function fundingIntervalMs(events: readonly FundingEvent[]): number | null {
  const ts = [...new Set(events.map((e) => e.at))].sort((a, b) => a - b);
  const gaps = ts.slice(1).map((t, i) => t - ts[i]!).filter((g) => g > 0).sort((a, b) => a - b);
  if (gaps.length === 0) return null;
  return gaps[Math.floor(gaps.length / 2)]!;
}

/** Funding events → annualised % per event (rate × periods per year × 100). */
export function annualise(events: readonly FundingEvent[], intervalMs: number): Point[] {
  return events.filter((e) => Number.isFinite(e.rate) && Number.isFinite(e.at)).map((e) => [e.at, e.rate * (YEAR_MS / intervalMs) * 100]);
}

export const hoursLabel = (ms: number) => { const h = ms / 3_600_000; return Number.isInteger(h) ? `${h}h` : `${Math.round(ms / 60_000)}m`; };

// ── normalisers (pure; each throws on a malformed answer) ──────────────────

export function parseOkxOiVolume(raw: unknown): { oi: Point[]; volume: Point[] } {
  const r = raw as { code?: unknown; data?: unknown } | null;
  if (!r || r.code !== "0" || !Array.isArray(r.data)) throw new Error("OKX sent no open-interest rows");
  const oi: Point[] = [], volume: Point[] = [];
  for (const row of r.data) {
    if (!Array.isArray(row)) continue;
    const t = num(row[0]), o = num(row[1]), v = num(row[2]);
    if (Number.isFinite(t) && Number.isFinite(o) && o >= 0) oi.push([t, o]);
    if (Number.isFinite(t) && Number.isFinite(v) && v >= 0) volume.push([t, v]);
  }
  return { oi, volume };
}

/**
 * Gate's contract_stats `open_interest(_usd)` counts BOTH sides of every position: it equals the ticker's
 * `total_size`, which is twice the contract's one-sided `position_size` (checked 2026-12-21: stats 728.7 M ≈
 * ticker total_size 729.2 M contracts; contract position_size ≈ 367 M). Open interest everywhere else in
 * this view (OKX, the venue table) is one-sided, so Gate's figure is halved here — never drawn at 2×.
 */
export const GATE_TWO_SIDED_FACTOR = 2;

export function parseGateStats(raw: unknown): { oi: Point[]; longLiq: Point[]; shortLiq: Point[]; mark: Point[] } {
  if (!Array.isArray(raw)) throw new Error("Gate sent no contract statistics");
  const out = { oi: [] as Point[], longLiq: [] as Point[], shortLiq: [] as Point[], mark: [] as Point[] };
  for (const row of raw) {
    if (!row || typeof row !== "object") continue;
    const r = row as Record<string, unknown>;
    const t = num(r.time) * 1000;
    if (!Number.isFinite(t)) continue;
    const push = (list: Point[], v: number) => { if (Number.isFinite(v) && v >= 0) list.push([t, v]); };
    push(out.oi, num(r.open_interest_usd) / GATE_TWO_SIDED_FACTOR);
    push(out.longLiq, num(r.long_liq_usd));
    push(out.shortLiq, num(r.short_liq_usd));
    push(out.mark, num(r.mark_price));
  }
  return out;
}

export const parseOkxFunding = (raw: unknown): FundingEvent[] => {
  const r = raw as { code?: unknown; data?: unknown } | null;
  if (!r || r.code !== "0" || !Array.isArray(r.data)) throw new Error("OKX sent no funding rows");
  return r.data.map((x) => ({ at: num((x as Record<string, unknown>).fundingTime), rate: num((x as Record<string, unknown>).realizedRate ?? (x as Record<string, unknown>).fundingRate) }))
    .filter((e) => Number.isFinite(e.at) && Number.isFinite(e.rate));
};
export const parseGateFunding = (raw: unknown): FundingEvent[] => {
  if (!Array.isArray(raw)) throw new Error("Gate sent no funding rows");
  return raw.map((x) => ({ at: num((x as Record<string, unknown>).t) * 1000, rate: num((x as Record<string, unknown>).r) }))
    .filter((e) => Number.isFinite(e.at) && Number.isFinite(e.rate));
};
export const parseKrakenFunding = (raw: unknown): FundingEvent[] => {
  const rates = (raw as { rates?: unknown } | null)?.rates;
  if (!Array.isArray(rates)) throw new Error("Kraken sent no funding rows");
  return rates.map((x) => ({ at: Date.parse(String((x as Record<string, unknown>).timestamp)), rate: num((x as Record<string, unknown>).relativeFundingRate) }))
    .filter((e) => Number.isFinite(e.at) && Number.isFinite(e.rate));
};
/** Deribit `get_funding_rate_history`: hourly rows; `interest_1h` is that hour's funding as a fraction. */
export const parseDeribitFunding = (raw: unknown): FundingEvent[] => {
  const list = (raw as { result?: unknown } | null)?.result;
  if (!Array.isArray(list)) throw new Error("Deribit sent no funding rows");
  return list.map((x) => ({ at: num((x as Record<string, unknown>).timestamp), rate: num((x as Record<string, unknown>).interest_1h) }))
    .filter((e) => Number.isFinite(e.at) && Number.isFinite(e.rate));
};
export const parseHyperliquidFunding = (raw: unknown): FundingEvent[] => {
  if (!Array.isArray(raw)) throw new Error("Hyperliquid sent no funding rows");
  return raw.map((x) => ({ at: num((x as Record<string, unknown>).time), rate: num((x as Record<string, unknown>).fundingRate) }))
    .filter((e) => Number.isFinite(e.at) && Number.isFinite(e.rate));
};

/** HTX `swap_his_open_interest` (amount_type=2): daily rows; `value` is the open interest in USDT as HTX states it. */
export function parseHtxOi(raw: unknown): Point[] {
  const r = raw as { status?: unknown; data?: { tick?: unknown } } | null;
  if (!r || r.status !== "ok" || !Array.isArray(r.data?.tick)) throw new Error("HTX sent no open-interest rows");
  return (r.data.tick as Array<Record<string, unknown>>).map((x) => [num(x.ts), num(x.value)] as Point)
    .filter(([t, v]) => Number.isFinite(t) && Number.isFinite(v) && v >= 0).sort((a, b) => a[0] - b[0]);
}

/** Kraken Futures charts analytics (open-interest): `{ timestamp[], data[[open, high, low, close]] }` in the base coin; the close is kept. */
export function parseKrakenOi(raw: unknown): Point[] {
  const r = (raw as { result?: { timestamp?: unknown; data?: unknown } } | null)?.result;
  if (!r || !Array.isArray(r.timestamp) || !Array.isArray(r.data)) throw new Error("Kraken sent no open-interest rows");
  const data = r.data as unknown[];
  return (r.timestamp as unknown[]).flatMap((t, k) => {
    const row = data[k];
    const close = Array.isArray(row) ? num(row[3]) : NaN;
    const at = num(t) * 1000;
    return Number.isFinite(at) && Number.isFinite(close) && close >= 0 ? [[at, close] as Point] : [];
  });
}

/** Kraken Futures daily mark-price candles: `{ candles: [{ time, close }] }`. */
export function parseKrakenMark(raw: unknown): Point[] {
  const c = (raw as { candles?: unknown } | null)?.candles;
  if (!Array.isArray(c)) throw new Error("Kraken sent no mark-price candles");
  return c.map((x) => [num((x as Record<string, unknown>).time), num((x as Record<string, unknown>).close)] as Point)
    .filter(([t, v]) => Number.isFinite(t) && Number.isFinite(v) && v > 0);
}

export interface LiquidationOrder { at: number; side: "long" | "short"; usd: number }

/**
 * OKX `public/liquidation-orders` (filled): each detail is one liquidation; `posSide` long/short names the
 * position that was closed (net mode: a forced SELL closes a long). USD = contracts × contract value (coin,
 * from OKX's instrument metadata) × bankruptcy price (USDT, counted 1:1 with USD).
 */
export function parseOkxLiquidations(raw: unknown, ctVal: number): LiquidationOrder[] {
  const r = raw as { code?: unknown; data?: unknown } | null;
  if (!r || r.code !== "0" || !Array.isArray(r.data)) throw new Error("OKX sent no liquidation rows");
  const out: LiquidationOrder[] = [];
  for (const group of r.data as Array<{ details?: unknown }>) {
    if (!Array.isArray(group?.details)) continue;
    for (const d of group.details as Array<Record<string, unknown>>) {
      const at = num(d.ts ?? d.time), usd = num(d.sz) * ctVal * num(d.bkPx);
      const side = d.posSide === "long" ? "long" : d.posSide === "short" ? "short" : d.side === "sell" ? "long" : d.side === "buy" ? "short" : null;
      if (side && Number.isFinite(at) && Number.isFinite(usd) && usd >= 0) out.push({ at, side, usd });
    }
  }
  return out;
}

export function parseOkxContractValue(raw: unknown): number {
  const r = raw as { code?: unknown; data?: Array<Record<string, unknown>> } | null;
  const v = num(r?.data?.[0]?.ctVal);
  if (r?.code !== "0" || !(v > 0)) throw new Error("OKX sent no contract value");
  return v;
}

/** The 24 hours of the liquidation breakdown: the last 24 complete UTC hours. */
export function liquidationWindow(now: number): { from: number; to: number } {
  const to = Math.floor(now / 3_600_000) * 3_600_000;
  return { from: to - DAY_MS, to };
}

/** Long and short liquidation totals (USD) inside a window. */
export function sumLiquidations(orders: readonly LiquidationOrder[], w: { from: number; to: number }): { long: number; short: number } {
  let long = 0, short = 0;
  for (const o of orders) if (o.at >= w.from && o.at < w.to) { if (o.side === "long") long += o.usd; else short += o.usd; }
  return { long, short };
}

/**
 * The aggregate open interest: on each UTC day, the sum of the venues' USD figures — only on days EVERY
 * included venue reports (a venue without a value that day is missing, not zero, so no partial total is drawn).
 */
export function sumOnCommonDays(lists: ReadonlyArray<readonly Point[]>): Point[] {
  if (lists.length === 0) return [];
  const maps = lists.map((l) => { const m = new Map<number, number>(); for (const [t, v] of l) m.set(utcDay(t), v); return m; });
  const out: Point[] = [];
  for (const [t, v] of maps[0]!) {
    let sum = v, all = true;
    for (const m of maps.slice(1)) { const x = m.get(t); if (x === undefined) { all = false; break; } sum += x; }
    if (all) out.push([t, sum]);
  }
  return out.sort((a, b) => a[0] - b[0]);
}

// ── assembly (pure) ─────────────────────────────────────────────────────────

type Read<T> = Cached<T> | Error;
export interface DerivativesHistoryInputs {
  entryId: string; entryName: string;
  /** Flows (volume, liquidations) of a day still in progress are dropped: a partial day is not a low day. */
  now: number;
  okxOi: Read<{ oi: Point[]; volume: Point[] }>;
  gate: Read<{ oi: Point[]; longLiq: Point[]; shortLiq: Point[]; mark: Point[] }>;
  funding: Record<"okx" | "gate" | "kraken" | "hyperliquid", Read<FundingEvent[]>> & { deribit?: Read<FundingEvent[]> };
  /** R26: more venues' own open-interest history (USD as stated by HTX; Kraken in the coin × Kraken's own daily mark). */
  htxOi?: Read<Point[]>;
  krakenOi?: Read<{ oi: Point[]; mark: Point[] }>;
  /** R26: the last 24 complete hours of liquidations per venue (OKX from its filled liquidation orders, Gate from hourly statistics). */
  liq24h?: { okx?: Read<{ long: number; short: number }>; gate?: Read<{ long: number; short: number }> };
}

/** R26: the reference's "Exchanges breakdown, 24h" — long and short liquidations per venue over one window. */
export interface Liquidations24h {
  from: number; to: number;
  venues: Array<{ venue: string; contract: string; long: number; short: number }>;
  missing: Array<{ venue: string; reason: string }>;
}

export interface DerivativesHistory {
  contractVersion: "analysis.v1";
  underlying: { entryId: string; entryName: string };
  panels: Panel[];
  unavailable: Unavailable[];
  /** Per venue, the current funding interval measured from its own events (ms), for the table's annotation. */
  fundingIntervals: Record<string, number | null>;
  liquidations24h: Liquidations24h;
  sources: AnalysisSource[];
}

const VENUE_NAME = { okx: "OKX", gate: "Gate", kraken: "Kraken", hyperliquid: "Hyperliquid", deribit: "Deribit", htx: "HTX" } as const;

export function buildDerivativesHistory(i: DerivativesHistoryInputs): DerivativesHistory {
  const c = DERIVATIVE_HISTORY_CONTRACTS[i.entryId]!;
  const panels: Panel[] = [];
  const unavailable: Unavailable[] = [];
  const ok = <T>(r: Read<T>): T | null => r instanceof Error ? null : r.value;
  const okxRaw = ok(i.okxOi), gateRaw = ok(i.gate);
  const complete = (pts: Point[]) => pts.filter(([t]) => t + DAY_MS <= i.now);
  const okxOi = okxRaw && { oi: okxRaw.oi, volume: complete(okxRaw.volume) };
  const gate = gateRaw && { ...gateRaw, longLiq: complete(gateRaw.longLiq), shortLiq: complete(gateRaw.shortLiq) };
  const price = gate ? series({ key: "price", label: `Price (Gate ${c.gate} mark)`, unit: "USD", axis: "right", kind: "line", role: "price" }, gate.mark) : null;

  /*
   * R26 (reference "Open interest"): one line per venue, in USD as each venue states it (Kraken: its coin figure × its
   * own daily mark), drawn STACKED in "Exchanges breakdown"; "Historical trend" is their sum — only on the days every
   * venue drawn reports (a missing venue-day is missing, never zero). Scopes differ (OKX: all its futures and
   * perpetuals on the coin; the others: one USDT/USD perpetual), and the definition names each.
   */
  const htxOi = i.htxOi ? ok(i.htxOi) : null;
  const krakenRaw = i.krakenOi ? ok(i.krakenOi) : null;
  const krakenUsd = krakenRaw ? joinDaily(krakenRaw.oi, krakenRaw.mark, (o, m) => o * m) : null;
  const oiVenues: Array<{ id: keyof typeof VENUE_NAME; label: string; scope: string; points: Point[] }> = [];
  if (okxOi) oiVenues.push({ id: "okx", label: "OKX", scope: `OKX: all its ${c.okx.ccy} futures and perpetuals (rubik statistics, USD)`, points: okxOi.oi });
  if (gate) oiVenues.push({ id: "gate", label: "Gate", scope: `Gate: ${c.gate} perpetual (contract_stats USD, halved — its statistics count both sides of each position)`, points: gate.oi });
  if (htxOi) oiVenues.push({ id: "htx", label: "HTX", scope: `HTX: ${c.htx} perpetual (stated in USDT, counted 1:1 with USD)`, points: htxOi.filter(([t]) => t >= i.now - 180 * DAY_MS) });
  if (krakenUsd) oiVenues.push({ id: "kraken", label: "Kraken", scope: `Kraken: ${c.kraken} (open interest in ${c.okx.ccy} × Kraken's own daily mark close)`, points: krakenUsd });
  const oiLines = oiVenues.map((v) => series({ key: `oi_${v.id}`, label: v.label, unit: "USD", axis: "left", kind: "area", role: "metric" }, v.points))
    .filter((s): s is DailySeries => s !== null);
  const drawn = oiVenues.filter((v) => oiLines.some((s) => s.key === `oi_${v.id}`));
  const scopes = drawn.map((v) => v.scope).join("; ");
  const oiSources = drawn.map((v) => v.id);
  const total = series({ key: "oi_total", label: "Open interest", unit: "USD", axis: "left", kind: "bar", role: "metric" }, sumOnCommonDays(drawn.map((v) => v.points)));
  if (total) panels.push({ key: "oi_total", title: "Historical trend", logAllowed: false, scale: "linear", defaultRange: "All",
    description: `Open interest summed over ${drawn.map((v) => v.label).join(", ")}, end of each UTC day, with the price.`,
    definition: `The sum of each venue's own USD open interest on days every one of them reports (a venue without a value that day leaves the day out — never counted as zero). ${scopes}. Binance, Bybit and venues without a keyless history are not included, so this is the covered venues' total, not the whole market.`,
    series: [total, ...(price ? [price] : [])], sources: oiSources });
  if (oiLines.length) panels.push({ key: "oi_breakdown", title: "Exchanges breakdown", logAllowed: false, scale: "linear", defaultRange: "All", stacked: true,
    description: "Each venue's share of the open interest, stacked.",
    definition: `Each venue's own USD open interest, end of each UTC day, stacked in the legend's order. ${scopes}.`,
    series: oiLines, sources: oiSources });
  else unavailable.push({ key: "open_interest", title: "Open-interest history", reason: "No venue's open-interest history could be read." });
  for (const [id, r] of [["htx", i.htxOi], ["kraken", i.krakenOi]] as const) {
    if (r instanceof Error) unavailable.push({ key: `oi_${id}`, title: `${VENUE_NAME[id]} open-interest history`, reason: `${r.message} — its layer is missing, not zero.` });
  }

  if (okxOi) {
    const vol = new Map(okxOi.volume.map(([t, v]) => [t, v]));
    const ratio = series({ key: "oi_volume", label: "Open interest ÷ 24h volume (OKX)", unit: "ratio", axis: "left", kind: "line", role: "metric" },
      okxOi.oi.flatMap(([t, o]) => { const v = vol.get(t); return v && v > 0 ? [[t, o / v] as Point] : []; }));
    const volume = series({ key: "volume_okx", label: "24h volume (OKX)", unit: "USD", axis: "right", kind: "bar", role: "metric" }, okxOi.volume);
    if (ratio) panels.push({ key: "oi_volume", title: "Open interest ÷ volume", logAllowed: false, scale: "linear", defaultRange: "All",
      description: "How much open exposure stands behind each dollar traded — high values mean positions are held rather than churned.",
      definition: "OKX's open interest (USD) ÷ OKX's trading volume (USD) on the same day, both across OKX's futures and perpetuals on the coin (OKX days run 16:00–16:00 UTC). One venue's ratio, not the market's. The day in progress is left out.",
      series: [ratio, ...(volume ? [volume] : [])], sources: ["okx"] });
  }

  const fundingIntervals: Record<string, number | null> = {};
  const fundingLines: DailySeries[] = [];
  for (const venue of ["okx", "gate", "kraken", "hyperliquid", "deribit"] as const) {
    const r = i.funding[venue];
    const events = r ? ok(r) : null;
    const interval = events ? fundingIntervalMs(events) : null;
    fundingIntervals[venue] = interval;
    if (!events || !interval) continue;
    const contract = venue === "okx" ? c.okx.swap : c[venue];
    // Venue notes: Deribit is read for funding history only (not in the venue snapshot above); Gate serves 30 days at most.
    const note = venue === "deribit" ? "; history only" : venue === "gate" ? "; Gate serves 30 days" : "";
    const s = series({ key: `funding_${venue}`, label: `${VENUE_NAME[venue]} · ${contract} (every ${hoursLabel(interval)}${note})`, unit: "%", axis: "left", kind: "line", role: "metric" },
      annualise(events, interval), "mean");
    if (s) fundingLines.push(s);
  }
  if (fundingLines.length) panels.push({ key: "funding", title: "Funding rate, annualised", logAllowed: false, scale: "linear", defaultRange: "3M",
    description: "What longs paid shorts (positive) or shorts paid longs (negative), per year, at each venue.",
    definition: "Each venue's funding events, annualised: rate × (365 days ÷ the venue's funding interval) × 100, then averaged per UTC day. The interval is measured from the venue's own timestamps (OKX and Gate usually 8h; Kraken, Hyperliquid and Deribit 1h — Deribit's hourly figure is its interest_1h), so venues with different intervals are comparable. Not compounded.",
    refLines: [{ value: 0, label: "", axis: "left" }],
    series: fundingLines, sources: fundingLines.map((s) => s.key.replace("funding_", "")) });
  else unavailable.push({ key: "funding", title: "Funding history", reason: "No venue's funding history could be read." });

  if (gate) {
    const long = series({ key: "liq_long", label: "Long (Gate)", unit: "USD", axis: "left", kind: "bar", role: "metric", tone: "up" }, gate.longLiq, "sum");
    // Drawn below zero for direction; the tooltip and tags show the magnitude (tone "down").
    const short = series({ key: "liq_short", label: "Short (Gate)", unit: "USD", axis: "left", kind: "bar", role: "metric", tone: "down" },
      gate.shortLiq.map(([t, v]) => [t, -v] as Point), "sum");
    if (long || short) panels.push({ key: "liquidations", title: "Market snapshot", logAllowed: false, scale: "linear", defaultRange: "All",
      description: `Gate only, per UTC day: long liquidations (up) and short liquidations (down), in USD, with the price.`,
      definition: `Gate's own daily totals for its ${c.gate} perpetual (contract_stats long_liq_usd / short_liq_usd) — the one venue that publishes a daily liquidation history keylessly, so this is Gate's market, not every venue's. The day in progress is left out.`,
      refLines: [{ value: 0, label: "", axis: "left" }],
      series: [long, short, price].filter((s): s is DailySeries => s !== null), sources: ["gate"] });
  } else unavailable.push({ key: "liquidations", title: "Liquidations history", reason: i.gate instanceof Error ? `Gate could not be read: ${i.gate.message}` : "Gate reported none." });

  const w = liquidationWindow(i.now);
  const liquidations24h: Liquidations24h = { ...w, venues: [], missing: [] };
  for (const [id, contract] of [["okx", c.okx.swap], ["gate", c.gate]] as const) {
    const r = i.liq24h?.[id];
    if (!r) continue;
    if (r instanceof Error) liquidations24h.missing.push({ venue: VENUE_NAME[id], reason: r.message });
    else liquidations24h.venues.push({ venue: VENUE_NAME[id], contract, long: r.value.long, short: r.value.short });
  }
  liquidations24h.venues.sort((a, b) => (b.long + b.short) - (a.long + a.short));

  unavailable.push(
    { key: "oi_history_venues", title: "Hyperliquid and Deribit open-interest history",
      reason: "Neither publishes a keyless open-interest history (Hyperliquid's info API and Deribit's public API give the current figure only; their daily candles carry no open interest), so the open-interest history covers OKX, Gate, HTX and Kraken. Both are in the live venue table and the live Open interest figure." },
    { key: "binance_bybit", title: "Binance and Bybit", reason: "Both refuse this server's location for public market data (Binance HTTP 451 'restricted location', Bybit HTTP 403), so their history is missing — not zero." },
    { key: "market_liquidations", title: "Market-wide liquidations", reason: "Aggregated liquidations across all venues come from paid aggregators. The 24-hour breakdown covers OKX (its USDT perpetual's filled liquidation orders) and Gate (its hourly statistics); the daily history is Gate's alone. Kraken publishes only a combined (not long/short) liquidation volume, and HTX, Hyperliquid and Deribit no keyless history." },
  );

  const src = (id: keyof typeof VENUE_NAME, url: string, reads: Array<Read<unknown>>): AnalysisSource => {
    const good = reads.filter((r): r is Cached<unknown> => !(r instanceof Error));
    const errs = reads.filter((r): r is Error => r instanceof Error);
    const stale = good.some((r) => r.stale);
    return { id, name: VENUE_NAME[id], url, attribution: `Market data: ${VENUE_NAME[id]} public API`, licence: "Venue public market data (informational display)",
      fetchedAt: good.length ? new Date(Math.min(...good.map((r) => r.fetchedAt))).toISOString() : null,
      stale, note: stale ? "showing an older copy: the last refresh failed" : null,
      error: errs.length ? errs.map((e) => e.message).join("; ") : null };
  };
  return {
    contractVersion: "analysis.v1", underlying: { entryId: i.entryId, entryName: i.entryName }, panels, unavailable, fundingIntervals, liquidations24h,
    sources: [
      src("okx", "https://www.okx.com/trade-market/info/swap", [i.okxOi, i.funding.okx, ...(i.liq24h?.okx ? [i.liq24h.okx] : [])]),
      src("gate", "https://www.gate.com/futures/USDT", [i.gate, i.funding.gate, ...(i.liq24h?.gate ? [i.liq24h.gate] : [])]),
      ...(i.htxOi ? [src("htx", "https://www.htx.com/futures/exchange/", [i.htxOi])] : []),
      src("kraken", "https://futures.kraken.com/", [i.funding.kraken, ...(i.krakenOi ? [i.krakenOi] : [])]),
      src("hyperliquid", "https://app.hyperliquid.xyz/", [i.funding.hyperliquid]),
      ...(i.funding.deribit ? [src("deribit", "https://www.deribit.com/", [i.funding.deribit])] : []),
    ],
  };
}

// ── fetching ────────────────────────────────────────────────────────────────

const HEADERS = { "user-agent": "TradingScene/1.0 (self-hosted analysis workspace)" };
/** OKX liquidation-order pages read per refresh (100 orders each; a calm BTC day needs ~25). */
const OKX_LIQ_PAGES = 60;

export function createDerivativesHistory(deps: { fetcher?: Fetcher; now?: () => number } = {}) {
  const fetcher: Fetcher = deps.fetcher ?? ((url, init) => fetch(url, init));
  const now = deps.now ?? Date.now;
  const opts = { ttlMs: 3_600_000, maxStaleMs: 24 * 3_600_000, maxEntries: 16, retryAfterMs: 120_000, now };
  const oiCache = new SourceCache<{ oi: Point[]; volume: Point[] }>(opts);
  const gateCache = new SourceCache<ReturnType<typeof parseGateStats>>(opts);
  const fundingCache = new SourceCache<FundingEvent[]>(opts);
  const pointsCache = new SourceCache<Point[]>(opts);
  const krakenOiCache = new SourceCache<{ oi: Point[]; mark: Point[] }>(opts);
  const liqCache = new SourceCache<{ long: number; short: number }>(opts);
  const ctValCache = new SourceCache<number>({ ...opts, ttlMs: 24 * 3_600_000, maxStaleMs: 7 * 24 * 3_600_000 });
  const settle = async <T>(p: Promise<T>): Promise<T | Error> => p.catch((e: unknown) => e instanceof Error ? e : new Error(String(e)));

  return {
    supports(entryId: string): boolean { return entryId in DERIVATIVE_HISTORY_CONTRACTS; },
    async read(entryId: string, entryName: string): Promise<DerivativesHistory> {
      const c = DERIVATIVE_HISTORY_CONTRACTS[entryId]!;
      const t = now();
      const w = liquidationWindow(t);
      const [okxOi, gate, okxF, gateF, krakenF, hlF, deribitF, htxOi, krakenOi, okxLiq, gateLiq] = await Promise.all([
        settle(oiCache.get(c.okx.ccy, async () => parseOkxOiVolume(await getJson(fetcher, "OKX",
          `https://www.okx.com/api/v5/rubik/stat/contracts/open-interest-volume?ccy=${c.okx.ccy}&period=1D`, HEADERS)))),
        settle(gateCache.get(c.gate, async () => parseGateStats(await getJson(fetcher, "Gate",
          `https://api.gateio.ws/api/v4/futures/usdt/contract_stats?contract=${c.gate}&interval=1d&from=${Math.floor((t - 179 * DAY_MS) / 1000)}&limit=180`, HEADERS)))),
        settle(fundingCache.get(`okx:${c.okx.swap}`, async () => {
          // Three pages of 100 (≈100 days at 8h), each older than the last.
          let rows: FundingEvent[] = [];
          let after = "";
          for (let page = 0; page < 3; page++) {
            const batch = parseOkxFunding(await getJson(fetcher, "OKX",
              `https://www.okx.com/api/v5/public/funding-rate-history?instId=${c.okx.swap}&limit=100${after}`, HEADERS));
            rows = rows.concat(batch);
            if (batch.length < 100) break;
            after = `&after=${Math.min(...batch.map((e) => e.at))}`;
          }
          return rows;
        })),
        settle(fundingCache.get(`gate:${c.gate}`, async () => parseGateFunding(await getJson(fetcher, "Gate",
          `https://api.gateio.ws/api/v4/futures/usdt/funding_rate?contract=${c.gate}&limit=1000`, HEADERS)))),
        settle(fundingCache.get(`kraken:${c.kraken}`, async () => parseKrakenFunding(await getJson(fetcher, "Kraken",
          `https://futures.kraken.com/derivatives/api/v4/historicalfundingrates?symbol=${c.kraken}`, HEADERS, 20_000))
          .filter((e) => e.at >= t - 180 * DAY_MS))),
        settle(fundingCache.get(`hyperliquid:${c.hyperliquid}`, async () => {
          // ≤ 500 hourly rows per query: four windows of 480 h walk BACKWARD from now (≈ 80 days), so the newest hours are always read
          // (R25 review: paging forward from 90 days ago stopped a week short of today).
          let rows: FundingEvent[] = [];
          const WINDOW = 480 * 3_600_000;
          for (let page = 0; page < 4; page++) {
            const end = t - page * WINDOW;
            rows = rows.concat(parseHyperliquidFunding(await getJson(fetcher, "Hyperliquid", "https://api.hyperliquid.xyz/info", HEADERS, 12_000,
              { body: { type: "fundingHistory", coin: c.hyperliquid, startTime: end - WINDOW, endTime: end } })));
          }
          const unique = new Map(rows.map((e) => [e.at, e]));
          return [...unique.values()].sort((a, b) => a.at - b.at);
        })),
        settle(fundingCache.get(`deribit:${c.deribit}`, async () => {
          // ≤ 744 hourly rows per query: three 30-day windows ≈ 90 days.
          let rows: FundingEvent[] = [];
          for (let k = 2; k >= 0; k--) {
            const end = t - k * 30 * DAY_MS, start = end - 30 * DAY_MS;
            rows = rows.concat(parseDeribitFunding(await getJson(fetcher, "Deribit",
              `https://www.deribit.com/api/v2/public/get_funding_rate_history?instrument_name=${c.deribit}&start_timestamp=${start}&end_timestamp=${end}`, HEADERS)));
          }
          return rows;
        })),
        settle(pointsCache.get(`htx:${c.htx}`, async () => parseHtxOi(await getJson(fetcher, "HTX",
          `https://api.hbdm.com/linear-swap-api/v1/swap_his_open_interest?contract_code=${c.htx}&period=1day&amount_type=2&size=200`, HEADERS)))),
        settle(krakenOiCache.get(c.kraken, async () => {
          const since = Math.floor((t - 180 * DAY_MS) / 1000), until = Math.floor(t / 1000);
          const [oi, mark] = await Promise.all([
            getJson(fetcher, "Kraken", `https://futures.kraken.com/api/charts/v1/analytics/${c.kraken}/open-interest?since=${since}&interval=86400`, HEADERS, 20_000),
            getJson(fetcher, "Kraken", `https://futures.kraken.com/api/charts/v1/mark/${c.kraken}/1d?from=${since}&to=${until}`, HEADERS, 20_000),
          ]);
          return { oi: parseKrakenOi(oi), mark: parseKrakenMark(mark) };
        })),
        settle(liqCache.get(`okx:${c.okx.swap}:${w.to}`, async () => {
          const ctVal = (await ctValCache.get(c.okx.swap, async () => parseOkxContractValue(await getJson(fetcher, "OKX",
            `https://www.okx.com/api/v5/public/instruments?instType=SWAP&instId=${c.okx.swap}`, HEADERS)))).value;
          // Newest first, 100 per page, each page older than the last — until the window's start is passed.
          // A busy day beyond the page budget is refused (an incomplete total would read as a calm day).
          let orders: LiquidationOrder[] = [];
          let after = "";
          for (let page = 0; page < OKX_LIQ_PAGES; page++) {
            const batch = parseOkxLiquidations(await getJson(fetcher, "OKX",
              `https://www.okx.com/api/v5/public/liquidation-orders?instType=SWAP&instFamily=${c.okx.family}&state=filled&limit=100${after}`, HEADERS), ctVal);
            orders = orders.concat(batch);
            if (batch.length === 0) return sumLiquidations(orders, w);
            const oldest = Math.min(...batch.map((o) => o.at));
            if (oldest < w.from) return sumLiquidations(orders, w);
            after = `&after=${oldest}`;
          }
          throw new Error(`OKX listed more than ${OKX_LIQ_PAGES * 100} liquidations in 24 hours — too many to total here`);
        })),
        settle(liqCache.get(`gate:${c.gate}:${w.to}`, async () => {
          const rows = parseGateStats(await getJson(fetcher, "Gate",
            `https://api.gateio.ws/api/v4/futures/usdt/contract_stats?contract=${c.gate}&interval=1h&from=${Math.floor(w.from / 1000)}&limit=30`, HEADERS));
          // Hourly rows: the row at t covers [t, t + 1h); the 24 rows inside the window are summed.
          const inside = (pts: Point[]) => pts.filter(([at]) => at >= w.from && at < w.to);
          if (inside(rows.longLiq).length < 24 || inside(rows.shortLiq).length < 24) throw new Error("Gate sent fewer than 24 hourly rows");
          const sum = (pts: Point[]) => inside(pts).reduce((a, [, v]) => a + v, 0);
          return { long: sum(rows.longLiq), short: sum(rows.shortLiq) };
        })),
      ]);
      return buildDerivativesHistory({ entryId, entryName, now: now(), okxOi, gate,
        funding: { okx: okxF, gate: gateF, kraken: krakenF, hyperliquid: hlF, deribit: deribitF },
        htxOi, krakenOi, liq24h: { okx: okxLiq, gate: gateLiq } });
    },
    clear(): void { oiCache.clear(); gateCache.clear(); fundingCache.clear(); pointsCache.clear(); krakenOiCache.clear(); liqCache.clear(); ctValCache.clear(); },
  };
}
