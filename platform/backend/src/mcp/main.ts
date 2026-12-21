/**
 * `npm run mcp`: the local Trading Scene MCP server over stdio, for Claude
 * Code, Codex or any MCP client on the account owner's own computer.
 *
 *   TRADING_SCENE_URL         the Platform API (default http://127.0.0.1:4000)
 *   TRADING_SCENE_TOKEN_FILE  a file holding the connection token (preferred;
 *                             must not be readable by group or others: chmod 600)
 *   TRADING_SCENE_TOKEN       the token itself, if no file is used
 *
 * Create the token in Trading Scene → Profile → Connected applications.
 *
 * stdout carries the protocol and nothing else; diagnostics go to stderr. The
 * token is never printed.
 */
import { readFileSync, statSync } from "node:fs";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { ToolError, platformApi } from "./platformApi";
import { MCP_SERVER_VERSION, buildMcpServer, type Identity } from "./tools";

const TOKEN_SHAPE = /^tsk_[A-Za-z0-9_-]{43}$/;

/** The token, from the file (preferred) or the variable. Throws a plain message, never the token. */
export function readToken(env: NodeJS.ProcessEnv = process.env): string {
  const file = env.TRADING_SCENE_TOKEN_FILE?.trim();
  let raw: string;
  if (file) {
    const info = statSync(file);
    if (!info.isFile()) throw new Error(`TRADING_SCENE_TOKEN_FILE is not a file: ${file}`);
    if (process.platform !== "win32" && (info.mode & 0o077) !== 0) {
      throw new Error(`Refusing ${file}: it is readable by other users. Run: chmod 600 "${file}"`);
    }
    raw = readFileSync(file, "utf8");
  } else {
    raw = env.TRADING_SCENE_TOKEN ?? "";
  }
  const token = raw.trim();
  if (!token) throw new Error("No token. Set TRADING_SCENE_TOKEN_FILE (recommended) or TRADING_SCENE_TOKEN.");
  if (!TOKEN_SHAPE.test(token)) throw new Error("The token does not look like a Trading Scene connection token (tsk_…).");
  return token;
}

/**
 * The Platform address, refusing one that would send the token in the clear
 * over a network: plain http is accepted only for this computer.
 */
export function platformUrl(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.TRADING_SCENE_URL?.trim() || "http://127.0.0.1:4000";
  let url: URL;
  try { url = new URL(raw); } catch { throw new Error(`TRADING_SCENE_URL is not a URL: ${raw}`); }
  const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
    throw new Error("TRADING_SCENE_URL must be https, or http on this computer (127.0.0.1 / localhost).");
  }
  if (url.username || url.password) throw new Error("TRADING_SCENE_URL must not contain credentials.");
  return url.origin;
}

/**
 * When the Platform cannot be asked who this is at start-up, offer only
 * `ts_whoami`, which says why, rather than tools that would all fail.
 */
function unavailableServer(error: ToolError): McpServer {
  const server = new McpServer({ name: "trading-scene", version: MCP_SERVER_VERSION });
  server.registerTool("ts_whoami", {
    title: "Who am I", description: "Why Trading Scene is not available to this MCP server right now.",
    inputSchema: z.object({}),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, () => {
    const payload = { error: { code: error.code, message: error.message,
      remedy: `${error.remedy ?? ""} Then restart this MCP server (in Claude Code: /mcp).`.trim(), retryable: true } };
    return { isError: true, content: [{ type: "text", text: JSON.stringify(payload) }], structuredContent: payload };
  });
  return server;
}

async function main(): Promise<void> {
  const url = platformUrl();
  const api = platformApi(url, readToken());
  let server: McpServer;
  try {
    const identity = (await api<Identity>("GET", "/api/auth/ai-connections/current")).body;
    server = buildMcpServer(api, identity);
    process.stderr.write(`trading-scene MCP: connected to ${url} as "${identity.connection?.name ?? "?"}" ` +
      `(${identity.connection?.scopes.join(", ") ?? "no scopes"})\n`);
  } catch (error) {
    if (!(error instanceof ToolError)) throw error;
    process.stderr.write(`trading-scene MCP: ${error.message}\n`);
    server = unavailableServer(error);
  }
  await server.connect(new StdioServerTransport());
}

if (require.main === module) {
  main().catch((error: unknown) => {
    process.stderr.write(`trading-scene MCP: ${(error as Error).message}\n`);
    process.exit(1);
  });
}
