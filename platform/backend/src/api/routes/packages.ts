/**
 * Investor packages: RETIRED for now (owner mission §8.4, X-21; 2026-12-18).
 *
 * The owner may want pooled investing later, not today. So nothing new can be
 * recorded: creating or changing a package, scheduling a cohort, adding,
 * approving or rejecting members, joining, and recording a deposit all answer
 * 410 `packages_retired` for every account, the owner included, before any
 * other check. The full feature (Mahamid's) is in Git at the archive ref in
 * docs/PACKAGES.md; nothing here is deleted from the database.
 *
 * What stays, because records that already exist may still be owed money:
 *   - reads: the administrator's package list, a cohort's detail and the audit
 *     log; a member's own statement (`GET /api/portfolio`);
 *   - recording a withdrawal: it only ever pays out value a SETTLED cohort
 *     still owes a member (`withdrawable` refuses everything else), and still
 *     asks for a re-entered credential;
 *   - advancing a cohort by hand, only for a cohort that holds recorded member
 *     money or is past its start (an unfunded one is then cancelled, so an
 *     approved seat in it stops blocking deletion); the scheduler does the
 *     same (`packages/scheduler.ts`).
 * Whether to keep these wind-down paths is the owner's decision
 * (docs/PACKAGES.md, "Retired").
 */
import type { FastifyInstance, FastifyReply } from "fastify";
import * as packages from "../../repositories/packages";
import { userIdOf } from "../../security/requestUser";
import { confirmedActor as confirmed } from "./accountSecurity";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const AMOUNT = /^\d{1,20}(\.\d{1,8})?$/;
const KEY = /^[A-Za-z0-9_-]{8,128}$/;

export const PACKAGES_RETIRED = {
  code: "packages_retired",
  error: "Packages are retired for now, so nothing new can be recorded. Records already kept are unchanged.",
} as const;

/** Every route that would start new pooled activity or manage members. Each answers 410. */
export const RETIRED_PACKAGE_ROUTES: readonly (readonly ["GET" | "POST", string])[] = [
  ["POST", "/api/admin/packages"],
  ["POST", "/api/admin/packages/:id/status"],
  ["POST", "/api/admin/packages/:id/deployments"],
  ["POST", "/api/admin/packages/:id/cohorts"],
  ["POST", "/api/admin/cohorts/:id/members"],
  ["POST", "/api/admin/memberships/:id/decision"],
  ["POST", "/api/admin/memberships/:id/deposits"],
  ["GET", "/api/packages"],
  ["POST", "/api/packages/cohorts/:id/join"],
];

class BadInput extends Error {}

const text = (raw: unknown, name: string, max: number, required = true): string => {
  if (raw === undefined && !required) return "";
  if (typeof raw !== "string" || raw.length > max || (required && !raw.trim())) {
    throw new BadInput(`${name} is required and must be at most ${max} characters.`);
  }
  return raw.trim();
};
const amount = (raw: unknown, name: string): string => {
  if (typeof raw !== "string" || !AMOUNT.test(raw.trim())) throw new BadInput(`${name} must be a plain number, like 250 or 250.5.`);
  return raw.trim();
};
const id = (raw: unknown, name = "id"): string => {
  if (typeof raw !== "string" || !UUID.test(raw)) throw new BadInput(`${name} is not valid.`);
  return raw;
};
const idempotencyKey = (raw: unknown): string => {
  if (typeof raw !== "string" || !KEY.test(raw)) throw new BadInput("idempotencyKey must be 8 to 128 letters, digits, - or _.");
  return raw;
};

async function send<T>(reply: FastifyReply, action: () => Promise<T>) {
  try { return await action(); }
  catch (error) {
    if (error instanceof BadInput) return reply.code(400).send({ error: error.message });
    if (error instanceof packages.PackageRuleError) return reply.code(error.status).send({ error: error.message });
    if ((error as { code?: string }).code === "23503") return reply.code(400).send({ error: "Something this refers to doesn't exist." });
    throw error;
  }
}

export async function packageRoutes(app: FastifyInstance): Promise<void> {
  for (const [method, url] of RETIRED_PACKAGE_ROUTES) {
    app.route({ method, url, handler: async (_req, reply) => reply.code(410).send(PACKAGES_RETIRED) });
  }

  // ── reads kept for the records that exist ────────────────────────────────

  app.get("/api/admin/packages", async (_req, reply) => send(reply, async () => ({ packages: await packages.listPackages() })));

  app.get("/api/admin/cohorts/:id", async (req, reply) => send(reply, async () =>
    packages.cohortDetail(id((req.params as { id: string }).id))));

  app.get("/api/admin/audit", async (_req, reply) => send(reply, async () => ({ entries: await packages.listAudit() })));

  app.get("/api/portfolio", async (req, reply) => send(reply, async () => packages.myMemberships(userIdOf(req))));

  // ── winding down money already recorded ──────────────────────────────────

  app.post("/api/admin/cohorts/:id/advance", async (req, reply) => send(reply, async () => {
    const cohortId = id((req.params as { id: string }).id);
    if (!await packages.cohortMayAdvance(cohortId)) return reply.code(410).send(PACKAGES_RETIRED);
    return { status: await packages.advanceCohort(cohortId) };
  }));

  app.post("/api/admin/memberships/:id/withdrawals", async (req, reply) => send(reply, async () => {
    const membershipId = id((req.params as { id: string }).id);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const input = {
      membershipId, amount: amount(body.amount, "amount"), reference: text(body.reference, "reference", 200),
      note: text(body.note, "note", 2000, false), idempotencyKey: idempotencyKey(body.idempotencyKey),
    };
    const actor = await confirmed(req, reply);
    if (!actor) return reply;
    // Only a settled cohort's unpaid value can be withdrawn (`withdrawable`), so
    // this records paying back money already owed, never new pooled activity.
    const result = await packages.recordWithdrawal({ ...input, actor });
    // Like deposits were: 201 when recorded now, 200 when this key was already recorded.
    return reply.code(result.created ? 201 : 200).send({ ok: true, ...result });
  }));
}
