/*
 * One researched decision, as both review surfaces show it: the single-file
 * paste box (Screened assets) and the Approve step of the research workflow.
 * Moved here unchanged from app/shariah/page.tsx so the two cannot drift.
 */
import { Button, Checkbox } from "@/components/ui";
import { fmtUtcStamp } from "@/lib/format";
import {
  SHARIAH_ANSWER_LABELS, type ShariahClassification, type ShariahImportPreviewResult,
} from "@/lib/shariah";

const STATUS_STYLE: Record<ShariahClassification, string> = {
  ELIGIBLE: "bg-up/15 text-up border-up/30",
  EXCLUDED: "bg-down/15 text-down border-down/30",
  REVIEW: "bg-warn/15 text-warn border-warn/30",
};

export function StatusPill({ status }: { status: ShariahClassification }) {
  return (
    <span className={`inline-flex shrink-0 items-center rounded-full border px-2 py-0.5 text-xs font-semibold ${STATUS_STYLE[status]}`}>
      {status}
    </span>
  );
}

/**
 * One researched decision, expandable to its full grounds.
 *
 * Collapsed it is the line the preview always had — symbol, evidence count,
 * verdict — plus any warning that needs the operator's eye. Expanded it is
 * everything the researcher said: reason, the six answers, each citation and
 * the open questions. Text only; nothing in it is interpreted, and an evidence
 * link is rendered only for an http(s) URL (the backend refuses anything else,
 * this is the belt to that brace).
 */
export function PreviewRow({ result: r, notInLastPack, acknowledged, onAcknowledge, onCorrect, disabled }: {
  result: ShariahImportPreviewResult;
  notInLastPack: boolean;
  acknowledged: boolean;
  onAcknowledge: (on: boolean) => void;
  /** Offered only where a correction can be made (the single-file paste box). */
  onCorrect?: () => void;
  disabled: boolean;
}) {
  const needsAck = r.requiresAcknowledgement;
  return (
    <li className="border-t border-border py-1">
      {/* A row that needs acknowledging starts open: its open questions are the point. */}
      <details open={needsAck}>
        <summary className="flex cursor-pointer select-none items-center justify-between gap-2">
          <span className="flex min-w-0 flex-wrap items-center gap-x-2">
            <span className="font-medium text-ink">{r.baseAsset}</span>
            {needsAck && (
              <span className={acknowledged ? "text-ink-faint" : "text-warn"}>
                {acknowledged ? "uncertainties acknowledged" : `ELIGIBLE with ${r.unresolvedUncertainties.length} open question${r.unresolvedUncertainties.length === 1 ? "" : "s"}`}
              </span>
            )}
            {notInLastPack && <span className="text-warn">not in the last pack</span>}
          </span>
          <span className="flex shrink-0 items-center gap-2">
            <span>{r.evidenceCount} evidence</span>
            <StatusPill status={r.classification} />
          </span>
        </summary>
        <div className="mt-1 grid gap-2 pb-1 pl-2">
          <p className="whitespace-pre-wrap text-ink">{r.reason}</p>
          {onCorrect && <Button disabled={disabled} onClick={onCorrect}>Correct draft decision</Button>}
          <dl className="grid gap-x-3 gap-y-0.5 sm:grid-cols-[max-content_minmax(0,1fr)]">
            {SHARIAH_ANSWER_LABELS.map(([key, label]) => (
              <div key={key} className="contents">
                <dt className="text-ink-faint">{label}</dt>
                <dd className="whitespace-pre-wrap">{r.answers[key] ?? "—"}</dd>
              </div>
            ))}
          </dl>
          {r.prohibitedCategories.length > 0 && (
            <p>Categories: {r.prohibitedCategories.join(", ")}</p>
          )}
          <div>
            <div className="text-ink-faint">Evidence</div>
            {r.evidence.length === 0 && <p>None cited.</p>}
            <ul className="grid gap-1">
              {r.evidence.map((e, i) => (
                <li key={i}>
                  {/^https?:\/\//i.test(e.url)
                    ? <a href={e.url} target="_blank" rel="noopener noreferrer nofollow"
                        className="font-medium text-ink underline decoration-border underline-offset-2 hover:decoration-ink">
                        {e.title}
                      </a>
                    : <span className="font-medium text-ink">{e.title}</span>}
                  <span className="text-ink-faint"> · {e.publisher} · retrieved {fmtUtcStamp(e.retrievedAt)}</span>
                  <span className="block break-all text-ink-faint">{e.url}</span>
                  {e.note && <span className="block">{e.note}</span>}
                </li>
              ))}
            </ul>
          </div>
          {r.unresolvedUncertainties.length > 0 && (
            <div>
              <div className={needsAck ? "text-warn" : "text-ink-faint"}>Unresolved uncertainties</div>
              <ul className="list-disc pl-4">
                {r.unresolvedUncertainties.map((u, i) => <li key={i}>{u}</li>)}
              </ul>
            </div>
          )}
          {needsAck && (
            <label className="flex items-start gap-2 rounded-md border border-warn/30 bg-warn/10 px-2 py-1.5 text-warn">
              <Checkbox checked={acknowledged} onChange={onAcknowledge} disabled={disabled}
                label={`Acknowledge ${r.baseAsset}'s unresolved uncertainties and publish it as ELIGIBLE`} />
              <span>
                I have read {r.baseAsset}&apos;s unresolved uncertainties and judge that none of them is
                unclear materiality under TS_SHARIAH_V1. Publish it as ELIGIBLE. This acknowledgement is
                recorded with the decision.
              </span>
            </label>
          )}
        </div>
      </details>
    </li>
  );
}

