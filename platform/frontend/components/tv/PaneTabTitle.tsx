"use client";
/**
 * R22-03 / R25 C5: the browser tab's title for one chart pane.
 *
 * A separate component so the chart's per-tick price (`LivePriceChannel`)
 * re-renders only this, not the pane. Inactive panes render `null` and leave
 * the title to the active one. Formula and states: `lib/documentTitle`.
 */
import {
  chartTabTitle, titleLastPrice, useDocumentTitle, useLivePriceTick,
  type LivePriceChannel, type TitlePriceState,
} from "@/lib/documentTitle";
import { fmtPriceAt } from "@/lib/format";

export function PaneTabTitle(props: {
  active: boolean;
  ticker: string;
  symbol: string;
  replayActive: boolean;
  feedState: Exclude<TitlePriceState, "replay"> | null;
  last: { openTime: number; close: number } | null;
  previousClose: number | null;
  priceDigits: number | null;
  channel: LivePriceChannel | null;
}): null {
  const tick = useLivePriceTick(props.channel);
  let title: string | null = null;
  if (props.active) {
    const { ticker } = props;
    if (props.replayActive) title = chartTabTitle({ ticker, last: null, previousClose: null, state: "replay" });
    else if (!props.feedState || !props.last) title = chartTabTitle({ ticker, last: null, previousClose: null, state: "live" });
    else {
      const digits = props.priceDigits;
      title = chartTabTitle({
        ticker,
        last: titleLastPrice(props.last, tick, { symbol: props.symbol }),
        previousClose: props.previousClose,
        state: props.feedState,
        // R23 A4: the instrument's own tick decides the title's decimals (SOL 59.76).
        ...(digits !== null ? { format: (price: number) => fmtPriceAt(price, digits) } : {}),
      });
    }
  }
  useDocumentTitle(title);
  return null;
}
