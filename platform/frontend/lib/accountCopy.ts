/**
 * What a failed sign-in, sign-up, setup or account-security request says.
 *
 * ── ACCT-01 (Fable U-07) ───────────────────────────────────────────────────
 *
 * The sign-in, two-factor, onboarding and verification screens printed the
 * server's `error` field as it came — "email and password are required",
 * "not authenticated", "account not found", or "Sign-in failed" for a network
 * failure that never reached the server. This turns a failed request into one
 * plain sentence saying what happened and what to do, and keeps the cause
 * verbatim as `detail` for the "Details" line when the sentence is a generic
 * one (a server or network failure). When the sentence IS the answer — ours,
 * or written here for a known refusal — there is nothing more to show.
 *
 * The auth routes send no error codes, so the decision is by the request and
 * the HTTP status, and — within a 4xx — by whether the server's text reads as
 * a sentence written for a person (capitalised, see `ourSentence`). Every
 * capitalised auth string the backend sends today is one; the lowercase ones
 * ("not authenticated", "account not found") are plumbing.
 *
 * Copy only: nothing here changes what is accepted or refused.
 */
import { ApiError } from "./api";
import { causeText, ourSentence, type FailureCopy } from "./errorCopy";

/** Which request failed: the same status means different things on each. */
export type AccountRequest =
  | "signin" | "signup" | "code" | "recovery" | "onboarding" | "verify" | "account"
  /** OWNER17:INVITE-01: an invitation code typed on the sign-in page; the server's sentences are the answer. */
  | "invite";

export const UNREACHABLE = "Trading Scene could not be reached. Check your internet connection, then try again.";
export const SERVER_FAILED = "Something went wrong on our side. Try again in a moment.";
export const TOO_MANY = "Too many attempts in a short time. Wait a minute, then try again.";
export const SIGNED_OUT = "You have been signed out. Sign in again, then try once more.";
export const SIGNIN_EXPIRED = "This sign-in step timed out. Select Start over and sign in again.";

/**
 * Sentences for refusals whose server text is terse, internal, or (signup 409)
 * says more than it needs to.
 */
const KNOWN: Partial<Record<AccountRequest, Partial<Record<number, string>>>> = {
  signin: {
    400: "Enter your email (or username) and your password.",
    401: "That email or username and password don't match. Check both and try again; passwords are case-sensitive.",
  },
  signup: {
    // Neutral on purpose: the page does not confirm which addresses have accounts.
    409: "We couldn't create an account with this email. If you already have an account, sign in instead.",
  },
  code: {
    401: "That code didn't work. Enter the code your app shows now (it changes every 30 seconds). "
      + "If codes keep failing, check that your phone sets its clock automatically.",
  },
  recovery: {
    401: "That recovery code didn't work. Check it was typed exactly as saved. Each recovery code works only once.",
  },
  onboarding: {
    401: SIGNED_OUT,
    404: "This account could not be found. Sign in again.",
  },
  account: {
    401: SIGNED_OUT,
    502: "The email couldn't be sent. Try again in a few minutes.",
    503: "Email isn't set up on this server yet, so no email can be sent. This installation's operator can set it up.",
  },
};

function statusOf(cause: unknown): number | null {
  const status = (cause as { status?: unknown } | null)?.status;
  return typeof status === "number" ? status : null;
}

/** A capitalised sentence the server wrote for a person, as page copy; else null. */
function serverSentence(cause: unknown): string | null {
  const text = String((cause as { detail?: unknown } | null)?.detail ?? "").trim();
  return /^[A-Z]/.test(text) ? ourSentence(text) : null;
}

export function accountFailure(cause: unknown, request: AccountRequest): FailureCopy {
  const status = statusOf(cause);
  const raw = causeText(cause);
  const plain = (headline: string): FailureCopy => ({ headline, detail: "" });
  const generic = (headline: string): FailureCopy => ({ headline, detail: raw });

  // No status: the request never got an answer (offline, DNS, the server down).
  if (status === null) return generic(UNREACHABLE);
  // The two-factor step's own timeout: the same 401 as a wrong code, other words.
  if ((request === "code" || request === "recovery") && status === 401
    && /took too long|start again/i.test(raw)) return plain(SIGNIN_EXPIRED);
  const known = KNOWN[request]?.[status];
  if (known) return plain(known);
  if (status === 429) return plain(serverSentence(cause) ?? TOO_MANY);
  if (status >= 500) return generic(SERVER_FAILED);
  const own = serverSentence(cause);
  if (own) return plain(own);
  if (status === 401) return plain(SIGNED_OUT);
  if (status === 403) return generic("Your account isn't allowed to do this.");
  if (status === 404) return generic("That wasn't found. Reload the page and try again.");
  return generic("That didn't work. Check what you entered and try again.");
}

/**
 * The body of a failed `fetch` as an `ApiError`, so `accountFailure` can judge
 * it by status. `error` is the server's text, or "" when it sent none.
 */
export async function failedResponse(res: Response): Promise<ApiError> {
  const body = (await res.json().catch(() => ({}))) as { error?: unknown };
  const text = typeof body.error === "string" && body.error ? body.error : `${res.status} ${res.statusText}`.trim();
  return new ApiError(res.status, text);
}

/** OWNER17:LANE-D: what the operator capability adds — installation-wide controls, not more of the product. */
export const INSTALLATION_CONTROLS_COPY =
  "This account also runs this installation's shared controls: the global halt and risk limits, "
  + "and the shared screener and Shariah registry settings. Everything else is the same for every account.";

/** OWNER17:LANE-D (§4.10): the one account that stays. */
export const OWNER_UNDELETABLE_COPY =
  "This is the installation owner account — everything from before accounts belongs to it — so it cannot be deleted.";
