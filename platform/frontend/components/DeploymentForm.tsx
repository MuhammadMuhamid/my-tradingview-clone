"use client";
import { useState } from "react";
import { Card, CardHeader, Button, Field, TextInput, Select } from "@/components/ui";
import { ParamForm } from "@/components/ParamForm";
import { api } from "@/lib/api";
import { shortReason } from "@/lib/errorCopy";
import { defaultParamsFor } from "@/lib/paramSchema";

/** The only strategy this form can deploy. */
const DEPLOYED_STRATEGY = "ma_rr_v9";
import { deliversLiveOrders } from "@/lib/types";
import type { DeliveryMode, Interval, StrategyParams, SymbolInfo } from "@/lib/types";

const INTERVALS: Interval[] = ["1m", "5m", "15m", "1h", "4h"];

export function DeploymentForm({
  symbols, onCreated,
}: {
  symbols: SymbolInfo[];
  onCreated: () => void;
}) {
  const [symbol, setSymbol] = useState(symbols[0]?.symbol ?? "SOLUSDT");
  const [timeframe, setTimeframe] = useState<Interval>("5m");
  /*
   * Paper first. The page's own empty state says "Start with Paper", and the
   * form used to open on "Custom bot (FastAPI)" with a webhook URL and secret
   * to fill in — a first automation was a bot integration task. Live delivery
   * is one choice away and still needs its own acknowledged activation.
   */
  const [delivery, setDelivery] = useState<DeliveryMode>("paper");
  const [webhookUrl, setWebhookUrl] = useState("");
  const [secret, setSecret] = useState("");
  const [botUuid, setBotUuid] = useState("");
  const [buyQuoteQty, setBuyQuoteQty] = useState(800);
  /*
   * This form deploys `ma_rr_v9` and nothing else — the key is hard-coded in
   * the request below — so naming it here rather than relying on the param
   * form's old built-in default keeps the two from drifting apart silently.
   */
  const [params, setParams] = useState<StrategyParams>(defaultParamsFor(DEPLOYED_STRATEGY));
  const [showParams, setShowParams] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const submit = async () => {
    setBusy(true);
    setErr(null);
    try {
      await api.createDeployment({
        strategyKey: DEPLOYED_STRATEGY,
        symbol, timeframe, params, delivery,
        webhookUrl: deliversLiveOrders(delivery) ? webhookUrl || undefined : undefined,
        secret: deliversLiveOrders(delivery) ? secret || undefined : undefined,
        botUuid: delivery === "3commas" ? botUuid || undefined : undefined,
        buyQuoteQty,
      });
      onCreated();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card>
      <CardHeader title="New automation" />
      <div className="space-y-4 p-4">
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
          <Field label="Symbol">
            <Select value={symbol} onChange={(e) => setSymbol(e.target.value)}>
              {symbols.map((s) => <option key={s.symbol} value={s.symbol}>{s.symbol}</option>)}
            </Select>
          </Field>
          <Field label="Timeframe">
            <Select value={timeframe} onChange={(e) => setTimeframe(e.target.value as Interval)}>
              {INTERVALS.map((i) => <option key={i} value={i}>{i}</option>)}
            </Select>
          </Field>
          <Field label="Delivery" help="What happens when the strategy signals">
            <Select value={delivery} onChange={(e) => setDelivery(e.target.value as DeliveryMode)}>
              <option value="paper">Paper (simulate fills — no orders)</option>
              <option value="custom">Live — custom bot webhook (real orders)</option>
              <option value="3commas">Live — 3Commas signal bot (real orders)</option>
              <option value="off">Off (log only — no orders, no simulation)</option>
            </Select>
          </Field>
          <Field label="Buy size (quote USDT)">
            <TextInput type="number" value={buyQuoteQty} onChange={(e) => setBuyQuoteQty(parseFloat(e.target.value || "0"))} />
          </Field>
        </div>

        {deliversLiveOrders(delivery) && (
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Field label={delivery === "3commas" ? "3Commas webhook URL" : "Bot webhook URL"} help={delivery === "3commas" ? "leave blank for the default 3Commas signal endpoint" : "your FastAPI bot endpoint"}>
              <TextInput value={webhookUrl} onChange={(e) => setWebhookUrl(e.target.value)} placeholder={delivery === "3commas" ? "https://api.3commas.io/signal_bots/webhooks" : "http://your-bot/webhook"} />
            </Field>
            <Field label="Secret">
              <TextInput value={secret} onChange={(e) => setSecret(e.target.value)}
                placeholder="bot webhook secret" type="password" autoComplete="off" autoCorrect="off" spellCheck={false} data-1p-ignore />
            </Field>
            {delivery === "3commas" && (
              <Field label="Bot UUID">
                <TextInput value={botUuid} onChange={(e) => setBotUuid(e.target.value)} placeholder="3Commas signal bot uuid" />
              </Field>
            )}
          </div>
        )}

        <div>
          <button onClick={() => setShowParams((s) => !s)} className="text-xs font-medium uppercase tracking-wide text-ink-faint hover:text-ink">
            {showParams ? "− Hide" : "+ Configure"} strategy parameters
          </button>
          {showParams && <div className="mt-2"><ParamForm strategyKey={DEPLOYED_STRATEGY} value={params} onChange={setParams} /></div>}
        </div>

        {/* REV-UX-01: the cause is the tooltip; the sentence is the reader's. */}
        {err && <div title={err} className="rounded-md border border-down/30 bg-down/10 px-3 py-2 text-sm text-down">
          The automation could not be created. {shortReason(err)}
        </div>}

        <div className="flex items-center gap-3">
          <Button variant="primary" onClick={submit} disabled={busy}>{busy ? "Creating…" : "Create automation"}</Button>
          <span className="text-xs text-ink-faint">
            Created paused. Activate it to start acting on each closed bar
            {delivery === "paper" ? " with simulated fills." : "."}
          </span>
        </div>
      </div>
    </Card>
  );
}
