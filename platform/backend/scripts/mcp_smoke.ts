/**
 * `npm run mcp:smoke` — a reproducible smoke test of the local Trading Scene
 * MCP server, driven by the official MCP SDK client over stdio: exactly the
 * process an MCP client (Claude Code, OpenAI Codex CLI, any other) launches.
 *
 *   TRADING_SCENE_TOKEN_FILE=$HOME/.trading-scene/mcp-token \
 *   TRADING_SCENE_URL=http://127.0.0.1:4000 npm run mcp:smoke
 *
 * It initialises, lists the tools, and calls only read-only tools (ts_whoami,
 * ts_health, market_search). It changes nothing, never prints the key, and
 * exits non-zero on any failure. See docs/MCP_CLIENTS.md.
 */
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import path from "node:path";

const backendDir = path.resolve(__dirname, "..");
const env: Record<string, string> = { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "" };
for (const k of ["TRADING_SCENE_TOKEN_FILE", "TRADING_SCENE_TOKEN", "TRADING_SCENE_URL", "SystemRoot", "APPDATA"]) {
  if (process.env[k]) env[k] = process.env[k]!;
}
const redact = (s: string) => s.replace(/tsk_[A-Za-z0-9_-]{20,}/g, "tsk_[REDACTED]");

async function main(): Promise<number> {
  const transport = new StdioClientTransport({
    command: process.platform === "win32" ? "npm.cmd" : "npm",
    args: ["--silent", "--prefix", backendDir, "run", "mcp"], env, stderr: "inherit",
  });
  const client = new Client({ name: "trading-scene-smoke", version: "1.0.0" });
  const checks: [string, boolean, string][] = [];
  try {
    await client.connect(transport);
    const ver = client.getServerVersion();
    checks.push(["initialize (stdio)", ver?.name === "trading-scene", `${ver?.name} ${ver?.version}`]);
    const tools = (await client.listTools()).tools;
    const big = tools.filter((t) => JSON.stringify(t.inputSchema).length >= 5000).map((t) => t.name);
    checks.push(["tools/list", tools.length > 0, `${tools.length} tools: ${tools.map((t) => t.name).join(", ")}`]);
    checks.push(["every input schema < 5 kB", big.length === 0, big.join(", ") || "ok"]);
    const call = async (name: string, args: Record<string, unknown> = {}) => {
      const r = await client.callTool({ name, arguments: args }) as { isError?: boolean; structuredContent?: Record<string, unknown> };
      return { ok: !r.isError, sc: r.structuredContent ?? {} };
    };
    const me = await call("ts_whoami");
    const err = (me.sc.error as { code?: string; message?: string } | undefined);
    checks.push(["ts_whoami", me.ok, me.ok ? `account ${(me.sc.account as { displayName?: string })?.displayName ?? "?"}; abilities ${
      JSON.stringify((me.sc.connection as { scopes?: unknown })?.scopes ?? me.sc.abilities ?? null)}` : `${err?.code}: ${err?.message}`]);
    if (tools.some((t) => t.name === "ts_health")) {
      const h = await call("ts_health");
      checks.push(["ts_health", h.ok && h.sc.ready === true, JSON.stringify(h.sc).slice(0, 200)]);
    }
    if (tools.some((t) => t.name === "market_search")) {
      const s = await call("market_search", { query: "BTC" });
      checks.push(["market_search BTC", s.ok, `${((s.sc.results as unknown[]) ?? []).length} results`]);
    }
  } catch (error) {
    checks.push(["connect", false, (error as Error).message]);
  } finally {
    await client.close().catch(() => undefined);
  }
  for (const [name, ok, detail] of checks) console.log(`${ok ? "PASS" : "FAIL"}  ${name}  ${redact(detail).slice(0, 400)}`);
  const failed = checks.filter((c) => !c[1]).length;
  console.log(failed ? `\n${failed} check(s) failed` : `\nall ${checks.length} checks passed`);
  return failed ? 1 : 0;
}

main().then((code) => process.exit(code), (e) => { console.error(redact(String(e?.stack ?? e))); process.exit(1); });
