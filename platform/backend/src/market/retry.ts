export class ProviderHttpError extends Error {
  constructor(message: string, readonly status: number, readonly retryAfterMs: number | null = null) {
    super(message);
  }
}

/**
 * OWNER17:BT-02: a network failure that a later attempt may not repeat —
 * undici's `TypeError: fetch failed` (reset, refused, DNS, socket closed) or
 * the `TimeoutError` of a request's own `AbortSignal.timeout`. Never an
 * `AbortError`: that is the caller cancelling, and it must stop at once.
 */
export function isTransientNetworkError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.name === "TimeoutError") return true;
  return error instanceof TypeError && error.message === "fetch failed";
}

/**
 * A provider that kept failing at the network level after every bounded
 * attempt. `message` is one plain sentence a run may store as its reason;
 * the low-level cause is kept on `cause` for logs only.
 */
export class ProviderNetworkError extends Error {
  override readonly name = "ProviderNetworkError";
  constructor(message: string, readonly attempts: number, options?: { cause?: unknown }) {
    super(message, options);
  }
}

export async function withProviderRetry<T>(
  operation: (attempt: number) => Promise<T>,
  policy: { maxAttempts: number; baseDelayMs: number; maximumDelayMs: number; retryableStatuses: readonly number[] },
  sleep: (delayMs: number) => Promise<void> = (delayMs) => new Promise((resolve) => setTimeout(resolve, delayMs)),
): Promise<T> {
  let last: unknown;
  for (let attempt = 1; attempt <= policy.maxAttempts; attempt += 1) {
    try { return await operation(attempt); }
    catch (error) {
      last = error;
      const status = error instanceof ProviderHttpError ? error.status : null;
      // OWNER17:BT-02: a dropped connection or one request's own timeout is as
      // transient as a 503. A caller's abort (cancel) and a refusal are not.
      const retryable = (status !== null && policy.retryableStatuses.includes(status)) || isTransientNetworkError(error);
      if (!retryable || attempt === policy.maxAttempts) throw error;
      const exponential = Math.min(policy.maximumDelayMs, policy.baseDelayMs * 2 ** (attempt - 1));
      const retryAfter = error instanceof ProviderHttpError ? error.retryAfterMs : null;
      await sleep(Math.min(policy.maximumDelayMs, Math.max(exponential, retryAfter ?? 0)));
    }
  }
  throw last;
}

/**
 * A market-data source that is not available, as a fact rather than a fault.
 *
 * `restricted_location` is an HTTP 451 answer: the venue refuses this
 * machine's location under its own terms. It is never retried and nothing
 * falls back to another host or mirror for it. `not_connected` and
 * `not_supported` are declarations the adapter makes before any request.
 * `reason` is one plain sentence a reader can be shown as it is.
 */
export class ProviderUnavailableError extends Error {
  override readonly name = "ProviderUnavailableError";
  /**
   * A fact about this installation, not a server fault: a route that lets it
   * reach Fastify's error handler answers 422 with `reason` as the message
   * (that handler hides the message of every 5xx).
   */
  readonly statusCode = 422;
  constructor(readonly reason: string,
    readonly kind: "restricted_location" | "not_connected" | "not_supported") {
    super(reason);
  }
}

const RESTRICTED_VENUE_HOSTS: readonly [suffix: string, label: string][] = [
  // binance.vision is Binance's own market-data host (an operator's explicit
  // choice); a refusal from it is still Binance refusing this location.
  ["binance.us", "Binance.US"], ["binance.com", "Binance"], ["binance.vision", "Binance"],
];

function restrictedVenue(url: string | URL): string | null {
  let host = "";
  try { host = new URL(String(url)).hostname.toLowerCase(); } catch { return null; }
  return RESTRICTED_VENUE_HOSTS.find(([suffix]) => host === suffix || host.endsWith(`.${suffix}`))?.[1] ?? null;
}

/** The plain sentence for an HTTP 451 from `url`, naming the venue when it is known. */
export function restrictedLocationReason(url: string | URL): string {
  return `${restrictedVenue(url) ?? "This venue"} is not available from this location`;
}

/**
 * The typed refusal for a response status, or null when it is not one.
 *
 * 451 from any venue. 403 as well from Binance and Binance.US hosts, whose
 * location block can arrive as either (DATA-01/DATA-03). Neither is retried
 * and no other host is tried in its place.
 */
export function locationRefusal(url: string | URL, status: number): ProviderUnavailableError | null {
  if (status === 451 || (status === 403 && restrictedVenue(url) !== null)) {
    return new ProviderUnavailableError(restrictedLocationReason(url), "restricted_location");
  }
  return null;
}
