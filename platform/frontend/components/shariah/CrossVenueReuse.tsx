"use client";

/*
 * R21 item 4 (owner decision R20-Q4): reuse this account's research about an
 * underlying asset for another venue's spot listing of the SAME asset — only
 * where the curated mapping verifies that identity, and only by the account's
 * explicit choice, listing by listing (several at once after one review).
 *
 * The card keeps five things apart: the underlying asset (the mapping entry and
 * its evidence), each venue listing, the instrument type (spot only — the
 * "not grouped" list says why others are not), each listing's own decision,
 * and the account's approval (the checkboxes and the confirmation). The server
 * re-checks every listing; this card only shows what it said.
 */
import { useEffect, useState } from "react";
import { Button, Card, CardHeader } from "@/components/ui";
import { StatusPill } from "@/components/shariah/PreviewRow";
import {
  canReuseCrossVenue, countLabel, shariahApi,
  type CrossVenueEntry, type CrossVenueOverview, type CrossVenueTarget,
} from "@/lib/shariah";

const STATUS_WORD: Record<CrossVenueTarget["status"], string> = {
  adoptable: "Can reuse", outdated: "Newer finding available", adopted: "Reused", source: "Your research",
  decided: "Your own decision", stale: "Research again", conflict: "Findings differ", no_research: "Not researched",
};

/** Statuses that ask the account for a choice: their group opens by itself. */
const ACTIONABLE = new Set<CrossVenueTarget["status"]>(["adoptable", "outdated", "conflict", "stale"]);

/** "3 Can reuse · 9 Not researched", in the order the statuses are named above. */
function statusCounts(targets: readonly CrossVenueTarget[]): string {
  return (Object.keys(STATUS_WORD) as CrossVenueTarget["status"][])
    .map((status) => [STATUS_WORD[status], targets.filter((t) => t.status === status).length] as const)
    .filter(([, n]) => n > 0).map(([word, n]) => `${n} ${word.toLowerCase()}`).join(" · ");
}

