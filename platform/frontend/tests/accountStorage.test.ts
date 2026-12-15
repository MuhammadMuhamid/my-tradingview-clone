/**
 * X-04: browser storage belongs to an account, not to a browser.
 *
 * The state machine in `lib/accountStorage`, step by step, against an
 * in-memory Storage: sign-out puts the account's data away under its own
 * name (never deletes it, never leaves it live), the next account starts
 * clean, the owner gets it back, storage from before accounts goes only to the
 * original administrator, and data whose owner cannot be known goes to nobody.
 */
import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import {
  LEGACY_BUCKET, ORIGINAL_ADMIN_ID, OWNER_KEY, UNKNOWN_BUCKET, bootAccountStorage, forgetAccountData,
  isAccountScopedKey, ownerChangeNeedsReload, settleAccountStorage, stashBeforeSignIn, stashOnSignOut, vaultKey,
} from "../lib/accountStorage";

class MemoryStorage implements Storage {
  private map = new Map<string, string>();
  get length(): number { return this.map.size; }
  clear(): void { this.map.clear(); }
  getItem(k: string): string | null { return this.map.has(k) ? this.map.get(k)! : null; }
  key(i: number): string | null { return [...this.map.keys()][i] ?? null; }
  removeItem(k: string): void { this.map.delete(k); }
  setItem(k: string, v: string): void { this.map.set(k, String(v)); }
  dump(): Record<string, string> { return Object.fromEntries([...this.map].sort(([a], [b]) => a.localeCompare(b))); }
}

const ls = new MemoryStorage();
const ss = new MemoryStorage();
(globalThis as unknown as { window: unknown }).window = { localStorage: ls, sessionStorage: ss };

const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
/** A promoted administrator (73c5f58): role admin, but NOT the original id. */
const PROMOTED = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

const A_STATE = {
  "tv.indicators.v1": "[{\"source\":\"//@version=6 private script of A\"}]",
  "srtrend.drawings.v2": "{\"BINANCE:BTCUSDT\":[{\"id\":\"a-line\"}]}",
  "tv.watchlist.notes.v1": "{\"BTCUSDT\":\"A's private note\"}",
  "tv.chartState.imported.v1": "{\"drawings\":[\"BINANCE:BTCUSDT\"]}",
};
const DEVICE = { "trading-scene-theme": "dark", "trading-scene-bot-appearance": "classic", "other-app.key": "x" };
const seed = (entries: Record<string, string>) => { for (const [k, v] of Object.entries(entries)) ls.setItem(k, v); };
const live = () => Object.fromEntries(Object.entries(ls.dump()).filter(([k]) => isAccountScopedKey(k)));

beforeEach(() => { ls.clear(); ss.clear(); });

test("the inventory: every key the app writes is account data, except display preferences", () => {
  const account = [
    "tv.workspace.v2", "tv.split", "tv.indicators.v1", "tv.indicators.v1.p2", "tv.nativeStudies.v1",
    "tv.nativeStudies.v1.p3", "srtrend.drawings.v2", "tv.drawingTemplates.v1", "srtrend.layouts.v1",
    "srtrend.currentLayout.v1", "srtrend.autosave.v1", "srtrend.layoutRecents.v1", "tv.chartState.imported.v1",
    "tv.watchlist.flags.v1", "tv.watchlist.sections.v1", "tv.watchlist.notes.v1", "tv.watchlist.active.v1",
    "tv-clone-watchlists-v1", "tv-clone-watchlists-v1.migrated", "tv.symbolSearch.recents.v1",
    "tv.indicatorTemplates.v1", "tv.chartSettings.default", "tv.chartSettings.templates.v1", "tv.chartType",
    "tv.nativeFavourites.v1", "tv.nativeRecents.v1", "tv.resolution.favourites.v1", "tv.resolution.recents.v1",
    "tv.resolution.custom.v1", "tv.commandFavourites.v1", "tv.chart-type.favourites.v1",
    "tv.drawing-tools.favourites.v1", "tv.drawing-tools.favourites.bar.v1", "tv.paneSync.v1", "tv.paneFractions.v1",
    "tv.candleOverlay.v2", "tv.candleOverlay.v2:p2", "tv.classicalPatterns.v1", "tv.tradingOverlays.v1",
    "tv.sidePanel.v1", "tv.bottomTab", "tv.bottomHeight", "tv.bottomCollapsed", "tv.bottomCollapsed.mobile",
    "tv.watchlist.compact.v1", "tv.watchlist.collapsed.v1", "tv.watchlist.view.v1", "tv.watchlist.width.v1",
    "tv.drawingToolbarPosition.v1", "ts.firstRun.v1", "optimizer-methodology-seen",
  ];
  for (const key of account) assert.equal(isAccountScopedKey(key), true, key);
  for (const key of ["trading-scene-theme", "tv.theme", "theme", "trading-scene-bot-appearance", OWNER_KEY,
    vaultKey(A, "tv.workspace.v2"), "next-router-state", "other-app.key"]) {
    assert.equal(isAccountScopedKey(key), false, key);
  }
});

