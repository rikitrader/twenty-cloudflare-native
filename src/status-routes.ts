import type { Env } from "./types";
import { bearerMatches } from "./access";
import { g3SessionCacheStatus } from "./g3-session-cache";
import { operationalContinuityStatus } from "./continuity";

/** /_status, /_status/g3 and /_status/continuity. null for any other path. */
export async function handleStatusRoutes(request: Request, env: Env): Promise<Response | null> {
  const url = new URL(request.url);
  if (!url.pathname.startsWith("/_status")) return null;
  // Operational detail (gate internals, provider configuration, version) needs the ops bearer;
  // the public /_status keeps only the readiness summary the scheduled observation reads.
  const opsAuthorized = url.pathname.startsWith("/_status") && await bearerMatches(request.headers.get("authorization"), env.OPS_TOKEN);
  if ((url.pathname === "/_status/g3" || url.pathname === "/_status/continuity") && request.method === "GET" && !opsAuthorized) {
    return Response.json({ error: "unauthorized" }, { status: 401 });
  }
  if (url.pathname === "/_status/g3" && request.method === "GET") {
    return g3SessionCacheStatus(env);
  }
  if (url.pathname === "/_status/continuity" && request.method === "GET") {
    return operationalContinuityStatus(env);
  }
  if (url.pathname === "/_status") {
    const summary = {
      status: "ok",
      productionReady: false,
      productionReadiness: {
        status: "gated",
        reason: "Required observation, production browser, WAF, and Logpush evidence is incomplete",
      },
    };
    if (!opsAuthorized) return Response.json(summary);
    const [lastCompletedAt, lastAttemptAt, lastError] = await Promise.all(["last-backup", "last-backup-attempt", "last-backup-error"].map((key) => env.STATUS_KV?.get(key) ?? null));
    return Response.json({
      ...summary,
      durableRedis: true,
      redisBackend: env.REDIS_BACKEND ?? "cloudflare",
      cloudflareStateReady: Boolean(env.STATE_DO),
      runtime: "cloudflare-d1",
      cloudflareVersionId: env.CF_VERSION_METADATA?.id ?? null,
      // lastError also names a snapshot that was kept but is not called verified.
      backup: { lastCompletedAt, lastAttemptAt, lastError },
      providers: {
        ai: Boolean(env.AI),
        email: Boolean(env.CRM_EMAIL && env.CRM_EMAIL_FROM),
        sso: Boolean(env.ACCESS_REQUIRED === 'true' && env.ACCESS_TEAM_DOMAIN && env.ACCESS_AUD),
        outboundWebhooks: Boolean(env.OUTBOUND_WEBHOOK_SECRET && env.WEBHOOK_ALLOWED_HOSTS),
        calendar: Boolean(env.CALENDAR_SERVICE && env.CALENDAR_SYNC_SECRET) || Boolean(env.GOOGLE_OAUTH_CLIENT_ID && env.GOOGLE_OAUTH_CLIENT_SECRET && env.INTEGRATION_ENCRYPTION_KEY) || Boolean(env.MICROSOFT_OAUTH_CLIENT_ID && env.MICROSOFT_OAUTH_CLIENT_SECRET && env.INTEGRATION_ENCRYPTION_KEY),
        billing: Boolean(env.BILLING_PROVIDER_ENABLED === 'true' && env.STRIPE_SECRET_KEY && env.STRIPE_WEBHOOK_SECRET),
      },
    });
  }
  return null;
}
