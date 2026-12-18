/**
 * Bot execution notifications (P-81): the signed-in account's opt-in and the
 * status the /bot card shows. OWNER17 ACCT-C: every account has the same
 * card; it lists and is notified of only its OWN executions (the event's
 * `platformUserId`), so the former in-route administrator check is gone.
 *
 * Opting in only records a preference. The browser's own permission prompt
 * and device subscription stay on the existing `/api/push/*` routes, so there
 * is one push subscription system, not two.
 */
import type { FastifyInstance } from "fastify";
import { config } from "../../config";
import * as pushRepo from "../../repositories/pushSubscriptions";
import { userIdOf } from "../../security/requestUser";
import { isManualControlChannelConfigured } from "../../manualTrading/client";
import {
  botSupportsFeed, defaultDeps, readPreference, recentExecutions, writePreference,
} from "../../botExecutions/notifier";

export type BotFeedSupport = "yes" | "no" | "unreachable" | "not_configured";

export async function botNotificationRoutes(
  app: FastifyInstance,
  dependencies: { feedSupport?: () => Promise<BotFeedSupport> } = {}
): Promise<void> {
  const feedSupport = dependencies.feedSupport ?? (async (): Promise<BotFeedSupport> => {
    if (!isManualControlChannelConfigured()) return "not_configured";
    const supported = await botSupportsFeed(defaultDeps(app.log)).catch(() => null);
    return supported === null ? "unreachable" : supported ? "yes" : "no";
  });

  app.get("/api/bot/notifications", async (req) => {
    const userId = userIdOf(req);
    return {
      featureEnabled: config.botExecutionNotificationsEnabled,
      botFeed: config.botExecutionNotificationsEnabled ? await feedSupport() : "not_configured",
      enabled: await readPreference(userId),
      devices: await pushRepo.countSubscriptions(userId),
      recent: await recentExecutions(userId, 10),
    };
  });

  app.put("/api/bot/notifications", async (req, reply) => {
    const body = req.body as { enabled?: unknown } | undefined;
    if (!body || typeof body.enabled !== "boolean" || Object.keys(body).length !== 1) {
      return reply.code(400).send({ error: "body must be { enabled: true | false }" });
    }
    const userId = userIdOf(req);
    await writePreference(userId, body.enabled);
    return { enabled: body.enabled, devices: await pushRepo.countSubscriptions(userId) };
  });
}
