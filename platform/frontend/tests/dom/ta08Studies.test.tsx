/**
 * TA-08 studies are reachable and configurable the way TA-07's are: the phone
 * Studies panel's "Add built-in indicator" row opens the Indicators dialog,
 * the study is found by what a trader types and added by tapping it, and its
 * settings dialog is generated from its inputs (a select, a number) with live
 * apply. The same `IndicatorBrowser` and `NativeStudySettings` serve desktop.
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { useState } from "react";
import { fireEvent, screen, within } from "@testing-library/react";
import { closeBrowser, render, resetBrowser, settle } from "./harness/env";
import { IndicatorsPanel } from "@/components/tv/IndicatorsPanel";
import { IndicatorBrowser } from "@/components/tv/IndicatorBrowser";
import { NativeStudySettings } from "@/components/tv/NativeStudySettings";
import { NATIVE_STUDIES, studyById } from "@/lib/native/catalog";
import { TA08_STUDIES } from "@/lib/native/batches/ta08Studies";
import { defaultParams, type NativeInputValue } from "@/lib/native/registry";
import { NO_DRAWINGS } from "@/lib/indicators";
import type { AppliedNativeStudy } from "@/lib/native/compute";
import type { IndicatorsApi } from "@/lib/useIndicators";
import type { NativeStudiesApi } from "@/lib/useNativeStudies";

beforeEach(resetBrowser);
after(closeBrowser);

const indicators = {
  list: [], add: () => "", remove: () => {}, clear: () => {}, toggleVisible: () => {},
  setParam: () => {}, resetParams: () => {}, updateSource: () => {}, rerun: () => {},
  rerunAll: () => {}, overlays: [], decorations: [], barColors: [], markers: [],
  drawings: NO_DRAWINGS, trades: null,
} as unknown as IndicatorsApi;

function native(added: string[]): NativeStudiesApi {
  return {
    list: [], rows: [], overlays: [], decorations: [], drawings: null,
    add: (defId: string) => { added.push(defId); return `k_${defId}`; },
    duplicate: () => null, remove: () => {}, clear: () => {}, toggleVisible: () => {},
    setParam: () => {}, setStyle: () => {}, setDisplay: () => {}, setVisibleOn: () => {}, resetParams: () => {},
    move: () => {},
  } as unknown as NativeStudiesApi;
}

function Page({ added }: { added: string[] }) {
  const [open, setOpen] = useState(false);
  const api = native(added);
  return (
    <>
      <IndicatorsPanel indicators={indicators} nativeStudies={api} onOpenInEditor={() => {}}
        onEditIndicator={() => {}} onEditNative={() => {}} onOpenBrowser={() => setOpen(true)} />
      <IndicatorBrowser open={open} onClose={() => setOpen(false)} symbol="BTCUSDT" interval="4h"
        indicators={indicators} nativeStudies={api} onOpenInEditor={() => {}} />
    </>
  );
}

test("TA-08 — from the phone Studies panel, Voss and the Gator are found and added", async () => {
  const added: string[] = [];
  render(<Page added={added} />);
  await settle();
  const entry = screen.getByRole("button", { name: /Add built-in indicator/ });
  assert.match(entry.textContent ?? "", new RegExp(`${NATIVE_STUDIES.length}$`));
  assert.ok(TA08_STUDIES.every((d) => NATIVE_STUDIES.includes(d)), "every TA-08 study is in the catalogue");
  fireEvent.click(entry);
  await settle();
  const dialog = screen.getByRole("dialog");
  for (const [query, name] of [["Voss", "Ehlers Voss Predictive Filter"], ["Gator", "Gator Oscillator"]] as const) {
    fireEvent.change(within(dialog).getByLabelText("Search indicators"), { target: { value: query } });
    await settle();
    fireEvent.click(within(dialog).getByRole("button", { name }));
    await settle();
  }
  assert.deepEqual(added, ["voss", "gator"]);
});

test("TA-08 — a TA-08 study's settings are generated from its inputs and apply live", async () => {
  const def = studyById("ehlers_highpass")!;
  const start: AppliedNativeStudy = { key: "hp-1", defId: def.id, params: defaultParams(def), visible: true, styles: {} };
  let latest = start;
  function Harness() {
    const [study, setStudy] = useState(start);
    latest = study;
    return (
      <NativeStudySettings study={study} onClose={() => {}}
        onParam={(_k, param, value: NativeInputValue) => setStudy((s) => ({ ...s, params: { ...s.params, [param]: value } }))}
        onStyle={() => {}} onDisplay={() => {}} onReset={() => setStudy(start)} onVisibleOn={() => {}} />
    );
  }
  render(<Harness />);
  await settle();
  const length = screen.getByRole("spinbutton", { name: "Cut-off period" }) as HTMLInputElement;
  assert.equal(length.value, "20");
  fireEvent.change(length, { target: { value: "48" } });
  await settle();
  assert.equal(latest.params.length, 48);
  fireEvent.click(screen.getByRole("button", { name: "Poles" }));
  await settle();
  fireEvent.click(within(screen.getByRole("listbox", { name: "Poles" })).getByRole("option", { name: "2 (sharp)" }));
  await settle();
  assert.equal(latest.params.poles, "2");
});
