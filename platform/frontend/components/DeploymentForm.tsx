"use client";
import { useEffect, useMemo, useState } from "react";
import { Card, CardHeader, Button, Field, TextInput, Select } from "@/components/ui";
import { ParamForm } from "@/components/ParamForm";
import { api, automationApi } from "@/lib/api";
import { shortReason } from "@/lib/errorCopy";
import { defaultParamsFor } from "@/lib/paramSchema";
import { CRYPTO_SPOT, DEFAULT_VENUE } from "@/lib/instrument";
import { deliversLiveOrders } from "@/lib/types";
import type { DeliveryMode, Interval, Strategy, StrategyConfig, StrategyParams, SymbolInfo } from "@/lib/types";

/**
 * The strategy a new automation starts on, and the only one offered if the
 * server's list of automatable strategies cannot be read (the form deployed
 * this key alone before R20-05).
 */
const DEFAULT_STRATEGY = "ma_rr_v9";

const INTERVALS: Interval[] = ["1m", "5m", "15m", "1h", "4h"];

export function DeploymentForm({
  symbols, onCreated,
}: {
  symbols: SymbolInfo[];
  onCreated: () => void;
}) {
  /*
   * R20-05: the strategy runner evaluates closed bars from Binance Spot market
   * data (`liveRunner` subscribes to Binance klines), so only Binance Spot
   * rows are offered. A canonical row on another venue or a derivative would
   * be accepted by the table and then watched on the wrong feed.
   */
  const runnable = useMemo(() => symbols.filter((s) => (s.venue ?? DEFAULT_VENUE) === DEFAULT_VENUE
    && (s.assetClass ?? CRYPTO_SPOT) === CRYPTO_SPOT), [symbols]);
  const [symbol, setSymbol] = useState(runnable[0]?.symbol ?? "SOLUSDT");
  const quote = runnable.find((s) => s.symbol === symbol)?.quoteAsset || "quote currency";
  /*
   * R20-05: the strategy is a choice. The server answers which strategies
   * have a live evaluator (`/api/deployments/automatable-strategies`, the
   * runner's own map); research-only strategies and Pine scripts are never
   * offered. A saved settings file of the chosen strategy may prefill the
   * parameters, timeframe and symbol; it never activates anything.
   */
  const [strategyKey, setStrategyKey] = useState(DEFAULT_STRATEGY);
  const [automatable, setAutomatable] = useState<string[]>([DEFAULT_STRATEGY]);
  const [strategies, setStrategies] = useState<Strategy[]>([]);
  const [configs, setConfigs] = useState<StrategyConfig[]>([]);
  const [configId, setConfigId] = useState("");
  useEffect(() => {
    let current = true;
    automationApi.automatableStrategies()
      .then((r) => { if (current && r.keys.length) setAutomatable(r.keys); }).catch(() => undefined);
    api.listStrategies().then((list) => { if (current) setStrategies(list); }).catch(() => undefined);
    return () => { current = false; };
  }, []);
  useEffect(() => {
    let current = true;
    setConfigs([]);
    api.listConfigs(strategyKey).then((list) => { if (current) setConfigs(list); }).catch(() => undefined);
    return () => { current = false; };
  }, [strategyKey]);
  const strategyName = (key: string) => strategies.find((s) => s.key === key)?.name ?? key;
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
  // The chosen strategy's own defaults, never another strategy's.
  const [params, setParams] = useState<StrategyParams>(defaultParamsFor(DEFAULT_STRATEGY));
  const chooseStrategy = (key: string) => {
    setStrategyKey(key);
    setConfigId("");
    setParams(defaultParamsFor(key));
  };
  const chooseConfig = (id: string) => {
    setConfigId(id);
    const config = configs.find((c) => c.id === id);
    if (!config) { setParams(defaultParamsFor(strategyKey)); return; }
    setParams({ ...defaultParamsFor(strategyKey), ...config.params });
    if (INTERVALS.includes(config.timeframe)) setTimeframe(config.timeframe);
    if (config.symbol && runnable.some((s) => s.symbol === config.symbol)) setSymbol(config.symbol);
  };
  const [showParams, setShowParams] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const submit = async () => {
    setBusy(true);
    setErr(null);
    try {
      await api.createDeployment({
        strategyKey,
        configId: configId || undefined,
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
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Field label="Strategy" help="Only strategies with a live evaluator. Pine scripts and research-only strategies can be backtested, not automated.">
            <Select value={strategyKey} onChange={(e) => chooseStrategy(e.target.value)}>
              {automatable.map((key) => <option key={key} value={key}>{strategyName(key)}</option>)}
            </Select>
          </Field>
          <Field label="Saved settings" help="Prefills parameters, timeframe and symbol. Nothing starts until you activate it.">
            <Select value={configId} onChange={(e) => chooseConfig(e.target.value)}>
              <option value="">Strategy defaults</option>
              {configs.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </Select>
          </Field>
        </div>
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
          <Field label="Symbol" help="Closed bars from Binance Spot market data">
            <Select value={symbol} onChange={(e) => setSymbol(e.target.value)}>
              {runnable.map((s) => <option key={s.symbol} value={s.symbol}>{s.symbol}</option>)}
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
          <Field label={`Buy size (${quote})`}>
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
          {showParams && <div className="mt-2"><ParamForm strategyKey={strategyKey} value={params} onChange={setParams} /></div>}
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
