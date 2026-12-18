"use client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useAsk } from "@/components/AskDialog";
import { api, isBuiltinScript, type PineScript } from "@/lib/api";
import type { IndicatorsApi } from "@/lib/useIndicators";
import type { NativeStudiesApi, NativeStudyRow } from "@/lib/useNativeStudies";
import { sourceIssueMessage } from "@/lib/native/graph";
import type { AppliedIndicator } from "@/lib/indicators";
import { ContextMenu } from "@/components/tv/ContextMenu";
import { studyMenu } from "@/lib/menuPayloads";
import type { MenuEntry } from "@/lib/contextMenu";
import { labelDuplicateInstances } from "@/lib/chartSeries";
import { NATIVE_STUDIES } from "@/lib/native/catalog";

/**
 * TradingView's "Indicators" dialog, as a side panel: a library of saved Pine
 * scripts on top, and the studies currently on the chart below.
 *
 * Scripts enter the library either from the Pine Editor (Save) or by importing
 * a `.pine` file here — importing is the path for scripts written elsewhere,
 * which is most of them.
 */
export function IndicatorsPanel({
  indicators, nativeStudies, onOpenInEditor, onEditIndicator, onEditNative, onEditPine,
  onOpenBrowser, focusKey = null,
}: {
  indicators: IndicatorsApi;
  /** The focused pane's built-in studies, or null while it is still mounting. */
  nativeStudies: NativeStudiesApi | null;
  /** load a saved script into the Pine Editor tab for editing */
  onOpenInEditor: (script: PineScript) => void;
  /** edit one applied instance without changing its stable chart identity */
  onEditIndicator: (indicator: AppliedIndicator) => void;
  /** open the Inputs/Style dialog for one built-in instance */
  onEditNative: (key: string) => void;
  /**
   * Open the Inputs dialog for one Pine instance — the menu's `Settings…`.
   *
   * It opened the Pine EDITOR, which is what the row below it (`Open source
   * in the Pine Editor`) is for: two rows, one destination. Optional so a
   * surface with no dialog still gets the editor rather than nothing.
   */
  onEditPine?: (key: string) => void;
  /**
   * Open the Indicators dialog on its built-in library.
   *
   * TA-07: on a phone this panel IS the "Studies" tab of the bottom bar, and
   * it listed only saved Pine scripts — the built-in catalogue was reachable
   * only through the toolbar's ⋯ overflow, which nothing on this panel said.
   * The first row of the panel now opens the same dialog the toolbar's
   * Indicators button opens, so a built-in is one tap from "Studies".
   */
  onOpenBrowser?: () => void;
  /**
   * Open this instance's settings when the panel appears. Set by the gear on a
   * pane, so "settings" from the chart lands on the fields rather than on a
   * panel the user then has to search.
   */
  focusKey?: string | null;
}) {
  const ask = useAsk();
  const [library, setLibrary] = useState<PineScript[]>([]);
  const [q, setQ] = useState("");
  const [status, setStatus] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [expanded, setExpanded] = useState<string | null>(null);
  /**
   * The applied-study right-click menu.
   *
   * `studyMenu` was written in Wave B and imported by nothing but its test, so
   * the payload's rules — a built-in has no source, the first study cannot move
   * up — were exercised on a menu no user could open. It opens here, on the row
   * that owns each of those facts.
   */
  const [studyMenuAt, setStudyMenuAt] = useState<
    | null
    | { at: { x: number; y: number }; label: string; entries: MenuEntry[];
        kind: "native" | "pine"; key: string }
  >(null);

  const openStudyMenu = useCallback((
    event: React.MouseEvent, kind: "native" | "pine",
    ctx: { key: string; name: string; visible: boolean; first: boolean; last: boolean; hasSource: boolean; canDuplicate: boolean }
  ) => {
    event.preventDefault();
    setStudyMenuAt({
      at: { x: event.clientX, y: event.clientY },
      label: ctx.name,
      kind,
      key: ctx.key,
      entries: studyMenu({
        visible: ctx.visible, first: ctx.first, last: ctx.last, hasSource: ctx.hasSource,
        canDuplicate: ctx.canDuplicate,
      }),
    });
  }, []);

  const onStudyMenuSelect = useCallback((id: string) => {
    const open = studyMenuAt;
    if (!open) return;
    const native = open.kind === "native" ? nativeStudies : null;
    switch (id) {
      case "study:settings":
        if (native) onEditNative(open.key);
        else if (onEditPine) onEditPine(open.key);
        else {
          const ind = indicators.list.find((i) => i.key === open.key);
          if (ind) onEditIndicator(ind);
        }
        return;
      case "study:toggle-visible":
        if (native) native.toggleVisible(open.key);
        else indicators.toggleVisible(open.key);
        return;
      case "study:duplicate":
        /*
         * TVP8: built-ins only. A Pine study's copy would need its script and
         * its inputs cloned through a different API, and offering it here and
         * doing nothing would be worse than the payload disabling it — which
         * it does, by reporting a Pine study as having no native instance.
         */
        native?.duplicate(open.key);
        return;
      case "study:move-up":
        // Only built-ins carry an order; the payload disables this for a Pine
        // study by reporting it both first and last.
        native?.move(open.key, -1);
        return;
      case "study:move-down":
        native?.move(open.key, 1);
        return;
      case "study:open-source": {
        const ind = indicators.list.find((i) => i.key === open.key);
        const script = ind ? library.find((s) => s.id === ind.scriptId) : undefined;
        if (script) onOpenInEditor(script);
        return;
      }
      case "study:remove":
        if (native) native.remove(open.key);
        else indicators.remove(open.key);
        return;
      default: return;
    }
  }, [studyMenuAt, nativeStudies, indicators, library, onEditNative, onEditPine, onEditIndicator,
    onOpenInEditor]);
  const fileRef = useRef<HTMLInputElement>(null);

  // A second click of the same pane's gear should re-open it, so this follows
  // the prop rather than only seeding from it.
  useEffect(() => { if (focusKey) setExpanded(focusKey); }, [focusKey]);

  const refresh = useCallback(async () => {
    try { setLibrary(await api.listPineScripts()); } catch { /* backend offline */ }
  }, []);
  useEffect(() => { void refresh(); }, [refresh]);

  /**
   * What each applied Pine study is called on its card.
   *
   * The card used to print `My Strategy · peefk`: the title and the last five
   * characters of the instance's storage key — an opaque machine id that means
   * nothing to the reader, where Premium names the study and nothing else.
   * The suffix existed to tell two instances of one script apart, which is the
   * legend's problem too, so this uses the legend's own rule: an ordinal
   * appears only when two instances share a title AND their inputs.
   */
  const pineTitles = useMemo(() => new Map(labelDuplicateInstances(
    indicators.list.map((ind) => ({
      key: ind.key, title: ind.shortTitle || ind.name, params: JSON.stringify(ind.params),
    })),
  ).map((row) => [row.key, row.title])), [indicators.list]);

  const filtered = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return needle ? library.filter((s) => s.name.toLowerCase().includes(needle)) : library;
  }, [library, q]);

  /** Import one or more .pine files straight into the library. */
  const onFiles = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    setBusy(true);
    setStatus(null);
    const added: string[] = [];
    const failed: string[] = [];
    for (const file of Array.from(files)) {
      try {
        const source = await file.text();
        const name = file.name.replace(/\.(pine|txt)$/i, "");
        await api.savePineScript(name, source);
        added.push(name);
      } catch (e) {
        failed.push(`${file.name}: ${(e as Error).message}`);
      }
    }
    await refresh();
    setBusy(false);
    setStatus([
      added.length > 0 ? `Imported ${added.length} script${added.length === 1 ? "" : "s"}` : "",
      ...failed,
    ].filter(Boolean).join(" · "));
    if (fileRef.current) fileRef.current.value = "";
  };

  const addToChart = async (s: PineScript) => {
    setBusy(true);
    try {
      // The list endpoint returns source too, but re-fetch so a script edited
      // in another tab is applied as it stands now.
      const full = await api.getPineScript(s.id);
      indicators.add({ scriptId: full.id, name: full.name, source: full.source });
      setStatus(`Added “${full.name}”`);
    } catch (e) {
      setStatus((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const removeFromLibrary = async (s: PineScript) => {
    if (!await ask.confirm({
      title: `Delete “${s.name}” from the library?`,
      body: "Studies already on the chart stay where they are.",
      confirmLabel: "Delete", tone: "danger",
    })) return;
    try {
      await api.deletePineScript(s.id);
      await refresh();
      setStatus(`Deleted “${s.name}”`);
    } catch (e) {
      setStatus((e as Error).message);
    }
  };

  const btn = "rounded border border-border bg-surface-2 px-2 py-1 text-[11px] text-ink hover:border-accent";

  return (
    <div className="flex h-full w-[279px] shrink-0 flex-col border-l border-border bg-surface">
      {/* ── the built-in catalogue (the Indicators dialog) ── */}
      {onOpenBrowser && (
        <div className="border-b border-border px-3 py-2">
          <button
            onClick={onOpenBrowser}
            className={`${btn} flex w-full items-center justify-between`}
            title="Open the Indicators dialog"
          >
            <span>Add built-in indicator…</span>
            <span className="text-ink-faint">{NATIVE_STUDIES.length}</span>
          </button>
        </div>
      )}
      {/* ── library ── */}
      <div className="border-b border-border px-3 py-2">
        <div className="mb-2 flex items-center gap-2">
          <span className="text-[11px] font-semibold uppercase tracking-wide text-ink-faint">
            Indicator library
          </span>
          <button
            onClick={() => fileRef.current?.click()}
            disabled={busy}
            className={`${btn} ml-auto disabled:opacity-40`}
            title="Import .pine files from disk"
          >
            Import .pine
          </button>
          <input
            ref={fileRef}
            type="file"
            accept=".pine,.txt"
            multiple
            hidden
            onChange={(e) => void onFiles(e.target.files)}
          />
        </div>
        <input
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="Search scripts…"
          className="mb-2 w-full rounded border border-border bg-surface-2 px-2 py-1 text-xs text-ink outline-none focus:border-accent"
        />
        <div className="max-h-[190px] overflow-y-auto">
          {filtered.length === 0 && (
            <div className="py-2 text-[11px] text-ink-faint">
              {library.length === 0
                ? "No saved scripts yet — import a .pine file or save one from the Pine Editor."
                : "No script matches that search."}
            </div>
          )}
          {filtered.map((s) => (
            <div key={s.id} className="group flex items-center gap-1.5 rounded px-1 py-1 hover:bg-state-hover">
              <button
                onClick={() => void addToChart(s)}
                disabled={busy}
                className="min-w-0 flex-1 truncate text-left text-xs text-ink disabled:opacity-40"
                title={`Add “${s.name}” to the chart`}
              >
                {s.name}
              </button>
              {/* accent-is-meaning: a script KIND — data about the row. */}
              <span className={`rounded px-1 text-[9px] font-semibold uppercase ${
                s.kind === "strategy" ? "bg-accent/15 text-accent" : "bg-border text-ink-muted"
              }`}>
                {s.kind === "strategy" ? "str" : "ind"}
              </span>
              <span className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity focus-within:opacity-100 group-hover:opacity-100">
                <RowButton
                  onClick={() => void api.getPineScript(s.id).then(onOpenInEditor)}
                  label={`Open ${s.name} in the Pine Editor`}
                  title="Open in the Pine Editor"
                >
                  <path d="M8.6 2.4l3 3L5 12H2V9l6.6-6.6Z" />
                </RowButton>
                {/* OWNER17:ACCT-B: a built-in is read-only for every account (copy it in the editor). */}
                {!isBuiltinScript(s) && <RowButton
                  onClick={() => void removeFromLibrary(s)}
                  label={`Delete ${s.name} from the library`}
                  title="Delete from the library"
                  danger
                >
                  <path d="M3 3l8 8M11 3l-8 8" />
                </RowButton>}
              </span>
            </div>
          ))}
        </div>
        {status && <div className="mt-1.5 truncate text-[10px] text-ink-faint" title={status}>{status}</div>}
      </div>

      {/* ── studies on the chart ── */}
      <div className="flex min-h-0 flex-1 flex-col px-3 py-2">
        <div className="mb-2 flex items-center gap-2">
          <span className="text-[11px] font-semibold uppercase tracking-wide text-ink-faint">
            On chart ({indicators.list.length + (nativeStudies?.list.length ?? 0)})
          </span>
          {(indicators.list.length > 0 || (nativeStudies?.list.length ?? 0) > 0) && (
            <button
              onClick={() => {
                /*
                 * TVP8 round two: this cleared every study on the chart with
                 * no confirmation and no undo, while the parallel "Remove all
                 * drawings" on the rail asks first AND is undoable. Studies
                 * carry tuning the user typed in; they are the more expensive
                 * of the two to lose.
                 */
                const count = indicators.list.length + (nativeStudies?.list.length ?? 0);
                void ask.confirm({
                  title: `Remove all ${count} stud${count === 1 ? "y" : "ies"}?`,
                  body: "Their settings go with them. Drawings and the chart type are untouched.",
                  confirmLabel: "Remove all", tone: "danger",
                }).then((ok) => {
                  if (!ok) return;
                  indicators.clear();
                  nativeStudies?.clear();
                });
              }}
              className={`${btn} ml-auto`}
            >
              Remove all
            </button>
          )}
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto">
          {indicators.list.length === 0 && (nativeStudies?.list.length ?? 0) === 0 && (
            <div className="text-[11px] text-ink-faint">
              {onOpenBrowser
                ? "Nothing applied. Add a built-in indicator, or click a script above to add it to the chart."
                : "Nothing applied. Open Indicators for the built-in studies, or click a script above to add it to the chart."}
            </div>
          )}
          {/*
            Built-in studies first, matching the order they are drawn in: the
            panel is a picture of the chart's layering, not an arbitrary list.
          */}
          {(nativeStudies?.rows ?? []).map((row, index) => (
            <NativeRow
              key={row.study.key}
              row={row}
              first={index === 0}
              last={index === (nativeStudies?.rows.length ?? 1) - 1}
              studies={nativeStudies!}
              onEdit={() => onEditNative(row.study.key)}
              onContextMenu={(e) => openStudyMenu(e, "native", {
                key: row.study.key, name: row.name, visible: row.study.visible,
                first: index === 0, last: index === (nativeStudies?.rows.length ?? 1) - 1,
                hasSource: false, canDuplicate: true,
              })}
            />
          ))}
          {indicators.list.map((ind) => (
            <IndicatorRow
              key={ind.key}
              ind={ind}
              title={pineTitles.get(ind.key) ?? (ind.shortTitle || ind.name)}
              open={expanded === ind.key}
              onToggleOpen={() => setExpanded((k) => (k === ind.key ? null : ind.key))}
              indicators={indicators}
              onEdit={() => onEditIndicator(ind)}
              onContextMenu={(e) => openStudyMenu(e, "pine", {
                key: ind.key, name: ind.shortTitle || ind.name, visible: ind.visible,
                // A Pine study is not layered by this panel, so both move
                // controls are off — reported as "first and last", which is
                // the payload's own vocabulary for "there is nowhere to go".
                first: true, last: true, hasSource: true, canDuplicate: false,
              })}
            />
          ))}
        </div>
      </div>
      <ContextMenu
        at={studyMenuAt?.at ?? null}
        label={studyMenuAt?.label ?? ""}
        entries={studyMenuAt?.entries ?? []}
        onSelect={onStudyMenuSelect}
        onClose={() => setStudyMenuAt(null)}
      />
    </div>
  );
}

/**
 * One applied BUILT-IN study.
 *
 * Deliberately the same row grammar as a Pine study — visibility dot, name,
 * what it is drawing, then the actions — because to the user they are the same
 * kind of object on the same chart. The two differences are real ones: a
 * built-in has no source to open, and it has an order that decides layering,
 * so it gets move controls instead of an editor button.
 */
/*
 * ── W2A-12: the NAME gets the card's room ──────────────────────────────────
 *
 * At 300px a built-in card was eye + name + BUILT-IN + four 20px actions, so
 * the name had 74px and read `Average …`; on a phone, where the actions wrap,
 * the plot count was in the same truncating run as the name and the ellipsis
 * fell inside the name (`Average True Rang…`) rather than eating the count.
 *
 * Two changes, at every width. The name is its own run that does not shrink
 * until it alone is wider than the card, and the count after it is what gives
 * way first. And where there is a hover (a fine pointer), the actions are
 * revealed on hover or keyboard focus of the card, over the badge, as the
 * reference's object rows reveal theirs — so at rest the name has the card.
 * A touch screen keeps them on screen: there is no hover to find them with.
 */
const CARD_NAME = "max-w-full shrink-0 truncate";
const CARD_COUNT = "ml-1 min-w-0 truncate text-[10px]";
const CARD_ACTIONS_REVEAL = "[@media(pointer:fine)]:hidden [@media(pointer:fine)]:group-hover/card:flex [@media(pointer:fine)]:group-focus-within/card:flex";
const CARD_BADGE_YIELD = "[@media(pointer:fine)]:group-hover/card:hidden [@media(pointer:fine)]:group-focus-within/card:hidden";

function NativeRow({ row, first, last, studies, onEdit, onContextMenu }: {
  row: NativeStudyRow;
  first: boolean;
  last: boolean;
  studies: NativeStudiesApi;
  onEdit: () => void;
  onContextMenu: (event: React.MouseEvent) => void;
}) {
  const { study } = row;
  const plotCount = Object.keys(row.values).length;
  return (
    <div className="group/card mb-1 rounded border border-border bg-surface-2/40"
      onContextMenu={onContextMenu} data-study-card="">
      {/*
        A phone gives every button a 44px thumb target (globals.css), which
        makes this row's eye + badge + four actions 286px in a 241px card: the
        name, the only flexible item, shrank to nothing and the card read
        "● BUILT-IN ⌃⌄⚙" with Remove pushed off its edge. Below `sm` the row
        wraps — the name keeps at least 120px beside its eye and badge, and
        the actions drop to a second line, right-aligned. On a desktop the 20px
        buttons fit on one line and nothing wraps.
      */}
      <div className="flex items-center gap-1 px-1.5 py-1 max-sm:flex-wrap" data-study-card-row>
        <button
          onClick={() => studies.toggleVisible(study.key)}
          className={`flex h-5 w-5 shrink-0 items-center justify-center rounded ${
            study.visible ? "text-ink hover:bg-border" : "text-ink-faint hover:bg-border hover:text-ink"
          }`}
          aria-pressed={study.visible}
          aria-label={`${study.visible ? "Hide" : "Show"} ${row.name}`}
          title={study.visible ? "Hide" : "Show"}
        >
          <svg width="11" height="11" viewBox="0 0 12 12" aria-hidden="true">
            <circle cx="6" cy="6" r="4.2" fill={study.visible ? "currentColor" : "none"}
              stroke="currentColor" strokeWidth="1.2" />
          </svg>
        </button>
        <button
          onClick={onEdit}
          className="min-w-0 flex-1 truncate text-left text-xs text-ink max-sm:basis-[120px] flex items-baseline"
          /*
           * A study that cannot compute says so in the row and explains why on
           * hover. "not enough history" would be the wrong answer for all
           * three cases — more bars will never fix a deleted source, a cycle
           * or a chain past its depth limit.
           */
          title={row.sourceIssue ? sourceIssueMessage(row.sourceIssue) : row.unavailable ?? row.name}
        >
          <span className={CARD_NAME} data-study-card-name="">{row.name}</span>
          <span className={`${CARD_COUNT} ${
            row.sourceIssue || row.unavailable ? "text-warn" : "text-ink-faint"
          }`}>
            {row.sourceIssue === "missing" ? "source removed"
              : row.sourceIssue === "cycle" ? "circular source"
                : row.sourceIssue === "depth" ? "chained too deep"
                  : row.unavailable
                    ? "not on this timeframe"
                    : row.insufficient
                      ? "not enough history"
                      : `${plotCount} plot${plotCount === 1 ? "" : "s"}`}
          </span>
        </button>
        <span className={`shrink-0 rounded bg-up/15 px-1 text-[9px] font-semibold uppercase text-up ${CARD_BADGE_YIELD}`}>
          built-in
        </span>
        <span className={`flex shrink-0 items-center gap-0.5 max-sm:ml-auto ${CARD_ACTIONS_REVEAL}`}
          data-study-card-actions="">
          <RowButton
            onClick={() => studies.move(study.key, -1)}
            label={`Move ${row.name} up`} title="Move up" disabled={first}
          >
            <path d="M3 8.5L7 4.5l4 4" />
          </RowButton>
          <RowButton
            onClick={() => studies.move(study.key, 1)}
            label={`Move ${row.name} down`} title="Move down" disabled={last}
          >
            <path d="M3 5.5L7 9.5l4-4" />
          </RowButton>
          <RowButton onClick={onEdit} label={`Settings for ${row.name}`} title="Settings">
            <path d="M7 4.6a2.4 2.4 0 1 0 0 4.8 2.4 2.4 0 0 0 0-4.8Z" />
          </RowButton>
          <RowButton
            onClick={() => studies.remove(study.key)}
            label={`Remove ${row.name} from the chart`} title="Remove" danger
          >
            <path d="M3 3l8 8M11 3l-8 8" />
          </RowButton>
        </span>
      </div>
    </div>
  );
}

/** One applied study: visibility, error state, and its input() settings. */
function IndicatorRow({
  ind, title, open, onToggleOpen, indicators, onEdit, onContextMenu,
}: {
  ind: AppliedIndicator;
  /** The card's name: the study's own title, with an ordinal only when needed. */
  title: string;
  open: boolean;
  onToggleOpen: () => void;
  indicators: IndicatorsApi;
  onEdit: () => void;
  onContextMenu: (event: React.MouseEvent) => void;
}) {
  const overridden = Object.keys(ind.params).length;
  return (
    <div className="group/card mb-1 rounded border border-border bg-surface-2/40"
      onContextMenu={onContextMenu} data-study-card="">
      {/* Wraps on a phone for the same reason as the built-in row above. */}
      <div className="flex items-center gap-1 px-1.5 py-1 max-sm:flex-wrap" data-study-card-row>
        <button
          onClick={() => indicators.toggleVisible(ind.key)}
          className={`flex h-5 w-5 shrink-0 items-center justify-center rounded ${
            ind.visible ? "text-ink hover:bg-border" : "text-ink-faint hover:bg-border hover:text-ink"
          }`}
          aria-pressed={ind.visible}
          aria-label={`${ind.visible ? "Hide" : "Show"} ${ind.shortTitle || ind.name}`}
          title={ind.visible ? "Hide" : "Show"}
        >
          {/*
            Filled versus outlined, not merely a different shade: visibility was
            a ● and a ○ in two greys, which is a state told by colour alone and
            unreadable at a glance on a dark panel.
          */}
          <svg width="11" height="11" viewBox="0 0 12 12" aria-hidden="true">
            <circle cx="6" cy="6" r="4.2" fill={ind.visible ? "currentColor" : "none"}
              stroke="currentColor" strokeWidth="1.2" />
          </svg>
        </button>
        <button onClick={onToggleOpen} title={title}
          className="min-w-0 flex-1 truncate text-left text-xs text-ink max-sm:basis-[120px] flex items-baseline">
          <span className={CARD_NAME} data-study-card-name="">{title}</span>
          {ind.loading && <span className={`${CARD_COUNT} text-ink-faint`}>running…</span>}
          {!ind.loading && !ind.error && (
            <span className={`${CARD_COUNT} text-ink-faint`}>
              {ind.overlays.length} plot{ind.overlays.length === 1 ? "" : "s"}
              {ind.markers.length > 0 ? ` · ${ind.markers.length} marks` : ""}
            </span>
          )}
        </button>
        <span className={`flex shrink-0 items-center gap-1 max-sm:ml-auto ${CARD_ACTIONS_REVEAL}`}
          data-study-card-actions="">
          <RowButton
            onClick={onEdit}
            label={`Edit ${ind.shortTitle || ind.name} source in the Pine Editor`}
            title="Edit source in Pine Editor"
          >
            <path d="M8.6 2.4l3 3L5 12H2V9l6.6-6.6Z" />
          </RowButton>
          <RowButton
            onClick={() => indicators.rerun(ind.key)}
            label={`Re-run ${ind.shortTitle || ind.name}`}
            title="Re-run"
          >
            <path d="M12 7a5 5 0 1 1-1.5-3.5" />
            <path d="M12 1.6V4H9.6" />
          </RowButton>
          <RowButton
            onClick={() => indicators.remove(ind.key)}
            label={`Remove ${ind.shortTitle || ind.name} from the chart`}
            title="Remove from chart"
            danger
          >
            <path d="M3 3l8 8M11 3l-8 8" />
          </RowButton>
        </span>
      </div>

      {ind.error && (
        <div className="border-t border-down/25 bg-down/10 px-2 py-1 text-[11px] text-down">
          {ind.error}
        </div>
      )}

      {ind.warnings.length > 0 && (
        <div className="border-t border-warn/25 bg-warn/10 px-2 py-1 text-[11px] text-warn">
          {ind.warnings.map((warning) => (
            <div key={`${warning.line}:${warning.message}`}>
              line {warning.line}: {warning.message}
            </div>
          ))}
        </div>
      )}

      {open && (
        <div className="border-t border-border px-2 py-1.5">
          {ind.inputs.length === 0 ? (
            <div className="text-[10px] text-ink-faint">No input() declarations.</div>
          ) : (
            ind.inputs.map((inp) => {
              const value = ind.params[inp.key] ?? inp.defval;
              return (
                <label key={inp.key} className="mb-1.5 block" title={inp.tooltip}>
                  <span className="mb-0.5 block truncate text-[10px] text-ink-muted">{inp.title}</span>
                  {inp.type === "bool" ? (
                    <input
                      type="checkbox"
                      checked={Boolean(value)}
                      onChange={(e) => indicators.setParam(ind.key, inp.key, e.target.checked)}
                      className="h-3.5 w-3.5 accent-accent"
                    />
                  ) : inp.options ? (
                    <select
                      value={String(value)}
                      onChange={(e) => indicators.setParam(ind.key, inp.key, e.target.value)}
                      className="w-full rounded border border-border bg-surface-2 px-1.5 py-0.5 text-[11px] text-ink outline-none"
                    >
                      {inp.options.map((o) => <option key={String(o)} value={String(o)}>{String(o)}</option>)}
                    </select>
                  ) : (
                    <input
                      type={inp.type === "int" || inp.type === "float" ? "number" : "text"}
                      value={String(value)}
                      step={inp.step ?? (inp.type === "int" ? 1 : "any")}
                      min={inp.minval}
                      max={inp.maxval}
                      onChange={(e) => indicators.setParam(
                        ind.key, inp.key,
                        inp.type === "int" || inp.type === "float" ? Number(e.target.value) : e.target.value
                      )}
                      className="w-full rounded border border-border bg-surface-2 px-1.5 py-0.5 text-[11px] tabular text-ink outline-none focus:border-accent"
                    />
                  )}
                </label>
              );
            })
          )}
          {overridden > 0 && (
            <button
              onClick={() => indicators.resetParams(ind.key)}
              className="mt-1 w-full rounded border border-border bg-surface-2 px-2 py-0.5 text-[10px] text-ink hover:border-accent"
            >
              Reset {overridden} override{overridden === 1 ? "" : "s"}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * One icon action on an applied study.
 *
 * These were `✎`, `↻` and `✕` typed as text: three different glyph widths, no
 * accessible name beyond a tooltip, and a size decided by whichever font the
 * platform substituted.
 */
function RowButton({
  onClick, label, title, danger = false, disabled = false, children,
}: {
  onClick: () => void;
  label: string;
  title: string;
  danger?: boolean;
  /** A move control at the end of the list has nothing to do, and says so. */
  disabled?: boolean;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-label={label}
      title={title}
      className={`flex h-5 w-5 shrink-0 items-center justify-center rounded text-ink-faint transition-colors disabled:cursor-not-allowed disabled:opacity-30 ${
        danger ? "hover:bg-down/20 hover:text-down" : "hover:bg-border hover:text-ink"
      }`}
    >
      <svg width="11" height="11" viewBox="0 0 14 14" fill="none" stroke="currentColor"
        strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        {children}
      </svg>
    </button>
  );
}