test("sign-out puts A's data away under A — nothing of A is left live, nothing is deleted", () => {
  seed({ ...A_STATE, ...DEVICE, [OWNER_KEY]: A });
  ss.setItem("tv.drawingToolbarPosition.v1", "{}");
  ss.setItem("unrelated", "1");
  stashOnSignOut(A);
  assert.deepEqual(live(), {}, "nothing account-scoped is readable at its usual key");
  assert.equal(ls.getItem(OWNER_KEY), `signed-out:${A}`);
  for (const [k, v] of Object.entries(A_STATE)) assert.equal(ls.getItem(vaultKey(A, k)), v, k);
  for (const [k, v] of Object.entries(DEVICE)) assert.equal(ls.getItem(k), v, `${k} stays with the device`);
  assert.deepEqual(ss.dump(), { unrelated: "1" }, "per-tab app state goes; foreign keys stay");
});

test("B signs in next: starts clean, A's data is neither shown nor importable; A gets it back later", () => {
  seed({ ...A_STATE, [OWNER_KEY]: A });
  stashOnSignOut(A);
  // A's other tab wrote after the sign-out: its leftovers are A's.
  ls.setItem("srtrend.drawings.v2", "{\"late\":\"A stray\"}");
  bootAccountStorage(); // the next page (login)
  assert.deepEqual(live(), {});
  assert.equal(ls.getItem(vaultKey(A, "srtrend.drawings.v2")), "{\"late\":\"A stray\"}", "newer leftovers win");

  bootAccountStorage(); // B's chart page
  ls.setItem("tv.workspace.v2", "{\"B\":1}"); // B's page writes before its session answers
  assert.deepEqual(settleAccountStorage(B, false), { outcome: "ready", id: B });
  assert.equal(ls.getItem(OWNER_KEY), B);
  assert.deepEqual(live(), { "tv.workspace.v2": "{\"B\":1}" });
  assert.equal(ls.getItem("tv.chartState.imported.v1"), null, "A's import log cannot make B import");

  stashOnSignOut(B);
  bootAccountStorage();
  assert.deepEqual(settleAccountStorage(A, false), { outcome: "reload" }, "A's data comes back only after a reload");
  assert.equal(ls.getItem(OWNER_KEY), `restore:${A}`);
  bootAccountStorage();
  assert.equal(ls.getItem(OWNER_KEY), A);
  assert.deepEqual(live(), { ...A_STATE, "srtrend.drawings.v2": "{\"late\":\"A stray\"}" });
  assert.equal(ls.getItem(vaultKey(B, "tv.workspace.v2")), "{\"B\":1}", "B's stays B's");
  assert.equal(ls.getItem(vaultKey(A, "tv.indicators.v1")), null, "restored, not copied");
});

test("switching account without signing out: the page reloads, A is put away, B restored", () => {
  seed({ ...A_STATE, [OWNER_KEY]: A, [vaultKey(B, "tv.workspace.v2")]: "{\"B\":2}" });
  assert.deepEqual(settleAccountStorage(B, false), { outcome: "reload" });
  assert.equal(ls.getItem(OWNER_KEY), `switch:${A}:${B}`);
  // The page holding A's chart writes once more on its way out.
  ls.setItem("srtrend.drawings.v2", "{\"A\":\"on pagehide\"}");
  bootAccountStorage();
  assert.equal(ls.getItem(OWNER_KEY), B);
  assert.deepEqual(live(), { "tv.workspace.v2": "{\"B\":2}" });
  assert.equal(ls.getItem(vaultKey(A, "srtrend.drawings.v2")), "{\"A\":\"on pagehide\"}");
});

