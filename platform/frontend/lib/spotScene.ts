import type { ScreenerRow } from "@/lib/scanner/types";
import { isCanonicalInstrumentId } from "@/lib/instrument";

const PLATFORM_SYMBOL = /^[A-Z0-9]{2,24}$/;
const SCANNER_SYMBOL = /^([A-Z0-9]{1,20})\/([A-Z0-9]{1,20})$/;
/**
 * DATA-06: Scanner venues whose ccxt Spot codes equal the Platform's canonical
 * codes, so a row opens the chart of the exact instrument it was computed
 * from. Kraken is absent: its Platform listing keeps Kraken's own codes (XBT
 * for bitcoin), so a ccxt `BTC/USD` cannot be named without guessing.
 */
const CANONICAL_CHART_VENUES: Readonly<Record<string, string>> = { coinbaseexchange: "COINBASE" };

export interface ScannerActionHrefs {
  chart: string | null;
  alert: string | null;
  trade: string | null;
}

/**
 * Convert the Scanner's ccxt Spot identity to Platform's existing compact
 * Binance Spot symbol. Exact API provenance is required; aliases and contract
 * substitutions stay unavailable instead of being guessed.
 */
export function platformSpotSymbol(row: ScreenerRow): string | null {
  const market = row.market;
  // R20-02: a row of the account's own list names its exact instrument.
  if (market?.instrument_id) {
    return row.state !== "unresolved" && isCanonicalInstrumentId(market.instrument_id) ? market.instrument_id : null;
  }
  if (!market || row.state === "unresolved" || !market.spot) return null;
  const canonicalVenue = CANONICAL_CHART_VENUES[market.exchange];
  if (market.exchange !== "binance" && !canonicalVenue) return null;
  const configured = market.config_symbol ?? row.symbol;
  if (configured !== row.symbol || market.native_symbol !== configured) return null;
  const match = SCANNER_SYMBOL.exec(configured);
  if (!match) return null;
  if (canonicalVenue) return `instrument:v1:${canonicalVenue}:spot:${match[1]}:${match[2]}:${match[2]}:spot`;
  const compact = `${match[1]}${match[2]}`;
  return PLATFORM_SYMBOL.test(compact) ? compact : null;
}

export function scannerActionHrefs(row: ScreenerRow): ScannerActionHrefs {
  const symbol = platformSpotSymbol(row);
  if (!symbol) return { chart: null, alert: null, trade: null };
  const query = `source=scanner&symbol=${encodeURIComponent(symbol)}`;
  // Alerts and the Trade panel stay on their existing Binance Spot workflow;
  // another venue's row opens its own chart only.
  if (isCanonicalInstrumentId(symbol)) return { chart: `/chart?${query}`, alert: null, trade: null };
  return {
    chart: `/chart?${query}`,
    alert: `/alerts?${query}&create=level`,
    trade: `/chart?${query}&panel=manual`,
  };
}

/** The link's symbol: a compact Binance pair (upper-cased) or an exact canonical spot id. */
function scannerSymbol(params: URLSearchParams): string | null {
  const raw = params.get("symbol") ?? "";
  // R20-02: any exact canonical instrument (an own-list row: Kraken, Nasdaq, OANDA…).
  if (isCanonicalInstrumentId(raw)) return raw;
  const symbol = raw.toUpperCase();
  return PLATFORM_SYMBOL.test(symbol) ? symbol : null;
}

function scannerTarget(search: string): URLSearchParams | null {
  const params = new URLSearchParams(search);
  if (params.get("source") !== "scanner") return null;
  return scannerSymbol(params) ? params : null;
}

/**
 * R26: a plain instrument link — `/chart?symbol=X` (optionally `&view=Y`) with
 * no `source`. It names the instrument the page must open on THIS load, over
 * the restored layout's focused pane. Only an exact canonical id or a compact
 * Binance pair is accepted; anything else is no link at all, and the restored
 * layout stands. Links that carry a `source` (scanner, pine-search) have their
 * own parsers.
 */
export function parseChartSymbolLink(search: string): string | null {
  const params = new URLSearchParams(search);
  if (params.has("source")) return null;
  return scannerSymbol(params);
}

/** A Bot account or manual position id as it may appear in a deep link: plain, short, nothing else. */
const DEEP_LINK_ID = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * OD-7: which position a "Close from the Trade panel" link is about. Prefill
 * only. `accountId` is null when the link could not name it (the Bot's trade
 * view does not send account ids yet); the panel then takes the account from
 * the position itself.
 */
export interface ScannerSellTarget { accountId: string | null; positionId: string }

/**
 * Read-only chart/panel prefill. Parsing cannot create an alert or order.
 *
 * With `panel=manual&side=sell&account=<id>&position=<id>` (OD-7) it also names
 * the position to preselect on the SELL tab. Anything malformed in that part is
 * ignored (the plain symbol/panel prefill still applies); it never chooses an
 * amount beyond the position's own quantity and never submits.
 */
export function parseScannerChartTarget(search: string): {
  symbol: string;
  panel: "manual" | null;
  sell?: ScannerSellTarget;
} | null {
  const params = scannerTarget(search);
  if (!params) return null;
  const panel = params.get("panel");
  if (panel !== null && panel !== "manual") return null;
  const symbol = scannerSymbol(params)!;
  // The Trade panel prefill is a Binance Spot workflow only.
  if (panel === "manual" && isCanonicalInstrumentId(symbol)) return null;
  const target = { symbol, panel: panel as "manual" | null };
  const accountId = params.get("account");
  const positionId = params.get("position") ?? "";
  if (panel === "manual" && params.get("side") === "sell" && DEEP_LINK_ID.test(positionId)
    && (accountId === null || DEEP_LINK_ID.test(accountId))) {
    return { ...target, sell: { accountId, positionId } };
  }
  return target;
}

/**
 * OD-7: the Trade-panel link for ONE manual position, the producer side of
 * `parseScannerChartTarget`'s `sell` (for /bot's "Close from the Trade panel").
 * `accountId` may be null (the Bot's trade view does not send it yet); the
 * panel then takes the account from the position. A malformed id names no
 * position and the link is the plain symbol + panel prefill.
 */
export function tradePanelSellHref(pair: string, target: { accountId?: string | null; positionId: string }): string | null {
  const symbol = pair.replace(/[^A-Za-z0-9]/g, "").toUpperCase();
  if (!PLATFORM_SYMBOL.test(symbol)) return null;
  const base = `/chart?source=scanner&symbol=${encodeURIComponent(symbol)}&panel=manual`;
  if (!DEEP_LINK_ID.test(target.positionId)) return base;
  const account = target.accountId && DEEP_LINK_ID.test(target.accountId)
    ? `&account=${encodeURIComponent(target.accountId)}` : "";
  return `${base}&side=sell${account}&position=${encodeURIComponent(target.positionId)}`;
}

/** Read-only prefill for the existing level-alert review dialog. */
export function parseScannerAlertTarget(search: string): { symbol: string } | null {
  const params = scannerTarget(search);
  if (!params || params.get("create") !== "level") return null;
  const symbol = scannerSymbol(params)!;
  return isCanonicalInstrumentId(symbol) ? null : { symbol };
}
