"use client";
/**
 * /analysis?symbol=<exact listing>&from=chart|screener|watchlist[&tf=…][&section=…]
 *
 * R23 §4: the instrument analysis workspace. The link only DESCRIBES what to
 * show; opening it reads market data and changes nothing.
 */
import Link from "next/link";
import { useEffect, useState } from "react";
import { parseAnalysisLink, type AnalysisLink } from "@/lib/analysis/workspace";
import { AnalysisWorkspace } from "@/components/analysis/AnalysisWorkspace";
import { Notice, PageShell } from "@/components/ui";

export default function AnalysisPage() {
  const [link, setLink] = useState<AnalysisLink | null | undefined>(undefined);
  useEffect(() => { setLink(parseAnalysisLink(window.location.search)); }, []);
  if (link === undefined) return <PageShell><p role="status" className="text-sm text-ink-muted">Loading…</p></PageShell>;
  if (link === null) {
    return (
      <PageShell>
        <Notice tone="info">
          This analysis link does not name a market. Open Analysis from a market on the{" "}
          <Link href="/chart" className="underline">Chart</Link> or the <Link href="/screener" className="underline">Screener</Link>.
        </Notice>
      </PageShell>
    );
  }
  return <AnalysisWorkspace key={link.symbol} link={link} />;
}
