import type { Env } from './types';

/** Default per-key budget for OPS_RATE_LIMITER: 60 calls per 60 s window (the old binding's limit). */
const DEFAULT_LIMIT = 60;
const WINDOW_SECONDS = 60;

const database = (env: Env) => env.OPS_DB ?? env.CRM_DB;
const limitFor = (env: Env) => {
  const configured = Number(env.OPS_RATE_LIMIT_PER_MINUTE ?? DEFAULT_LIMIT);
  return Number.isInteger(configured) && configured > 0 ? configured : DEFAULT_LIMIT;
};

/**
 * D1 fixed-window counter with the RateLimit binding's shape, so every `env.OPS_RATE_LIMITER.limit`
 * call site keeps working. The Workers ratelimit binding never refused a burst in production (its
 * counters are per location and eventually consistent); D1 is strongly consistent. On D1 errors reads
 * fail open so a counter outage never takes the CRM down; sign-in, signup and reset pass failClosed.
 */
/** OPS_RATE_LIMITER. failClosed: refuse when the counter can't be read (credential checks). */
export type OpsRateLimiter = { limit(options: { key: string; failClosed?: boolean }): Promise<{ success: boolean }> };

export function d1RateLimiter(env: Env): OpsRateLimiter {
  return {
    async limit({ key, failClosed = false }) {
      const windowStart = Math.floor(Date.now() / 1000 / WINDOW_SECONDS) * WINDOW_SECONDS;
      try {
        const row = await database(env)!.prepare(
          `INSERT INTO rate_counters (bucket, window_start, hits) VALUES (?, ?, 1)
           ON CONFLICT(bucket, window_start) DO UPDATE SET hits = hits + 1
           RETURNING hits`,
        ).bind(key.slice(0, 512), windowStart).first<{ hits: number }>();
        return { success: Number(row?.hits ?? 0) <= limitFor(env) };
      } catch {
        return { success: !failClosed };
      }
    },
  };
}

/** Installs the D1 counter as OPS_RATE_LIMITER for this request. */
export function withD1RateLimiter(env: Env): Env {
  if (database(env)) env.OPS_RATE_LIMITER = d1RateLimiter(env);
  return env;
}

/** Cron: windows older than an hour are never read again. */
export async function pruneRateCounters(env: Env): Promise<void> {
  await database(env)?.prepare('DELETE FROM rate_counters WHERE window_start < ?').bind(Math.floor(Date.now() / 1000) - 3600).run();
}
