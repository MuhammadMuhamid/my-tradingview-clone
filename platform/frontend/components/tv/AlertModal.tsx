"use client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { nativeOnlyNotice, storedIntervalFor } from "@/lib/timeframes";
import { type Resolution } from "@/lib/resolution";
import { Modal } from "@/components/Modal";
import { Button, FIELD } from "@/components/ui";
import { api, automationApi } from "@/lib/api";
import { deliversLiveOrders } from "@/lib/types";
import type { DeliveryMode, Strategy, StrategyParams } from "@/lib/types";
import { defaultParamsFor } from "@/lib/paramSchema";
import { displayTicker } from "@/lib/instrument";
import { describeAction, said, type FailureCopy } from "@/lib/errorCopy";
import { activationAcknowledgement } from "@/lib/deploymentConsent";
import { isActivationConflict, useActivation, type ActivationOutcome } from "@/components/DeploymentStatus";

/** X-01: the visible reason a strategy is not offered here. */
export const RESEARCH_ONLY_REASON = "Research only — can be backtested, not automated";

/**
 * Start automated trading on a strategy.
 *
 * This is NOT a notification. It creates a deployment and activates it: the
 * strategy runs server-side on confirmed bar closes and every buy/sell POSTs
 * your bot's webhook payload, which places real orders with real money.
 *
 * FE-01: this dialog used to be reached from a bell labelled "Alert" and
 * created a live 800 USDT deployment on the first click. A bell means "tell me
 * when" — a user asking to be notified about a price could arm live trading
 * instead, and only find out when an order filled. The bell now opens the price
 * alert dialog; this one is behind a button that says "Automate", says what it
 * does in its own title, and requires the consequence to be acknowledged before
 * Create is enabled.
 */