test("the sign-in page puts the signed-in account's data away when someone signs in, not on every load", () => {
  seed({ ...A_STATE, [OWNER_KEY]: A });
  // Loading it while A is signed in changes nothing: another tab of A's keeps working.
  assert.deepEqual(settleAccountStorage(A, true), { outcome: "none" });
  assert.deepEqual(live(), A_STATE);
  assert.equal(ls.getItem(OWNER_KEY), A);
  // The form is submitted (whoever is signing in): A's data goes away before the new cookie exists.
  ss.setItem("tv.drawingToolbarPosition.v1", "{}");
  stashBeforeSignIn();
  assert.deepEqual(live(), {});
  assert.equal(ls.getItem(OWNER_KEY), `signed-out:${A}`);
  assert.equal(ls.getItem(vaultKey(A, "tv.indicators.v1")), A_STATE["tv.indicators.v1"]);
  assert.equal(ss.getItem("tv.drawingToolbarPosition.v1"), null, "this tab's per-tab state goes too");
  stashBeforeSignIn();
  assert.equal(ls.getItem(OWNER_KEY), `signed-out:${A}`, "repeating it changes nothing");
  // Another account's data on the sign-in page is still put away at once.
  ls.clear();
  seed({ ...A_STATE, [OWNER_KEY]: A });
  assert.deepEqual(settleAccountStorage(B, true), { outcome: "none" });
  assert.deepEqual(live(), {});
  assert.equal(ls.getItem(OWNER_KEY), `signed-out:${A}`);
  // A expires elsewhere: the server answers "nobody" — the same.
  ls.clear();
  seed({ ...A_STATE, [OWNER_KEY]: A });
  assert.deepEqual(settleAccountStorage(null, false), { outcome: "none" });
  assert.deepEqual(live(), {});
  assert.equal(ls.getItem(vaultKey(A, "tv.indicators.v1")), A_STATE["tv.indicators.v1"]);
});

test("storage from before accounts goes to the original administrator only — never to a promoted admin or a user", () => {
  for (const who of [B, PROMOTED]) {
    ls.clear();
    seed({ ...A_STATE, ...DEVICE }); // no owner marker at all
    bootAccountStorage();
    assert.equal(ls.getItem(OWNER_KEY), "pending");
    assert.deepEqual(live(), {}, "quarantined before any component reads it");
    assert.equal(ls.getItem(vaultKey(LEGACY_BUCKET, "tv.indicators.v1")), A_STATE["tv.indicators.v1"]);
    assert.deepEqual(settleAccountStorage(who, false), { outcome: "ready", id: who });
    assert.deepEqual(live(), {}, `${who === PROMOTED ? "a promoted admin" : "a user"} is not given it`);
    assert.equal(ls.getItem(vaultKey(LEGACY_BUCKET, "tv.indicators.v1")), A_STATE["tv.indicators.v1"], "still quarantined");
  }
  ls.clear();
  seed({ ...A_STATE });
  bootAccountStorage();
  assert.deepEqual(settleAccountStorage(ORIGINAL_ADMIN_ID, false), { outcome: "reload" });
  bootAccountStorage();
  assert.equal(ls.getItem(OWNER_KEY), ORIGINAL_ADMIN_ID);
  assert.deepEqual(live(), A_STATE);
});

test("a fresh browser: what the first page writes before its session answers is that account's, not legacy", () => {
  bootAccountStorage();
  ls.setItem("tv.workspace.v2", "{\"first\":1}");
  assert.deepEqual(settleAccountStorage(B, false), { outcome: "ready", id: B });
  assert.deepEqual(live(), { "tv.workspace.v2": "{\"first\":1}" });
});

test("data whose owner cannot be known is quarantined for nobody, the original administrator included", () => {
  bootAccountStorage();
  ls.setItem("tv.workspace.v2", "{\"whose\":\"?\"}");
  // The session then answered "nobody": the cookie that wrote it is gone.
  assert.deepEqual(settleAccountStorage(null, false), { outcome: "none" });
  assert.equal(ls.getItem(vaultKey(UNKNOWN_BUCKET, "tv.workspace.v2")), "{\"whose\":\"?\"}");
  bootAccountStorage();
  assert.deepEqual(settleAccountStorage(ORIGINAL_ADMIN_ID, false), { outcome: "ready", id: ORIGINAL_ADMIN_ID });
  assert.deepEqual(live(), {});
});

