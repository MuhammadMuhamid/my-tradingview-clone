import Fastify, { FastifyError, FastifyInstance } from "fastify";
import { config } from "../config";
import { clientKey, loginLimiter, noteForwardedHeaders } from "../security/rateLimit";
import { healthRoutes } from "./routes/health";
import { symbolRoutes } from "./routes/symbols";
import { strategyRoutes } from "./routes/strategies";
import { backtestRoutes } from "./routes/backtests";
import { stressRoutes } from "./routes/stress";
import { dataRoutes } from "./routes/data";
import { deploymentRoutes } from "./routes/deployments";
import { optimizerRoutes } from "./routes/optimizer";
import { layoutRoutes } from "./routes/layouts";
import { pineRoutes } from "./routes/pine";
import { pushRoutes } from "./routes/push";
import { authRoutes } from "./routes/auth";
import { accountSecurityRoutes } from "./routes/accountSecurity";
import { packageRoutes } from "./routes/packages";
import { memberRoutes } from "./routes/members";
import { watchlistRoutes } from "./routes/watchlists";
import { chartStateRoutes } from "./routes/chartState";
import { maAlertRoutes } from "./routes/maAlerts";
import { operationsRoutes } from "./routes/operations";
import { manualTradingRoutes } from "./routes/manualTrading";
import { botViewRoutes } from "./routes/botView";
import { botControlRoutes } from "./routes/botControl";
import { botNotificationRoutes } from "./routes/botNotifications";
import { botManageRoutes } from "./routes/botManage";
import { scannerRoutes } from "./routes/scanner";
import { tradingTimelineRoutes } from "./routes/tradingTimeline";
import { journalRoutes } from "./routes/journal";
import { tradingOverlayRoutes } from "./routes/tradingOverlays";
import { realizationEventRoutes } from "./routes/realizationEvents";
import { shariahRoutes } from "./routes/shariah";
import { marketCatalogRoutes } from "./routes/marketCatalog";
import { instrumentAnalysisRoutes } from "./routes/instrumentAnalysis";
import { marketLiveRoutes } from "./routes/marketLive";
import { spotExecutionRoutes } from "./routes/spotExecution";
import { paperTradingRoutes } from "./routes/paperTrading";
import { derivativeExecutionRoutes } from "./routes/derivativeExecution";
import { equityExecutionRoutes } from "./routes/equityExecution";
import { traditionalExecutionRoutes } from "./routes/traditionalExecution";
import type { LiveRunner } from "../engine/liveRunner";
import { SESSION_COOKIE, readCookie, sessionCookie } from "../security/session";
import { DEV_ADMIN, INSTALLATION_CONTROL_ONLY, canonicalRequestPath, userMayReachRoute } from "../security/requestUser";
import { authenticate } from "./routes/auth";
import { refuseCrossSiteWrites } from "../security/origin";
import { aiTokenGate, hasBearer } from "../security/aiTokens";
import { aiConnectionRoutes } from "./routes/aiConnections";
import { computeRoutes } from "./routes/compute";
import { runHistoryRoutes } from "./routes/runHistory";
import { researchFileRoutes } from "./routes/researchFiles";

/** Reachable without a session: health probes and the sign-in flows themselves. */
const PUBLIC_PATHS = new Set([
  "/health", "/healthz", "/readyz", "/api/auth/login", "/api/auth/logout", "/api/auth/me",
  "/api/auth/signup", "/api/auth/google/start", "/api/auth/google/callback", "/api/auth/google/invite",
  "/api/auth/github/start", "/api/auth/github/callback",
  "/api/auth/email/verify", "/api/auth/2fa/login",
  "/api/internal/realization-events/v1",
]);

/** Throttled like sign-in: each is a guess at, or a creation of, a credential. */
const LIMITED_AUTH_PATHS = new Set([
  "/api/auth/login", "/api/auth/signup", "/api/auth/password", "/api/auth/2fa/login", "/api/auth/email/verify",
  "/api/auth/google/invite",
]);

/**
 * Response headers applied to every reply.
 *
 * This API serves JSON only, so the CSP is the most restrictive one that still
 * works: nothing may load, and nothing may frame it. The frontend sets its own,
 * looser policy for the page that actually renders the chart.
 */
export const SECURITY_HEADERS: Record<string, string> = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Cache-Control": "no-store",
  "Content-Security-Policy":
    "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Resource-Policy": "same-origin",
  "X-Permitted-Cross-Domain-Policies": "none",
  "Permissions-Policy": "geolocation=(), camera=(), microphone=(), payment=()",
};

