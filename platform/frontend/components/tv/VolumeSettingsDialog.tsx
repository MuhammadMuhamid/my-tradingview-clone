"use client";
/**
 * R24c (owner round 3): the `Volume` indicator's own settings, opened from the
 * gear on its legend row — the reference's Inputs (MA length, colour based on
 * previous close) and Style (growing / falling columns, the optional Volume MA
 * line). It edits the pane's chart settings; nothing here is a second store.
 * Changes preview on the chart while the dialog is open; Cancel puts back what
 * the pane had, Ok keeps them.
 */
import { useEffect, useRef, useState } from "react";
import { Modal } from "@/components/Modal";
import { Button, Checkbox, NumberField, Swatch } from "@/components/ui";
import { DEFAULT_CHART_SETTINGS, type ChartSettings } from "@/lib/chartSettings";

type VolumeKeys = "volumeUpColor" | "volumeDownColor" | "volumePreviousClose" | "volumeMa"
  | "volumeMaLength" | "volumeMaColor";
export type VolumeSettings = Pick<ChartSettings, VolumeKeys>;

const pick = (s: ChartSettings): VolumeSettings => ({
  volumeUpColor: s.volumeUpColor, volumeDownColor: s.volumeDownColor,
  volumePreviousClose: s.volumePreviousClose, volumeMa: s.volumeMa,
  volumeMaLength: s.volumeMaLength, volumeMaColor: s.volumeMaColor,
});

export function VolumeSettingsDialog({ open, title, settings, onChange, onClose }: {
  open: boolean;
  /** The legend row's title (`Vol · BTC`, `Tick vol`). */
  title: string;
  settings: ChartSettings;
  onChange: (patch: Partial<VolumeSettings>) => void;
  onClose: () => void;
}) {
  const [tab, setTab] = useState<"inputs" | "style">("inputs");
  /** What the pane had when the dialog opened — Cancel's target. */
  const original = useRef<VolumeSettings | null>(null);
  useEffect(() => {
    if (open) { original.current = pick(settings); setTab("inputs"); }
    // Captured once per opening, not on every preview write.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);
  const cancel = (): void => {
    if (original.current) onChange(original.current);
    onClose();
  };
  const row = "flex min-h-[44px] items-center justify-between gap-4 text-sm text-ink";
  return (
    <Modal
      open={open}
      onClose={cancel}
      title={title}
      footer={
        <>
          <Button variant="ghost" onClick={() => onChange(pick(DEFAULT_CHART_SETTINGS))}>Defaults</Button>
          <span className="flex-1" />
          <Button onClick={cancel}>Cancel</Button>
          <Button variant="contrast" onClick={onClose}>Ok</Button>
        </>
      }
    >
      <div role="tablist" aria-label="Volume settings" className="mb-3 flex gap-4 border-b border-border">
        {(["inputs", "style"] as const).map((id) => (
          <button key={id} type="button" role="tab" aria-selected={tab === id} onClick={() => setTab(id)}
            className={`-mb-px border-b-2 pb-2 text-sm ${tab === id ? "border-ink text-ink" : "border-transparent text-ink-muted hover:text-ink"}`}>
            {id === "inputs" ? "Inputs" : "Style"}
          </button>
        ))}
      </div>
      {tab === "inputs" ? (
        <div className="min-w-[340px]">
          <div className={row}>
            <span>MA Length</span>
            <NumberField label="MA Length" value={settings.volumeMaLength} min={1} max={500}
              onChange={(v) => onChange({ volumeMaLength: v })} />
          </div>
          <label className={`${row} cursor-pointer justify-start`}>
            <Checkbox label="Color based on previous close" checked={settings.volumePreviousClose}
              onChange={(v) => onChange({ volumePreviousClose: v })} />
            <span>Color based on previous close</span>
          </label>
        </div>
      ) : (
        <div className="min-w-[340px]">
          <div className={row}>
            <span>Growing</span>
            <Swatch label="Volume growing colour" allowOpacity value={settings.volumeUpColor}
              onChange={(v) => onChange({ volumeUpColor: v })} />
          </div>
          <div className={row}>
            <span>Falling</span>
            <Swatch label="Volume falling colour" allowOpacity value={settings.volumeDownColor}
              onChange={(v) => onChange({ volumeDownColor: v })} />
          </div>
          <div className={row}>
            <label className="flex cursor-pointer items-center gap-2.5">
              <Checkbox label="Volume MA" checked={settings.volumeMa} onChange={(v) => onChange({ volumeMa: v })} />
              <span>Volume MA</span>
            </label>
            <Swatch label="Volume MA colour" value={settings.volumeMaColor.slice(0, 7)} disabled={!settings.volumeMa}
              onChange={(v) => onChange({ volumeMaColor: v })} />
          </div>
        </div>
      )}
    </Modal>
  );
}
