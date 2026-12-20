/**
 * One call to a Research controller (`python3 -m backtester`), as the
 * Research gateway has always made it (moved here unchanged from
 * `api/routes/researchGateway.ts`) so the compute-device runner can drive its
 * OWN computer's Research service the same way (OWNER17:D1).
 *
 * Imports nothing from the server (no config, no database): the runner loads it.
 *
 *   RESEARCH_CONTROLLER_URL    default http://127.0.0.1:8765 (the controller binds loopback only)
 *   RESEARCH_CONTROLLER_TOKEN  sent as `X-Backtester-Token`
 */
export const RESEARCH_UNAVAILABLE =
  "Research recipes need the Research service, which is not running. Backtest, Optimize's own settings search and Stress work without it.";

export function controllerUrl(env: NodeJS.ProcessEnv = process.env): string {
  return (env.RESEARCH_CONTROLLER_URL?.trim() || "http://127.0.0.1:8765").replace(/\/+$/, "");
}

export class Unavailable extends Error {}
export class ControllerRefused extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

export interface ControllerAt { url: string; token?: string | undefined }

/** One call to the controller. Unreachable → `Unavailable`; a refusal → `ControllerRefused` with its words. */
export async function controller<T>(
  path: string, init: { method?: string; body?: unknown; timeoutMs?: number } = {},
  at: ControllerAt = { url: controllerUrl(), token: process.env.RESEARCH_CONTROLLER_TOKEN?.trim() },
): Promise<T> {
  const token = at.token;
  let res: Response;
  try {
    res = await fetch(`${at.url}${path}`, {
      method: init.method ?? "GET",
      headers: {
        accept: "application/json",
        ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
        ...(token ? { "x-backtester-token": token } : {}),
      },
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
      signal: AbortSignal.timeout(init.timeoutMs ?? 5_000),
    });
  } catch {
    throw new Unavailable(RESEARCH_UNAVAILABLE);
  }
  let payload: unknown = null;
  try { payload = await res.json(); } catch { payload = null; }
  if (res.status === 401) {
    throw new Unavailable(
      "The Research service is running but refused this server's token. Set the same value in "
      + "RESEARCH_CONTROLLER_TOKEN here and BACKTESTER_SERVICE_TOKEN on the Research service.");
  }
  if (!res.ok) {
    const p = payload as { error?: string; errors?: string[] } | null;
    throw new ControllerRefused(res.status, p?.errors?.join("; ") || p?.error || `Research refused the request (${res.status})`);
  }
  return payload as T;
}
