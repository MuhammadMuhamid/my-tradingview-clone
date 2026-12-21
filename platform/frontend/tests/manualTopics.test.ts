/**
 * R25 §4: the quick guide quotes real control names. Each quoted label is
 * read back from the component that renders it, so renaming a control fails
 * here instead of silently making the manual wrong (as gettingStarted.test.ts
 * does for the reference).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { filterTopics, TOPICS, topicSearchText } from "../app/getting-started/topics";
import { RESEARCH_TABS } from "../components/research/ResearchTabs";

const ROOT = path.join(__dirname, "..");
const read = (rel: string): string => fs.readFileSync(path.join(ROOT, rel), "utf8");
const guide = TOPICS.map(topicSearchText).join(" ");

const QUOTED: ReadonlyArray<[file: string, labels: readonly string[]]> = [
  ["components/report/StrategyReport.tsx", ["\"Overview\"", "\"Performance\"", "\"Trades analysis\"", "\"List of trades\"", "\"Properties\""]],
  ["components/tv/ChartBottomPanel.tsx", ["\"Strategy Tester\"", "\"Pine Editor\"", "\"Positions & Orders\""]],
  ["components/tv/StrategyTester.tsx", ["Run backtest"]],
  ["components/tv/PineEditor.tsx", ["Add to chart"]],
  ["components/tv/TechnicalsPanel.tsx", ["Full analysis"]],
  ["components/tv/WatchlistDetails.tsx", ["title=\"Analysis\""]],
  ["components/analysis/InstrumentViewSwitcher.tsx", ["\"Instrument views\""]],
  ["components/analysis/InstrumentViewHost.tsx", ["Not covered"]],
  ["components/bot/PersonalControlsCard.tsx", ["Pause my new entries…", "Halt all my automation…", "Resume my entries…",
    "Resume my automation…", "Dry run · nothing reaches an exchange", "title=\"Your trading\"", "Edit my limits…", "Save my limits", "Your risk limits",
    "\"Max total exposure\"", "\"Max open trades\"", "\"Daily-loss limit\"", "installation value"]],
  ["components/bot/BotStatusStrip.tsx", ["Dry run (simulated)", "Live orders"]],
  ["app/trading/page.tsx", ["+ New automation", "Paper results", "\"Timeline\""]],
  ["components/DeploymentForm.tsx", ["Created paused", "\"Create automation\""]],
  ["components/DeploymentStatus.tsx", ["\"Activate\""]],
  ["app/stress/page.tsx", ["Find the windows", "Run the strategy through them", "\"Benchmark\""]],
  ["components/research/ComputersPanel.tsx", ["Connect a computer", "Done — I saved the key", "Disconnect now"]],
  ["components/research/OptimizeTab.tsx", ["Values to try for", "Most settings to test"]],
  ["components/BacktestForm.tsx", ["\"Run backtest\""]],
  ["components/AccountSecurity.tsx", ["Two-factor sign-in", "Set up two-factor sign-in", "Send verification email", ">Turn off two-factor<", ">Turn on<", "Download .txt", "I&apos;ve saved them", "New recovery codes", ">Turn off<"]],
  ["app/profile/ConnectedApps.tsx", ["Connected applications", "\"Look only\"", "\"Look and edit my charts\"", "What it may do", "Your connections"]],
  ["components/tv/PushSetup.tsx", ["Notifications on this device", "\"Enable\"", "Test"]],
  ["app/alerts/page.tsx", ["Price alert", "Level alert", "Recently fired"]],
  ["lib/alerts.ts", ["Once per bar close", "Once only"]],
  ["components/tv/MaPanel.tsx", ["+ Price"]],
  ["components/tv/AlertModal.tsx", ["Automate trading on", "Start trading"]],
  ["app/screener/page.tsx", ["More columns", "Shariah-eligible only", "Show all statuses", "Screener service unavailable.", "Shared list · view only"]],
  ["components/scanner/RowDetail.tsx", ["Open Chart", "Create Alert", "Backtest · unavailable"]],
  ["lib/toolbarLayout.ts", ["label: \"Manual order\"", "label: \"Quick search\"", "label: \"Create alert\""]],
  ["components/tv/ShortcutsSheet.tsx", ["⌘K", "Ctrl+K"]],
  ["components/tv/ManualTradingPanel.tsx", ["PAPER / TESTNET ONLY", "Quote amount", "Base quantity", "Limit price",
    "Confirm manual Spot order", "Position to sell", "Sell from wallet (not tied to a position)", "\"Filled\""]],
  ["app/journal/page.tsx", ["\"Source\"", "\"Symbol\"", "\"Summary\"", "Paper evidence",
    "Summary bound reached", "Evidence limits", "INCOMPLETE"]],
  ["app/operations/page.tsx", ["What works for which market", "Signal emission", "Signal controls", "Halt all trading",
    "Resume trading…", "Yes, resume trading", "Live runner"]],
  ["lib/operationsHealth.ts", ["No recent evidence"]],
  ["components/research/RecipeLeaderboards.tsx", ["Held up?", "How these numbers were produced — read before trusting one"]],
  ["components/DeploymentForm.tsx", ["Live — custom bot webhook (real orders)", "Live — 3Commas signal bot (real orders)"]],
  ["components/DeploymentStatus.tsx", ["Confirm: start real orders"]],
  ["lib/shariah.ts", ["\"Needs fresh research (relisted)\"", "\"Not researched\"", "\"Eligible\""]],
  ["lib/tradeEvents.ts", ["Shariah policy", "Operator halt"]],
  ["lib/analysis/workspace.ts", ["\"Technicals\"", "\"Seasonality\"", "\"Financials\"", "\"Network\"", "\"Derivatives\"",
    "\"Ownership\"", "\"Social\"", "\"News\""]],
  ["lib/navigation.ts", ["label: \"Execution Bot\"", "label: \"Automations\"", "label: \"Shariah screening\"",
    "label: \"Backtest\"", "label: \"Optimize\"", "label: \"Stress\"", "label: \"Results\"", "label: \"Computers\""]],
];

test("every control the quick guide quotes is still on screen with that name", () => {
  const missing: string[] = [];
  for (const [file, labels] of QUOTED) {
    const source = read(file);
    for (const label of labels) {
      if (!source.includes(label)) missing.push(`${file}: ${label}`);
      const plain = label.replace(/^(label: )?"|"$/g, "").replace(/^title="|^>|<$/g, "").replace(/&apos;/g, "'")
        .replace(/"$/, "").toLowerCase();
      if (!guide.includes(plain)) missing.push(`guide never says: ${plain}`);
    }
  }
  assert.deepEqual(missing, []);
});

test("the review button is Review BUY / Review SELL", () => {
  assert.ok(read("components/tv/ManualTradingPanel.tsx").includes("Review {side}"));
  assert.ok(guide.includes("review buy or review sell"));
});

test("the Your trading card is on both the Execution Bot page and Operations, as the guide says", () => {
  assert.match(read("components/bot/BotView.tsx"), /<PersonalControlsCard\b/);
  assert.match(read("app/operations/page.tsx"), /<PersonalControlsCard\b/);
  assert.ok(guide.includes("also appears on operations"));
});

test("the dock shortcut the guide gives is the real one (Shift+Alt/Option+P)", () => {
  assert.match(read("lib/shortcuts.ts"), /\{ action: "bottom-panel", key: "p", alt: true, shift: true,/);
  assert.ok(guide.includes("shift+option+p (shift+alt+p on windows)"));
});

test("the chart keys and defaults the guide gives are the real ones (R25 review)", () => {
  // "/" opens Indicators; symbol search opens on any typed letter; only Crosshair sync is on by default.
  assert.match(read("lib/shortcuts.ts"), /\{ action: "indicators", key: "\/",/);
  assert.match(read("lib/shortcuts.ts"), /action: "symbol-search", key: "", chordless: true/);
  assert.match(read("lib/paneSync.ts"), /symbol: false,\s*interval: false,\s*crosshair: true,/);
  assert.ok(guide.includes("just start typing a name") && guide.includes("(or press /)"));
  assert.ok(guide.includes("only the crosshair is synced by default"));
  assert.doesNotMatch(guide, /press \/ \(or click|press \/, type/);
});

test("Research's tabs are the five the guide lists", () => {
  assert.deepEqual([...RESEARCH_TABS], ["backtest", "optimize", "stress", "results", "computers"]);
  assert.ok(guide.includes("backtest, optimize, stress, results and computers"));
});

test("the guide does not repeat claims an R25 accuracy review found untrue", () => {
  // No verdict called FAILED exists (Results says Held up?); Community is never offered; Look only cannot read research.
  assert.doesNotMatch(guide, /failed verdict|or community\b|look only so it can read your charts and research/);
  assert.ok(guide.includes("which is refused while the loss is still at the limit"));
  assert.ok(guide.includes("a pine strategy run from the chart is not stored"));
  // The daily-loss latch holds the Bot only (PersonalControlsCard PERSONAL_LIMITS_NOTE).
  assert.match(read("components/bot/PersonalControlsCard.tsx"), /That latch holds your Bot trading only/);
  assert.ok(guide.includes("holds your bot trading only"));
});

test("THE GUIDE NEVER CALLS AN ASSET PERMISSIBLE, AND KEEPS THE SAFETY STATEMENTS", () => {
  // R25 §5: unknown or incomplete evidence is never labelled permissible; the product's word is Eligible.
  assert.doesNotMatch(guide, /permissible|halal|compliant/);
  assert.ok(guide.includes("selling is never blocked by shariah mode"));
  assert.ok(guide.includes("never treated as eligible"));
  assert.ok(guide.includes("it is not a religious ruling"));
  assert.ok(guide.includes("paper is not live"));
  assert.ok(guide.includes("never resubmit"));
  assert.ok(guide.includes("can never place orders, see exchange keys"));
  assert.ok(guide.includes("spot only"));
});

test("every topic has the full progressive-disclosure shape and a unique anchor", () => {
  const ids = new Set<string>();
  for (const t of TOPICS) {
    assert.ok(!ids.has(t.id), `duplicate ${t.id}`);
    ids.add(t.id);
    assert.ok(t.what.length > 0 && t.steps.length >= 2 && t.example && t.more.length && t.advanced.length && t.links.length,
      `${t.id} is missing part of its shape`);
  }
  for (const required of ["chart", "indicators", "strategies", "tester", "backtest", "optimize", "stress",
    "computers", "automations", "bot", "risk", "shariah", "analysis", "profile", "mcp", "alerts", "screener", "manual-order", "journal", "operations"]) {
    assert.ok(ids.has(`guide-${required}`), `no ${required} topic`);
  }
});

test("search is word-by-word and case-insensitive", () => {
  assert.equal(filterTopics(TOPICS, "").length, TOPICS.length);
  assert.deepEqual(filterTopics(TOPICS, "DAILY-LOSS rolling").map((t) => t.id), ["guide-risk"]);
  assert.equal(filterTopics(TOPICS, "no-such-word-anywhere").length, 0);
});

/**
 * The long reference quotes about 230 control and status words as <C>…</C>.
 * R25 found a dozen that no longer existed anywhere on screen (renamed
 * buttons, a retired Distributed Compute page, the old Shariah tabs). Every
 * quoted word must now be found, verbatim, in the product's own source.
 * A word the product builds from a template is listed with the template.
 */
