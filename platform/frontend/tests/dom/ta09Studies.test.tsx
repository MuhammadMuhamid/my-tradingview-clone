/**
 * TA-09 studies are reachable and configurable the way TA-08's are: from the
 * phone Studies panel's "Add built-in indicator" row, "candlestick" lists the
 * pattern family and a pattern is added by tapping it; CPR is found by its
 * abbreviation; a pattern's settings dialog is generated from its inputs with
 * live apply. The same `IndicatorBrowser` and `NativeStudySettings` serve desktop.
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
import { CANDLE_PATTERN_STUDIES, TA09_STUDIES } from "@/lib/native/batches/ta09Studies";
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

test("TA-09 — from the phone Studies panel, 'candlestick' lists the patterns; Hammer and CPR are added", async () => {
  const added: string[] = [];
  render(<Page added={added} />);
  await settle();
  const entry = screen.getByRole("button", { name: /Add built-in indicator/ });
  assert.match(entry.textContent ?? "", new RegExp(`${NATIVE_STUDIES.length}$`));
  assert.ok(TA09_STUDIES.every((d) => NATIVE_STUDIES.includes(d)), "every TA-09 study is in the catalogue");
  fireEvent.click(entry);
  await settle();
  const dialog = screen.getByRole("dialog");
  const search = within(dialog).getByLabelText("Search indicators");
  fireEvent.change(search, { target: { value: "candlestick" } });
  await settle();
  for (const def of CANDLE_PATTERN_STUDIES) {
    assert.ok(within(dialog).queryByRole("button", { name: def.name }), `${def.name} is listed under 'candlestick'`);
  }
  fireEvent.click(within(dialog).getByRole("button", { name: "Hammer" }));
  await settle();
  fireEvent.change(search, { target: { value: "CPR" } });
  await settle();
  // Found by its acronym, so the name is highlighted letter by letter: match the row by its text.
  const cpr = within(dialog).getAllByRole("button").find((b) => b.textContent === "Central Pivot Range");
  assert.ok(cpr, "'CPR' finds the Central Pivot Range");
  fireEvent.click(cpr);
  await settle();
  assert.deepEqual(added, ["cdl_hammer", "cpr"]);
});

test("TA-09 — a pattern's penetration setting is generated from its input and applies live", async () => {
  const def = studyById("cdl_morning_star")!;
  const start: AppliedNativeStudy = { key: "ms-1", defId: def.id, params: defaultParams(def), visible: true, styles: {} };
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
  const pen = screen.getByRole("spinbutton", { name: "Penetration" }) as HTMLInputElement;
  assert.equal(pen.value, "0.3");
  fireEvent.change(pen, { target: { value: "0.6" } });
  await settle();
  assert.equal(latest.params.penetration, 0.6);
});