test("deleting an account forgets its live data and its namespace — and nobody else's", () => {
  seed({ ...A_STATE, ...DEVICE, [OWNER_KEY]: A, [vaultKey(B, "tv.workspace.v2")]: "{}", [vaultKey(A, "tv.old")]: "1" });
  forgetAccountData(A);
  assert.deepEqual(ls.dump(), { ...DEVICE, [vaultKey(B, "tv.workspace.v2")]: "{}", [OWNER_KEY]: `signed-out:${UNKNOWN_BUCKET}` });
  // F4: a save still leaving the deleted account's page is nobody's, not the original administrator's.
  ls.setItem("tv.workspace.v2", "{\"late\":1}");
  bootAccountStorage();
  assert.equal(ls.getItem("tv.workspace.v2"), null);
  assert.equal(ls.getItem(vaultKey(LEGACY_BUCKET, "tv.workspace.v2")), null);
  assert.deepEqual(settleAccountStorage(ORIGINAL_ADMIN_ID, false), { outcome: "ready", id: ORIGINAL_ADMIN_ID });
  assert.equal(ls.getItem("tv.workspace.v2"), null, "the original administrator does not get it");
});

/*
 * F1 (review 2026-12-14): two tabs on one storage, following the rules the
 * page follows — `bootAccountStorage` when its code loads,
 * `settleAccountStorage` when its session answers, a reload when that says so,
 * and `ownerChangeNeedsReload` on every storage event for the owner marker
 * (which a browser fires in the OTHER tabs, and only when the value changed).
 */
function twoTabs(cookieAtStart: string | null) {
  let cookie = cookieAtStart;
  interface Tab { path: string; readyFor: string | null; reloads: number }
  const tabs: Tab[] = [
    { path: "/chart", readyFor: null, reloads: 0 },
    { path: "/chart", readyFor: null, reloads: 0 },
  ];
  const queue: (() => void)[] = [];
  let lastMarker = ls.getItem(OWNER_KEY);
  const signInPage = (t: Tab) => t.path === "/login" || t.path === "/signup";
  const notify = (from: Tab) => {
    const m = ls.getItem(OWNER_KEY);
    if (m === lastMarker) return;
    lastMarker = m;
    for (const t of tabs) if (t !== from) queue.push(() => onStorage(t));
  };
  const reload = (t: Tab) => { t.reloads += 1; queue.push(() => load(t)); };
  function load(t: Tab) {
    t.readyFor = null;
    bootAccountStorage(); notify(t);
    const r = settleAccountStorage(cookie, signInPage(t)); notify(t);
    if (r.outcome === "reload") return reload(t);
    t.readyFor = r.outcome === "ready" ? r.id : null;
    if (cookie === null && !signInPage(t)) { t.path = "/login"; queue.push(() => load(t)); }
  }
  function onStorage(t: Tab) {
    if (ownerChangeNeedsReload({ signInPage: signInPage(t), readyFor: t.readyFor })) reload(t);
  }
  const run = () => {
    let steps = 0;
    while (queue.length && steps < 100) { queue.shift()!(); steps += 1; }
    return { settled: queue.length === 0, steps };
  };
  return {
    tabs, run,
    open: (t: Tab) => queue.push(() => load(t)),
    signOut: (t: Tab, id: string) => { stashOnSignOut(id); cookie = null; t.path = "/login"; notify(t); queue.push(() => load(t)); },
    signIn: (t: Tab, id: string) => { stashBeforeSignIn(); notify(t); cookie = id; t.path = "/chart"; queue.push(() => load(t)); },
  };
}

