/**
 * The session cookie's lifetime, on its own so that modules which only need the
 * number (the revocation repository, loaded with every request user) do not pull
 * the cookie-signing module into their import graph — the alert path's static
 * guard (`tests/alertIsolation.test.ts`) refuses any module that signs with a secret.
 */

/** 90 days. Long enough that the user is never asked again in practice. */
export const SESSION_TTL_MS = 90 * 24 * 60 * 60 * 1000;
