/**
 * X-04 in a browser: the real `lib/session`, `lib/chartStateSync` and
 * `lib/push`, against the fixture server.
 *
 *   - chart sync reads and uploads nothing until the session has said whose
 *     storage this is, and nothing at all when it could not be read;
 *   - a response for account A that lands after A's storage stopped being
 *     A's is neither stored nor followed by an upload;
 *   - an answer for B on a page holding A's storage reloads the page before
 *     anything is read;
 *   - signing out (an ordinary account or a promoted administrator) tells the
 *     server to drop this device's push subscription, cancels it in the
 *     browser, then puts the account's data away under its own name.
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { fireEvent, screen } from "@testing-library/react";
import { closeBrowser, render, resetBrowser, server, settle } from "./harness/env";
import { AppRoute } from "./harness/routing";
import LoginPage from "@/app/login/page";
import { resetSessionForTests, signOut, loadSession } from "@/lib/session";
import { syncDrawings } from "@/lib/chartStateSync";
import { migrateLegacyLayouts } from "@/lib/layouts";
import { refreshSubscription } from "@/lib/push";
import { OWNER_KEY, vaultKey } from "@/lib/accountStorage";

beforeEach(() => { resetBrowser(); resetSessionForTests(); });
after(closeBrowser);

const SYMBOL = "SOLUSDT";
const account = (id: string, role: "user" | "admin") => ({
  id, email: `${id.slice(0, 4)}@example.test`, displayName: id.slice(0, 4), avatarUrl: null, role,
  onboarded: true, hasPassword: true, passwordManagedByServer: false, googleLinked: false, githubLinked: false,
  emailVerified: true, twoFactorEnabled: false, moneyFeaturesUnlocked: false, createdAt: "2026-12-01T00:00:00.000Z",
});
const A = account("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "user");
const B = account("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", "user");
/** Promoted by Mahamid's Members page: an administrator, but not the original one. */
const PROMOTED = account("cccccccc-cccc-4ccc-8ccc-cccccccccccc", "admin");

const signedIn = (user: ReturnType<typeof account>) => server.routes.set("GET /api/auth/me", () => ({
  authenticated: true, authEnabled: true, user,
  providers: { google: false, github: false, signups: true, email: false },
}));
const A_DRAWINGS = JSON.stringify({ [SYMBOL]: [{
  id: "a-line", tool: "trend", points: [{ time: 1, price: 10 }, { time: 2, price: 20 }], style: { color: "#2962ff", width: 1 },
}] });
const drawingCalls = (method: string) => server.calls.filter((c) => c.method === method && c.path.includes("/api/chart-state/drawings"));

test("chart sync reads and uploads nothing until the session has answered", async () => {
  signedIn(A);
  window.localStorage.setItem("srtrend.drawings.v2", A_DRAWINGS);
  const release = server.hold("/api/auth/me");
  const pending = syncDrawings(SYMBOL);
  await settle(4);
  assert.equal(drawingCalls("GET").length + drawingCalls("PUT").length, 0, "nothing before the answer");
  release();
  const result = await pending;
  assert.equal(drawingCalls("GET").length, 1);
  assert.equal(window.localStorage.getItem(OWNER_KEY), A.id);
  assert.equal(result.decision.action, "import", "A's own first sync still imports A's drawings");
  assert.equal(drawingCalls("PUT").length, 1);
});

test("a session that could not be read uploads nothing", async () => {
  server.routes.set("GET /api/auth/me", () => new Response("{}", { status: 503 }));
  window.localStorage.setItem("srtrend.drawings.v2", A_DRAWINGS);
  const result = await syncDrawings(SYMBOL);
  assert.equal(result.offline, true);
  assert.equal(drawingCalls("GET").length + drawingCalls("PUT").length, 0);
  assert.equal(window.localStorage.getItem("srtrend.drawings.v2"), A_DRAWINGS, "local work untouched");
});

