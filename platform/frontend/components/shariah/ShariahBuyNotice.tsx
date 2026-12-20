"use client";

import type { ShariahSymbolStatus } from "@/lib/shariah";

/**
 * The gate's own answer for a BUY of one exact instrument, shown on an order
 * ticket while Shariah Mode is on (nothing while it is off). Shared by the
 * Binance manual panel and the canonical-instrument ticket (OWNER17 SH-01C), so
 * both say the same thing the server enforces. `href` is where a blocked BUY's
 * recovery link points.
 */
export function ShariahBuyNotice({ status, href }: { status: ShariahSymbolStatus | null; href: string }) {
  if (!status || status.mode !== "enforce") return null;
  return (
    <div data-shariah-buy-notice className={`rounded-md border px-2.5 py-2 text-[11px] leading-4 ${
      status.buyAllowed
        ? "border-up/30 bg-up/10 text-up"
        : "border-warn/30 bg-warn/10 text-warn"}`}>
      <span className="font-semibold">
        Shariah {status.shariah.effectiveStatus}
        {status.instrumentRule === "conventional_derivative" ? " · by instrument type" : ""}
        {status.equity ? ` · ${status.equity.label}` : ""}
      </span>
      {status.buyBlockedReason
        ? <span className="block text-ink-muted">{status.buyBlockedReason}</span>
        : <span className="block text-ink-muted">
            New exposure is allowed under {status.equity ? status.equity.label : status.shariah.policyVersion}.
          </span>}
      {/* accent-is-meaning: the blocked BUY recovery action is a link. */}
      {/* R20-09: a type rule has no decision or research to open. */}
      {!status.buyAllowed && !status.instrumentRule && <a className="mt-1 block text-accent underline" href={href}>{status.shariah.effectiveStatus === "EXCLUDED" ? "View decision and evidence" : status.shariah.assetId === null ? "Resolve screening identity / open Shariah status" : "Review asset / start fresh research"}</a>}
    </div>
  );
}