export function buildServer(getRunner: () => LiveRunner): FastifyInstance {
  const app = Fastify({
    logger: { level: config.logLevel },
    bodyLimit: 256 * 1024,
    // `req.ip` must not be spoofable. Only trust forwarded headers when a
    // proxy we operate is known to set them.
    trustProxy: config.trustProxy,
  });

  app.addHook("onSend", async (_req, reply, payload) => {
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
      reply.header(name, value);
    }
    // HSTS is meaningless over plain HTTP and would pin a dev machine to HTTPS.
    if (config.cookieSecure) {
      reply.header("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
    }
    return payload;
  });

  /**
   * ONE path for every check below: the one the router dispatched on.
   *
   * The router decodes and trims the URL before matching it, so a check on the
   * raw `req.url` can pass for one path while the handler of another runs. See
   * `canonicalRequestPath`. A URL it refuses is answered here, before any
   * check, rather than letting each hook decide what an odd path means.
   */
  app.decorateRequest("gatePath", "");
  app.addHook("onRequest", async (req, reply) => {
    const path = canonicalRequestPath(req.url);
    if (path === null) return reply.code(400).send({ error: "malformed request path" });
    req.gatePath = path;
  });

  /**
   * Sign-in rate limit. Password checks run asynchronously with bounded
   * concurrency, but unbounded guessing would still consume CPU and memory.
   *
   * Only the sign-in attempt is counted. The sliding session cookie is renewed
   * on every other request and must never be throttled, or a normal browsing
   * session would start failing.
   */
  app.addHook("onRequest", async (req, reply) => {
    noteForwardedHeaders(req.headers, config.trustProxy, req.log);
    if (!LIMITED_AUTH_PATHS.has(req.gatePath) || req.method !== "POST") return;
    const key = clientKey(req.ip, req.headers["x-forwarded-for"], config.trustProxy);
    const decision = loginLimiter.hit(key);
    if (!decision.allowed) {
      req.log.warn({ ip: key }, "sign-in rate limit exceeded");
      reply.header("retry-after", String(decision.retryAfterSec));
      return reply.code(429).send({ error: "Too many sign-in attempts. Try again shortly." });
    }
  });

  /**
   * Session gate. Runs before every route so a new endpoint is protected by
   * default rather than by remembering to add a guard.
   */
  app.decorateRequest("user", null);
  app.addHook("onRequest", async (req, reply) => {
    const path = req.gatePath;
    // An AI connection token (Authorization: Bearer tsk_…): deny-by-default allowlist, see security/aiTokens.
    if (hasBearer(req)) return aiTokenGate(req, reply);
    if (!config.authEnabled) {
      // Unauthenticated instance (development, tests): the single admin.
      req.user = DEV_ADMIN;
      return;
    }

    const session = await authenticate(readCookie(req.headers.cookie, SESSION_COOKIE));
    if (session) {
      req.user = session.user;
      // Slide the expiry so an actively used browser never has to sign in again
      // (and move an old-format admin cookie onto the per-account format).
      reply.header("set-cookie", sessionCookie(session.renewed, config.cookieSecure));
    }
    if (PUBLIC_PATHS.has(path)) return;
    if (!session) return reply.code(401).send({ error: "not authenticated" });

    // Default-deny: every account reaches its own things (`USER_ROUTES`, security/requestUser);
    // what is left is installation-wide (global halt/risk limits, shared data and screener
    // settings, retired Packages records), kept for the operator capability (`role = 'admin'`).
    if (session.user.role !== "admin" && !userMayReachRoute(req.method, path, req.routeOptions.url)) {
      return reply.code(403).send({ code: "installation_control", error: INSTALLATION_CONTROL_ONLY });
    }
  });

  /**
   * Terminal error handler. A 5xx never carries the thrown message or a stack:
   * this process holds decrypted webhook secrets, database DSNs and exchange
   * symbol state, and any of those can end up in an exception string.
   *
   * 4xx messages are kept because they are the validation feedback the UI
   * shows, and they are authored by this codebase rather than by a driver.
   */
  app.setErrorHandler((err: FastifyError, req, reply) => {
    req.log.error(err);
    const status = err.statusCode ?? 500;
    if (status >= 500) {
      return reply.code(status).send({ error: "internal server error" });
    }
    return reply.code(status).send({ error: err.message });
  });

  app.setNotFoundHandler((req, reply) => {
    reply.code(404).send({ error: `no route for ${req.method} ${req.url.split("?")[0]}` });
  });

  app.register(authRoutes);

  app.register(accountSecurityRoutes);

  app.register(packageRoutes);
  app.register(memberRoutes);
  app.register(healthRoutes);
  app.register(symbolRoutes());
  app.register(strategyRoutes);
  app.register(backtestRoutes);
  app.register(stressRoutes);
  app.register(dataRoutes);
  app.register(deploymentRoutes(getRunner));
  app.register(optimizerRoutes);
  app.register(layoutRoutes);
  app.register(pineRoutes);
  app.register(pushRoutes);
  app.register(maAlertRoutes);
  app.register(watchlistRoutes);
  app.register(chartStateRoutes);
  app.register(operationsRoutes(getRunner));
  app.register(manualTradingRoutes);
  app.register(botViewRoutes);
  app.register(botControlRoutes);
  app.register(botNotificationRoutes);
  app.register(botManageRoutes);
  app.register(scannerRoutes);
  app.register(tradingTimelineRoutes);
  app.register(journalRoutes);
  // R20-Q1: manual PAPER orders — Platform-only simulation, never an exchange/Bot path.
  app.register(paperTradingRoutes);
  app.register(tradingOverlayRoutes);
  app.register(realizationEventRoutes);
  app.register(shariahRoutes);
  app.register(marketCatalogRoutes);
  // R23 C3: read-only reference facts for the analysis workspace (CoinGecko, DefiLlama, SEC EDGAR).
  app.register(instrumentAnalysisRoutes());
  app.register(spotExecutionRoutes);
  app.register(derivativeExecutionRoutes);
  app.register(equityExecutionRoutes);
  app.register(traditionalExecutionRoutes);
  app.addHook("onRequest", refuseCrossSiteWrites);
  app.register(aiConnectionRoutes);
  app.register(computeRoutes);
  app.register(runHistoryRoutes);
  // OWNER17:SHARE-01: export / preview / adopt research files, each on the session's own account.
  app.register(researchFileRoutes);
  app.register(marketLiveRoutes);

  return app;
}