test("A's response that lands after A's storage changed hands is not stored and not uploaded", async () => {
  signedIn(A);
  window.localStorage.setItem("srtrend.drawings.v2", A_DRAWINGS);
  await loadSession();
  const release = server.hold((r) => r.method === "GET" && r.path.includes("/api/chart-state/drawings"));
  const pending = syncDrawings(SYMBOL);
  await settle(3);
  // Another tab signed out (or signed in as someone else) meanwhile.
  window.localStorage.setItem(OWNER_KEY, `switch:${A.id}:${B.id}`);
  release();
  const result = await pending;
  assert.equal(result.offline, true);
  assert.equal(drawingCalls("PUT").length, 0, "the import that would have uploaded A's drawings did not run");
  assert.equal(window.localStorage.getItem("tv.chartState.imported.v1"), null);
});

test("an answer for B on a page holding A's storage reloads before anything is read", async () => {
  window.localStorage.setItem(OWNER_KEY, A.id);
  window.localStorage.setItem("srtrend.drawings.v2", A_DRAWINGS);
  signedIn(B);
  let settledSync = false;
  void syncDrawings(SYMBOL).then(() => { settledSync = true; });
  await settle(6);
  assert.equal(window.localStorage.getItem(OWNER_KEY), `switch:${A.id}:${B.id}`, "the move is recorded for the reload");
  assert.equal(settledSync, false, "sync waits for the reloaded page");
  assert.equal(drawingCalls("GET").length + drawingCalls("PUT").length, 0, "nothing of A's reaches B's account");
});

for (const who of [A, PROMOTED]) {
  test(`signing out (${who.role === "admin" ? "a promoted administrator" : "an ordinary account"}) stops this device's push and puts the data away`, async () => {
    signedIn(who);
    await loadSession();
    window.localStorage.setItem("srtrend.drawings.v2", A_DRAWINGS);
    window.localStorage.setItem("tv.indicators.v1", "[{\"source\":\"private\"}]");
    window.localStorage.setItem("trading-scene-theme", "dark");
    server.routes.set("POST /api/push/unsubscribe", () => ({ ok: true, devices: 0 }));
    server.routes.set("POST /api/auth/logout", () => ({ ok: true }));
    let cancelled = 0;
    const subscription = { endpoint: "https://fcm.googleapis.com/fcm/send/shared", unsubscribe: async () => { cancelled += 1; return true; } };
    const serviceWorker = { getRegistration: async () => ({ pushManager: { getSubscription: async () => subscription } }) };
    const restore: (() => void)[] = [];
    for (const [target, name, value] of [
      [navigator, "serviceWorker", serviceWorker], [window.navigator, "serviceWorker", serviceWorker],
      [window, "PushManager", function PushManager() {}], [window, "Notification", { permission: "granted" }],
    ] as [object, string, unknown][]) {
      const had = Object.getOwnPropertyDescriptor(target, name);
      Object.defineProperty(target, name, { value, configurable: true, writable: true });
      restore.push(() => { if (had) Object.defineProperty(target, name, had); else delete (target as Record<string, unknown>)[name]; });
    }
    try {
      await signOut();
    } finally {
      restore.forEach((fn) => fn());
    }
    const order = server.calls.filter((c) => c.method === "POST").map((c) => c.path);
    assert.deepEqual(order, ["/api/push/unsubscribe", "/api/auth/logout"], "the server is told while the session still answers");
    assert.deepEqual(server.callsTo("/api/push/unsubscribe")[0]!.body, { endpoint: subscription.endpoint });
    assert.equal(cancelled, 1, "the browser subscription itself is cancelled");
    assert.equal(window.localStorage.getItem("srtrend.drawings.v2"), null);
    assert.equal(window.localStorage.getItem("tv.indicators.v1"), null, "no private script left at its usual key");
    assert.equal(window.localStorage.getItem(vaultKey(who.id, "tv.indicators.v1")), "[{\"source\":\"private\"}]");
    assert.equal(window.localStorage.getItem(OWNER_KEY), `signed-out:${who.id}`);
    assert.equal(window.localStorage.getItem("trading-scene-theme"), "dark");
  });
}

