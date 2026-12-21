"use client";
/**
 * The workspace's bottom drawer: Positions & Orders, the Strategy Tester and
 * the Pine Editor.
 *
 * Positions & Orders is the trader-state area — what the account holds and
 * what is in flight, read-only, from the same Bot-authoritative read the
 * ticket makes. It is the first tab because it is the one a trader looks at
 * after ordering; the tester and the editor are research tools. On an install
 * where that read fails before it has ever succeeded — manual trading not
 * enabled here, which is the normal case, or the Bot unreachable — the drawer
 * opens on the Strategy Tester instead, so the first thing under the chart is
 * not a permanent "unavailable" notice. The tab stays where the user puts it.
 *
 * One tester and one editor for the whole workspace, both pointed at the
 * FOCUSED pane — testing a strategy is a question about one instrument and one
 * resolution, and sixteen simultaneous testers would be sixteen backtests
 * nobody asked for.
 *
 * The panel owns its own open/closed preference because that preference is
 * about this drawer and nothing else. Phones and desktops store it separately:
 * a tester left open on a large screen must not open itself on a phone, where
 * it would take over half the chart.
 */
import { useHydrated } from "@/lib/useHydrated";
import type { EquityAdjustment } from "@/lib/equityAdjustment";
import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { recall, remember } from "@/lib/browserStorage";
import { type Resolution } from "@/lib/resolution";
import { PineEditor } from "@/components/tv/PineEditor";
import { StrategyTester } from "@/components/tv/StrategyTester";
import { TradingStateStrip, tradingStateFreshness } from "@/components/tv/TradingStateStrip";
import type { StrategyProperties } from "@/components/tv/StrategySettingsModal";
import type { PineParams } from "@/lib/indicators";
import type { ManualTradingState, PineScript } from "@/lib/api";
import type { OpenTrade, Strategy, StrategyParams, Trade } from "@/lib/types";
import type { PineRunSettings } from "@/lib/pineSearch";
import type { TesterPick } from "@/lib/scriptCatalogue";

/**
 * Bottom-panel preference key. Phones and desktops store it separately so one
 * form factor's choice never dictates the other's opening layout.
 */
const bottomKey = (): string =>
  typeof window !== "undefined" && window.innerWidth < 768
    ? "tv.bottomCollapsed.mobile"
    : "tv.bottomCollapsed";

/*
 * ── TVP8: the panel's height ───────────────────────────────────────────────
 *
 * Every body in here was a hard-coded height — `h-[380px]` for the editor,
 * `h-[180px]` for the tester's notice — and the panel could only be collapsed
 * or not. The reference's bottom panel drags from its top edge and has a
 * maximize chevron beside the collapse one, and both matter here for the same
 * reason they matter there: the Pine editor at 380px shows about eighteen
 * lines, and reading a strategy test means giving it the screen for a minute
 * and then giving it back.
 */
const HEIGHT_KEY = "tv.bottomHeight";

/**
 * Which tab was open.
 *
 * TVP8 round two: the panel remembered whether it was collapsed and how tall
 * it was, and not which of its three tabs the user was working in. Somebody
 * halfway through a Pine script reloads and lands on Positions & Orders. The
 * reference remembers; so does every editor this panel is shaped like.
 *
 * Not split by form factor the way the collapsed preference is: a phone and a
 * desktop want different OPENING HEIGHTS, but the tab is what the user is
 * doing, and that does not change with the window.
 */
const TAB_KEY = "tv.bottomTab";

function storedTab(): BottomTab | null {
  const raw = recall(TAB_KEY);
  return raw === "trading" || raw === "tester" || raw === "pine" ? raw : null;
}
const MIN_HEIGHT = 140;
const DEFAULT_HEIGHT = 380;
/** Never take the whole window: the chart must stay legible behind it. */
const MAX_HEIGHT_FRACTION = 0.8;
/**
 * R24: the chart height a maximized or dragged dock always leaves.
 *
 * 80 % of a 900px window left the chart a ~100px strip in which the status
 * line, the quote row and the indicator legends piled on top of each other —
 * the expanded report must sit beside a MEANINGFUL chart (owner gate F), with
 * no chart-control overlap (gate C). The toolbar, range row and tab strip are
 * part of what the window must also hold, hence the allowance.
 */
