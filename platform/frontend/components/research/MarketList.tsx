"use client";
/**
 * BATCH-01: the market list of a several-markets backtest or search.
 *
 * Markets are added one at a time with the forms' own market picker, or a
 * whole watchlist at once (the chart's server-side watchlists). Each market
 * shows as a ticker and venue, never a canonical id (UI contract). The list
 * holds at most the account's own `batchMarkets` (OWNER17:CMP-04; the default
 * MAX_BATCH_MARKETS until the server says); anything left out is said, never
 * dropped silently. Whether a market can be run is each job's own check.
 */
import { useEffect, useState } from "react";
import { Button, Select } from "@/components/ui";
import { MarketPicker } from "@/components/research/MarketPicker";
import { api, researchApi, type ResearchMarkets, type SearchLimits, type ServerWatchlist } from "@/lib/api";
import type { SymbolInfo } from "@/lib/types";
import { MAX_BATCH_MARKETS, addMarkets, addedNote } from "@/lib/marketBatch";
import { marketLabel, marketRefusal } from "@/lib/researchMarkets";

/**
 * OWNER17:CMP-04: this account's own limits, as the server enforces them.
 * Null until it answers (or if it cannot): callers then state no number, or
 * fall back to the defaults, which never allow more than the server would.
 */
export function useSearchLimits(): SearchLimits | null {
  const [limits, setLimits] = useState<SearchLimits | null>(null);
  useEffect(() => {
    let live = true;
    researchApi.searchLimits().then((r) => { if (live && r?.limits) setLimits(r.limits); }).catch(() => {});
    return () => { live = false; };
  }, []);
  return limits;
}

export function MarketList({ value, onChange, symbols, markets, disabled, cap = MAX_BATCH_MARKETS }: {
  value: readonly string[];
  onChange: (next: string[]) => void;
  symbols: readonly SymbolInfo[];
  markets: ResearchMarkets | null;
  disabled?: boolean;
  /** The account's `batchMarkets` limit. */
  cap?: number;
}) {
  const [lists, setLists] = useState<ServerWatchlist[] | null>(null);
  const [listsFailed, setListsFailed] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    api.listWatchlists().then((w) => { if (live) setLists(w); }).catch(() => { if (live) setListsFailed(true); });
    return () => { live = false; };
  }, []);

  const add = (additions: readonly string[]) => {
    const r = addMarkets(value, additions, cap);
    setNote(addedNote(r, cap));
    onChange(r.list);
  };

  return (
    <div data-market-list className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <div className="w-56">
          <MarketPicker ariaLabel="Add a market" value="" onChange={(s) => add([s])} symbols={symbols} markets={markets}
            disabled={disabled || value.length >= cap} />
        </div>
        <Select aria-label="Add a watchlist" value="" disabled={disabled || !lists || lists.length === 0}
          onChange={(e) => {
            const list = lists?.find((w) => w.id === e.target.value);
            if (list) add(list.symbols);
          }}>
          <option value="" disabled>
            {listsFailed ? "Watchlists did not load" : lists === null ? "Loading watchlists…"
              : lists.length === 0 ? "No watchlists yet" : "Add a watchlist…"}
          </option>
          {(lists ?? []).map((w) => (
            <option key={w.id} value={w.id}>{w.name} ({w.symbols.length})</option>
          ))}
        </Select>
        <span className="text-xs text-ink-faint">{value.length} of at most {cap} markets</span>
        {value.length > 0 && (
          <Button variant="ghost" disabled={disabled} onClick={() => { onChange([]); setNote(null); }}>Clear list</Button>
        )}
      </div>
      {note && <p role="status" data-market-list-note className="text-xs text-ink-muted">{note}</p>}
      {value.length > 0 && (
        <ul aria-label="Markets in this batch" className="flex flex-wrap gap-1.5">
          {value.map((s) => {
            const refused = marketRefusal(s);
            return (
              <li key={s} className="inline-flex items-center gap-1 rounded border border-border px-2 py-0.5 text-xs text-ink"
                title={refused ?? undefined}>
                <span>{marketLabel(s)}</span>
                {refused && <span className="text-down">· cannot run</span>}
                <Button variant="ghost" disabled={disabled} label={`Remove ${marketLabel(s)}`}
                  onClick={() => onChange(value.filter((x) => x !== s))}>×</Button>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