export function AlertModal({
  open, onClose, symbol, timeframe, strategy, strategies, params, onCreated,
}: {
  open: boolean;
  onClose: () => void;
  symbol: string;
  timeframe: Resolution;
  strategy: Strategy | null;
  strategies: Strategy[];
  params: StrategyParams;
  onCreated: (strategyName: string) => void;
}) {
  const [delivery, setDelivery] = useState<DeliveryMode>("custom");
  const [webhookUrl, setWebhookUrl] = useState("");
  const [secret, setSecret] = useState("");
  const [botUuid, setBotUuid] = useState("");
  const [buyQuoteQty, setBuyQuoteQty] = useState(800);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<FailureCopy | null>(null);
  const [conditionKey, setConditionKey] = useState(strategy?.key ?? "ma_rr_v9");
  /**
   * SAFE-01 X-01: the strategies the live runner can run, as the server says
   * (derived from the runner's own map). Until it answers nothing can start;
   * the research strategies are named below the list with the reason.
   */
  const [automatable, setAutomatable] = useState<string[] | null>(null);
  const [listFailed, setListFailed] = useState(false);
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setListFailed(false);
    automationApi.automatableStrategies()
      .then((r) => { if (!cancelled) setAutomatable(r.keys); })
      .catch(() => { if (!cancelled) setListFailed(true); });
    return () => { cancelled = true; };
  }, [open]);
  const offered = useMemo(() => automatable === null ? [] : strategies.filter((s) => automatable.includes(s.key)),
    [automatable, strategies]);
  const researchOnly = automatable === null ? [] : strategies.filter((s) => !automatable.includes(s.key));
  // The chart's strategy when it can be automated, else the first that can.
  useEffect(() => {
    if (automatable === null || offered.some((s) => s.key === conditionKey)) return;
    const preferred = offered.find((s) => s.key === strategy?.key) ?? offered[0];
    if (preferred) setConditionKey(preferred.key);
  }, [automatable, offered, conditionKey, strategy?.key]);
  const selected = offered.find((s) => s.key === conditionKey) ?? null;
  const deploymentTimeframe = storedIntervalFor(timeframe);
  const deploymentNotice = nativeOnlyNotice(timeframe, "a deployment");
  const draft = selected && deploymentTimeframe !== null ? {
    strategyKey: selected.key,
    symbol,
    timeframe: deploymentTimeframe,
    params: selected.key === strategy?.key ? params : defaultParamsFor(selected.key),
    delivery,
    webhookUrl: deliversLiveOrders(delivery) ? webhookUrl || undefined : undefined,
    secret: deliversLiveOrders(delivery) ? secret || undefined : undefined,
    botUuid: delivery === "3commas" ? botUuid || undefined : undefined,
    buyQuoteQty,
  } : null;
  const draftKey = draft && JSON.stringify(draft);
  const [acknowledgedDraft, setAcknowledgedDraft] = useState<string | null>(null);
  const acknowledged = draftKey !== null && draftKey === acknowledgedDraft;
  const [reviewSaved, setReviewSaved] = useState(false);
  // A retry can use only the original creation receipt for this exact draft.
  const created = useRef<{ id: string; revision: string; name: string; draftKey: string } | null>(null);
  useEffect(() => { setAcknowledgedDraft(null); }, [draftKey]);
  useEffect(() => {
    setAcknowledgedDraft(null);
    setReviewSaved(false);
    created.current = null;
  }, [open]);
  const requireSavedReview = useCallback(() => {
    setAcknowledgedDraft(null);
    setReviewSaved(true);
    setErr(said("Not started. Open Automations to review the saved settings and confirm them again."));
  }, []);
  const onActivation = useCallback((outcome: ActivationOutcome) => {
    const saved = created.current;
    if (outcome.kind === "activated") {
      created.current = null;
      if (saved) onCreated(saved.name);
      onClose();
    } else if (outcome.kind === "cancelled") {
      setAcknowledgedDraft(null);
      setErr(said("Saved but not started: it is paused under Automations. Acknowledge the settings and press Start trading to try again."));
    } else if (isActivationConflict(outcome.error)) {
      requireSavedReview();
    } else {
      setAcknowledgedDraft(null);
      setErr(describeAction(outcome.error, "start it. It was saved under Automations"));
    }
  }, [onCreated, onClose, requireSavedReview]);
  const activation = useActivation(onActivation);

  const create = async () => {
    if (!selected || !draft || !draftKey || !acknowledged || busy || reviewSaved) return;
    setBusy(true);
    setErr(null);
    try {
      if (created.current?.draftKey === draftKey) { await activation.start(created.current); return; }
      const dep = await api.createDeployment(draft);
      // Never start if the saved summary differs from the form the user checked.
      if (!dep.revision || dep.status !== "paused" || dep.strategyId !== selected.id
        || dep.symbol !== draft.symbol.toUpperCase() || dep.timeframe !== draft.timeframe
        || dep.delivery !== draft.delivery || dep.buyQuoteQty !== draft.buyQuoteQty) {
        requireSavedReview();
        return;
      }
      const saved = { id: dep.id, revision: dep.revision, name: selected.name, draftKey };
      created.current = saved;
      await activation.start(saved);
    } catch (e) {
      setErr(describeAction(e, "arm the alert"));
    } finally {
      setBusy(false);
    }
  };

  const box = `w-full ${FIELD}`;

  return (
    <>
    <Modal open={open && !activation.confirming} onClose={onClose}
      title={<>Automate trading on {displayTicker(symbol)}</>}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="contrast" onClick={create} disabled={busy || reviewSaved || !acknowledged}>
            {busy ? "Starting…" : "Start trading"}
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        <div className="rounded-md border border-down/40 bg-down/10 px-3 py-2 text-xs text-down">
          This is not a notification. It starts the strategy immediately and every signal it
          produces sends a real order to your bot. To be told when a price is reached without
          trading, use the bell in the toolbar instead.
        </div>

        <Row label="Condition">
          <select value={selected ? conditionKey : ""} onChange={(e) => setConditionKey(e.target.value)} className={box}
            aria-label="Strategy to automate" disabled={automatable === null}
            data-help="Only strategies the live runner can run are listed. The others can be backtested but not automated.">
            {automatable === null && <option value="">{listFailed ? "Could not check" : "Checking…"}</option>}
            {offered.map((s) => <option key={s.key} value={s.key}>{s.name}</option>)}
          </select>
          {listFailed && (
            <p role="alert" className="col-start-2 mt-1 text-[11px] text-down">
              Could not check which strategies can be automated, so nothing can start. Close and try again.
            </p>
          )}
        </Row>
        {researchOnly.length > 0 && (
          <Row label="">
            <p className="text-[11px] text-ink-faint" data-research-only>
              {RESEARCH_ONLY_REASON}: {researchOnly.map((s) => s.name).join(", ")}.
            </p>
          </Row>
        )}
        <Row label="">
          <div className={`${box} bg-surface-2/60 text-ink-muted`}>Order fills only (buy / sell signals on bar close)</div>
        </Row>
        <Row label="Interval">
          <div className={`${box} bg-surface-2/60`}>Same as chart <span className="text-ink-faint">· {timeframe}</span></div>
          {deploymentNotice !== null && (
            <p role="status" className="mt-1 text-[11px] text-warn">{deploymentNotice}</p>
          )}
        </Row>

        <div className="my-1 border-t border-border" />

        <Row label="Delivery">
          <select value={delivery} onChange={(e) => setDelivery(e.target.value as DeliveryMode)} className={box}>
            <option value="custom">Custom webhook bot</option>
            <option value="3commas">3Commas Signal Bot</option>
            <option value="paper">Paper — simulate fills, send nothing</option>
            <option value="off">Off — log signals only, simulate nothing</option>
          </select>
        </Row>
        {deliversLiveOrders(delivery) && (
          <>
            <Row label="Webhook URL">
              <input value={webhookUrl} onChange={(e) => setWebhookUrl(e.target.value)} className={box}
                placeholder={delivery === "3commas" ? "blank = api.3commas.io/signal_bots/webhooks" : "http://your-bot/webhook"} />
            </Row>
            <Row label="Secret">
              <input value={secret} onChange={(e) => setSecret(e.target.value)} className={box}
                placeholder="webhook secret" type="password" autoComplete="off" autoCorrect="off" spellCheck={false} data-1p-ignore />
            </Row>
            {delivery === "3commas" && (
              <Row label="Bot UUID">
                <input value={botUuid} onChange={(e) => setBotUuid(e.target.value)} className={box} placeholder="signal bot uuid" />
              </Row>
            )}
          </>
        )}
        <Row label="Buy size">
          <input type="number" value={buyQuoteQty} onChange={(e) => setBuyQuoteQty(parseFloat(e.target.value || "0"))} className={box} />
        </Row>

        <p className="pt-1 text-xs text-ink-faint">
          Message payload is fixed to your bot&apos;s exact JSON format (dedupe-keyed, idempotent).
          The automation never expires and survives restarts. Manage it on the Deployments page.
        </p>

        <div className="my-1 border-t border-border" />
        <label className="flex items-start gap-2 text-xs text-ink">
          <input
            type="checkbox"
            checked={acknowledged}
            disabled={reviewSaved}
            onChange={(e) => setAcknowledgedDraft(e.target.checked ? draftKey : null)}
            className="mt-0.5 h-4 w-4 shrink-0 accent-warn"
          />
          {/* X-03: the same acknowledgement as /trading, word for word. */}
          <span>
            {activationAcknowledgement({ symbol: displayTicker(symbol), timeframe: deploymentTimeframe ?? timeframe,
              delivery, buyQuoteQty })}
          </span>
        </label>
        {err && <p className="text-sm text-down" role="alert" title={err.detail || undefined}>{err.headline}</p>}
      </div>
    </Modal>
    {activation.dialog}
    </>
  );
}

/**
 * A labelled row. Declared at MODULE level, never inside the dialog: a
 * component created during render is a new type on every render, so React
 * remounted this row — and the focused <input> inside it — on each keystroke.
 * Typing "30" landed "3" and dropped the caret. `alertInputsKeepFocus.test.tsx`.
 */
function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="grid grid-cols-[110px_1fr] items-center gap-3">
      <span className="text-sm text-ink-muted">{label}</span>
      {children}
    </div>
  );
}