test("F3: signing in from a page whose session read failed puts the previous account's data away before the request", async () => {
  server.routes.set("GET /api/auth/me", () => new Response("{}", { status: 503 }));
  window.localStorage.setItem(OWNER_KEY, A.id);
  window.localStorage.setItem("tv-clone-watchlists-v1", "{\"lists\":[{\"name\":\"A private\",\"symbols\":[\"BTCUSDT\"]}]}");
  window.localStorage.setItem("srtrend.drawings.v2", A_DRAWINGS);
  let liveAtRequest: (string | null)[] | null = null;
  server.routes.set("POST /api/auth/login", () => {
    liveAtRequest = [window.localStorage.getItem("tv-clone-watchlists-v1"), window.localStorage.getItem("srtrend.drawings.v2")];
    return { ok: true, user: { onboarded: true } };
  });
  render(<AppRoute path="/login"><LoginPage /></AppRoute>);
  await settle();
  assert.equal(window.localStorage.getItem(OWNER_KEY), A.id, "an unread session moves nothing on load");
  fireEvent.change(screen.getByLabelText("Email or username"), { target: { value: "b@example.test" } });
  fireEvent.change(screen.getByLabelText("Password"), { target: { value: "hunter22" } });
  fireEvent.click(screen.getByRole("button", { name: /Sign in/ }));
  await settle();
  assert.deepEqual(liveAtRequest, [null, null], "nothing of A's is live by the time B's cookie can exist");
  assert.equal(window.localStorage.getItem(OWNER_KEY), `signed-out:${A.id}`);
  assert.equal(window.localStorage.getItem(vaultKey(A.id, "srtrend.drawings.v2")), A_DRAWINGS, "kept for A");
});

test("F3: the legacy layout import uploads nothing from a page holding another account's storage", async () => {
  window.localStorage.setItem(OWNER_KEY, A.id);
  window.localStorage.setItem("srtrend.layouts.v1", "[{\"name\":\"A layout\",\"symbol\":\"BTCUSDT\",\"interval\":\"1h\"}]");
  signedIn(B);
  let done = false;
  void migrateLegacyLayouts().then(() => { done = true; });
  await settle(6);
  assert.equal(window.localStorage.getItem(OWNER_KEY), `switch:${A.id}:${B.id}`);
  assert.equal(done, false, "waits for the reloaded page");
  assert.equal(server.calls.filter((c) => c.path.startsWith("/api/layouts")).length, 0, "nothing of A's reaches B's account");
});

for (const [status, cancels] of [[409, true], [201, false]] as const) {
  test(`F2: the quiet push heartbeat ${cancels ? "cancels a subscription another account holds" : "keeps this account's own"}`, async () => {
    signedIn(B);
    let sent: unknown = null;
    server.routes.set("POST /api/push/subscribe", (body) => {
      sent = body;
      return status === 409
        ? new Response(JSON.stringify({ error: "owned elsewhere", ownedElsewhere: true }), { status: 409, headers: { "content-type": "application/json" } })
        : { id: "row", devices: 1 };
    });
    let cancelled = 0;
    const endpoint = "https://fcm.googleapis.com/fcm/send/shared";
    const subscription = {
      endpoint, toJSON: () => ({ endpoint, keys: { p256dh: "p", auth: "a" } }),
      unsubscribe: async () => { cancelled += 1; return true; },
    };
    const serviceWorker = { getRegistration: async () => ({ pushManager: { getSubscription: async () => subscription } }) };
    const restore: (() => void)[] = [];
    for (const [target, name, value] of [
      [navigator, "serviceWorker", serviceWorker], [window.navigator, "serviceWorker", serviceWorker],
      [window, "PushManager", function PushManager() {}], [window, "Notification", { permission: "granted" }],
      [globalThis, "Notification", { permission: "granted" }],
    ] as [object, string, unknown][]) {
      const had = Object.getOwnPropertyDescriptor(target, name);
      Object.defineProperty(target, name, { value, configurable: true, writable: true });
      restore.push(() => { if (had) Object.defineProperty(target, name, had); else delete (target as Record<string, unknown>)[name]; });
    }
    try {
      await refreshSubscription();
    } finally {
      restore.reverse().forEach((fn) => fn());
    }
    assert.deepEqual(sent, { endpoint, keys: { p256dh: "p", auth: "a" }, refresh: true }, "sent as a heartbeat");
    assert.equal(cancelled, cancels ? 1 : 0);
  });
}
