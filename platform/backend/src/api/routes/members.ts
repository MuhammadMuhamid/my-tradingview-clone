/**
 * The Members page's routes, RETIRED (owner mission §8.2/§8.4, 2026-12-18).
 *
 * They listed every account and promoted or demoted administrators. Both now
 * answer 410 `members_retired` for every account, the owner included. Roles
 * change only through the audited maintenance command
 * (`npm run set-role -- <email> <admin|user>`, `src/scripts/setRole.ts`), which
 * bumps the session version and writes `admin_audit` exactly as the page did.
 * Accounts, invitations, roles and the audit history are untouched. The full
 * page (Mahamid's) is in Git at the archive ref in docs/PACKAGES.md.
 */
import type { FastifyInstance } from "fastify";

export const MEMBERS_RETIRED = {
  code: "members_retired",
  error: "The Members page is retired. Roles are changed with the server's maintenance command (npm run set-role).",
} as const;

export async function memberRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/admin/members", async (_req, reply) => reply.code(410).send(MEMBERS_RETIRED));
  app.post("/api/admin/members/:id/role", async (_req, reply) => reply.code(410).send(MEMBERS_RETIRED));
}