test("EVERY CONTROL NAME THE REFERENCE QUOTES STILL EXISTS IN THE PRODUCT", () => {
  const files: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
      const rel = path.join(dir, entry.name);
      if (entry.isDirectory()) { if (entry.name !== "getting-started") walk(rel); }
      else if (/\.(ts|tsx)$/.test(entry.name)) files.push(rel);
    }
  };
  for (const dir of ["app", "components", "lib"]) walk(dir);
  const unescape = (t: string): string => t.replace(/&apos;|&rsquo;/g, "'").replace(/&amp;/g, "&")
    .replace(/&times;/g, "×").replace(/&ldquo;|&rdquo;/g, "\"");
  const blob = files.map((f) => { const t = read(f); return `${t}\n${unescape(t)}`; }).join("\n");
  const TEMPLATED: Record<string, string> = {
    "Review BUY": "Review {side}", "Review SELL": "Review {side}",
    "Automate trading on …": "Automate trading on", "sent to n device(s)": "sent to ",
    "That control did not take effect: …": "That control did not take effect:",
    "Bricks of one ATR(14) — display only, no time axis": "Bricks of one ATR(${DEFAULT_RENKO_ATR_PERIOD}) — display only, no time axis",
  };
  const quoted = [...new Set([...read("app/getting-started/page.tsx").matchAll(/<C>([^<{]+)<\/C>/g)].map((m) => unescape(m[1]!)))];
  assert.ok(quoted.length > 150, `parsed only ${quoted.length} quoted words`);
  const missing = quoted.filter((word) => !blob.includes(TEMPLATED[word] ?? word));
  assert.deepEqual(missing, [], "the reference quotes words no screen shows any more");
});
