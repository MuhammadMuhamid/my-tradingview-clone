/**
 * The MCP server's only way into Trading Scene: the Platform's own HTTP API,
 * called with the person's AI connection token.
 *
 * No database access and no copy of any business rule. Ownership, scope and
 * role checks all happen in the Platform, on every call; this file only turns
 * the Platform's answers into the typed tool errors of the MCP contract.
 *
 * The token is sent in the Authorization header only, and never logged or put
 * into an error message.
 */

export type ToolErrorCode =
  | "INVALID_INPUT" | "NOT_FOUND" | "PERMISSION_DENIED" | "UNSUPPORTED_CAPABILITY"
  | "STALE_REVISION" | "SERVICE_UNAVAILABLE" | "CONFLICT" | "QUOTA_EXCEEDED";

/** A failure the model can act on: a code, a plain message, what to do next. */
export class ToolError extends Error {
  constructor(readonly code: ToolErrorCode, message: string, readonly remedy?: string,
    readonly details: Record<string, unknown> = {}) {
    super(message);
  }
  get retryable(): boolean {
    return this.code === "SERVICE_UNAVAILABLE" || this.code === "STALE_REVISION";
  }
}

export interface ApiResponse<T> { status: number; body: T; headers: Headers }

export type ApiMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
export type PlatformApi = <T = unknown>(method: ApiMethod, path: string,
  body?: unknown, options?: { allow?: number[] }) => Promise<ApiResponse<T>>;

/** The Platform's own refusal text, short and from this codebase (never a stack). */
const serverMessage = (body: unknown): string => {
  const text = typeof body === "object" && body !== null ? (body as { error?: unknown }).error : undefined;
  return typeof text === "string" ? text.slice(0, 500) : "";
};

/** Map a refused call to the typed error the tool returns. */
export function errorFor(status: number, body: unknown): ToolError {
  const said = serverMessage(body);
  if (status === 401) {
    return new ToolError("PERMISSION_DENIED", said || "This connection no longer works.",
      "Create a new connection in Trading Scene → Profile → Connected applications, then restart this MCP server.");
  }
  if (status === 403) {
    const scope = (body as { scope?: unknown } | null)?.scope;
    return new ToolError("PERMISSION_DENIED", said || "This connection is not allowed to do that.",
      typeof scope === "string" ? `It needs "${scope}". Create a connection with "Look and edit my charts".` : undefined,
      typeof scope === "string" ? { scope } : {});
  }
  // Somebody else's object and a missing one look the same, by design.
  if (status === 404) return new ToolError("NOT_FOUND", said || "Not found.");
  if (status === 409) return new ToolError("STALE_REVISION", "It changed since you read it.", "Read it again, then retry.");
  if (status === 422) return new ToolError("UNSUPPORTED_CAPABILITY", said || "Not supported for this market.");
  if (status === 400) return new ToolError("INVALID_INPUT", said || "The request was not valid.");
  if (status === 429) return new ToolError("QUOTA_EXCEEDED", said || "Trading Scene is busy or rate-limited.", "Wait a little, then retry.");
  return new ToolError("SERVICE_UNAVAILABLE", status >= 500 && said ? `Trading Scene could not do this: ${said}`
    : `Trading Scene answered ${status}.`, "Retry later. Nothing was fabricated.");
}

const TIMEOUT_MS = 20_000;

/**
 * An API bound to one Platform URL and one token. `fetchImpl` is the test seam:
 * the protocol tests hand in a Fastify `inject`, so they run the real routes
 * and the real session gate without a socket.
 */
export function platformApi(baseUrl: string, token: string,
  fetchImpl: typeof fetch = fetch): PlatformApi {
  const base = baseUrl.replace(/\/+$/, "");
  return async <T>(method: ApiMethod, path: string, body?: unknown, options: { allow?: number[] } = {}) => {
    let res: Response;
    try {
      res = await fetchImpl(`${base}${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, accept: "application/json",
          ...(body === undefined ? {} : { "content-type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
        redirect: "error",
      });
    } catch (error) {
      const timedOut = (error as Error).name === "TimeoutError";
      throw new ToolError("SERVICE_UNAVAILABLE", timedOut
        ? "Trading Scene did not answer within 20 seconds."
        : `Trading Scene is not reachable at ${base}.`, "Start Trading Scene (or check TRADING_SCENE_URL), then retry.");
    }
    const text = await res.text();
    let parsed: unknown = null;
    try { parsed = text ? JSON.parse(text) : null; } catch { parsed = null; }
    if (res.ok || options.allow?.includes(res.status)) return { status: res.status, body: parsed as T, headers: res.headers };
    throw errorFor(res.status, parsed);
  };
}
