/**
 * Everything on the workstation that can be reached by typing its name.
 *
 * ── Why this exists ────────────────────────────────────────────────────────
 *
 * TVP8: the reference has a command palette, and the previous campaign's
 * ledger recorded it as not-applicable. It is applicable — it is the magnifier
 * beside the chart-settings gear, it opens a dialog titled "Search tool or
 * function", it prompts "Type to search for drawings, functions and settings",
 * and its rows carry a favourite star on the left and the tool's keyboard
 * shortcut on the right.
 *
 * It matters more here than it would in a smaller product. There are 87
 * drawing tools behind eight flyouts, 57 built-in studies behind a browser
 * with its own search, 21 chart types behind one menu, and about forty
 * keyboard actions. Knowing that Fib wedge exists is not the same as knowing
 * which of eight flyouts it is in, and the palette is the answer to that for
 * every one of those at once.
 *
 * ── What this file is, and is not ──────────────────────────────────────────
 *
 * It is the INDEX, not the dialog: pure, no React, no chart. The dialog
 * renders what `buildCommands` returns and calls `run`. That split is what
 * lets the ranking be tested directly — ranking is the whole of whether a
 * palette is useful, and it is untestable through a rendered list.
 */

import { CHART_TYPES, type ChartType } from "./chartType";
import { NATIVE_STUDIES } from "./native/catalog";
import { BINDINGS, type Binding, type ShortcutAction } from "./shortcuts";
import type { DrawingTool } from "./drawings";
import { CANDLESTICK_PATTERNS, CHART_PATTERNS, type PatternKind } from "./patternLibrary";

export type CommandKind = "drawing" | "indicator" | "pattern" | "chartType" | "action" | "navigate" | "dock" | "view";

/** R25 OR-A: one instrument view the focused listing has (from the analysis registry), openable by name. */
export interface CommandViewLike {
  id: string;
  label: string;
  /** "Fundamentals" / "Analysis" / "Chart" — searchable. */
  group: string;
  /** Other words for it (the view's former name, its purpose). */
  keywords?: readonly string[];
}

/** R25 C4: the workstation dock's views, each openable by name from the palette. */
export type DockView = "trading" | "tester" | "pine";

export interface Command {
  /** Stable across sessions: it is the favourites key. */
  id: string;
  /**
   * Where this sits in the registry it came from — the rail's flyout order,
   * the study catalogue's order, the chart-type menu's order.
   *
   * It is the tie-break, and it is the curated one. Breaking ties on label
   * LENGTH looked reasonable and was wrong the first time it met real data:
   * typing "fib" put Fib wedge above Fib retracement, because "Fib wedge" is
   * six characters shorter. The reference's own palette answers "fib" with
   * Fib retracement first, which is the order its menu has always had — that
   * order is somebody's judgement about which of ten Fibonacci tools people
   * actually reach for, and there is no reason to discard it here.
   */
  order: number;
  kind: CommandKind;
  label: string;
  /** The section heading this sits under. */
  group: string;
  /** Other words that should find it — an alias, a category, an abbreviation. */
  keywords?: readonly string[];
  /** Rendered right-aligned, as the reference does. */
  shortcut?: string;
  /** R23 S3: the rail's own glyph name, for a drawing tool. */
  icon?: string;
}

export interface CommandContext {
  /** A Replay session is running, so its step and play commands can act. */
  replayActive: boolean;
  /** A drawing is selected, so the commands that act on one can act. */
  drawingSelected: boolean;
}

export interface CommandHandlers {
  drawing: (tool: DrawingTool) => void;
  indicator: (studyId: string) => void;
  /**
   * Switch one pattern on for the focused pane — the same per-pane state the
   * chart's right-click pattern rows use. Optional: without it a pattern
   * command opens the Indicators dialog instead, which is where patterns live.
   */
  pattern?: (kind: PatternKind, patternId: string) => void;
  chartType: (type: ChartType) => void;
  action: (action: ShortcutAction) => void;
  /** R23 S3: open another page of the product (its own route guards apply there). */
  navigate?: (href: string) => void;
  /** R25 C4: open the workstation dock on one view. Without it, the dock toggle runs. */
  dock?: (view: DockView) => void;
  /** R25 OR-A: switch the chart area to one instrument view (Chart, Technicals, Seasonals, …). */
  view?: (id: string) => void;
}

