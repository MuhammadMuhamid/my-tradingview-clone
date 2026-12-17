/**
 * Shariah Mode — the persistent operator switch that turns the exposure gate on.
 *
 * Stored SERVER-SIDE in `app_settings` (007_ma_alerts.sql), not in the browser.
 * That is the whole point: the gate in `gate.ts` runs inside the Platform
 * backend before any new-exposure intent proceeds, so the mode it reads must be
 * a fact the backend owns. A localStorage flag would make disabling the gate a
 * client-side action, which is exactly the bypass this must not have — the
 * frontend toggle writes here through the API and then reflects what the server
 * says.
 *
 * Default is OFF: an existing Trading Scene install behaves exactly as before
 * until the operator deliberately enables enforcement.
 *
 * OWNER17 SH-01 B1: each ACCOUNT owns its Mode (`shariah_account_modes`,
 * migration 074). One account's Mode never changes another's.
 */
import { getSetting } from "../repositories/appSettings";
import { query } from "../db/pool";

export const SHARIAH_MODE_SETTING_KEY = "shariah.mode";

/** "off" leaves behaviour unchanged; "enforce" gates new exposure to ELIGIBLE. */
export const SHARIAH_MODES = ["off", "enforce"] as const;
export type ShariahMode = (typeof SHARIAH_MODES)[number];

export const DEFAULT_SHARIAH_MODE: ShariahMode = "off";

export function isShariahMode(value: unknown): value is ShariahMode {
  return typeof value === "string" && (SHARIAH_MODES as readonly string[]).includes(value);
}

/**
 * Anything unrecognised — a missing row, a hand-edited value, a future mode
 * this build does not know — reads as the stored default rather than throwing.
 * Note this direction is deliberate: an unreadable setting must not silently
 * start blocking trades on an install that never enabled the feature.
 */
export function coerceShariahMode(value: unknown): ShariahMode {
  if (isShariahMode(value)) return value;
  if (value && typeof value === "object" && "mode" in value) {
    const inner = (value as { mode?: unknown }).mode;
    if (isShariahMode(inner)) return inner;
  }
  return DEFAULT_SHARIAH_MODE;
}

/**
 * OWNER17 SH-01 B1: the installation-wide value this key held before accounts
 * owned their Mode. Frozen: nothing writes `shariah.mode` any more. It is only
 * the starting Mode of an account that has not chosen one (below).
 */
export async function getLegacyInstallationShariahMode(): Promise<ShariahMode> {
  return coerceShariahMode(await getSetting<unknown>(SHARIAH_MODE_SETTING_KEY));
}

/**
 * THIS ACCOUNT's Mode. Read fresh on every call. There is deliberately NO
 * in-process cache: a cached mode (or a cached classification) is precisely
 * how a gate keeps allowing exposure after the operator turned enforcement on
 * or after an asset was re-screened.
 *
 * An account's own choice always wins. An account that never chose reads the
 * frozen legacy installation Mode, which only ever tightens: an installation
 * that enforced before accounts owned their Mode keeps enforcing for every
 * account until that account deliberately turns it off for itself. No other
 * account can move it, because no one writes the legacy key.
 *
 * `userId: null` is a background path with no owning account (a legacy,
 * unclaimed deployment). It reads no decisions in the gate, and its Mode is
 * the STRICTEST on the installation (review REVIEW-O17-SH01B1 #1): enforce
 * when the legacy Mode was ON or ANY account enforces. Otherwise the owner
 * turning their own Mode ON would leave every unclaimed automation of theirs
 * buying unscreened. It stays so until the deployment is claimed.
 */
export async function getShariahMode(userId: string | null): Promise<ShariahMode> {
  if (userId === null) {
    if (await getLegacyInstallationShariahMode() === "enforce") return "enforce";
    return (await anyAccountEnforces()) ? "enforce" : "off";
  }
  const { rows } = await query<{ mode: unknown }>(
    "SELECT mode FROM shariah_account_modes WHERE user_id = $1", [userId]);
  if (rows[0] && isShariahMode(rows[0].mode)) return rows[0].mode;
  return getLegacyInstallationShariahMode();
}

/** Sets THIS account's Mode only. Never the legacy installation key. */
export async function setShariahMode(userId: string, mode: ShariahMode): Promise<ShariahMode> {
  if (!isShariahMode(mode)) throw new Error(`invalid Shariah mode: ${JSON.stringify(mode)}`);
  await query(
    `INSERT INTO shariah_account_modes (user_id, mode) VALUES ($1, $2)
     ON CONFLICT (user_id) DO UPDATE SET mode = EXCLUDED.mode, updated_at = now()`,
    [userId, mode]);
  return mode;
}

/**
 * Whether any account OTHER than `userId` currently enforces (its own row, or
 * the legacy starting Mode when it has none). The execution Bot's installation
 * floor guards direct webhook BUYs that carry no account's decision, so it
 * stays armed while anyone enforces: one account turning its Mode off must not
 * lower protection another account relies on.
 */
export async function anotherAccountEnforces(userId: string): Promise<boolean> {
  return accountsEnforce(userId);
}

/** Whether any account at all currently enforces (its own row, or the legacy starting Mode). */
export async function anyAccountEnforces(): Promise<boolean> {
  return accountsEnforce(null);
}

async function accountsEnforce(excluding: string | null): Promise<boolean> {
  const legacy = await getLegacyInstallationShariahMode();
  const { rows } = await query<{ any: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM users u LEFT JOIN shariah_account_modes m ON m.user_id = u.id
        WHERE ($1::uuid IS NULL OR u.id <> $1::uuid) AND COALESCE(m.mode, $2) = 'enforce') AS any`,
    [excluding, legacy]);
  return rows[0]?.any === true;
}
