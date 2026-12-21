"use client";
import { useEffect, useState } from "react";
import { Modal } from "@/components/Modal";
import { Button, FIELD } from "@/components/ui";
import { api } from "@/lib/api";
import { shortReason } from "@/lib/errorCopy";
import { deliversLiveOrders } from "@/lib/types";
import { displayTicker } from "@/lib/instrument";
import { ShariahAttestation } from "@/components/tv/ShariahAttestation";
import type { DeliveryMode, Deployment } from "@/lib/types";

/**
 * TradingView-style "Edit alert" dialog. Edits the delivery side of a live
 * deployment: buy amount, webhook URL, secret, bot UUID, delivery mode.
 * Changes take effect on the next confirmed bar — no pause needed. Strategy
 * identity (symbol/timeframe/params) is fixed; recreate the alert to change it.
 */
export function EditAlertModal({
  deployment, onClose, onSaved,
}: {
  deployment: Deployment | null;
  onClose: () => void;
  onSaved: (d: Deployment) => void;
}) {
  const [delivery, setDelivery] = useState<DeliveryMode>("custom");
  const [webhookUrl, setWebhookUrl] = useState("");
  const [secret, setSecret] = useState("");
  const [botUuid, setBotUuid] = useState("");
  const [buyQuoteQty, setBuyQuoteQty] = useState<number>(0);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  // Refill the form each time a deployment is opened for editing. Secret and
  // bot UUID are stored encrypted and never returned by the API — blank means
  // "keep the current value".
  useEffect(() => {
    if (!deployment) return;
    setDelivery(deployment.delivery);
    setWebhookUrl(deployment.webhookUrl ?? "");
    setSecret("");
    setBotUuid("");
    setBuyQuoteQty(deployment.buyQuoteQty ?? 0);
    setErr(null);
  }, [deployment]);

  const save = async () => {
    if (!deployment) return;
    setBusy(true);
    setErr(null);
    try {
      const body: Parameters<typeof api.updateDeployment>[1] = {};
      if (delivery !== deployment.delivery) body.delivery = delivery;
      if ((webhookUrl || null) !== deployment.webhookUrl && webhookUrl) body.webhookUrl = webhookUrl;
      if (secret) body.secret = secret;
      if (botUuid) body.botUuid = botUuid;
      if (buyQuoteQty !== (deployment.buyQuoteQty ?? 0)) body.buyQuoteQty = buyQuoteQty;
      const updated = Object.keys(body).length > 0
        ? await api.updateDeployment(deployment.id, body)
        : deployment;
      onSaved(updated);
      onClose();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const box = `w-full ${FIELD}`;

  // W2A-08: the symbol in the title is ink, as live Premium's alert dialog
  // titles are — the title already says what the dialog is about, and accent
  // there read as a link. And a ticker, never the stored form (§5).
  const title = deployment
    ? <>Edit alert on {displayTicker(deployment.symbol)}</>
    : "Edit alert";

  return (
    <Modal
      open={deployment !== null}
      onClose={onClose}
      title={title}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="contrast" onClick={save} disabled={busy || !deployment}>
            {busy ? "Saving…" : "Save"}
          </Button>
        </>
      }
    >
      {deployment && (
        <div className="space-y-3">
          <Row label="Condition">
            <div className={`${box} bg-surface-2/60 text-ink-muted`}>
              {deployment.symbol} · {deployment.timeframe} <span className="text-ink-faint">(not editable — recreate the alert to change)</span>
            </div>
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
                  placeholder={delivery === "3commas" ? "blank = api.3commas.io/signal_bots/webhooks" : "https://your-bot/webhook"} />
              </Row>
              <Row label="Secret">
                <input value={secret} onChange={(e) => setSecret(e.target.value)} className={box}
                  placeholder="leave blank to keep the current secret" type="password" autoComplete="off" autoCorrect="off" spellCheck={false} data-1p-ignore />
              </Row>
              {delivery === "3commas" && (
                <Row label="Bot UUID">
                  <input value={botUuid} onChange={(e) => setBotUuid(e.target.value)} className={box}
                    placeholder="leave blank to keep the current UUID" />
                </Row>
              )}
            </>
          )}
          {/* R26 M-1: the saved receiver's attestation (an edit of URL, UUID or delivery makes it stale). */}
          {deliversLiveOrders(deployment.delivery) && (
            <ShariahAttestation deploymentId={deployment.id} revision={deployment.revision} />
          )}
          <Row label="Buy size">
            <input type="number" value={buyQuoteQty}
              onChange={(e) => setBuyQuoteQty(parseFloat(e.target.value || "0"))} className={box} />
          </Row>

          <p className="pt-1 text-xs text-ink-faint">
            Changes apply from the next confirmed bar — the alert keeps running while you edit.
            {deployment.runtimeState.position === "long" &&
              " This alert is currently in a position; the new buy size applies to the next entry."}
          </p>
          {/* REV-UX-01: the cause is the tooltip; the sentence is the reader's. */}
          {err && <p className="text-sm text-down" title={err}>The alert was not saved. {shortReason(err)}</p>}
        </div>
      )}
    </Modal>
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