/** How one binding is written on a key cap. Mirrors `ShortcutsSheet`. */
function keyCap(binding: Binding, mac: boolean): string {
  const parts: string[] = [];
  if (binding.mod) parts.push(mac ? "⌘" : "Ctrl");
  if (binding.alt) parts.push(mac ? "⌥" : "Alt");
  if (binding.shift) parts.push(mac ? "⇧" : "Shift");
  parts.push(binding.key.length === 1 ? binding.key.toUpperCase() : binding.key);
  return parts.join(mac ? "" : "+");
}

/** One row of the rail, as much of it as the index needs. */
export interface CommandToolLike {
  tool: string;
  label: string;
  /** The rail's glyph name. */
  icon?: string;
  /** "Click points, double-click to finish" — searchable, never the name. */
  hint?: string;
}

/**
 * A rail group, in either shape.
 *
 * TVP8 round three gave the rail SECTIONS — the reference's own "Lines",
 * "Channels", "Pitchforks" — so a group's tools are one level deeper than they
 * were. Both are accepted rather than one, because this module is the seam
 * between a pure index and a React component, and a seam that only speaks the
 * newest shape makes every test of the index carry the component's current
 * nesting.
 */
export interface CommandGroupLike {
  id: string;
  /** The rail's heading for the group ("Cursors") — names a tool whose label another group also uses. */
  title?: string;
  tools?: readonly CommandToolLike[];
  sections?: readonly { heading?: string; tools: readonly CommandToolLike[] }[];
}

const toolsOf = (group: CommandGroupLike): readonly CommandToolLike[] =>
  group.sections ? group.sections.flatMap((section) => [...section.tools]) : group.tools ?? [];

/**
 * The whole index.
 *
 * `drawingGroups` is passed in rather than imported so this stays free of
 * React — `DrawingToolbar` owns the rail's taxonomy and exports it, and a
 * module that imported a `.tsx` could not be unit-tested without a DOM.
 */
/**
 * R23 S3: other words people type for a tool or an action — the reference's
 * names and common shorthand — so "crosshair", "hline", "fibonacci" or
 * "screenshot" find the real thing. Only words that name the SAME action.
 */
const ALIASES: Readonly<Record<string, readonly string[]>> = {
  "drawing:cursor": ["crosshair", "cross cursor", "pointer"],
  "drawing:arrowCursor": ["arrow cursor", "pointer", "select"],
  "drawing:dot": ["dot cursor"],
  "drawing:eraser": ["erase", "delete drawing", "remove drawing"],
  "drawing:trend": ["trend line", "line"],
  "drawing:hline": ["hline", "horizontal level", "support", "resistance", "level"],
  "drawing:hray": ["hray", "horizontal ray"],
  "drawing:vline": ["vline", "vertical"],
  "drawing:crossline": ["cross line", "crosshair line"],
  "drawing:trendAngle": ["angle"],
  "drawing:fib": ["fibonacci", "retracement"],
  "drawing:rect": ["box", "rectangle", "zone"],
  "drawing:text": ["label", "annotation"],
  "drawing:ruler": ["ruler", "measure", "distance"],
  "action:snapshot-save": ["screenshot", "image", "export picture"],
  "action:snapshot-copy": ["screenshot", "image", "clipboard"],
  "action:fullscreen": ["full screen", "maximize"],
  "action:toggle-log": ["log", "log scale"],
  "action:replay-toggle": ["replay", "bar replay", "playback"],
  "action:chart-settings": ["settings", "preferences", "properties", "status line", "appearance"],
  "action:shortcuts-sheet": ["keyboard", "hotkeys", "help"],
  "action:go-to-date": ["go to", "jump to date", "date"],
  "action:object-tree": ["objects", "data window", "drawings list"],
  "action:layout-save": ["save", "workspace"],
  "action:layout-copy": ["duplicate", "save as", "workspace"],
  "action:layout-new": ["new workspace"],
  "action:layout-open": ["load", "recent", "workspace", "layouts"],
  "action:layout-download": ["export", "csv", "data", "bars"],
  "action:layout-autosave": ["autosave", "auto save"],
  "action:sync-symbol": ["link", "multi chart"],
  "action:sync-interval": ["timeframe", "link", "multi chart"],
  "action:sync-crosshair": ["link", "multi chart"],
  "action:sync-time": ["scroll", "link", "multi chart"],
  "action:sync-date-range": ["range", "link", "multi chart"],
};

