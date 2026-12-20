"use client";
import { useEffect, useState } from "react";
import { Modal } from "@/components/Modal";
import { Button, FIELD } from "@/components/ui";
import { ParamForm } from "@/components/ParamForm";
import { groupsFor, defaultParamsFor } from "@/lib/paramSchema";
import type { StrategyParams } from "@/lib/types";

export interface StrategyProperties {
  initialCapital: number;
  qtyCash: number;       // legacy layouts; kept for backward compatibility
  qtyType?: "cash" | "percent_of_equity";
  qtyValue?: number;
  commissionPct: number;
  slippageTicks: number;
}

/**
 * `X-09` / `OPT-03`: commission defaulted to 0.05 % here and in the backtest
 * API, while every optimizer tree runs 0.1 % PER SIDE (0.2 % round trip, which
 * is Binance spot taker). A chart backtest at half the real friction is not
 * comparable with the leaderboard row it is meant to reproduce. Both defaults
 * now state the same figure; saved layouts keep whatever they recorded.
 */
export const DEFAULT_PROPERTIES: StrategyProperties = {
  initialCapital: 1000,
  // 930 mirrors the Pine script's own `default_qty_value = 930`; it is not
  // touched here, because changing it would silently change every cash-sized
  // chart backtest.
  qtyCash: 930,
  qtyType: "percent_of_equity",
  qtyValue: 100,
  commissionPct: 0.1,
  slippageTicks: 2,
};

/**
 * TradingView-style strategy settings dialog: Inputs | Properties tabs,
 * Defaults reset, Cancel/Ok. Edits are local until Ok, exactly like TV.
 */
export function StrategySettingsModal({
  open, onClose, strategyName, strategyKey, params, properties, onApply, currency = "USDT", pineName = null,
}: {
  /**
   * R24 F: the Strategy Tester's selection is a Pine strategy. Its inputs are
   * its script's own (edited in the Pine Editor); this dialog sets only the
   * properties the tester sends with its run.
   */
  pineName?: string | null;
  open: boolean;
  /** Review L2: the chart market's quote currency, which capital and cash order size are in. */
  currency?: string;
  onClose: () => void;
  strategyName: string;
  strategyKey: string;
  params: StrategyParams;
  properties: StrategyProperties;
  onApply: (params: StrategyParams, properties: StrategyProperties) => void;
}) {
  const [tab, setTab] = useState<"inputs" | "properties">("inputs");
  const [draft, setDraft] = useState<StrategyParams>(params);
  const [props, setProps] = useState<StrategyProperties>(properties);
  const [jsonDraft, setJsonDraft] = useState("");
  const [jsonErr, setJsonErr] = useState<string | null>(null);
  const groups = groupsFor(strategyKey);

  /*
   * Re-seed drafts each time the dialog OPENS — and only then.
   *
   * B-06: this re-seeded whenever `params` or `properties` changed identity
   * too, so anything that re-rendered the page with an equal-but-new object
   * while the dialog was open threw away the draft — every tab's edits, not
   * just the visible one's — and Ok then applied the old values. The draft is
   * ONE object across both tabs and is submitted whole on Ok.
   */
  useEffect(() => {
    if (open) {
      setDraft(params);
      setProps(properties);
      setJsonDraft(JSON.stringify(params, null, 2));
      setJsonErr(null);
      setTab(pineName ? "properties" : "inputs");
    }
    // Captured on opening, deliberately: see above.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const ok = () => {
    if (pineName) { onApply(params, props); onClose(); return; }
    if (!groups) {
      try {
        onApply(JSON.parse(jsonDraft) as StrategyParams, props);
      } catch {
        setJsonErr("Invalid JSON");
        return;
      }
    } else {
      onApply(draft, props);
    }
    onClose();
  };

  const resetDefaults = () => {
    if (pineName) { setProps(DEFAULT_PROPERTIES); return; }
    const d = defaultParamsFor(strategyKey);
    setDraft(d);
    setJsonDraft(JSON.stringify(d, null, 2));
    setProps(DEFAULT_PROPERTIES);
  };

  const num = (v: string): number => parseFloat(v || "0");

  return (
    <Modal open={open} onClose={onClose} title={strategyName} wide
      footer={
        <>
          <Button variant="ghost" onClick={resetDefaults}>Defaults</Button>
          <div className="flex-1" />
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" onClick={ok}>Ok</Button>
        </>
      }
    >
      <div className="mb-4 flex gap-1 border-b border-border pb-1"
        role="tablist" aria-label="Strategy settings">
        {(["inputs", "properties"] as const).map((t) => (
          <button
            key={t}
            role="tab"
            aria-selected={tab === t}
            onClick={() => setTab(t)}
            className={`tvc-control rounded px-2.5 py-1 text-sm font-medium capitalize ${
              tab === t ? "text-ink" : "text-ink-muted hover:text-ink"
            }`}
          >
            {t}
          </button>
        ))}
      </div>

      {tab === "inputs" ? (
        pineName ? (
          <p className="text-sm text-ink-muted" data-pine-inputs-note>
            {pineName} runs with its script&apos;s own input defaults. Change them in the Pine Editor
            (a built-in script is read-only: Save a copy there to make your own). On the Properties tab, a value
            you change from the default replaces the script&apos;s own strategy() declaration in the Strategy
            Tester; values left at the default keep the script&apos;s.
          </p>
        ) : groups ? (
          <ParamForm strategyKey={strategyKey} value={draft} onChange={setDraft} />
        ) : (
          <div className="space-y-2">
            <p className="text-xs text-ink-faint">
              No form schema registered for this strategy yet — edit raw params (Pine input names).
            </p>
            <textarea
              value={jsonDraft}
              onChange={(e) => setJsonDraft(e.target.value)}
              rows={16}
              className={`w-full p-2 font-mono !text-xs ${FIELD}`}
            />
            {jsonErr && <p className="text-xs text-down">{jsonErr}</p>}
          </div>
        )
      ) : (
        <div className="grid grid-cols-2 gap-4">
          <label className="flex flex-col gap-1">
            <span className="text-xs text-ink-muted">Initial capital ({currency})</span>
            <input type="number" value={props.initialCapital}
              onChange={(e) => setProps({ ...props, initialCapital: num(e.target.value) })}
              className={FIELD} />
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-xs text-ink-muted">Order size</span>
            <div className="flex gap-2">
              <input type="number" value={props.qtyValue ?? props.qtyCash}
                onChange={(e) => setProps({ ...props, qtyValue: num(e.target.value) })}
                className={`min-w-0 flex-1 ${FIELD}`} />
              <select value={props.qtyType ?? "cash"}
                onChange={(e) => setProps({ ...props, qtyType: e.target.value as "cash" | "percent_of_equity" })}
                className={FIELD}>
                <option value="percent_of_equity">% of equity</option>
                <option value="cash">{currency} cash</option>
              </select>
            </div>
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-xs text-ink-muted">Commission (% per fill)</span>
            <input type="number" step={0.01} value={props.commissionPct}
              onChange={(e) => setProps({ ...props, commissionPct: num(e.target.value) })}
              className={FIELD} />
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-xs text-ink-muted">Slippage (ticks)</span>
            <input type="number" value={props.slippageTicks}
              onChange={(e) => setProps({ ...props, slippageTicks: num(e.target.value) })}
              className={FIELD} />
          </label>
          <p className="col-span-2 text-xs text-ink-faint">
            These mirror the Pine strategy() header: cash or percent-of-equity sizing, commission and tick slippage —
            the same values the backtester's broker emulator uses.
          </p>
        </div>
      )}
    </Modal>
  );
}