const MIN_CHART_LEFT = 260;
const CHROME_ALLOWANCE = 120;
/** The tallest the dock may be in this window. */
export function dockCap(windowHeight: number): number {
  return Math.max(MIN_HEIGHT, Math.min(Math.round(windowHeight * MAX_HEIGHT_FRACTION),
    windowHeight - MIN_CHART_LEFT - CHROME_ALLOWANCE));
}

/**
 * R25: the height MAXIMIZE gives the dock. Maximize is the reader asking for
 * the report (the owner: "resizable, collapsible, maximizable"): the dock
 * takes the window and leaves the chart a strip that still shows its status
 * line and price axis — about the reference's maximized tester. A dragged
 * height keeps `dockCap` (a dock and a meaningful chart side by side).
 */
const MAXIMIZED_CHART_LEFT = 150;
export function maximizedHeight(windowHeight: number): number {
  return Math.max(dockCap(windowHeight), windowHeight - MAXIMIZED_CHART_LEFT - CHROME_ALLOWANCE);
}

/**
 * R24 F: a first open (no height the user dragged to) gives the dock about
 * half the window — the owner read the tester at 380px as a cramped form
 * under the chart — never under the old 380 nor over 600, so the chart keeps
 * the other half. A dragged height is the user's and is kept as before.
 */
function defaultHeight(): number {
  if (typeof window === "undefined") return DEFAULT_HEIGHT;
  /*
   * R25 C4 review: a first open is modest (~40 %, 300–420 px) — 65 % of the
   * window to say "No result yet" was too much. When a report appears and the
   * reader has not sized the dock, it grows to `reportHeight` (below).
   */
  return Math.max(300, Math.min(420, Math.round(window.innerHeight * 0.4), dockCap(window.innerHeight)));
}

/** The room a shown report gets while the reader has not sized the dock: ~58 %, 380–640 px. */
function reportHeight(): number {
  return Math.max(DEFAULT_HEIGHT, Math.min(640, Math.round(window.innerHeight * 0.58), dockCap(window.innerHeight)));
}

function storedHeight(): number {
  try {
    const raw = recall(HEIGHT_KEY);
    const parsed = raw === null ? NaN : Number(raw);
    const h = Number.isFinite(parsed) && parsed >= MIN_HEIGHT ? parsed : defaultHeight();
    // A height saved in a taller window must still leave this one a usable chart.
    return Math.min(h, dockCap(window.innerHeight));
  } catch { return defaultHeight(); }
}

export interface ChartBottomPanelProps {
  /** The focused pane's instrument and resolution. */
  symbol: string;
  interval: Resolution;
  /** OWNER17 CH-01: the focused stock/ETF pane's series (undefined on other markets). */
  chartAdjustment?: EquityAdjustment;
  replayActive: boolean;

  strategies: Strategy[];
  strategy: Strategy | null;
  onStrategyChange: (key: string) => void;
  onOpenSettings: (pine?: { name: string }) => void;
  /**
   * R24 E: a strategy picked in the Indicators dialog. A new nonce opens the
   * Strategy Tester on it (it selects; nothing runs until Run backtest).
   */
  testerRequest?: { pick: TesterPick; nonce: number } | null;
  properties: StrategyProperties;
  params: StrategyParams;
  requestedRange: { start: string; end: string; nonce: number; run?: boolean } | null;
  onTrades: (trades: Trade[]) => void;
  onOpenTrade: (trade: OpenTrade | null) => void;
  /** R20-03A: scroll the focused pane to a trade (the tester's trade list). */
  onJumpTo?: (timeMs: number) => void;
  /** R25: the trade inspected in the Strategy Tester (null: none), for the chart to mark. */
  onInspectTrade?: (trade: Trade | null) => void;
  /** R25: the engine strategy list could not be read after retries; Retry asks again. */
  strategiesFailed?: boolean;
  onRetryStrategies?: () => void;
  /** R25: the tester's label for the trades the chart draws. */
  onTesterLabel?: (label: string | null) => void;

