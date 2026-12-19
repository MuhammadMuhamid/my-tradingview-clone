import { canonicalDisplayParts, isEquityInstrumentId } from "./instrument";
import { autoPriceDigits, magnitudePriceDigits } from "./format";
import type { SymbolInfo } from "./types";

/** Resolve provider precision across legacy, canonical and compact identities. */
export function resolvePriceTick(rows: readonly Pick<SymbolInfo, "symbol" | "canonicalId" | "priceTick">[], symbol: string): number | null {
  const wanted = symbol.toUpperCase();
  const parts = canonicalDisplayParts(symbol);
  const providerSymbol = parts?.base && parts.quote ? `${parts.base}${parts.quote}` : wanted;
  const row = rows.find((item) => item.symbol.toUpperCase() === wanted
    || item.canonicalId?.toUpperCase() === wanted
    || item.symbol.toUpperCase() === providerSymbol);
  return row?.priceTick && row.priceTick > 0 ? row.priceTick : null;
}

/**
 * The chart axis's decimals at "auto" precision (R20). The instrument's published
 * tick decides when known. Without one (a venue outside the symbols table) an
 * equity is priced in cents (2) and anything else follows the legend's magnitude
 * rule — OANDA EUR/USD at 1.0665 read "1.07" on every axis row with a flat 2.
 */
export function autoAxisDigits(tick: number | null, lastClose: number | null, symbol: string): number {
  if (tick !== null && tick > 0) return autoPriceDigits(tick);
  if (lastClose === null || !Number.isFinite(lastClose) || isEquityInstrumentId(symbol)) return 2;
  return magnitudePriceDigits(lastClose);
}
