/**
 * Cross-site write refusal (X-19).
 *
 * Until this, the only thing stopping another site from POSTing to this API
 * with the visitor's session cookie was `SameSite=Lax` — which does NOT stop a
 * SAME-SITE sender. The Bot and any other sibling subdomain of the parent
 * domain are same-site, so a page there could change settings, alerts or
 * deployments here as whoever was signed in.
 *
 * Browsers say where a request came from, and page script cannot forge it:
 * `Sec-Fetch-Site` (all current browsers) and `Origin` (every cross-origin
 * POST/PUT/PATCH/DELETE, and same-origin ones in most browsers). A state-
 * changing request is refused when either says it came from somewhere else.
 *
 * ── What counts as "here" ──────────────────────────────────────────────────
 *
 * The host the browser addressed. In production the request arrives
 * Caddy → Next (`/api` rewrite, which sets `Host` to the backend and
 * `x-forwarded-host` to the public host) → this server; in development the
 * Next dev server does the same for `localhost:3000`; a direct call to this
 * server carries its own `Host`. So an `Origin` whose host equals
 * `x-forwarded-host` or `Host` is this site, and so is `PUBLIC_BASE_URL`.
 * Nothing else is: there is no legitimate cross-origin browser caller of
 * this API (it has no CORS policy, so none could read a response anyway).
 *
 * ── What is not checked ────────────────────────────────────────────────────
 *
 * Requests with neither header — other services, scripts, health probes —
 * carry no browser's ambient cookie, so forgery does not apply to them.
 * `/api/internal/*` is authenticated by HMAC (the Bot's realization events)
 * and is exempt by path as well, so a future caller that sends an `Origin`
 * still works. GET/HEAD/OPTIONS change nothing and are never refused.
 */
import type { FastifyReply, FastifyRequest } from "fastify";
import { config } from "../config";

const STATE_CHANGING = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/** Service-to-service routes, authenticated by signature rather than cookie. */
const EXEMPT_PREFIXES = ["/api/internal/"];

export interface OriginFacts {
  method: string;
  path: string;
  origin?: string;
  secFetchSite?: string;
  host?: string;
  forwardedHost?: string;
  publicBaseUrl?: string;
}

function first(value: string | undefined): string | undefined {
  return value?.split(",")[0]?.trim().toLowerCase() || undefined;
}

/** Whether a state-changing request demonstrably came from another site. */
export function isCrossSiteWrite(f: OriginFacts): boolean {
  if (!STATE_CHANGING.has(f.method.toUpperCase())) return false;
  if (EXEMPT_PREFIXES.some((p) => f.path.startsWith(p))) return false;
  const site = f.secFetchSite?.trim().toLowerCase();
  // The browser itself vouches for same-origin; "none" is a user action.
  if (site === "same-origin" || site === "none") return false;

  const origin = f.origin?.trim();
  if (!origin) {
    // No Origin, but the browser says another site sent it.
    return site === "same-site" || site === "cross-site";
  }
  if (origin === "null") return true; // opaque: sandboxed frame, data: URL, file:
  let host: string;
  let normalised: string;
  try {
    const url = new URL(origin);
    host = url.host.toLowerCase();
    normalised = url.origin.toLowerCase();
  } catch {
    return true;
  }
  const here = [first(f.forwardedHost), first(f.host)].filter((h): h is string => !!h);
  if (here.includes(host)) return false;
  if (f.publicBaseUrl) {
    try { if (new URL(f.publicBaseUrl).origin.toLowerCase() === normalised) return false; } catch { /* unset */ }
  }
  return true;
}

const header = (req: FastifyRequest, name: string): string | undefined => {
  const v = req.headers[name];
  return Array.isArray(v) ? v[0] : v;
};

/** `onRequest` hook: refuse a cross-site write before any route runs. */
export async function refuseCrossSiteWrites(req: FastifyRequest, reply: FastifyReply): Promise<FastifyReply | void> {
  const path = (req as { gatePath?: string }).gatePath || req.url.split("?")[0] || "";
  const crossSite = isCrossSiteWrite({
    method: req.method, path,
    origin: header(req, "origin"),
    secFetchSite: header(req, "sec-fetch-site"),
    host: header(req, "host"),
    forwardedHost: header(req, "x-forwarded-host"),
    publicBaseUrl: config.publicBaseUrl,
  });
  if (!crossSite) return;
  req.log.warn({ origin: header(req, "origin"), site: header(req, "sec-fetch-site"), path },
    "cross-site write refused");
  return reply.code(403).send({ error: "This request came from another website and was refused." });
}
