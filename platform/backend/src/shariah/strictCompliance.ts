/**
 * R26 M-4 (owner decision 2026-12-21): STRICT compliance, opt-in per account.
 *
 * Kept apart from `freshness.ts` on purpose: the advisory re-review interval
 * there still never demotes anything and never reaches the gate. This module
 * is the account's separate, explicit hard-expiry rule (migration 101).
 */
import { query } from "../db/pool";
import type { Ageable } from "./freshness";

const DAY_MS = 86_400_000;
/** The same tolerance `publication.ts` allows a review stamp ahead of the clock. */
const FUTURE_STAMP_TOLERANCE_MS = 60_000;

// Strict compliance
// is a separate, explicit per-account choice (migration 101, default OFF): with
// it ON, a settled decision stops admitting NEW exposure — it is read as REVIEW
// by the exposure gate and by every status surface (they read the same
// repository) — when
//   - it is EXPIRED: its age (reviewedAt, else publishedAt) has reached the hard
//     expiry. Exactly at N days counts as expired (fail closed at the boundary);
//   - its age is UNKNOWN (no usable date);
//   - it CONFLICTS with another settled decision of the same account
//     (`repositories/shariah.ts` finds those).
// Nothing is rewritten: classification, methodology, citations and history stay
// as published, so the operator re-screens and re-publishes as usual. SELLs and
// exits never read any of this. None of it is a religious ruling; it is the
// account's own freshness rule for its own research.

export interface ShariahCompliancePolicy {
  strict: boolean;
  /** Required while strict is on; 1..3650. */
  hardExpiryDays: number | null;
}

export const NO_STRICT_COMPLIANCE: ShariahCompliancePolicy = { strict: false, hardExpiryDays: null };
export const MAX_HARD_EXPIRY_DAYS = 3650;

/** Why a settled decision is held under strict compliance; null when it is not. */
export type StrictHold = "expired" | "unknown_age" | "conflicting";

export const STRICT_HOLD_REASON: Record<StrictHold, string> = {
  expired: "Strict compliance is on and this decision has reached your hard expiry, so it counts as REVIEW for new " +
    "exposure until it is re-screened and re-published. The decision, its methodology and citations are unchanged.",
  unknown_age: "Strict compliance is on and this decision has no review or publication date, so its age is unknown " +
    "and it counts as REVIEW for new exposure until it is re-published.",
  conflicting: "Strict compliance is on and another of your settled decisions for the same verified asset (another " +
    "venue's listing, or your earlier installation-wide decision) says EXCLUDED, so this one counts as REVIEW for new " +
    "exposure until the two agree.",
};

/**
 * The time half of the strict rule, pure. Only a SCREENED decision whose public
 * answer would otherwise be ELIGIBLE or EXCLUDED can be held; an EXCLUDED one is
 * left EXCLUDED (holding it would only weaken it to REVIEW, and REVIEW and
 * EXCLUDED both refuse a BUY anyway).
 */
export function strictTimeHold(
  asset: Ageable & { effectiveStatus: string }, policy: ShariahCompliancePolicy, now = Date.now(),
): StrictHold | null {
  if (!policy.strict || policy.hardExpiryDays === null) return null;
  if (asset.lifecycle !== "SCREENED" || asset.effectiveStatus !== "ELIGIBLE") return null;
  const stamp = asset.reviewedAt ?? asset.publishedAt;
  const ms = stamp ? Date.parse(stamp) : Number.NaN;
  if (!Number.isFinite(ms)) return "unknown_age";
  // R26 review R-3: a stamp in the future (legacy/imported/clock-skewed rows; publication
  // itself refuses > now + 60 s) has no knowable age — never "fresh until then + N days".
  if (ms > now + FUTURE_STAMP_TOLERANCE_MS) return "unknown_age";
  return now - ms >= policy.hardExpiryDays * DAY_MS ? "expired" : null;
}

export async function getShariahCompliancePolicy(userId: string): Promise<ShariahCompliancePolicy> {
  const { rows } = await query<{ strict: boolean; hard_expiry_days: number | null }>(
    "SELECT strict, hard_expiry_days FROM shariah_account_compliance_policies WHERE user_id = $1::uuid", [userId]);
  return rows[0] ? { strict: rows[0].strict, hardExpiryDays: rows[0].hard_expiry_days } : { ...NO_STRICT_COMPLIANCE };
}

/** THIS account's strict setting only. Strict ON needs an explicit hard expiry. */
export async function setShariahCompliancePolicy(
  userId: string, policy: ShariahCompliancePolicy,
): Promise<ShariahCompliancePolicy> {
  const days = policy.hardExpiryDays;
  if (days !== null && (!Number.isInteger(days) || days <= 0 || days > MAX_HARD_EXPIRY_DAYS)) {
    throw new Error(`hardExpiryDays must be a whole number of days from 1 to ${MAX_HARD_EXPIRY_DAYS}, or null`);
  }
  if (policy.strict && days === null) throw new Error("strict compliance needs a hard expiry in days");
  const { rows } = await query<{ strict: boolean; hard_expiry_days: number | null }>(
    `INSERT INTO shariah_account_compliance_policies (user_id, strict, hard_expiry_days, updated_at)
     VALUES ($1, $2, $3, now())
     ON CONFLICT (user_id) DO UPDATE SET strict = $2, hard_expiry_days = $3, updated_at = now()
     RETURNING strict, hard_expiry_days`,
    [userId, policy.strict, days],
  );
  return { strict: rows[0]!.strict, hardExpiryDays: rows[0]!.hard_expiry_days };
}
