"use client";
/**
 * RESBT-01: the market field of the Backtest and Optimize forms.
 *
 * A dropdown of the markets this server can read now (Coinbase and Kraken
 * suggestions from `/api/optimizer/runs/markets`) and the registered Binance
 * pairs, plus "Search all markets…", which opens the chart's own symbol
 * search. The field shows a ticker and venue, never a canonical id (UI
 * contract). A choice the engine cannot run (a stock, FX pair, future or
 * perpetual) is said under the field; the server refuses it too.
 */
import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { Select } from "@/components/ui";
import { SymbolSearch } from "@/components/tv/SymbolSearch";
import { researchApi, type ResearchMarkets } from "@/lib/api";
import type { SymbolInfo } from "@/lib/types";
import { canonicalDisplayParts, displayTicker, displayVenue, legacyBinanceSpotTicker } from "@/lib/instrument";

/** The group a market's option sits in: its venue. */
function venueGroup(symbol: string): string {
  return canonicalDisplayParts(symbol) ? displayVenue(symbol) ?? "Market" : "Binance";
}

const SEARCH = "__search_all_markets__";

/** The forms' market list, read once; null until it answers (or if it never does). */
export function useResearchMarkets(): ResearchMarkets | null {
  return useResearchMarketsRead().markets;
}

/** The markets this server can read, and whether asking failed (null and false while the answer is pending). */
export function useResearchMarketsRead(): { markets: ResearchMarkets | null; failed: boolean } {
  const [markets, setMarkets] = useState<ResearchMarkets | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let live = true;
    researchApi.researchMarkets().then((m) => { if (live) setMarkets(m); }).catch(() => { if (live) setFailed(true); });
    return () => { live = false; };
  }, []);
  return { markets, failed };
}

export function MarketPicker({ value, onChange, symbols, markets, ariaLabel, disabled }: {
  value: string;
  onChange: (symbol: string) => void;
  /** Registered Binance pairs. */
  symbols: readonly SymbolInfo[];
  markets: ResearchMarkets | null;
  ariaLabel?: string;
  disabled?: boolean;
}) {
  const [searching, setSearching] = useState(false);
  const suggestions = markets?.suggestions ?? [];
  const binanceRefused = markets !== null && markets.binance.state !== "reachable";
  const listed = suggestions.some((m) => m.symbol === value) || symbols.some((s) => s.symbol === value);
  return (
    <>
      <Select
        aria-label={ariaLabel}
        disabled={disabled}
        data-market-picker
        value={value}
        onChange={(e) => {
          if (e.target.value === SEARCH) { setSearching(true); return; }
          onChange(e.target.value);
        }}
      >
        {/*
          Grouped by venue, each option a ticker (UI contract: never the
          canonical id), so Coinbase BTCUSD and Kraken BTCUSD are told apart
          by their group. A preset's or a searched market stays choosable
          even if no list names it.
        */}
        {/* No market yet: nothing is chosen for the reader before the server says what it can read. */}
        {value === "" && <option value="" disabled>Choose a market…</option>}
        {!listed && value !== "" && (
          <optgroup label={venueGroup(value)}>
            <option value={value}>{displayTicker(value)}</option>
          </optgroup>
        )}
        {[...new Set(suggestions.map((m) => m.venueLabel))].map((venue) => (
          <optgroup key={venue} label={`${venue} · readable from this server`}>
            {suggestions.filter((m) => m.venueLabel === venue)
              .map((m) => <option key={m.symbol} value={m.symbol}>{displayTicker(m.symbol)}</option>)}
          </optgroup>
        ))}
        {symbols.length > 0 && (
          <optgroup label={binanceRefused ? "Binance · refuses this server's location" : "Binance"}>
            {symbols.map((s) => <option key={s.symbol} value={s.symbol}>{displayTicker(s.canonicalId ?? s.symbol)}</option>)}
          </optgroup>
        )}
        <option value={SEARCH}>Search all markets…</option>
      </Select>
      {/* Portalled: the form's <label> would otherwise turn a click on a row into a click on this select. */}
      {searching && typeof document !== "undefined" && createPortal(
        <SymbolSearch
          open
          current={value}
          onClose={() => setSearching(false)}
          onSelect={(symbol) => { setSearching(false); onChange(legacyBinanceSpotTicker(symbol) ?? symbol); }}
        />, document.body)}
    </>
  );
}