test("F1: signing out and back in with two tabs open settles — no reload loop, and the chart tab still owns its storage", () => {
  seed({ ...A_STATE, [OWNER_KEY]: A });
  const sim = twoTabs(A);
  const [tab1, tab2] = sim.tabs;
  sim.open(tab1!); sim.open(tab2!);
  assert.equal(sim.run().settled, true);
  sim.signOut(tab1!, A);
  assert.equal(sim.run().settled, true);
  assert.deepEqual([tab1!.path, tab2!.path], ["/login", "/login"], "both tabs end on the sign-in page");
  assert.deepEqual(live(), {});

  tab1!.reloads = 0; tab2!.reloads = 0;
  sim.signIn(tab1!, A);
  const { settled } = sim.run();
  assert.equal(settled, true, "the tabs stop reloading on their own");
  assert.ok(tab1!.reloads <= 1, `the signed-in tab reloads once to get A's data back (${tab1!.reloads})`);
  assert.equal(tab2!.reloads, 0, "the tab left on the sign-in page does not reload at all");
  assert.equal(ls.getItem(OWNER_KEY), A);
  assert.equal(tab1!.readyFor, A, "sync in the chart tab is not left silently offline");
  assert.deepEqual(live(), A_STATE, "A's data is back, live, for A");

  // The idle sign-in tab is reloaded by hand later: still nothing moves.
  sim.open(tab2!);
  assert.equal(sim.run().settled, true);
  assert.equal(ls.getItem(OWNER_KEY), A);
  assert.equal(tab1!.reloads, 1);
});

test("F1: B signs in from the second tab — A's chart tab hands over, and nothing of A's is live for B", () => {
  seed({ ...A_STATE, [OWNER_KEY]: A });
  const sim = twoTabs(A);
  const [tab1, tab2] = sim.tabs;
  sim.open(tab1!);
  sim.run();
  tab2!.path = "/login";
  sim.open(tab2!);
  sim.run();
  assert.equal(ls.getItem(OWNER_KEY), A, "an A tab merely visiting the sign-in page changes nothing");
  sim.signIn(tab2!, B);
  assert.equal(sim.run().settled, true);
  assert.equal(ls.getItem(OWNER_KEY), B);
  assert.equal(tab1!.readyFor, B);
  assert.equal(tab2!.readyFor, B);
  assert.deepEqual(live(), {}, "B starts clean");
  assert.equal(ls.getItem(vaultKey(A, "tv.indicators.v1")), A_STATE["tv.indicators.v1"], "A's is kept for A");
});

test("F3: a sign-in page whose session read failed still puts A's data away before B signs in — the legacy imports find nothing", () => {
  const LEGACY_LISTS = "{\"lists\":[{\"name\":\"A private list\",\"symbols\":[\"BTCUSDT\"]}]}";
  seed({ ...A_STATE, "tv-clone-watchlists-v1": LEGACY_LISTS, "srtrend.layouts.v1": "[{\"name\":\"A layout\"}]", [OWNER_KEY]: A });
  bootAccountStorage(); // /login loads; /api/auth/me fails, so settleAccountStorage is never called
  assert.equal(ls.getItem("tv-clone-watchlists-v1"), LEGACY_LISTS, "nothing is known yet, so nothing moved");
  stashBeforeSignIn(); // B submits the form
  bootAccountStorage(); // B's first app page, before its session answers
  assert.equal(ls.getItem("tv-clone-watchlists-v1"), null, "the legacy watchlist import has nothing of A's to upload");
  assert.equal(ls.getItem("srtrend.layouts.v1"), null, "nor the legacy layout import");
  assert.deepEqual(settleAccountStorage(B, false), { outcome: "ready", id: B });
  assert.deepEqual(live(), {});
  assert.equal(ls.getItem(vaultKey(A, "tv-clone-watchlists-v1")), LEGACY_LISTS);
});

test("a tab reloads for another tab's change only when it holds an account's state", () => {
  ls.setItem(OWNER_KEY, A);
  assert.equal(ownerChangeNeedsReload({ signInPage: false, readyFor: A }), false);
  assert.equal(ownerChangeNeedsReload({ signInPage: false, readyFor: B }), true);
  assert.equal(ownerChangeNeedsReload({ signInPage: false, readyFor: null }), true);
  assert.equal(ownerChangeNeedsReload({ signInPage: true, readyFor: null }), false);
  ls.setItem(OWNER_KEY, `signed-out:${A}`);
  assert.equal(ownerChangeNeedsReload({ signInPage: false, readyFor: A }), true);
});