  /** Pine run window, which follows the workspace replay horizon. */
  startTime: string;
  endTime: string;
  /** Applied studies on the focused pane. */
  indicatorCount: number;
  onOpenIndicators: () => void;
  openScript: PineScript | null;
  /**
   * FG-04: a counter the page bumps to toggle this drawer from the keyboard.
   *
   * A signal rather than a boolean, for the same reason `openScript` is a
   * value rather than a callback: the panel owns whether it is open, and the
   * page is asking rather than telling. Lifting `collapsed` to the page would
   * move a preference this component persists, measures and restores.
   */
  toggleSignal: number;
  /** R25 C4: open the dock on one view (command search); a new nonce per ask. */
  openRequest?: { view: "trading" | "tester" | "pine"; nonce: number } | null;
  openParams: PineParams | undefined;
  /** PINEOPT-01 "Backtest these": run the opened script once its values are in the editor. */
  openRun?: boolean;
  /** That run's dates and strategy properties: the search's (review L6). */
  openRunWith?: { window?: { startTime: string; endTime: string }; settings?: PineRunSettings } | null;
  onOpenScriptConsumed: () => void;
  onApplyToChart: (payload: { name: string; source: string; params: PineParams }) => void;
  editingApplied: boolean;

  /** Positions and orders, from the same read the ticket uses. Read-only here. */
  manualState: ManualTradingState | null;
  /** When `manualState` was last read successfully; null until a first read. */
  manualReadAt: number | null;
  manualUnavailable: string | null;
  /** The instrument the ticket points at (the focused pane, unless pinned). */
  tradingSymbol: string;
  onOpenTicket: () => void;
  /**
   * OWNER17 ACCT-C: a KNOWN signed-in account — Positions & Orders shows its
   * own. False only while the session is still being read or could not be
   * read. OWNER17:ACCT-A: the Strategy Tester is every account's.
   */
  canTrade: boolean;
}

export type BottomTab = "trading" | "tester" | "pine";

const TABS = [["trading", "Positions & Orders"], ["tester", "Strategy Tester"], ["pine", "Pine Editor"]] as const;
/** R23 G1: narrow screens show a one-word label (the full name stays in the accessible name and tooltip). */
const SHORT: Record<(typeof TABS)[number][0], string> = { trading: "Positions", tester: "Tester", pine: "Editor" };
const TabLabel = ({ id, label }: { id: (typeof TABS)[number][0]; label: string }) => (
  <><span className="sm:hidden" data-tab-short>{SHORT[id]}</span><span className="hidden sm:inline" data-tab-full>{label}</span></>
);

/**
 * The tab actually shown. A stored or defaulted Positions & Orders tab falls
 * back to the Strategy Tester for an ordinary account (as an install without
 * manual trading opens on it) without being overwritten, so nothing about the
 * stored choice has to be migrated and an ordinary account never lands on a
 * refusal.
 */
function shownTab(tab: BottomTab, canTrade: boolean): BottomTab {
  // OWNER17:ACCT-A: the Strategy Tester is every account's. OWNER17:ACCT-C: Positions & Orders
  // is every signed-in account's own; only while the session is unknown does it fall back to the tester.
  return tab === "trading" && !canTrade ? "tester" : tab;
}

