/**
 * The Members page: every account, newest sign-up first, and promoting an
 * account to administrator (or back).
 *
 * The main administrator alone (OWNER_EMAIL, `users.isOwner`). Other
 * administrators pass the session gate for /api/admin but are refused here.
 * Changing a role asks for a credential first (`confirmedActor`): the code
 * from the authenticator app when two-factor is on, otherwise the password.
 * The main administrator cannot change their own role, and the original
 * administrator's never changes.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import * as roles from "../../repositories/roles";
import * as users from "../../repositories/users";
import { forgetUser, userIdOf } from "../../security/requestUser";
import { confirmedActor } from "./accountSecurity";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const OWNER_ONLY = "Only the main administrator can manage members.";

async function owner(req: FastifyRequest, reply: FastifyReply): Promise<users.UserRow | null> {
  const account = await users.getUser(userIdOf(req));
  if (account && users.isOwner(account)) return account;
  reply.code(403).send({ error: OWNER_ONLY, code: "owner_only" });
  return null;
}

export async function memberRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/admin/members", async (req, reply) => {
    const me = await owner(req, reply);
    if (!me) return reply;
    return { members: await roles.listMembers(), you: me.id };
  });

  app.post("/api/admin/members/:id/role", async (req, reply) => {
    const me = await owner(req, reply);
    if (!me) return reply;
    const targetId = (req.params as { id: string }).id;
    const role = (req.body as { role?: unknown } | null)?.role;
    if (!UUID.test(targetId)) return reply.code(400).send({ error: "id is not valid." });
    if (role !== "admin" && role !== "user") return reply.code(400).send({ error: "role must be admin or user." });
    if (targetId === me.id) return reply.code(400).send({ error: "You can't change your own role." });
    const actor = await confirmedActor(req, reply);
    if (!actor) return reply;
    const result = await roles.changeRole({ id: targetId }, role, { actor, via: "members_page" });
    switch (result.status) {
      case "not_found": return reply.code(404).send({ error: "That account no longer exists." });
      case "original_admin": return reply.code(400).send({ error: "The original administrator's role can't change." });
      case "unchanged": return { ok: true, changed: false };
      case "changed":
        forgetUser(result.userId);
        return { ok: true, changed: true };
    }
  });
}
