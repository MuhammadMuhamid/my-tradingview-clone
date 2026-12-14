/**
 * ACCT-01: friendly failure copy.
 *
 * - `lib/errorCopy` no longer tells anyone to hover for a reason (Fable U-05):
 *   the fallback is a sentence that says what to do, and the cause stays in
 *   `detail` for the Details line.
 * - `lib/accountCopy` turns a failed sign-in, sign-up, two-factor, onboarding,
 *   verification or account-security request into a plain sentence (Fable
 *   U-07), by request and status, using the server's sentence only when it was
 *   written for a person.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { ApiError } from "../lib/api";
import {
  UNRECOGNISED_FAILURE, describeAction, describeFailure, failureReason, ourSentence, ownRefusal, shortReason,
} from "../lib/errorCopy";
import {
  SERVER_FAILED, SIGNED_OUT, SIGNIN_EXPIRED, TOO_MANY, UNREACHABLE, accountFailure,
} from "../lib/accountCopy";

const CAUSES: unknown[] = [
  "Unexpected token < in JSON at position 0",
  "Bot is halted",
  "",
  new Error("something odd"),
  new TypeError("Failed to fetch"),
  new ApiError(302, "302 Found"),
  new ApiError(0, ""),
  new ApiError(400, "400 Bad Request"),
  new ApiError(401, "not authenticated"),
  new ApiError(404, "no route for GET /api/x"),
  new ApiError(429, "slow down"),
  new ApiError(502, "upstream exploded"),
  { weird: true },
];

test("no errorCopy sentence asks the reader to hover", () => {
  for (const cause of CAUSES) {
    const raw = cause instanceof Error ? cause.message : String(cause);
    for (const copy of [
      shortReason(raw), failureReason(cause),
      describeFailure(cause, "Price history").headline, describeAction(cause, "save the layout").headline,
    ]) {
      assert.doesNotMatch(copy, /hover/i, `${raw} → ${copy}`);
    }
  }
});

test("an unrecognised cause gets a sentence that says what to do, and keeps the cause", () => {
  assert.equal(shortReason("Bot is halted"), UNRECOGNISED_FAILURE);
  assert.equal(failureReason(new ApiError(302, "302 Found")), UNRECOGNISED_FAILURE);
  const copy = describeFailure(new Error("Bot is halted"), "The timeline");
  assert.equal(copy.headline, `The timeline could not be loaded. ${UNRECOGNISED_FAILURE}`);
  assert.equal(copy.detail, "Bot is halted", "the cause is kept verbatim for Details");
  // The recognised branches are unchanged.
  assert.equal(shortReason("HTTP 403"), "You may need to sign in again.");
  assert.equal(shortReason("fetch failed"), "The service did not answer. Try again shortly.");
});

test("ourSentence is the rule ownRefusal always applied, now reachable alone", () => {
  assert.equal(ourSentence("the benchmark is too short"), "The benchmark is too short.");
  assert.equal(ourSentence("400 Bad Request"), null);
  assert.equal(ourSentence("body must have required property 'x'"), null);
  assert.equal(ourSentence("x".repeat(400)), null);
  assert.equal(ownRefusal(new ApiError(422, "funding history is not offered")), "Funding history is not offered.");
  assert.equal(ownRefusal(new ApiError(401, "Your password isn't correct.")), null, "status test unchanged");
});

test("sign-in: a wrong password says what to check, in neutral words", () => {
  const copy = accountFailure(new ApiError(401, "Incorrect email or password"), "signin");
  assert.match(copy.headline, /^That email or username and password don't match\. Check both/);
  assert.equal(copy.detail, "", "nothing more to show");
  assert.match(accountFailure(new ApiError(400, "email and password are required"), "signin").headline,
    /^Enter your email \(or username\) and your password\.$/);
});

test("sign-up: an address already in use is not confirmed in so many words", () => {
  const copy = accountFailure(new ApiError(409, "An account with this email already exists. Sign in instead."), "signup");
  assert.doesNotMatch(copy.headline, /already exists/);
  assert.match(copy.headline, /If you already have an account, sign in instead\./);
  // The server's own validation sentences are already written for a person.
  assert.equal(accountFailure(new ApiError(400, "Enter a valid email address."), "signup").headline,
    "Enter a valid email address.");
  assert.equal(accountFailure(new ApiError(403, "New accounts are not being accepted right now."), "signup").headline,
    "New accounts are not being accepted right now.");
  // A lowercase internal string is not page copy; it goes to Details.
  const off = accountFailure(new ApiError(400, "accounts are disabled on this instance"), "signup");
  assert.doesNotMatch(off.headline, /instance/);
  assert.equal(off.detail, "accounts are disabled on this instance");
});

test("two-factor: a wrong code, a wrong recovery code and a timed-out step each say what to do", () => {
  assert.match(accountFailure(new ApiError(401, "That code isn't correct."), "code").headline,
    /^That code didn't work\. Enter the code your app shows now/);
  assert.match(accountFailure(new ApiError(401, "That code isn't correct."), "recovery").headline,
    /^That recovery code didn't work\..*works only once\.$/);
  for (const request of ["code", "recovery"] as const) {
    assert.equal(accountFailure(new ApiError(401, "That sign-in took too long. Start again."), request).headline,
      SIGNIN_EXPIRED);
  }
  assert.equal(accountFailure(new ApiError(429, "Too many attempts. Try again in a few minutes."), "code").headline,
    "Too many attempts. Try again in a few minutes.");
  assert.equal(accountFailure(new ApiError(429, "429 Too Many Requests"), "signin").headline, TOO_MANY);
});

test("no answer, or a server failure, is a plain sentence with the cause behind Details", () => {
  const offline = accountFailure(new TypeError("Failed to fetch"), "signin");
  assert.deepEqual(offline, { headline: UNREACHABLE, detail: "Failed to fetch" });
  const down = accountFailure(new ApiError(500, "Internal Server Error"), "onboarding");
  assert.deepEqual(down, { headline: SERVER_FAILED, detail: "Internal Server Error" });
});

test("onboarding and account requests: a lost session says sign in again", () => {
  assert.equal(accountFailure(new ApiError(401, "not authenticated"), "onboarding").headline, SIGNED_OUT);
  assert.equal(accountFailure(new ApiError(401, "not authenticated"), "account").headline, SIGNED_OUT);
  assert.match(accountFailure(new ApiError(404, "account not found"), "onboarding").headline, /could not be found/);
  // The account cards' own sentences, which failureReason used to replace with a status guess.
  assert.equal(accountFailure(new ApiError(403, "Verify your email address first."), "account").headline,
    "Verify your email address first.");
  assert.equal(failureReason(new ApiError(403, "Verify your email address first.")), "You may need to sign in again.",
    "the old guess, for the record");
  assert.equal(accountFailure(new ApiError(403, "Only the main administrator can manage members.", { code: "owner_only" }), "account").headline,
    "Only the main administrator can manage members.");
  assert.match(accountFailure(new ApiError(503, "Email isn't set up on this server yet."), "account").headline,
    /^Email isn't set up on this server yet/);
});

test("no account sentence asks the reader to hover", () => {
  for (const request of ["signin", "signup", "code", "recovery", "onboarding", "verify", "account"] as const) {
    for (const cause of CAUSES) assert.doesNotMatch(accountFailure(cause, request).headline, /hover/i);
  }
});
