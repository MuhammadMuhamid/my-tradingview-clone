"use client";

/*
 * R20-08 (owner decision item 6): this account's stock-screening methodology
 * and its own equity facts.
 *
 * The card keeps four things apart: the methodology (what it is, its version,
 * conditions, interpretations and source — never "certified"), the selection
 * (an explicit action that shows its effect first), the imported fact
 * documents (not in force) and the adopted one per listing (in force once the
 * methodology is selected). The server validates and evaluates; this card
 * only shows what it said.
 */
import { useEffect, useState } from "react";
import { Button, Card, CardHeader, Textarea } from "@/components/ui";
import { StatusPill } from "@/components/shariah/PreviewRow";
import {
  shariahApi, type EquityFactSet, type EquityMethodologyProfile, type EquityMethodologyState,
} from "@/lib/shariah";

const STATE_WORD: Record<EquityFactSet["state"], string> = {
  imported: "Imported — not in force", adopted: "Adopted", superseded: "Superseded",
};
const OUTCOME_STYLE = { PASS: "text-up", FAIL: "text-down", REVIEW: "text-warn" } as const;

/** "FIXT · NASDAQ" — a ticker and venue, never the canonical id. */
function listingName(instrumentId: string): string {
  const [, , venue, , ticker] = instrumentId.split(":");
  return ticker && venue ? `${ticker} · ${venue}` : "Unknown listing";
}

