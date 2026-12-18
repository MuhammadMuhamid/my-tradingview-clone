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
import { ADMIN_USER_ID } from "../repositories/users";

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
 * the INSTALLATION OWNER's own Mode (`floorModeOfInstallation`): those
 * automations, like all existing Execution Bot data, belong to the owner's
 * account (owner decision 2026-12-18). Another account's Mode never changes
 * them (OWNER17:ACCT-B review H1, mission §6 "a friend's change cannot alter
 * another user's trades").
 */
export async function getShariahMode(userId: string | null): Promise<ShariahMode> {
  if (userId === null) return floorModeOfInstallation();
  const { rows } = await query<{ mode: unknown }>(
    "SELECT mode FROM shariah_account_modes WHERE user_id = $1", [userId]);
  if (rows[0] && isShariahMode(rows[0].mode)) return rows[0].mode;
  return getLegacyInstallationShariahMode();
}

/**
 * The account whose Mode the installation-wide floor follows: the original
 * owner account, which owns the legacy (unclaimed) automations and every
 * existing Execution Bot bot, key and trade (owner decision 2026-12-18 #3).
 * Until Lane C gives each account its own Bot data and floor, no other
 * account's Mode is pushed to the Bot or applied to ownerless automations.
 */
export const INSTALLATION_FLOOR_OWNER_ID = ADMIN_USER_ID;

/** Whether this account's Mode is the one the installation floor follows. */
export const ownsInstallationFloor = (userId: string | null): boolean => userId === INSTALLATION_FLOOR_OWNER_ID;

/**
 * The installation floor: the owner account's own Mode (its own choice, or
 * the frozen legacy installation Mode it starts from). Owner ON arms it
 * exactly as before; no other account can raise or lower it.
 */
export async function floorModeOfInstallation(): Promise<ShariahMode> {
  return getShariahMode(INSTALLATION_FLOOR_OWNER_ID);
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

