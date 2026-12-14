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
  isAccountScopedKey, settleAccountStorage, stashOnSignOut, vaultKey,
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

test("the sign-in page puts the signed-in account's data away before anyone signs in over it", () => {
  seed({ ...A_STATE, [OWNER_KEY]: A });
  assert.deepEqual(settleAccountStorage(A, true), { outcome: "none" });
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
  assert.deepEqual(ls.dump(), { ...DEVICE, [vaultKey(B, "tv.workspace.v2")]: "{}" });
});
