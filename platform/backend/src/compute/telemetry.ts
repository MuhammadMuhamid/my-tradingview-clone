/**
 * OWNER17:CMP-08 — what the account's computers last reported, stored bounded.
 *
 * One row per computer (`compute_device_reports`, migration 079), replaced in
 * place at most once every `REPORT_EVERY_MS`: the condition is in the upsert
 * itself, so a computer polling every few seconds on several lanes causes at
 * most four writes a minute, and nothing is ever written per evaluation.
 */
import { query } from "../db/pool";
import { COMPUTE_DEVICE_SCOPE } from "../security/aiTokens";
import { parseRunner, parseSample, type DeviceSample } from "./deviceSample";

/** A computer's sample is stored at most this often. */
export const REPORT_EVERY_MS = 15_000;
/** A computer is "online" while its latest report is at most this old (three report periods). */
export const ONLINE_WITHIN_MS = 3 * REPORT_EVERY_MS;

/**
 * Store a computer's report if the stored one is older than `REPORT_EVERY_MS`.
 * Returns whether a row was written. A malformed sample is dropped (the
 * computer's time of contact is still recorded).
 */
export async function recordReport(deviceId: string, raw: unknown): Promise<boolean> {
  const r = (raw && typeof raw === "object" ? raw : {}) as { sample?: unknown; runner?: unknown };
  const sample = parseSample(r.sample);
  const runner = parseRunner(r.runner);
  const { rows } = await query(
    `INSERT INTO compute_device_reports AS d (device_id, reported_at, sample, runner)
     VALUES ($1, now(), $2::jsonb, $3)
     ON CONFLICT (device_id) DO UPDATE
        SET reported_at = now(), sample = EXCLUDED.sample, runner = COALESCE(EXCLUDED.runner, d.runner)
      WHERE d.reported_at < now() - make_interval(secs => $4::double precision / 1000)
     RETURNING device_id`,
    [deviceId, sample ? JSON.stringify(sample) : null, runner, REPORT_EVERY_MS]);
  return rows.length > 0;
}

/** The result of a computer's engine check at claim time (always written: it changes rarely). */
export async function recordEngineCheck(deviceId: string, match: boolean, pineMatch: boolean | null = null): Promise<void> {
  // R25: pine_match only means something when the native engine matches (otherwise the claim is refused).
  const pine = match ? pineMatch : null;
  await query(
    `INSERT INTO compute_device_reports AS d (device_id, reported_at, engine_match, pine_match, engine_checked_at)
     VALUES ($1, now(), $2, $3, now())
     ON CONFLICT (device_id) DO UPDATE SET engine_match = $2, pine_match = $3, engine_checked_at = now()
      WHERE d.engine_match IS DISTINCT FROM $2 OR d.pine_match IS DISTINCT FROM $3
         OR d.engine_checked_at < now() - interval '1 minute'`,
    [deviceId, match, pine]);
}

/** One computer as the account's pages describe it. */
export interface ComputerView {
  id: string;
  name: string;
  /** The key still works: not disconnected, not expired, not ended by "sign out everywhere". */
  authorized: boolean;
  status: "active" | "expired" | "ended" | "disconnected";
  createdAt: string;
  expiresAt: string;
  /** Latest contact: its last stored report, or the key's last use. */
  lastSeenAt: string | null;
  /** Reported within `ONLINE_WITHIN_MS`. */
  online: boolean;
  reportedAt: string | null;
  sample: DeviceSample | null;
  runner: string | null;
  /** null: no claim checked yet. */
  engineMatch: boolean | null;
  /** R25: the last claim's Pine engine check (false: native runs only); null before a claim or when engineMatch is false. */
  pineMatch: boolean | null;
}

interface Row {
  id: string; name: string; created_at: Date; expires_at: Date; last_used_at: Date | null;
  revoked: boolean; expired: boolean; ended: boolean;
  reported_at: Date | null; sample: DeviceSample | null; runner: string | null; engine_match: boolean | null; pine_match: boolean | null; online: boolean;
}

/**
 * The account's computers (not disconnected), plus any computers named in
 * `alsoIds` that belong to the same account (e.g. one that finished part of a
 * search before it was disconnected). Another account's computer is never
 * returned, whatever ids are passed.
 */
export async function listComputers(userId: string, alsoIds: readonly string[] = []): Promise<ComputerView[]> {
  const { rows } = await query<Row>(
    `SELECT t.id, t.name, t.created_at, t.expires_at, t.last_used_at, t.revoked_at IS NOT NULL AS revoked,
            t.expires_at <= now() AS expired, t.session_version <> u.session_version AS ended,
            r.reported_at, r.sample, r.runner, r.engine_match, r.pine_match,
            COALESCE(r.reported_at > now() - make_interval(secs => $3::double precision / 1000), false) AS online
       FROM ai_tokens t JOIN users u ON u.id = t.user_id
       LEFT JOIN compute_device_reports r ON r.device_id = t.id
      WHERE t.user_id = $1 AND $4 = ANY(t.scopes) AND (t.revoked_at IS NULL OR t.id = ANY($2::uuid[]))
      ORDER BY t.created_at DESC`,
    [userId, [...alsoIds], ONLINE_WITHIN_MS, COMPUTE_DEVICE_SCOPE]);
  return rows.map((r) => {
    const status = r.revoked ? "disconnected" : r.ended ? "ended" : r.expired ? "expired" : "active";
    const seen = [r.reported_at, r.last_used_at].filter((d): d is Date => d !== null).sort((a, b) => b.getTime() - a.getTime())[0];
    return {
      id: r.id, name: r.name, authorized: status === "active", status,
      createdAt: r.created_at.toISOString(), expiresAt: r.expires_at.toISOString(),
      lastSeenAt: seen ? seen.toISOString() : null,
      online: status === "active" && r.online,
      reportedAt: r.reported_at ? r.reported_at.toISOString() : null,
      sample: r.sample, runner: r.runner, engineMatch: r.engine_match, pineMatch: r.engine_match === true ? r.pine_match : null,
    };
  });
}
