/**
 * R26 M-1 (owner decision 2026-12-21): a third-party or custom automation
 * receiver is NOT trusted to honour a Shariah decision.
 *
 * The gate answers for the Binance Spot listing a deployment names. A 3Commas
 * bot behind `bot_uuid`, or a custom webhook receiver that is not this
 * installation's own Execution Bot, may trade futures or margin, short or
 * reverse, or another venue or pair — an ELIGIBLE spot answer says nothing
 * about that. So, while the owning account's Shariah Mode is on, a BUY
 * delivered to such a receiver needs explicit, scoped evidence: the owning
 * account's attestation that the receiver trades only Spot, the same pair,
 * unleveraged and long only, bound to this deployment's delivery mode, symbol
 * and receiver target (hash of URL / 3Commas bot UUID). Any edit of those makes
 * it stale; a newer statement version invalidates it; it can be revoked.
 * Without a current attestation the BUY is refused (fail closed); SELLs are
 * never refused here (an exit must stay possible).
 *
 * "First party" is only a `custom` receiver at this installation's own
 * Execution Bot origin (`BOT_PUBLIC_ORIGIN` or `MANUAL_TRADING_BOT_URL`) with
 * the shared HMAC secret configured: that receiver verifies the signed
 * Shariah block itself and enforces its own floor. Paper and off deliveries
 * send nothing anywhere.
 */
import { createHash } from "node:crypto";
import { config } from "../config";
import { query } from "../db/pool";
import type { DeploymentRow } from "../types/deployments";
import { ShariahExposureBlockedError, type ShariahRequestContext } from "./gate";
import { TS_SHARIAH_V1 } from "./policy";

export const ATTESTATION_STATEMENT_VERSION = "TS_AUTOMATION_SPOT_LONG_V1";
export const ATTESTATION_STATEMENT =
  "I confirm that the receiver of this automation trades only Spot, only this automation's pair, " +
  "with no leverage or margin, and never opens a short or reversal position. Trading Scene cannot verify " +
  "this; under Shariah Mode it relies on this statement for new exposure, and it is not a religious ruling.";

export type ReceiverKind = "internal" | "first_party" | "third_party";

type ReceiverFields = Pick<DeploymentRow, "delivery" | "webhookUrl" | "botUuid">;

function originOf(value: string | null | undefined): string | null {
  if (!value) return null;
  try { return new URL(value).origin; } catch { return null; }
}

/** Who will act on this automation's signals, as far as Shariah evidence is concerned. */
export function receiverKind(
  dep: ReceiverFields,
  cfg: { botPublicOrigin: string; manualTradingBotUrl: string; manualTradingHmacSecret: string } = config,
): ReceiverKind {
  if (dep.delivery === "paper" || dep.delivery === "off") return "internal";
  if (dep.delivery !== "custom" || !cfg.manualTradingHmacSecret) return "third_party";
  const target = originOf(dep.webhookUrl);
  const own = [cfg.botPublicOrigin, originOf(cfg.manualTradingBotUrl)].filter((o): o is string => !!o);
  return target !== null && own.includes(target) ? "first_party" : "third_party";
}

/** The receiver target the attestation is scoped to. Any change of either field changes it. */
export function targetFingerprint(dep: ReceiverFields): string {
  return createHash("sha256").update(JSON.stringify({ d: dep.delivery, u: dep.webhookUrl ?? null, b: dep.botUuid ?? null }))
    .digest("hex");
}

export interface AttestationRow {
  id: number;
  deploymentId: string;
  userId: string;
  statementVersion: string;
  delivery: string;
  symbol: string;
  targetFingerprint: string;
  attestedAt: string;
  revokedAt: string | null;
}

const owningAccount = (dep: Pick<DeploymentRow, "ownerUserId">, fallback: string): string => dep.ownerUserId ?? fallback;

/** The latest attestation for this deployment, and whether it still matches the deployment exactly. */
export async function readAttestation(
  dep: DeploymentRow, ownerFallback: string,
): Promise<{ latest: AttestationRow | null; current: boolean; staleBecause: string | null }> {
  const { rows } = await query<{ id: string; deployment_id: string; user_id: string; statement_version: string;
    delivery: string; symbol: string; target_fingerprint: string; attested_at: Date; revoked_at: Date | null }>(
    `SELECT * FROM automation_shariah_attestations WHERE deployment_id = $1 ORDER BY attested_at DESC, id DESC LIMIT 1`,
    [dep.id]);
  const r = rows[0];
  if (!r) return { latest: null, current: false, staleBecause: "no attestation" };
  const latest: AttestationRow = { id: Number(r.id), deploymentId: r.deployment_id, userId: r.user_id,
    statementVersion: r.statement_version, delivery: r.delivery, symbol: r.symbol, targetFingerprint: r.target_fingerprint,
    attestedAt: new Date(r.attested_at).toISOString(), revokedAt: r.revoked_at ? new Date(r.revoked_at).toISOString() : null };
  const staleBecause = latest.revokedAt ? "it was revoked"
    : latest.userId !== owningAccount(dep, ownerFallback) ? "it was made for another account"
    : latest.statementVersion !== ATTESTATION_STATEMENT_VERSION ? "the statement has changed"
    : latest.delivery !== dep.delivery || latest.symbol !== dep.symbol || latest.targetFingerprint !== targetFingerprint(dep)
      ? "the automation's delivery, pair or receiver changed after it was made" : null;
  return { latest, current: staleBecause === null, staleBecause };
}

