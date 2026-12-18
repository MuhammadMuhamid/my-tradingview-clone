/**
 * The Studies panel reaches the built-in catalogue (TA-07).
 *
 * On a phone, the bottom bar's "Studies" opens `IndicatorsPanel`, which
 * listed only saved Pine scripts and the studies already applied: the
 * built-ins were reachable only through the toolbar's ⋯ overflow, and the
 * panel's own empty state told the user to "Open Indicators" without a way to
 * do so. The panel's first row now opens the Indicators dialog. This mounts the
 * panel and the dialog as the page wires them and adds a TA-07 study the way a
 * person would: tap the row, search, tap the result.
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { useState } from "react";
import { fireEvent, screen, within } from "@testing-library/react";
import { closeBrowser, render, resetBrowser, server, settle } from "./harness/env";
import { IndicatorsPanel } from "@/components/tv/IndicatorsPanel";
import { IndicatorBrowser } from "@/components/tv/IndicatorBrowser";
import { NATIVE_STUDIES } from "@/lib/native/catalog";
import { NO_DRAWINGS } from "@/lib/indicators";
import type { IndicatorsApi } from "@/lib/useIndicators";
import type { NativeStudiesApi } from "@/lib/useNativeStudies";

beforeEach(resetBrowser);
after(closeBrowser);

function fakeIndicators(): IndicatorsApi {
  return {
    list: [], add: () => "", remove: () => {}, clear: () => {}, toggleVisible: () => {},
    setParam: () => {}, resetParams: () => {}, updateSource: () => {}, rerun: () => {},
    rerunAll: () => {}, overlays: [], decorations: [], barColors: [], markers: [],
    drawings: NO_DRAWINGS, trades: null,
  } as unknown as IndicatorsApi;
}

function fakeNative(added: string[]): NativeStudiesApi {
  return {
    list: [], rows: [], overlays: [], decorations: [], drawings: null,
    add: (defId: string) => { added.push(defId); return `k_${defId}`; },
    duplicate: () => null, remove: () => {}, clear: () => {}, toggleVisible: () => {},
    setParam: () => {}, setStyle: () => {}, setDisplay: () => {}, setVisibleOn: () => {},
    resetParams: () => {}, move: () => {},
  } as unknown as NativeStudiesApi;
}

function Page({ added }: { added: string[] }) {
  const [open, setOpen] = useState(false);
  const indicators = fakeIndicators();
  const nativeStudies = fakeNative(added);
  return (
    <>
      <IndicatorsPanel
        indicators={indicators}
        nativeStudies={nativeStudies}
        onOpenInEditor={() => {}}
        onEditIndicator={() => {}}
        onEditNative={() => {}}
        onOpenBrowser={() => setOpen(true)}
      />
      <IndicatorBrowser
        open={open}
        onClose={() => setOpen(false)}
        symbol="BTCUSDT"
        interval="4h"
        indicators={indicators}
        nativeStudies={nativeStudies}
        onOpenInEditor={() => {}}
      />
    </>
  );
}

test("the Studies panel opens the built-in catalogue, and a built-in is added from it", async () => {
  const added: string[] = [];
  render(<Page added={added} />);
  await settle();

  // Nothing is open yet, and the panel says where the built-ins are.
  assert.equal(screen.queryByRole("dialog"), null);
  const entry = screen.getByRole("button", { name: /Add built-in indicator/ });
  assert.match(entry.textContent ?? "", new RegExp(`${NATIVE_STUDIES.length}$`),
    "the row counts the built-ins it leads to");
  assert.match(document.body.textContent ?? "", /Add a built-in indicator/,
    "the empty state points at the row rather than at a button this surface does not have");

  fireEvent.click(entry);
  await settle();
  const dialog = screen.getByRole("dialog");

  // A TA-07 study, found by what a trader types, added by tapping it.
  fireEvent.change(within(dialog).getByLabelText("Search indicators"), { target: { value: "Schaff" } });
  await settle();
  fireEvent.click(within(dialog).getByRole("button", { name: "Schaff Trend Cycle" }));
  await settle();
  assert.deepEqual(added, ["stc"]);
});

test("without a dialog to open, the panel keeps its old wording and shows no dead row", async () => {
  render(
    <IndicatorsPanel
      indicators={fakeIndicators()}
      nativeStudies={null}
      onOpenInEditor={() => {}}
      onEditIndicator={() => {}}
      onEditNative={() => {}}
    />);
  await settle();
  assert.equal(screen.queryByRole("button", { name: /Add built-in indicator/ }), null);
  assert.match(document.body.textContent ?? "", /Open Indicators for the built-in studies/);
});

test("OWNER17:SHARE-02: a script adopted from a shared research file is badged Imported in My scripts; one written here is not", async () => {
  server.routes.set("GET /api/pine", () => [
    { id: "s1", name: "Shared trend", source: "//@version=6\nindicator('x')", kind: "indicator", createdAt: "2026-12-18T00:00:00Z",
      updatedAt: "2026-12-18T00:00:00Z", owned: true, importedFrom: "Alice research" },
    { id: "s2", name: "Mine", source: "//@version=6\nindicator('y')", kind: "indicator", createdAt: "2026-12-18T00:00:00Z",
      updatedAt: "2026-12-18T00:00:00Z", owned: true },
  ]);
  render(<Page added={[]} />);
  await settle();
  fireEvent.click(screen.getByRole("button", { name: /Add built-in indicator/ }));
  await settle(4);
  const dialog = screen.getByRole("dialog");
  fireEvent.click(within(dialog).getByRole("button", { name: "My scripts" }));
  await settle(4);
  const shared = within(dialog).getByRole("button", { name: /^Shared trend/ });
  assert.equal(shared.querySelector("[data-imported-badge]")?.textContent, "Imported");
  assert.match(shared.getAttribute("title") ?? "", /imported from Alice research/);
  assert.equal(within(dialog).getByRole("button", { name: /^Mine/ }).querySelector("[data-imported-badge]"), null);
});