export function buildCommands(
  drawingGroups: readonly CommandGroupLike[],
  mac: boolean,
  context: CommandContext = { replayActive: false, drawingSelected: false },
  /** R23 S3: the product's pages, for the "Pages" group (omit to leave it out). */
  pages: readonly { href: string; label: string; help?: string }[] = [],
  /** R25 OR-A: the focused listing's instrument views (omit to leave the group out). */
  views: readonly CommandViewLike[] = [],
): Command[] {
  const commands: Command[] = [];
  let order = 0;

  /*
   * The keyboard table names some tools by their action rather than their
   * drawing id (`tool:horizontal` selects `hline`). The rail prints those caps;
   * the palette must too, or Horizontal line reads chordless here.
   */
  const TOOL_ACTION: Readonly<Record<string, string>> = {
    hline: "tool:horizontal", vline: "tool:vertical", hray: "tool:horizontal-ray", rect: "tool:rectangle",
  };
  const shortcutForTool = (tool: string): string | undefined =>
    TOOL_ACTION[tool] ? shortcutFor(TOOL_ACTION[tool]!) : undefined;
  const shortcutFor = (action: string): string | undefined => {
    const binding = BINDINGS.find((b) => b.action === action);
    if (!binding || binding.chordless) return undefined;
    return keyCap(binding, mac);
  };

  /*
   * R25 owner review D (no duplicate commands): the rail tells "Arrow" the
   * cursor from "Arrow" the drawing by the menu each sits in; a flat search
   * list has no menu, so it showed two identical "Arrow" rows. A label used by
   * more than one tool is qualified by its group — unless the group's or
   * section's heading already names it (the Arrows section's "Arrow").
   */
  const baseLabel = (tool: CommandToolLike): string => tool.label.split(" — ")[0]!;
  const labelUses = new Map<string, number>();
  for (const group of drawingGroups) for (const tool of toolsOf(group)) {
    labelUses.set(baseLabel(tool), (labelUses.get(baseLabel(tool)) ?? 0) + 1);
  }
  const headingOf = (group: CommandGroupLike, tool: CommandToolLike): string | undefined =>
    group.sections?.find((section) => section.tools.includes(tool))?.heading ?? group.title;
  const drawingLabel = (group: CommandGroupLike, tool: CommandToolLike): string => {
    const base = baseLabel(tool);
    if ((labelUses.get(base) ?? 0) < 2) return base;
    const heading = headingOf(group, tool) ?? group.title;
    if (!heading || heading.toLowerCase().includes(base.toLowerCase())) return base;
    return `${base} — ${group.title ?? heading}`;
  };

  for (const group of drawingGroups) {
    for (const tool of toolsOf(group)) {
      commands.push({
        id: `drawing:${tool.tool}`,
        order: order++,
        kind: "drawing",
        // TVP8 round three: the rail's own labels are now the reference's
        // wording with the "how to use it" half moved to a `hint`, so the
        // split is a safety net for a label that still carries one. The hint
        // stays searchable either way.
        label: drawingLabel(group, tool),
        group: "Drawings",
        keywords: [group.id.replace(/-/g, " "), tool.label, ...(tool.hint ? [tool.hint] : []),
          ...(ALIASES[`drawing:${tool.tool}`] ?? [])],
        shortcut: shortcutFor(`tool:${tool.tool}`) ?? shortcutForTool(tool.tool),
        ...(tool.icon ? { icon: tool.icon } : {}),
      });
    }
  }

  for (const study of NATIVE_STUDIES) {
    commands.push({
      id: `indicator:${study.id}`,
      order: order++,
      kind: "indicator",
      label: study.name,
      group: "Indicators",
      keywords: [...(study.aliases ?? []), study.category],
    });
  }

  /*
   * PATTERNS-01: the 44 candlestick and 16 chart patterns the Screener's
   * detectors mark. They were findable only by right-clicking the chart, so
   * typing "engulfing" here found nothing.
   */
  for (const pattern of [...CANDLESTICK_PATTERNS, ...CHART_PATTERNS]) {
    commands.push({
      id: `pattern:${pattern.kind}:${pattern.id}`,
      order: order++,
      kind: "pattern",
      label: pattern.name,
      group: "Patterns",
      keywords: [
        ...pattern.aliases,
        pattern.kind === "candles" ? "candlestick pattern" : "chart pattern",
      ],
    });
  }

  for (const type of CHART_TYPES) {
    commands.push({
      id: `chartType:${type.value}`,
      order: order++,
      kind: "chartType",
      label: type.label,
      group: "Chart types",
      keywords: ["chart type", type.group],
    });
  }

  /*
   * R25 C4 (owner): the closed dock takes no space, so each of its views is
   * findable by name; the toggle row below (⇧⌥P) stays as it is.
   */
  const dockToggle = shortcutFor("bottom-panel");
  for (const [view, label, words] of [
    ["tester", "Open Strategy Tester", ["backtest", "strategy report", "tester", "dock", "workstation"]],
    ["pine", "Open Pine Editor", ["pine script", "script editor", "code", "dock", "workstation"]],
    ["trading", "Open Positions & Orders", ["positions", "orders", "trading", "dock", "workstation"]],
  ] as const) {
    commands.push({
      id: `dock:${view}`,
      order: order++,
      kind: "dock",
      label,
      group: "Workstation",
      keywords: [...words, ...(dockToggle ? [`toggle ${dockToggle}`] : [])],
    });
  }

  /*
   * Actions come from `BINDINGS`, which is the table the keyboard handler
   * itself reads. A hand-written list here would advertise commands that do
   * nothing the moment one is renamed — the exact failure `ShortcutsSheet`'s
   * docstring describes and solves the same way.
   *
   * Tool selections are excluded: they are already in the Drawings section
   * above, under the name of the tool rather than "Trend line" twice.
   */
  /*
   * TVP8 round two: a palette does not offer what cannot happen.
   *
   * It listed the three Replay steps with no session running — `replayOnly`
   * exists on the binding and the palette ignored it — the drawing commands
   * with nothing selected, and ITSELF, whose row closed the palette and did
   * nothing else. Every one of those is a row that answers a search, gets
   * chosen, and produces silence.
   */
  const DRAWING_ACTIONS = new Set([
    "delete", "clone", "copy", "paste", "bring-forward", "send-backward",
  ]);
  const seen = new Set<string>();
  for (const binding of BINDINGS) {
    if (binding.action.startsWith("tool:")) continue;
    if (binding.action === "command-palette") continue;
    if (binding.replayOnly && !context.replayActive) continue;
    if (DRAWING_ACTIONS.has(binding.action) && !context.drawingSelected) continue;
    if (seen.has(binding.action)) continue;   // two keys, one action
    seen.add(binding.action);
    commands.push({
      id: `action:${binding.action}`,
      order: order++,
      kind: "action",
      label: binding.label,
      group: binding.group,
      keywords: [binding.action.replace(/[:-]/g, " "), ...(ALIASES[`action:${binding.action}`] ?? [])],
      shortcut: binding.chordless ? undefined : keyCap(binding, mac),
    });
  }

  for (const page of pages) {
    commands.push({
      id: `navigate:${page.href}`,
      order: order++,
      kind: "navigate",
      label: page.label,
      group: "Pages",
      keywords: ["go to", "open", "page", page.href.replace(/\//g, " "), ...(page.help ? [page.help] : [])],
    });
  }

  for (const view of views) {
    commands.push({
      id: `view:${view.id}`,
      order: order++,
      kind: "view",
      label: view.label,
      group: "Instrument views",
      keywords: ["view", "open", "instrument", view.group, ...(view.keywords ?? [])],
    });
  }

  return commands;
}

/**
 * Rank one command against a query, or null when it does not match.
 *
 * Higher is better. The ordering this produces is the only thing that makes a
 * palette over 165 commands usable, so it is deliberately explicit rather than
 * a fuzzy-match library's opinion:
 *
 *   4  the label IS the query          "rsi" → Relative Strength Index? no.
 *                                      "macd" → MACD, first, always.
 *   3  the label STARTS with it        "fib" → Fib retracement before
 *                                      Trend-based fib extension.
 *   2  a word in the label starts with it
 *   1  the label contains it anywhere
 *   0  only a keyword matches          an alias or a category
 *
 * Ties break on registry order — see `Command.order`.
 */
export function scoreCommand(command: Command, query: string): number | null {
  const q = query.trim().toLowerCase();
  if (q === "") return 0;
  const label = command.label.toLowerCase();
  if (label === q) return 4;
  /*
   * R25 (finish-1): the label's own acronym is the name a
   * trader types — "rsi" is Relative Strength Index first, not last of five
   * behind every label that merely CONTAINS "rsi" (Stochastic RSI …).
   */
  const acronym = label.replace(/\(.*?\)/g, "").split(/[\s—·/-]+/).filter(Boolean).map((w) => w[0]).join("");
  if (q.length >= 2 && acronym === q) return 3.5;
  if (label.startsWith(q)) return 3;
  if (label.split(/[\s—·/-]+/).some((word) => word.startsWith(q))) return 2;
  if (label.includes(q)) return 1;
  if ((command.keywords ?? []).some((k) => k.toLowerCase().includes(q))) return 0;
  /*
   * R23 S3: several partial words, in any order — "horiz ray", "fib ext".
   * Every word must start a word of the label (2), or appear somewhere in the
   * label or the keywords (0).
   */
  const tokens = q.split(/\s+/).filter(Boolean);
  if (tokens.length > 1) {
    const words = label.split(/[\s—·/-]+/);
    if (tokens.every((t) => words.some((w) => w.startsWith(t)))) return 2;
    const text = `${label} ${(command.keywords ?? []).join(" ").toLowerCase()}`;
    if (tokens.every((t) => text.includes(t))) return 0;
  }
  return null;
}

export interface RankedCommand extends Command { score: number }

/**
 * The commands to show, best first.
 *
 * An empty query returns favourites first and then everything, because an
 * empty palette that says "type to search" and lists nothing makes the user
 * guess what it even covers — the reference lists as you type, and the
 * favourites are what a returning user opened it for.
 */
export function rankCommands(
  commands: readonly Command[], query: string, favourites: readonly string[] = [],
): RankedCommand[] {
  const favourite = new Set(favourites);
  const ranked: RankedCommand[] = [];
  for (const command of commands) {
    const score = scoreCommand(command, query);
    if (score === null) continue;
    ranked.push({ ...command, score: score + (favourite.has(command.id) ? 5 : 0) });
  }
  return ranked.sort((a, b) => b.score - a.score || a.order - b.order);
}

export interface CommandSection { group: string; rows: RankedCommand[] }

/**
 * R23 S3: the result list as SECTIONS — each group once, under its heading.
 *
 * The ranked list interleaved groups whenever scores did, so a search printed
 * `DRAWINGS … INDICATORS … DRAWINGS` with the same heading twice. Now: with no
 * query, the user's favourites first (in the order they starred them), then
 * every group in registry order; with a query, the group holding the best
 * match first, each group's rows best first. `limit` bounds the rows drawn.
 */
/**
 * R25 (3J): what an EMPTY query shows — a short, quiet list, not the registry.
 *
 * The empty palette used to print every group in registry order, so it opened
 * on eighty rows of drawing tools. Now an empty query shows the user's own
 * RECENT commands (newest first, at most `RECENT_LIMIT`), then their
 * FAVOURITES, and only when neither exists yet a handful of SUGGESTED
 * starting points; everything else is one keystroke away.
 */
export const RECENT_LIMIT = 5;
export const SUGGESTED_COMMANDS: readonly string[] = [
  "action:indicators", "action:chart-settings", "drawing:trend", "drawing:hline",
  "action:replay-toggle", "action:shortcuts-sheet",
];
export const COMMAND_RECENTS_KEY = "tv.commandRecents.v1";

/** The recent command ids, newest first. */
export function readCommandRecents(): string[] {
  try {
    const raw = window.localStorage.getItem(COMMAND_RECENTS_KEY);
    const parsed: unknown = raw === null ? [] : JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string").slice(0, RECENT_LIMIT) : [];
  } catch { return []; }
}

/** Record `id` as the most recent command (deduplicated, capped). */
export function recordCommandRecent(id: string): string[] {
  const next = [id, ...readCommandRecents().filter((r) => r !== id)].slice(0, RECENT_LIMIT);
  try { window.localStorage.setItem(COMMAND_RECENTS_KEY, JSON.stringify(next)); }
  catch { /* private window: still works, forgets */ }
  return next;
}

export function sectionCommands(
  ranked: readonly RankedCommand[], query: string, favourites: readonly string[] = [], limit = 80,
  recents: readonly string[] = [],
): CommandSection[] {
  const sections: CommandSection[] = [];
  let budget = limit;
  const take = (group: string, rows: RankedCommand[]) => {
    if (budget <= 0 || rows.length === 0) return;
    const kept = rows.slice(0, budget);
    budget -= kept.length;
    sections.push({ group, rows: kept });
  };
  const blank = query.trim() === "";
  if (blank) {
    const byId = new Map(ranked.map((row) => [row.id, row]));
    const pick = (ids: readonly string[]) =>
      ids.map((id) => byId.get(id)).filter((row): row is RankedCommand => Boolean(row));
    const favouriteSet = new Set(favourites);
    // A favourite is listed once, under Favourites, even when it was also used recently.
    take("Recent", pick(recents.filter((id) => !favouriteSet.has(id)).slice(0, RECENT_LIMIT)));
    take("Favourites", pick(favourites));
    if (sections.length === 0) take("Suggested", pick(SUGGESTED_COMMANDS));
    return sections;
  }
  const groups = new Map<string, RankedCommand[]>();
  for (const row of ranked) {
    const list = groups.get(row.group) ?? [];
    list.push(row);
    groups.set(row.group, list);
  }
  const ordered = [...groups.entries()].map(([group, rows]) => ({
    group,
    rows: [...rows].sort((a, b) => b.score - a.score || a.order - b.order),
  }));
  ordered.sort((a, b) => b.rows[0]!.score - a.rows[0]!.score || a.rows[0]!.order - b.rows[0]!.order);
  for (const { group, rows } of ordered) take(group, rows);
  return sections;
}

/** Dispatch a command to the handler for its kind. */
export function runCommand(command: Command, handlers: CommandHandlers): void {
  const value = command.id.slice(command.id.indexOf(":") + 1);
  if (command.kind === "drawing") handlers.drawing(value as DrawingTool);
  else if (command.kind === "indicator") handlers.indicator(value);
  else if (command.kind === "pattern") {
    const [kind, patternId] = value.split(":") as [PatternKind, string];
    if (handlers.pattern) handlers.pattern(kind, patternId);
    else handlers.action("indicators");
  }
  else if (command.kind === "chartType") handlers.chartType(value as ChartType);
  else if (command.kind === "navigate") handlers.navigate?.(value);
  else if (command.kind === "view") handlers.view?.(value);
  else if (command.kind === "dock") {
    if (handlers.dock) handlers.dock(value as DockView);
    else handlers.action("bottom-panel");
  }
  else handlers.action(value as ShortcutAction);
}