export function CrossVenueReuse({ canManage, onDone, onError }: {
  canManage: boolean;
  onDone: (message: string) => Promise<void>;
  onError: (headline: string, error: unknown) => void;
}) {
  const [overview, setOverview] = useState<CrossVenueOverview | null>(null);
  /** Review LOW-2: a failed read is said, never a silently missing card. */
  const [loadFailed, setLoadFailed] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);

  const load = () => shariahApi.crossVenue()
    .then((o) => { setOverview(o); setLoadFailed(false); })
    .catch(() => { setOverview(null); setLoadFailed(true); });
  useEffect(() => { void load(); }, []);
  if (!overview) {
    return loadFailed ? (
      <Card>
        <CardHeader title="Same asset on other venues" />
        <p className="px-4 py-2 text-xs text-ink-muted" role="status" data-cross-venue-unavailable>
          Research reuse across venues could not be loaded, so it is not shown. Nothing was changed.{" "}
          <Button onClick={() => void load()}>Try again</Button>
        </p>
      </Card>
    ) : null;
  }

  const targets = overview.entries.flatMap((e) => e.targets.map((t) => ({ entry: e, target: t })));
  const chosen = targets.filter(({ target }) => selected.has(target.instrumentId) && canReuseCrossVenue(target));
  const toggle = (id: string) => setSelected((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const sourceOf = (entry: CrossVenueEntry, t: CrossVenueTarget) => entry.sources.find((s) => s.publicationId === t.offerPublicationId);

  const adopt = async () => {
    setBusy(true);
    try {
      const result = await shariahApi.adoptCrossVenue(chosen.map(({ target }) => ({
        instrumentId: target.instrumentId, fromPublicationId: target.offerPublicationId! })));
      setConfirming(false);
      setSelected(new Set());
      await load();
      const refused = result.refused.length === 0 ? "" : ` ${countLabel(result.refused.length, "listing was", "listings were")} not changed: ${result.refused.map((r) => r.reason).join(" ")}`;
      await onDone(`Reused your research for ${countLabel(result.adopted.length, "listing", "listings")}.${refused}`);
    } catch (e) {
      onError("The research was not reused.", e);
      await load();
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card>
      <CardHeader title="Same asset on other venues"
        right={<span className="text-[11px] text-ink-faint" data-mapping-version>{overview.mappingVersion} · reviewed {overview.reviewedAt}</span>} />
      <p className="px-4 pt-2 text-xs leading-5 text-ink-muted">
        Research about an asset can be reused for another venue&apos;s spot listing only when that listing is verified as the same
        native asset below, from each venue&apos;s own asset information. Nothing is reused until you choose each listing.
      </p>
      {overview.entries.map((entry) => (
        <div key={entry.id} className="border-b border-border px-4 py-2 text-xs" data-cross-venue-entry={entry.id}>
          <p className="font-medium text-ink">{entry.name} <span className="font-normal text-ink-muted">— {entry.definition}</span></p>
          <p className="text-ink-muted">Verified as the same asset: {entry.listings.map((l) => `${l.baseAsset} on ${l.venue}`).join(" · ")}</p>
          <details className="mt-1" data-cross-venue-evidence>
            <summary className="cursor-pointer text-ink-muted">Why these are the same asset</summary>
            {entry.listings.map((l) => (
              <p key={l.venueId} className="mt-1 break-words text-ink-faint">
                <span className="text-ink-muted">{l.venue} {l.baseAsset}:</span> {l.evidence.statement} Source: {l.evidence.document} · {l.evidence.publisher} · read {l.evidence.date}
                {/^https:\/\//.test(l.evidence.url) && <> · {/* accent-is-meaning: evidence sources are navigable links. */}<a className="text-accent underline" href={l.evidence.url} target="_blank" rel="noopener noreferrer nofollow">Open source</a></>}
              </p>
            ))}
          </details>
          {entry.sources.length > 0 && (
            <p className="mt-1 text-ink-muted">Your research: {entry.sources.map((s) => `${s.venue} ${s.pair} (${s.classification}, decision #${s.publicationId})`).join("; ")}</p>
          )}
          {/*
            R22-05: the listings, grouped per asset behind one line of counts; open by itself whenever one
            needs a choice (can reuse, newer finding, findings differ, research again). Nothing is chosen for you.
          */}
          {(() => { const shown = entry.targets.filter((t) => t.status !== "source"); return shown.length > 0 && (
          <details className="mt-1" open={shown.some((t) => ACTIONABLE.has(t.status)) || undefined} data-cross-venue-listings={entry.id}>
            <summary className="cursor-pointer text-ink-muted">{countLabel(shown.length, "listing", "listings")} of {entry.name} on other venues · {statusCounts(shown)}</summary>
          <ul className="mt-1">
            {shown.map((t) => (
              <li key={t.instrumentId} className="flex flex-wrap items-center gap-2 py-0.5" data-cross-venue-target={t.pair + "@" + t.venueId}>
                {canManage && canReuseCrossVenue(t) && (
                  <input type="checkbox" aria-label={`Reuse for ${t.venue} ${t.pair}`} checked={selected.has(t.instrumentId)}
                    onChange={() => toggle(t.instrumentId)} />
                )}
                <span className="text-ink">{t.venue} {t.pair}</span>
                <span className="rounded-full border border-border px-2 py-0.5 text-[11px] text-ink-muted">{STATUS_WORD[t.status]}</span>
                {t.current && <StatusPill status={t.current.classification} />}
                <span className="text-ink-faint">{t.reason}</span>
              </li>
            ))}
          </ul>
          </details>); })()}
        </div>
      ))}
      {canManage && chosen.length > 0 && !confirming && (
        <div className="px-4 py-2"><Button variant="primary" onClick={() => setConfirming(true)}>Review {countLabel(chosen.length, "listing", "listings")}</Button></div>
      )}
      {confirming && (
        <div className="mx-4 my-2 rounded-md border border-warn/30 bg-warn/10 px-3 py-2 text-xs" role="alert" data-cross-venue-confirm>
          <p className="font-medium text-ink">Reuse your research for {countLabel(chosen.length, "listing", "listings")} as your decision for each:</p>
          <ul className="mt-1 list-disc pl-5">
            {chosen.map(({ entry, target }) => {
              const s = sourceOf(entry, target);
              return <li key={target.instrumentId}>{target.venue} {target.pair} ← {s ? `${s.venue} ${s.pair}: ${s.classification} (decision #${s.publicationId})` : `decision #${target.offerPublicationId}`}</li>;
            })}
          </ul>
          <p className="mt-1 text-ink-muted">Each becomes a new decision for that listing naming your original research and {overview.mappingVersion}. Your research is not changed.</p>
          <div className="mt-2 flex gap-2">
            <Button variant="primary" disabled={busy} onClick={() => void adopt()}>Reuse for {chosen.length}</Button>
            <Button disabled={busy} onClick={() => setConfirming(false)}>Cancel</Button>
          </div>
        </div>
      )}
      <details className="px-4 py-2 text-xs" data-cross-venue-not-grouped>
        <summary className="cursor-pointer text-ink-muted">Why other listings are not grouped</summary>
        <ul className="mt-1 list-disc pl-5 text-ink-faint">{overview.notGrouped.map((n) => <li key={n}>{n}</li>)}</ul>
      </details>
    </Card>
  );
}