export function EquityMethodology({ canManage, onDone, onError }: {
  canManage: boolean;
  onDone: (message: string) => Promise<void> | void;
  onError: (headline: string, error: unknown) => void;
}) {
  const [state, setState] = useState<EquityMethodologyState | null>(null);
  const [factSets, setFactSets] = useState<EquityFactSet[]>([]);
  const [loadFailed, setLoadFailed] = useState(false);
  const [confirming, setConfirming] = useState<"select" | "clear" | null>(null);
  const [pasted, setPasted] = useState("");
  const [busy, setBusy] = useState(false);

  const load = () => Promise.all([shariahApi.equityMethodology(), shariahApi.equityFacts()])
    .then(([s, f]) => { setState(s); setFactSets(f.factSets); setLoadFailed(false); })
    .catch(() => { setState(null); setLoadFailed(true); });
  useEffect(() => { void load(); }, []);

  if (!state) {
    return loadFailed ? (
      <Card>
        <CardHeader title="Stock screening methodology" />
        <p className="px-4 py-2 text-xs text-ink-muted" role="status" data-equity-methodology-unavailable>
          The stock screening methodology could not be loaded, so it is not shown. Nothing was changed.{" "}
          <Button onClick={() => void load()}>Try again</Button>
        </p>
      </Card>
    ) : null;
  }

  const profile: EquityMethodologyProfile | undefined = state.profiles[0];
  const selected = state.selected ? state.profiles.find((p) => p.id === state.selected) ?? null : null;

  const run = async (what: () => Promise<string>, failure: string) => {
    setBusy(true);
    try {
      const message = await what();
      await load();
      await onDone(message);
    } catch (e) {
      onError(failure, e);
      await load();
    } finally {
      setBusy(false);
    }
  };
  const choose = (methodology: "AAOIFI_SS21_TS1" | null) => run(async () => {
    await shariahApi.setEquityMethodology(methodology);
    setConfirming(null);
    return methodology ? `Stocks are now evaluated under ${profile?.shortLabel ?? methodology} for your account.`
      : "No stock screening methodology is selected: stocks and funds are unassessed (REVIEW) again for your account.";
  }, "The stock screening methodology was not changed.");
  const importFacts = () => run(async () => {
    let document: unknown;
    try { document = JSON.parse(pasted); } catch { throw new Error("The pasted text is not valid JSON."); }
    const { factSet } = await shariahApi.importEquityFacts(document);
    setPasted("");
    return `Imported facts for ${listingName(factSet.instrumentId)} (not in force until you adopt them).`;
  }, "The facts were not imported.");
  const adopt = (f: EquityFactSet) => run(async () => {
    await shariahApi.adoptEquityFacts(f.factSetId);
    return `Adopted the ${f.facts.financials.balanceSheetDate} facts for ${listingName(f.instrumentId)}.`;
  }, "The facts were not adopted.");

  return (
    <Card>
      <CardHeader title="Stock screening methodology"
        right={<span className="text-[11px] text-ink-faint" data-equity-selected>{selected ? selected.shortLabel : "None selected"}</span>} />
      <p className="px-4 pt-2 text-xs leading-5 text-ink-muted" data-equity-current>
        {selected
          ? <>Your account evaluates stocks under <span className="text-ink">{selected.label}</span>, version {selected.implementationVersion}, from facts you adopt per listing. Funds (ETFs) stay REVIEW.</>
          : <>None selected: stocks and funds are unassessed (REVIEW), so Shariah Mode ON blocks new BUY exposure in them. Your crypto decisions are separate and unaffected.</>}
      </p>
      {profile && (
        <div className="border-b border-border px-4 py-2 text-xs" data-equity-profile={profile.id}>
          <p className="font-medium text-ink">{profile.label}</p>
          <p className="text-ink-muted">{profile.standard} · implementation {profile.implementationVersion}</p>
          <p className="mt-1 text-ink-muted">{profile.description}</p>
          <p className="mt-1 font-medium text-warn" data-equity-disclaimer>{profile.disclaimer}</p>
          <p className="mt-1">
            {/* accent-is-meaning: the published standard is a navigable link. */}
            <a className="text-accent underline" href={profile.sourceUrl} target="_blank" rel="noopener noreferrer nofollow">Read the standard (AAOIFI)</a>
          </p>
          <details className="mt-1"><summary className="cursor-pointer text-ink-muted">Conditions</summary>
            <ul className="mt-1 list-disc pl-5 text-ink-faint">{profile.conditions.map((c) => <li key={c}>{c}</li>)}</ul>
          </details>
          <details className="mt-1"><summary className="cursor-pointer text-ink-muted">Stated interpretations</summary>
            <ul className="mt-1 list-disc pl-5 text-ink-faint">{profile.interpretations.map((c) => <li key={c}>{c}</li>)}</ul>
          </details>
          <details className="mt-1"><summary className="cursor-pointer text-ink-muted">Open questions for a qualified reviewer</summary>
            <ul className="mt-1 list-disc pl-5 text-ink-faint">{profile.openQuestions.map((c) => <li key={c}>{c}</li>)}</ul>
          </details>
          {canManage && confirming === null && (
            <div className="mt-2 flex gap-2">
              {selected
                ? <Button onClick={() => setConfirming("clear")}>Stop using this methodology…</Button>
                : <Button variant="primary" onClick={() => setConfirming("select")}>Use this methodology for my account…</Button>}
            </div>
          )}
          {confirming && (
            <div className="mt-2 rounded-md border border-warn/30 bg-warn/10 px-3 py-2" role="alert" data-equity-confirm={confirming}>
              <p className="font-medium text-ink">{confirming === "select" ? "Use this methodology for your stocks?" : "Stop using this methodology?"}</p>
              <p className="mt-1 text-ink-muted">{confirming === "select" ? profile.effect
                : "Stocks and funds become unassessed (REVIEW) again for your account; under Shariah Mode ON new BUY exposure in them is blocked. Your adopted facts are kept, nothing is sold, and your crypto decisions and Mode are unchanged."}</p>
              <div className="mt-2 flex gap-2">
                <Button variant="primary" disabled={busy} onClick={() => void choose(confirming === "select" ? profile.id : null)}>
                  {confirming === "select" ? "Use for my account" : "Stop using it"}
                </Button>
                <Button disabled={busy} onClick={() => setConfirming(null)}>Cancel</Button>
              </div>
            </div>
          )}
        </div>
      )}
      <div className="px-4 py-2 text-xs" data-equity-facts>
        <p className="font-medium text-ink">Your stock facts</p>
        <p className="text-ink-muted">One TS_EQUITY_FACTS_V1 document per exact listing, with sources. Imported facts are checked, not in force; adopting puts them in force. Figures are never estimated: an undisclosed figure stays empty and reads REVIEW.</p>
        {factSets.length === 0 && <p className="mt-1 text-ink-faint" data-equity-no-facts>No facts imported yet.</p>}
        <ul className="mt-1">
          {factSets.map((f) => (
            <li key={f.factSetId} className="border-t border-border py-1.5" data-equity-fact-set={f.factSetId}>
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-ink">{listingName(f.instrumentId)}</span>
                <span className="text-ink-muted">{f.facts.security.issuerName} · balance sheet {f.facts.financials.balanceSheetDate}</span>
                <span className="rounded-full border border-border px-2 py-0.5 text-[11px] text-ink-muted">{STATE_WORD[f.state]}</span>
                {/* Review L2: only an adopted document under a selected methodology is in force; anything else is a preview. */}
                {f.state === "adopted" && selected
                  ? <StatusPill status={f.preview.status} />
                  : <span className="inline-flex items-center gap-1" data-equity-preview-pill>
                      <span className="text-[11px] text-ink-faint">Preview</span><StatusPill status={f.preview.status} /></span>}
                {canManage && f.state === "imported" && (
                  <Button disabled={busy} onClick={() => void adopt(f)}>Adopt</Button>
                )}
                {/* accent-is-meaning: exporting the original document is a link (a download). */}
                <a className="text-accent underline" download={`${f.facts.security.ticker}-facts-${f.facts.financials.balanceSheetDate}.json`}
                  href={`data:application/json;charset=utf-8,${encodeURIComponent(JSON.stringify(f.facts, null, 2))}`}>Export</a>
              </div>
              <details className="mt-0.5"><summary className="cursor-pointer text-ink-muted">
                {f.state === "adopted" && selected ? "Why (in force)" : "Why (preview under AAOIFI SS 21)"}</summary>
                <p className="mt-1 text-ink-faint" data-equity-statement-kind>
                  Balance sheet {f.facts.financials.balanceSheetDate}: {f.facts.financials.statementKind === "audited_annual"
                    ? "audited" : "latest reported, not audited (REVIEW: only an audited balance sheet can support ELIGIBLE)"}.
                </p>
                <ul className="mt-1">
                  {f.preview.conditions.map((c) => (
                    <li key={c.key} className="py-0.5" data-equity-condition={c.key}>
                      <span className={`font-semibold ${OUTCOME_STYLE[c.outcome]}`}>{c.outcome}</span>{" "}
                      <span className="text-ink-muted">{c.section}</span> — {c.reason}
                      {c.inequality && <span className="block tabular text-ink-faint">{c.inequality}</span>}
                    </li>
                  ))}
                </ul>
                {f.preview.purificationPerShare && (
                  <p className="mt-1 text-ink-faint">Purification figure for the period (information only, §3/4/6/4): {f.preview.purificationPerShare} per share held at period end. Trading Scene never handles this money.</p>
                )}
                <p className="mt-1 text-ink-faint">Imported by {f.importedBy}{f.adoptedBy ? ` · adopted by ${f.adoptedBy}` : ""} · fingerprint {f.factsSha256.slice(0, 12)}</p>
              </details>
            </li>
          ))}
        </ul>
        {canManage && (
          <div className="mt-2">
            <Textarea aria-label="Paste a TS_EQUITY_FACTS_V1 document" rows={4} value={pasted}
              placeholder='{"schema": "TS_EQUITY_FACTS_V1", …}' onChange={(e) => setPasted(e.target.value)} />
            <div className="mt-1"><Button disabled={busy || pasted.trim().length === 0} onClick={() => void importFacts()}>Import facts</Button></div>
          </div>
        )}
      </div>
    </Card>
  );
}
