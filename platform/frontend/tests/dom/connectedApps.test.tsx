/**
 * Profile → Connected applications (MCP-01): plain copy, "Look only" by
 * default, creation confirmed with the password, the key shown once with the
 * exact Claude Code and Codex commands, and revocation.
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { fireEvent, screen } from "@testing-library/react";
import { closeBrowser, render, resetBrowser, server, settle } from "./harness/env";
import { AppRoute } from "./harness/routing";
import ProfilePage from "@/app/profile/page";
import { resetSessionForTests } from "@/lib/session";

beforeEach(() => { resetBrowser(); resetSessionForTests(); });
after(closeBrowser);

const USER = {
  id: "33333333-3333-4333-8333-333333333333", email: "ada@example.test", displayName: "Ada",
  avatarUrl: null, role: "user", onboarded: true, hasPassword: true, passwordManagedByServer: false,
  googleLinked: false, githubLinked: false, emailVerified: true, twoFactorEnabled: false,
  moneyFeaturesUnlocked: false, createdAt: "2026-10-16T00:00:00.000Z",
};
const TOKEN = `tsk_${"k".repeat(43)}`;
const CONNECTION = { id: "44444444-4444-4444-8444-444444444444", name: "Claude Code", scopes: ["market:read", "workspace:read", "scripts:read"],
  createdAt: "2026-12-14T00:00:00.000Z", lastUsedAt: null, expiresAt: "2027-03-14T00:00:00.000Z", status: "active" };

function me(user: Record<string, unknown> = USER) {
  server.routes.set("GET /api/auth/me", () => ({
    authenticated: true, authEnabled: true, user,
    providers: { google: false, github: false, signups: true, email: true },
  }));
  server.routes.set("GET /api/auth/login-history", () => ({ logins: [] }));
}

const open = async () => {
  render(<AppRoute path="/profile"><ProfilePage /></AppRoute>);
  await settle(6);
  fireEvent.click(screen.getByRole("button", { name: "Connected applications" }));
  await settle(4);
};

test("create a Look-only connection with the password; the key and commands are shown once", async () => {
  me();
  let list: unknown[] = [];
  let sent: Record<string, unknown> | null = null;
  server.routes.set("GET /api/auth/ai-connections", () => ({ connections: list }));
  server.routes.set("POST /api/auth/ai-connections", (body) => {
    sent = body as Record<string, unknown>;
    list = [CONNECTION];
    return { connection: CONNECTION, token: TOKEN, connect: { url: "http://127.0.0.1:4000", backendDir: "/work/platform/backend" } };
  });
  await open();
  assert.match(document.body.textContent ?? "", /It can never place orders, see exchange keys, or touch another person's account\./);
  assert.match(document.body.textContent ?? "", /No apps are connected\./);
  assert.equal((screen.getByLabelText(/Look only/) as HTMLInputElement).checked, true, "Look only is the default");
  // A look-only key reads drawings, watchlists and alert settings too
  // (MCP-02 drawings_list, watchlist_list, alert_list); the person is told so.
  assert.match(screen.getByLabelText(/Look only/).closest("label")?.textContent ?? "",
    /your drawings, watchlists and alert settings/);
  const create = () => screen.getByRole("button", { name: /Create connection|Creating/ }) as HTMLButtonElement;
  assert.equal(create().disabled, true, "the password is required");
  fireEvent.change(screen.getByLabelText("Your password, to confirm"), { target: { value: "correct horse battery" } });
  await settle();
  fireEvent.click(create());
  await settle(6);
  assert.deepEqual(sent, { name: "Claude Code", access: "look", credential: { password: "correct horse battery" } });
  const text = document.body.textContent ?? "";
  assert.ok(text.includes(TOKEN), "the key is shown");
  assert.ok(text.includes(`claude mcp add trading-scene -e TRADING_SCENE_TOKEN_FILE="$HOME/.trading-scene/mcp-token" -e TRADING_SCENE_URL=http://127.0.0.1:4000 -- npm --silent --prefix "/work/platform/backend" run mcp`));
  assert.ok(text.includes("codex mcp add trading-scene --env"));
  assert.ok(text.includes("[mcp_servers.trading-scene]"));
  assert.ok(text.includes("after you reload the page"));
  fireEvent.click(screen.getByRole("button", { name: "Done — I saved the key" }));
  await settle(3);
  assert.ok(!(document.body.textContent ?? "").includes(TOKEN), "and then never again");
  assert.match(document.body.textContent ?? "", /Look only · read only · created/);
  assert.equal(window.localStorage.length === 0 || !JSON.stringify({ ...window.localStorage }).includes(TOKEN), true);
});

test("revoke asks once more, then removes the connection", async () => {
  me();
  let list: unknown[] = [{ ...CONNECTION, status: "ended" }];
  let revoked = "";
  server.routes.set("GET /api/auth/ai-connections", () => ({ connections: list }));
  server.routes.set(`DELETE /api/auth/ai-connections/${CONNECTION.id}`, () => { revoked = CONNECTION.id; list = []; return { ok: true }; });
  await open();
  assert.match(document.body.textContent ?? "", /Disconnected — you signed out everywhere/);
  fireEvent.click(screen.getByRole("button", { name: "Revoke" }));
  await settle();
  fireEvent.click(screen.getByRole("button", { name: "Revoke now" }));
  await settle(5);
  assert.equal(revoked, CONNECTION.id);
  assert.match(document.body.textContent ?? "", /No apps are connected\./);
});

test("an account with no password or two-factor is told to turn on two-factor first, and cannot create", async () => {
  me({ ...USER, hasPassword: false, googleLinked: true });
  let posted = false;
  server.routes.set("GET /api/auth/ai-connections", () => ({ connections: [] }));
  server.routes.set("POST /api/auth/ai-connections", () => { posted = true; return {}; });
  await open();
  assert.match(document.body.textContent ?? "", /Turn on two-factor sign-in above first\./);
  const create = screen.getByRole("button", { name: "Create connection" }) as HTMLButtonElement;
  assert.equal(create.disabled, true);
  fireEvent.click(create);
  await settle(3);
  assert.equal(posted, false);
});

test("without the server's folder, the placeholder is explained before the first command that uses it", async () => {
  me();
  server.routes.set("GET /api/auth/ai-connections", () => ({ connections: [] }));
  server.routes.set("POST /api/auth/ai-connections", () =>
    ({ connection: CONNECTION, token: TOKEN, connect: { url: "http://127.0.0.1:4000", backendDir: null } }));
  await open();
  fireEvent.change(screen.getByLabelText("Your password, to confirm"), { target: { value: "pw" } });
  await settle();
  fireEvent.click(screen.getByRole("button", { name: /Create connection/ }));
  await settle(6);
  const hint = screen.getByTestId("ai-backend-folder-hint");
  assert.match(hint.textContent ?? "", /replace \/path\/to\/Trading-Scene\/platform\/platform\/backend with your Trading Scene backend folder/);
  const claude = screen.getByLabelText("Claude Code command");
  // The hint comes before the Claude Code command (a Claude Code user never scrolls to Codex).
  assert.ok(hint.compareDocumentPosition(claude) & Node.DOCUMENT_POSITION_FOLLOWING);
  assert.match(claude.textContent ?? "", /--prefix "\/path\/to\/Trading-Scene\/platform\/platform\/backend"/);
});

test("MCP-03: extra abilities are off unless ticked, explained in plain words, and named on the connection", async () => {
  me();
  const ABILITIES = [
    { scope: "drawings:write", label: "Draw on my charts", help: "Add, change and delete drawings on your charts.", needs: [] },
    { scope: "research:read", label: "See my research results", help: "Read your backtest and optimization results.", needs: [] },
    { scope: "research:run", label: "Run research", help: "Start or cancel backtests and optimizations, with the website's limits.", needs: ["research:read"] },
  ];
  const made = { ...CONNECTION, scopes: [...CONNECTION.scopes, "research:read", "research:run"] };
  let list: unknown[] = [];
  let sent: Record<string, unknown> | null = null;
  server.routes.set("GET /api/auth/ai-connections/abilities", () => ({ extra: ABILITIES }));
  server.routes.set("GET /api/auth/ai-connections", () => ({ connections: list }));
  server.routes.set("POST /api/auth/ai-connections", (body) => {
    sent = body as Record<string, unknown>;
    list = [made];
    return { connection: made, token: TOKEN, connect: { url: "http://127.0.0.1:4000", backendDir: null } };
  });
  await open();
  const box = (name: RegExp) => screen.getByRole("checkbox", { name }) as HTMLInputElement;
  for (const a of ABILITIES) assert.equal(box(new RegExp(a.label)).checked, false, `${a.label} starts off`);
  assert.match(screen.getByTestId("ai-extra-abilities").textContent ?? "",
    /None of these can place orders, run the Bot, start a live strategy or change installation-wide settings\./);
  assert.match(screen.getByTestId("ai-extra-abilities").textContent ?? "", /To allow more later, create a new connection/);
  fireEvent.click(box(/Run research/));
  await settle();
  assert.equal(box(/See my research results/).checked, true, "running research brings seeing its results");
  assert.match(box(/See my research results/).closest("label")?.textContent ?? "", /Needed by “Run research”/);
  fireEvent.click(box(/See my research results/));
  await settle();
  assert.equal(box(/Run research/).checked, false, "and unticking the need unticks what depends on it");
  fireEvent.click(box(/Run research/));
  await settle();
  fireEvent.change(screen.getByLabelText("Your password, to confirm"), { target: { value: "pw" } });
  await settle();
  fireEvent.click(screen.getByRole("button", { name: /Create connection/ }));
  await settle(6);
  assert.deepEqual(sent, { name: "Claude Code", access: "look", extra: ["research:read", "research:run"], credential: { password: "pw" } });
  fireEvent.click(screen.getByRole("button", { name: "Done — I saved the key" }));
  await settle(3);
  assert.match(document.body.textContent ?? "", /Look only \+ See my research results, Run research · can start and cancel research runs · created/);
});

test("R20-06: a Look-only base with a ticked write says it can change data, and the exact scopes are listed", async () => {
  me();
  const ABILITIES = [
    { scope: "drawings:write", label: "Draw on my charts", help: "Add, change and delete drawings on your charts.", needs: [] },
    { scope: "research:read", label: "See my research results", help: "Read your backtest and optimization results.", needs: [] },
  ];
  const made = { ...CONNECTION, scopes: [...CONNECTION.scopes, "drawings:write"] };
  server.routes.set("GET /api/auth/ai-connections/abilities", () => ({ extra: ABILITIES }));
  server.routes.set("GET /api/auth/ai-connections", () => ({ connections: [made] }));
  await open();
  const summary = () => screen.getByTestId("ai-grant-summary").textContent ?? "";
  assert.equal(summary(), "This connection will only look: it cannot change anything.");
  fireEvent.click(screen.getByRole("checkbox", { name: /Draw on my charts/ }));
  await settle();
  assert.equal(summary(), "This connection will be able to change: Draw on my charts.");
  fireEvent.click(screen.getByRole("checkbox", { name: /See my research results/ }));
  await settle();
  assert.equal(summary(), "This connection will be able to change: Draw on my charts.", "a read ability changes nothing");
  fireEvent.click(screen.getByLabelText(/Look and edit my charts/));
  await settle();
  assert.match(summary(), /able to change: studies on your chart panes and your own scripts, Draw on my charts\./);
  // The existing connection: base, extra, effect and exact scopes.
  assert.match(document.body.textContent ?? "", /Look only \+ Draw on my charts · can change your data · created/);
  assert.equal(document.querySelector("[data-grant-effect]")?.getAttribute("data-grant-effect"), "changes");
  const exact = [...document.querySelectorAll("details")].find((d) => /Exact permissions/.test(d.textContent ?? ""));
  assert.ok(exact);
  assert.match(exact!.textContent ?? "", /market:read, workspace:read, scripts:read, drawings:write/);
});

test("R23 S6: the read-only Shariah ability changes nothing, is named on the connection, and the undo promise is exact", async () => {
  me();
  const ABILITIES = [
    { scope: "research:read", label: "See my research results", help: "Read your backtest and optimization results.", needs: [] },
    { scope: "shariah:read", label: "See Shariah status", help: "Read the Shariah status your account applies to a market, with its source.", needs: [] },
  ];
  const made = { ...CONNECTION, scopes: [...CONNECTION.scopes, "shariah:read"] };
  server.routes.set("GET /api/auth/ai-connections/abilities", () => ({ extra: ABILITIES }));
  server.routes.set("GET /api/auth/ai-connections", () => ({ connections: [made] }));
  await open();
  const summary = () => screen.getByTestId("ai-grant-summary").textContent ?? "";
  fireEvent.click(screen.getByRole("checkbox", { name: /See Shariah status/ }));
  await settle();
  assert.equal(summary(), "This connection will only look: it cannot change anything.");
  assert.match(document.body.textContent ?? "", /Look only \+ See Shariah status · read only · created/);
  // Undo lives in the connected app's own session (change_undo, last 50), not in Trading Scene.
  const edit = screen.getByLabelText(/Look and edit my charts/).closest("label")?.textContent ?? "";
  assert.match(edit, /The connected app can undo its own changes while it keeps running \(its last 50\)\./);
  assert.doesNotMatch(edit, /undone from the app/);
});