export async function recordAttestation(dep: DeploymentRow, ownerFallback: string): Promise<AttestationRow> {
  await query("INSERT INTO automation_shariah_attestations (deployment_id, user_id, statement_version, delivery, symbol, target_fingerprint) VALUES ($1, $2, $3, $4, $5, $6)",
    [dep.id, owningAccount(dep, ownerFallback), ATTESTATION_STATEMENT_VERSION, dep.delivery, dep.symbol, targetFingerprint(dep)]);
  return (await readAttestation(dep, ownerFallback)).latest!;
}

export async function revokeAttestation(depId: string): Promise<number> {
  const { rowCount } = await query(
    "UPDATE automation_shariah_attestations SET revoked_at = now() WHERE deployment_id = $1 AND revoked_at IS NULL", [depId]);
  return rowCount ?? 0;
}

/**
 * R26 review R-2: the context used when the Shariah gate could not be read on a
 * SELL. Fail closed: Mode is taken as ON and nothing is known about the asset,
 * so `assertReceiverMayTakeExposure` lets a short-risking SELL through only
 * with a current attestation. Never signed onto a request.
 */
export const UNREADABLE_GATE_CONTEXT: ShariahRequestContext = Object.freeze({
  mode: "enforce", policyVersion: TS_SHARIAH_V1, assetId: null, baseAsset: null,
  effectiveStatus: "REVIEW", publicationId: null,
}) as ShariahRequestContext;

/** Injectable for tests that are about something else. */
export type AttestationReader = (dep: DeploymentRow, ownerFallback: string) =>
  Promise<{ current: boolean; staleBecause: string | null }>;

/**
 * Refuse new exposure to an unverified receiver under Shariah Mode. Called
 * AFTER the Shariah gate allowed the signal (so the context is the gate's own)
 * and only when mode is enforce. Throws `ShariahExposureBlockedError`.
 *
 * - BUY: needs a current attestation. A read failure refuses (fail closed).
 * - SELL (R26 lead ruling): reducing or closing the long this automation
 *   tracks always passes. A SELL with NO tracked long (`trackedLong: false`)
 *   would, at a receiver that may short or reverse, open or increase a short —
 *   new exposure, and not Shariah-compliant — so without a current
 *   attestation it is refused too.
 */
export async function assertReceiverMayTakeExposure(
  input: { dep: DeploymentRow; side: "BUY" | "SELL"; gateContext: ShariahRequestContext | null; ownerFallback: string;
    /** For a SELL: whether the runner tracks a long for this automation (its `runtimeState.position`). */
    trackedLong?: boolean },
  read: AttestationReader = readAttestation,
): Promise<void> {
  if (input.gateContext?.mode !== "enforce") return;
  if (input.side === "SELL" && input.trackedLong !== false) return;
  if (receiverKind(input.dep) !== "third_party") return;
  let verdict: { current: boolean; staleBecause: string | null };
  try {
    verdict = await read(input.dep, input.ownerFallback);
  } catch {
    verdict = { current: false, staleBecause: "the attestation could not be read" };
  }
  if (verdict.current) return;
  const receiver = input.dep.delivery === "3commas" ? "a 3Commas bot"
    : "a custom webhook that is not this installation's Execution Bot";
  const why = verdict.staleBecause ?? "missing";
  const context = { ...(input.gateContext ?? { mode: "enforce", policyVersion: TS_SHARIAH_V1, assetId: null,
    baseAsset: null, effectiveStatus: "REVIEW", publicationId: null }) } as ShariahRequestContext;
  if (input.side === "SELL") {
    throw new ShariahExposureBlockedError(
      `Shariah Mode is on and this automation holds no tracked long position, so this SELL to ${receiver} ` +
      "could open or increase a short there, which is new exposure. It is refused without your attestation " +
      `that the receiver trades Spot only, this pair only, no leverage and no short (${why}). ` +
      "Selling a position this automation holds is always allowed.", context);
  }
  throw new ShariahExposureBlockedError(
    `Shariah Mode is on and this automation delivers to a receiver Trading Scene cannot verify (${receiver}). ` +
    "Its Shariah answer covers the Binance Spot listing only, so a BUY needs your attestation that the receiver " +
    `trades Spot only, this pair only, no leverage and no short (${why}). ` +
    "New exposure is blocked. Selling or reducing an existing position is still allowed.", context);
}