export function ChartBottomPanel(props: ChartBottomPanelProps) {
  /*
   * "trading" until the stored choice is read, because `storedTab` touches
   * `window` and the server renders this too. The restore is an effect below,
   * beside the height and collapsed ones.
   */
  const [tab, setTab] = useState<BottomTab>("trading");
  /** Collapsed to just its tab strip, so the chart gets the full height. */
  const [collapsed, setCollapsed] = useState(false);
  const [height, setHeight] = useState(DEFAULT_HEIGHT);
  /** The height to restore to when maximize is turned off. */
  const [restoreHeight, setRestoreHeight] = useState<number | null>(null);
  const maximized = restoreHeight !== null;
  const hydrated = useHydrated();
  /** Once the user has picked a tab, no default moves it. */
  const userChoseTab = useRef(false);
  /*
   * R23 V4: the editor stays mounted once opened — hidden, not unmounted, when
   * another tab is shown or the dock is collapsed — so an unsaved script, its
   * undo history and the caret survive switching views. Hidden, it receives
   * no keystrokes, so it does not compile on anything.
   */
  const [pineOpened, setPineOpened] = useState(false);
  /*
   * R25 C4: the Strategy Tester stays mounted once opened — hidden, not
   * unmounted, when the dock closes or another view shows — so a chart-only
   * Pine run, the selected view and trade, and a run being polled survive
   * closing the dock (the server keeps stored runs either way).
   */
  const [testerOpened, setTesterOpened] = useState(false);
  /** The editor holds changes that are not saved (marked on its tab and in the dock). */
  const [pineDirty, setPineDirty] = useState(false);
  useEffect(() => { if (!collapsed && shownTab(tab, props.canTrade) === "pine") setPineOpened(true); }, [collapsed, tab, props.canTrade]);
  useEffect(() => { if (!collapsed && shownTab(tab, props.canTrade) === "tester") setTesterOpened(true); }, [collapsed, tab, props.canTrade]);

  /*
   * The default tab is decided once the first read has an answer. A failure
   * before any success ("unavailable": no state, only a reason) means
   * Positions & Orders would be a notice and nothing else, so the drawer
   * moves to the nearest working tab. Once a read has succeeded the tab can
   * function, even if a later read fails — the strip then says the state is
   * retained. It never moves back on its own: a tab changing under a user is
   * worse than one click.
   */
  const { manualState, manualUnavailable } = props;
  useEffect(() => {
    if (userChoseTab.current || tradingStateFreshness(manualState, manualUnavailable) !== "unavailable") return;
    setTab((current) => (current === "trading" ? "tester" : current));
  }, [manualState, manualUnavailable]);

  /*
   * The stored tab, restored WITHOUT claiming the user just chose it — so the
   * availability rule above still gets to move a stored "trading" to the
   * tester when there is no trading state to show. A stored "pine" it leaves
   * alone, which is the whole point.
   */
  useEffect(() => {
    const stored = storedTab();
    if (stored) setTab(stored);
  }, []);

  // Persisted whenever it changes, including the programmatic move that opens
  // a script in the editor: that is where the user now is.
  const tabRestored = useRef(false);
  useEffect(() => {
    if (!tabRestored.current) { tabRestored.current = true; return; }
    remember(TAB_KEY, tab);
  }, [tab]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const stored = recall(bottomKey());
    /*
     * Default closed on every form factor, not only on phones. The panel opens
     * on an empty placeholder that says "hit Run backtest", and it was taking
     * ~40% of the workspace to say it — on a chart-first product that is the
     * most expensive blank space on the screen. The tab strip stays visible as
     * the handle, and once a user opens it the preference is theirs.
     */
    setCollapsed(stored === null ? true : stored === "1");
  }, []);

  /**
   * Persist on the user's action rather than in an effect on the value.
   * An effect keyed to `collapsed` runs in the same commit as the restore
   * effect, before the restored state has been applied, so it writes the
   * initial `false` straight back over the stored preference.
   */
  useEffect(() => { setHeight(storedHeight()); }, []);
  /** R25: the reader's own size (a drag / keys) is theirs; until then a report may claim more room once. */
  const onReportShown = useCallback(() => {
    if (recall(HEIGHT_KEY) !== null || restoreHeight !== null) return;
    setHeight((h) => Math.max(h, reportHeight()));
  }, [restoreHeight]);

  /*
   * Drag the top edge. Pointer events rather than mouse, so this works on a
   * tablet — the same gap `DrawingCanvas` had.
   */
  const dragFrom = useRef<{ y: number; height: number } | null>(null);
  const onResizeStart = useCallback((event: React.PointerEvent) => {
    event.preventDefault();
    (event.target as Element).setPointerCapture?.(event.pointerId);
    dragFrom.current = { y: event.clientY, height };
    setRestoreHeight(null);   // dragging is an explicit height; un-maximize
  }, [height]);

  const onResizeMove = useCallback((event: React.PointerEvent) => {
    const from = dragFrom.current;
    if (!from) return;
    // Dragging UP makes it taller, which is why the delta is inverted.
    const next = Math.round(from.height + (from.y - event.clientY));
    const cap = dockCap(window.innerHeight);
    setHeight(Math.max(MIN_HEIGHT, Math.min(cap, next)));
  }, []);

  const onResizeEnd = useCallback(() => {
    if (!dragFrom.current) return;
    dragFrom.current = null;
    remember(HEIGHT_KEY, String(height));
  }, [height]);

  const toggleMaximized = useCallback(() => {
    setCollapsed(false);
    setRestoreHeight((current) => {
      if (current !== null) { setHeight(current); return null; }
      const kept = height;
      setHeight(maximizedHeight(window.innerHeight));
      return kept;
    });
  }, [height]);

  const toggleBottom = useCallback(() => {
    setCollapsed((v) => {
      const next = !v;
      remember(bottomKey(), next ? "1" : "0");
      return next;
    });
  }, []);

  /*
   * Handing the editor a script IS the request to look at it — from the
   * library list, and from "edit" on an applied study. The page used to open
   * the panel itself at both call sites, which is one place too many for a
   * rule about this drawer.
   */
  /*
   * R24 F: the editor's "Report in Strategy Tester" asks the same way the
   * Indicators dialog does; the newer of the two asks is the tester's.
   */
  const [editorPick, setEditorPick] = useState<{ pick: TesterPick; nonce: number } | null>(null);
  const testerRequest = [props.testerRequest ?? null, editorPick]
    .reduce<{ pick: TesterPick; nonce: number } | null>((a, b) => (b && (!a || b.nonce > a.nonce) ? b : a), null);
  useEffect(() => {
    if (!testerRequest) return;
    userChoseTab.current = true;
    setTab("tester");
    setCollapsed(false);
    remember(bottomKey(), "0");
  }, [testerRequest]);

  const { openScript } = props;
  useEffect(() => {
    if (!openScript) return;
    setTab("pine");
    setCollapsed(false);
  }, [openScript]);

  /*
   * FG-04: the keyboard's way in and out.
   *
   * Guarded on the first value so mounting is not itself a toggle — the signal
   * starts at 0 and every press increments it.
   */
  const openNonce = props.openRequest?.nonce;
  useEffect(() => {
    const ask = props.openRequest;
    if (!ask) return;
    userChoseTab.current = true;
    setTab(ask.view);
    setCollapsed(false);
    remember(bottomKey(), "0");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openNonce]);
  const { toggleSignal } = props;
  const lastSignal = useRef(toggleSignal);
  useEffect(() => {
    if (lastSignal.current === toggleSignal) return;
    lastSignal.current = toggleSignal;
    toggleBottom();
  }, [toggleSignal, toggleBottom]);

  /*
   * ── FG-04: closed means closed ────────────────────────────────────────────
   *
   * The tab strip rendered whether or not the panel was open, so the product
   * carried TWO stacked grey bars under every chart — a 31px range row and a
   * 34px tab row, 65px together — where the reference carries one 38px strip.
   * Read directly off a signed-in TradingView at 1440×900 with its panel
   * closed: `.layout__area--bottom` measures 0, and not one panel tab is on
   * screen.
   *
   * It could not simply be hidden before now, because it was the ONLY way
   * back: no shortcut, no palette row, no toolbar control. Hiding it would
   * have traded 27 pixels of chrome for stranding anyone who closed it. The
   * `b` binding — one line, which the palette and the shortcuts sheet both
   * read out of the same table — is what makes closing it survivable.
   *
   * Every hook above this line runs either way, `toggleSignal` included, so a
   * collapsed panel still hears the key that brings it back.
   */
  const shown = shownTab(tab, props.canTrade);
  const visibleTabs = TABS.filter(([id]) => shownTab(id, props.canTrade) === id);
  const pineLive = pineOpened || (!collapsed && shown === "pine");
  const pineBody = pineLive && (
    // TVP8: the dragged height, not a literal 380. Hidden (not unmounted) while another view is shown.
    <div style={{ height }} hidden={collapsed || shown !== "pine"} data-pine-body="">
      <PineEditor
        symbol={props.symbol}
        chartAdjustment={props.chartAdjustment}
        timeframe={props.interval}
        startTime={props.startTime}
        endTime={props.endTime}
        appliedCount={props.indicatorCount}
        openScript={props.openScript}
        openParams={props.openParams}
        openRun={props.openRun}
        openRunWith={props.openRunWith}
        onOpenScriptConsumed={props.onOpenScriptConsumed}
        onApplyToChart={props.onApplyToChart}
        editingApplied={props.editingApplied}
        onDirtyChange={setPineDirty}
        onTestInTester={(id) => setEditorPick({ pick: { kind: "pine", id }, nonce: Date.now() })}
      />
    </div>
  );

  /*
   * ── R23 D6: the dock bar ──────────────────────────────────────────────────
   *
   * FG-04 removed the collapsed tab strip because it doubled the chart's
   * bottom chrome, which left the ⇧⌥P chord and the account menu as the only
   * ways in. The owner's R23 brief asks for the opposite trade: a compact,
   * discoverable dock a user finds without knowing a shortcut. So a collapsed
   * panel is ONE 28px row — the three views as plain buttons (not tabs: no
   * view is showing) and the chord in their tooltips — and nothing else.
   */
  /*
   * R25 C4 (owner: "should not permanently occupy screen space"): a closed
   * dock takes NO height. Its handle floats over the chart's bottom edge —
   * the three views and the expand chevron in one small pill, centred, so the
   * workstation stays one click (or tap) away; ⇧⌥P, the product menu and
   * the command palette ("Workstation dock", and "Open Strategy Tester / Pine Editor / Positions & Orders") open it too.
   */
  /*
   * R25 final review: the floating pill sat over the range row's 5Y / All at
   * 1280. The entry now lives IN that row, after the range controls — the
   * chart marks the place ([data-dock-slot], one per workspace) and the pill
   * is portalled there. Re-found while closed (a pane remount replaces it).
   */
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  useEffect(() => {
    if (!collapsed) return;
    const find = (): void => {
      const el = document.querySelector<HTMLElement>("[data-dock-slot]");
      setSlot((prev) => (prev === el ? prev : el));
    };
    find();
    const timer = window.setInterval(find, 1000);
    return () => window.clearInterval(timer);
  }, [collapsed]);
  const inRow = slot !== null && slot.isConnected;

  const dockBar = collapsed && (<>
        {/*
          Phones — and any width whose pane shows no range row to sit in — one 36 px button at the
          plot's bottom-right, above the time axis and left of the price scale (a floating pill
          covered the axis labels and, at 1280, the 5Y / All buttons); it reopens the last view.
          The named views stay reachable by keyboard / screen reader in the (visually hidden) toolbar.
        */}
        <button type="button" onClick={toggleBottom} aria-label={`Open the workstation (${(visibleTabs.find(([id]) => id === shown) ?? visibleTabs[0])?.[1] ?? "dock"})`}
          title="Open the workstation: Positions & Orders, Strategy Tester, Pine Editor (⇧⌥P)" data-dock-handle-phone=""
          className={`absolute bottom-full right-[84px] z-20 mb-9 flex h-9 w-9 items-center justify-center rounded-md border border-border bg-surface/90 text-ink-muted shadow-sm backdrop-blur-sm ${inRow ? "sm:hidden" : ""}`}>
          <svg width="16" height="16" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
            <rect x="2.5" y="3" width="13" height="12" rx="1.5" /><path d="M2.5 10.5h13M6 7l3-2.5L12 7" />
          </svg>
        </button>
        {(() => {
          const pill = (
            <div role="toolbar" aria-label="Chart workspace dock" data-dock-handle={inRow ? "row" : "float"}
              className={inRow
                ? "flex h-[28px] items-center gap-0.5 rounded-md border border-border px-0.5 max-sm:hidden"
                : "sr-only"}>
          {visibleTabs.map(([id, label]) => (
            <button key={id} type="button"
              onClick={() => { userChoseTab.current = true; setTab(id); setCollapsed(false); remember(bottomKey(), "0"); }}
              title={`Open ${label} (⇧⌥P toggles the panel)`}
              aria-label={`Open ${label}${id === "pine" && pineDirty ? " (unsaved changes)" : ""}`}
              className="tvc-control flex h-6 items-center gap-1 whitespace-nowrap rounded px-2 text-xs text-ink-muted hover:text-ink">
              <TabLabel id={id} label={label} />
              {id === "pine" && pineDirty && <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-warn" />}
            </button>
          ))}
          <button type="button" onClick={toggleBottom} title="Expand panel" aria-label="Expand panel"
            className="ml-auto flex h-6 w-6 items-center justify-center rounded text-ink-faint hover:bg-state-hover hover:text-ink">
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4"><path d="M6 15l6-6 6 6" /></svg>
          </button>
            </div>
          );
          return inRow && slot ? createPortal(pill, slot) : pill;
        })()}
  </>);

  /*
   * One tree for both states, the editor always in the same last slot: a
   * collapsed dock and an open panel differ only in which children are null,
   * so React never remounts the editor (and its unsaved work) on a toggle.
   */
  return (
    <div className={`relative shrink-0 bg-surface ${collapsed ? "" : "border-t border-border"}`} data-dock={collapsed ? "collapsed" : "open"}>
      {dockBar}
      {/*
        TVP8: the drag handle, on the panel's own top edge as the reference
        has it. `separator` with an orientation and a value is what makes it
        legible to a screen reader and operable from the keyboard; a bare
        `cursor-ns-resize` div is neither.
      */}
      {!collapsed && (
        <div
          role="separator"
          aria-orientation="horizontal"
          aria-label="Resize the bottom panel"
          aria-valuenow={height}
          aria-valuemin={MIN_HEIGHT}
          tabIndex={0}
          onPointerDown={onResizeStart}
          onPointerMove={onResizeMove}
          onPointerUp={onResizeEnd}
          onPointerCancel={onResizeEnd}
          onKeyDown={(e) => {
            const step = e.shiftKey ? 80 : 16;
            if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
            e.preventDefault();
            const cap = dockCap(window.innerHeight);
            setRestoreHeight(null);
            setHeight((current) => {
              const next = Math.max(MIN_HEIGHT,
                Math.min(cap, current + (e.key === "ArrowUp" ? step : -step)));
              remember(HEIGHT_KEY, String(next));
              return next;
            });
          }}
          className="h-1.5 cursor-ns-resize bg-transparent transition-colors hover:bg-state-active focus-visible:bg-state-active"
        />
      )}
      {/* R25 (phones): the tabs scroll inside their own strip; maximize / minimize never leave the screen. */}
      {!collapsed && <div className="flex items-center gap-1 border-b border-border px-2">
      <div role="tablist" aria-label="Bottom workstation"
        className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
        {visibleTabs.map(([id, label]) => (
          <button
            key={id}
            role="tab"
            aria-label={label}
            /*
             * TVP7: `role="tab"` and `aria-selected`, and the workstation's own
             * selected chip instead of an accent-blue underline. The two INNER
             * strips in this panel (the tester's result tabs, the trading
             * strip's sub-tabs) already carried tab semantics; the outermost
             * ones — the only three a user meets on load — carried none.
             *
             * This used to end "and were the last accent-blue selection in the
             * shell". They were not: the tester's result tabs, the strategy
             * dialog's tabs and the order-type tabs all kept an accent
             * underline for another two waves, because the rule that was
             * supposed to catch them only matched a ternary written on one
             * line. All three are on this chip now.
             */
            aria-selected={shown === id && !collapsed}
            onClick={() => {
              userChoseTab.current = true;
              // Clicking the active tab while collapsed reopens it, which
              // is what a collapsed tab strip invites you to do.
              if (shown === id) toggleBottom();
              else {
                setTab(id);
                setCollapsed(false);
                remember(bottomKey(), "0");
              }
            }}
            // 22px measured on a phone. The tab strip is also the handle
            // that brings a collapsed panel back, so it has to be pressable
            // with a thumb, not only clickable with a pointer.
            className={`tvc-control flex min-h-[32px] shrink-0 items-center whitespace-nowrap px-2 text-[13px] font-medium ${
              shown === id && !collapsed ? "text-ink" : "text-ink-muted hover:text-ink"
            }`}
          >
            {/* R24 F: never wraps to two lines (`whitespace-nowrap`); the strip scrolls if it must. R25: a short label on a phone (the full one is the accessible name). */}
            <TabLabel id={id} label={label} />
            {/* R23 V4: unsaved work in the editor is marked where the user leaves it. */}
            {id === "pine" && pineDirty && (
              <span aria-hidden="true" title="Unsaved changes" className="ml-1.5 h-1.5 w-1.5 rounded-full bg-warn" />
            )}
          </button>
        ))}
      </div>
        <div className="ml-auto flex shrink-0 items-center gap-3">
          {props.indicatorCount > 0 && (
            <button
              onClick={props.onOpenIndicators}
              className="flex items-center gap-2 whitespace-nowrap text-[11px] text-ink-faint hover:text-ink max-lg:hidden"
            >
              <span className="h-1.5 w-1.5 rounded-full bg-accent" />
              {props.indicatorCount} indicator{props.indicatorCount === 1 ? "" : "s"}<span className="hidden lg:inline"> on this chart</span>
            </button>
          )}
          {/* TVP8: maximize, beside collapse, as the reference pairs them. */}
          {!collapsed && (
            <button
              onClick={toggleMaximized}
              title={maximized ? "Restore panel" : "Maximize panel"}
              aria-label={maximized ? "Restore panel" : "Maximize panel"}
              aria-pressed={maximized}
              className="flex h-7 w-7 items-center justify-center rounded text-ink-faint hover:bg-state-hover hover:text-ink"
            >
              {/* R24: the reference's corner glyphs — outward to maximize, inward to restore. */}
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
                {maximized
                  ? <path d="M6 2v4H2M10 14v-4h4" />
                  : <path d="M2 6V2h4M14 10v4h-4" />}
              </svg>
            </button>
          )}
          <button
            onClick={toggleBottom}
            title={collapsed ? "Expand panel" : "Minimize panel"}
            aria-label={collapsed ? "Expand panel" : "Minimize panel"}
            // 20x20 measured below the 24x24 minimum a pointer target
            // needs, and it is the control that hides the panel covering
            // the chart — the one a phone user reaches for most.
            className="flex h-7 w-7 items-center justify-center rounded text-ink-faint hover:bg-state-hover hover:text-ink"
          >
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4">
              {/* R24: minimize is the reference's bar; a collapsed dock opens with the chevron. */}
              {collapsed ? <path d="M6 15l6-6 6 6" /> : <path d="M6 18h12" />}
            </svg>
          </button>
        </div>
      </div>}
      {/* The tester and Positions unmount when not shown; the editor is kept
          (hidden) once opened, so unsaved work survives a view switch (R23 V4). */}
      {/* R24: the dock's body is built from browser state only — rendered once hydrated (lib/useHydrated). */}
      {collapsed || !hydrated ? null : shown === "trading" ? (
        <TradingStateStrip
          state={props.manualState}
          readAt={props.manualReadAt}
          symbol={props.tradingSymbol}
          onOpenTicket={props.onOpenTicket}
          unavailable={props.manualUnavailable}
        />
      ) : shown === "tester" && props.replayActive ? (
        <div style={{ height: Math.min(height, 180) }}
          className="flex items-center justify-center px-6 text-center text-sm text-ink-muted">
          Strategy Tester is unavailable during Bar Replay. Exit Replay to run a full-range strategy test.
        </div>
      ) : null}
      {hydrated && testerOpened && !props.replayActive && (
        <div hidden={collapsed || shown !== "tester"} data-tester-body-host="">
        <StrategyTester
          symbol={props.symbol}
          chartAdjustment={props.chartAdjustment}
          timeframe={props.interval}
          strategies={props.strategies}
          strategy={props.strategy}
          onStrategyChange={props.onStrategyChange}
          onOpenSettings={props.onOpenSettings}
          pickRequest={testerRequest}
          properties={props.properties}
          params={props.params}
          requestedRange={props.requestedRange}
          onTrades={props.onTrades}
          onOpenTrade={props.onOpenTrade}
          // R20-03A: a result fills the dragged / maximized height, like the editor.
          height={height}
          {...(props.onJumpTo ? { onJumpTo: props.onJumpTo } : {})}
          {...(props.onInspectTrade ? { onInspectTrade: props.onInspectTrade } : {})}
          strategiesFailed={props.strategiesFailed ?? false}
          {...(props.onRetryStrategies ? { onRetryStrategies: props.onRetryStrategies } : {})}
          {...(props.onTesterLabel ? { onTesterLabel: props.onTesterLabel } : {})}
          onReportShown={onReportShown}
        />
        </div>
      )}
      {pineBody}
    </div>
  );
}
