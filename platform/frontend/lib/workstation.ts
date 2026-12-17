import { canonicalDisplayParts, type CanonicalInstrumentType } from "./instrument";

export type WorkstationCategory = "crypto_spot" | "crypto_derivatives" | "stocks" | "etfs" | "fx" |
  "futures" | "indices";

export const WORKSTATION_CATEGORIES: ReadonlyArray<{ id: WorkstationCategory; label: string }> = [
  { id: "crypto_spot", label: "Crypto Spot" },
  { id: "crypto_derivatives", label: "Crypto derivatives" },
  { id: "stocks", label: "Stocks" },
  { id: "etfs", label: "ETFs" },
  { id: "fx", label: "FX" },
  { id: "futures", label: "Futures" },
  { id: "indices", label: "Indices" },
];

export function categoryForType(type: CanonicalInstrumentType): WorkstationCategory {
  if (type === "spot") return "crypto_spot";
  if (type === "perpetual") return "crypto_derivatives";
  if (type === "stock") return "stocks";
  if (type === "etf") return "etfs";
  if (type === "fx_pair") return "fx";
  if (type === "future" || type === "continuous_future" || type === "commodity") return "futures";
  return "indices";
}

export function categoryForInstrument(instrument: string): WorkstationCategory {
  const parts = canonicalDisplayParts(instrument);
  return parts ? categoryForType(parts.type) : "crypto_spot";
}

/**
 * Whether the chart may open an alert dialog for `instrument`.
 *
 * OWNER17 AL-01: the server's alert engine evaluates Binance Spot (live) and,
 * through the shared market layer, other crypto spot venues, U.S. stocks and
 * ETFs and OANDA FX and metals at each bar close. Whether a particular alert
 * can be evaluated — the venue reachable from this server, the timeframe
 * buildable there, the cadence, enough history — is the server's answer when
 * the dialog arms it with the chart's exact instrument id, and a refusal comes
 * back in words in the dialog. The client no longer guesses by venue: its old
 * guess ("Binance Spot last-price bars only") was the toast that blocked every
 * other market.
 * The shape (and the chart's gate calls) stay so a future client-side refusal
 * has one place to go.
 */
export function alertCapability(_instrument: string): { supported: boolean; reason: string | null } {
  return { supported: true, reason: null };
}

export function researchAssumptions(instrument: string): string[] {
  const parts = canonicalDisplayParts(instrument);
  if (!parts) return ["Engine v2-corrected", "Binance public klines", "24×7", "last-price execution and valuation"];
  // RESBT-01: a crypto spot market on any venue runs on the native engine,
  // from that venue's public candles (Binance spot keeps its candle store).
  if (parts.type === "spot") {
    return ["Engine v2-corrected", parts.venue === "BINANCE" ? "Binance public klines" : `${parts.venue} public candles`,
      "24×7", "last-price execution and valuation", "cash/long-only"];
  }
  if (parts.type === "perpetual") return ["canonical-multiasset.v1", `${parts.venue} provider feed`, "24×7",
    "last execution / mark valuation", "historical funding required", `settlement ${parts.settlement}`];
  // OWNER17 CH-01: a stock run reads split-adjusted bars (backend `EQUITY_BACKTEST_ADJUSTMENT`), not raw.
  if (parts.type === "stock" || parts.type === "etf") return ["canonical-multiasset.v1", "regular session",
    "split-adjusted prices", "explicit split/dividend events", "shorts require affirmative borrow evidence"];
  if (parts.type === "fx_pair") return ["canonical-multiasset.v1", "OTC provider quote", "MID valuation",
    "buy ask / sell bid", "OANDA New York session/DST", "rollover methodology required"];
  if (parts.type === "continuous_future") return ["canonical-multiasset.v1", "research signal series only",
    `roll ${parts.series.replace(/^continuous-/, "")}`, "no direct execution"];
  if (parts.type === "future") return ["canonical-multiasset.v1", "specific contract", `expiry ${parts.expiry}`,
    "CME Globex calendar", `settlement ${parts.settlement}`, "explicit roll/expiry"];
  return ["canonical-multiasset.v1", "reference data", "read-only / not directly tradable"];
}
