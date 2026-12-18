"use client";
import { useState } from "react";
import { createPortal } from "react-dom";
import { Button } from "@/components/ui";
import { SymbolSearch } from "@/components/tv/SymbolSearch";
import type { SymbolSearchResult } from "@/lib/api";
/**
 * OWNER17 POLISH-01: the chart's own search (UX-01 name/alias search, A–Z
 * browse) behind one button, for a picker that otherwise takes a typed ticker:
 * the Screener's add field, the Alerts symbol field and Shariah's market list.
 * "Apple" and "Solana" find AAPL and SOL there exactly as on the chart. The
 * dialog never registers a pair from here (`registers={false}`); the caller
 * decides what its feature can take. Portalled, like the Research picker, so a
 * surrounding <label> cannot turn a click on a row into a click on its field.
 */
export function FindMarketButton({ onPick, current = "", label = "Find by name…", ariaLabel, help, className }: {
  onPick: (symbol: string, row: SymbolSearchResult) => void;
  /** Pre-fills the dialog (open, Enter re-selects it); empty opens the A–Z list. */
  current?: string;
  label?: string;
  ariaLabel?: string;
  help?: string;
  className?: string;
}) {
  const [searching, setSearching] = useState(false);
  return (
    <>
      <Button onClick={() => setSearching(true)} label={ariaLabel} help={help}
        className={`shrink-0 whitespace-nowrap ${className ?? ""}`}>{label}</Button>
      {searching && typeof document !== "undefined" && createPortal(
        <SymbolSearch open current={current} registers={false} onClose={() => setSearching(false)}
          onSelect={(symbol, row) => { setSearching(false); onPick(symbol, row); }} />, document.body)}
    </>
  );
}
