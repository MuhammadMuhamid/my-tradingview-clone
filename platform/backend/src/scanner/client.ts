import { config } from "../config";

export type ScannerMethod = "GET" | "POST" | "PATCH" | "DELETE";

export class ScannerServiceError extends Error {
  /** R22: why the service could not be reached (an error name/code only — never a body or URL), for the log. */
  constructor(message: string, readonly status: number, readonly reachFailure?: string) { super(message); }
}

/** R22: the transport failure's name and code (e.g. "TimeoutError", "TypeError:UND_ERR_SOCKET"). */
function reachFailureOf(error: unknown): string {
  const e = error as { name?: unknown; cause?: { code?: unknown; name?: unknown } } | null;
  const name = typeof e?.name === "string" ? e.name : "Error";
  const code = typeof e?.cause?.code === "string" ? e.cause.code : typeof e?.cause?.name === "string" ? e.cause.name : "";
  return code ? `${name}:${code}` : name;
}

function upstreamMessage(body: unknown, fallback: string): string {
  if (!body || typeof body !== "object" || Array.isArray(body)) return fallback;
  const value = body as { detail?: unknown; error?: unknown };
  if (typeof value.detail === "string" && value.detail) return value.detail;
  if (typeof value.error === "string" && value.error) return value.error;
  return fallback;
}

/**
 * Shared secret for the Platform -> Scanner channel (X-13). When
 * SCANNER_SERVICE_TOKEN is set it is sent on every request; a Scanner started
 * with the same value refuses any other caller. Unset on both sides keeps the
 * channel as it was (network isolation only). The value is never logged.
 */
export const SCANNER_TOKEN_HEADER = "x-scanner-token";

function configuredScannerToken(): string {
  return (process.env.SCANNER_SERVICE_TOKEN ?? "").trim();
}

/** Service-to-service request. No browser headers or credentials are forwarded. */
export async function scannerRequest<T>(input: {
  method: ScannerMethod;
  path: string;
  body?: unknown;
}, options: {
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  token?: string;
} = {}): Promise<T> {
  const baseUrl = options.baseUrl ?? config.scannerServiceUrl;
  if (!baseUrl) {
    throw new ScannerServiceError("Scanner service is not configured", 503);
  }

  const fetchImpl = options.fetchImpl ?? fetch;
  const token = options.token ?? configuredScannerToken();
  const headers: Record<string, string> = { accept: "application/json" };
  if (input.body !== undefined) headers["content-type"] = "application/json";
  if (token) headers[SCANNER_TOKEN_HEADER] = token;
  let response: Response;
  try {
    response = await fetchImpl(`${baseUrl}${input.path}`, {
      method: input.method,
      headers,
      ...(input.body === undefined ? {} : { body: JSON.stringify(input.body) }),
      signal: AbortSignal.timeout(options.timeoutMs ?? 15_000),
    });
  } catch (error) {
    throw new ScannerServiceError("Scanner service is unavailable", 503, reachFailureOf(error));
  }

  let payload: unknown = null;
  try { payload = await response.json(); } catch { /* mapped below without upstream internals */ }
  if (response.status === 401 || response.status === 403) {
    // The Scanner refused the Platform itself (token missing or mismatched).
    // Never pass that through as 401: the browser would read it as "your
    // session ended" and sign the user out for an operator misconfiguration.
    throw new ScannerServiceError("Scanner service refused the Platform's credentials", 502);
  }
  if (!response.ok) {
    const status = response.status >= 400 && response.status < 500 ? response.status : 502;
    const fallback = response.status >= 500
      ? "Scanner service failed to process the request"
      : `Scanner request rejected (${response.status})`;
    throw new ScannerServiceError(upstreamMessage(payload, fallback), status);
  }
  return payload as T;
}
