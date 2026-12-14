-- OPS_RATE_LIMITER counters. The Workers ratelimit binding proved silently permissive in production
-- (forms: 90 calls in a minute, 0 refused), so counts live in D1: one UPSERT ... RETURNING per check.
CREATE TABLE IF NOT EXISTS rate_counters (
  bucket TEXT NOT NULL,
  window_start INTEGER NOT NULL,
  hits INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (bucket, window_start)
);
CREATE INDEX IF NOT EXISTS idx_rate_counters_window ON rate_counters (window_start);
