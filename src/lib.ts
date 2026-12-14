// Pure helpers — no Cloudflare imports so vitest can load this file directly.

/** backups/2026-07-10T220013-<workflow instance>.sql — lexicographic order == chronological order,
 * also after the older backups/2026-07-10T2200.sql names. The instance keeps two backups of the same
 * moment from replacing each other, and a retried step on its own key. */
export function backupKey(d: Date, instanceId: string): string {
  const iso = d.toISOString(); // 2026-07-10T22:00:13.123Z
  return `backups/${iso.slice(0, 19).replace(/(T\d\d):(\d\d):/, "$1$2")}-${instanceId}.sql`;
}

/** Newest key by lexicographic max; null when there are none. */
export function pickLatest(keys: string[]): string | null {
  if (keys.length === 0) return null;
  return keys.reduce((a, b) => (b > a ? b : a));
}

export function boundedReplicaCount(
  value: string | undefined,
  maximum = 16,
): number {
  if (!value || !/^\d+$/.test(value)) return 1;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 1
    ? Math.min(parsed, maximum)
    : 1;
}

/**
 * Skip when there has been no traffic since the last backup — never wake a
 * sleeping container just to dump untouched (or worse, freshly-seeded) data.
 */
/** Working copies a running backup reads from (see backup-snapshot.ts). Only this exact name is one:
 * any other table that starts the same belongs to somebody, so it is kept and backed up. */
export const STAGING_PREFIX = "_backup_";
export const STAGING_TABLE = /^_backup_(\d{13})_[0-9a-f]{8}_\d+$/;

/** Application tables only: SQLite's sqlite_* and D1's reserved _cf_* tables
 * (D1 refuses reads of _cf_KV with SQLITE_AUTH) are never part of a snapshot. */
export function isSnapshotTable(name: string): boolean {
  return /^[A-Za-z0-9_]+$/.test(name) && !name.startsWith("sqlite_") && !name.startsWith("_cf_") && !STAGING_TABLE.test(name);
}

const BACKUP_FLOOR_MS = 24 * 60 * 60_000;

/** A deployment is never left without a backup: the first run always takes
 * one, and at least one is taken per day even when no activity is recorded
 * (the native runtime does not write an activity marker on every mutation). */
export function shouldSkipBackup(
  lastActivityIso: string | null,
  lastBackupIso: string | null,
  nowMs = Date.now(),
): boolean {
  if (!lastBackupIso) return false; // never backed up
  const lastBackupMs = Date.parse(lastBackupIso);
  if (!Number.isFinite(lastBackupMs) || nowMs - lastBackupMs >= BACKUP_FLOOR_MS) return false;
  return !lastActivityIso || lastActivityIso <= lastBackupIso;
}

/** Coalesce noisy status updates while still recording health transitions. */
export function shouldWriteStatus(
  nowMs: number,
  lastWriteMs: number,
  ok: boolean,
  lastOk: boolean | undefined,
  intervalMs: number,
): boolean {
  return lastOk !== ok || nowMs - lastWriteMs >= intervalMs;
}

/** Keep paid containers warm only while real customer traffic is recent. */
export function hasRecentCustomerActivity(
  nowMs: number,
  lastActivityIso: string | null,
  activeWindowMs = 20 * 60_000,
): boolean {
  if (!lastActivityIso) return false;
  const lastActivityMs = Date.parse(lastActivityIso);
  return (
    Number.isFinite(lastActivityMs) &&
    lastActivityMs <= nowMs &&
    nowMs - lastActivityMs <= activeWindowMs
  );
}

/** Browser navigations can use the versioned, anonymous SPA shell at the edge. */
export function isEdgeShellRequest(
  method: string,
  pathname: string,
  accept: string | null,
): boolean {
  return (
    method === "GET" &&
    Boolean(accept?.includes("text/html")) &&
    !pathname.startsWith("/_") &&
    !pathname.startsWith("/graphql") &&
    !pathname.startsWith("/metadata") &&
    !pathname.includes(".")
  );
}

export interface OperationalStatusInput {
  reportedStatus: unknown;
  checkedIso: unknown;
  lastBackupIso: string | null;
  lastBackupError: string | null;
  backupRequired: boolean;
}

export interface OperationalStatus {
  status: "ok" | "degraded";
  reasons: string[];
}

/** Fail closed when health or required backup evidence becomes stale. */
export function evaluateOperationalStatus(
  nowMs: number,
  input: OperationalStatusInput,
  healthMaxAgeMs = 10 * 60_000,
  backupMaxAgeMs = 2 * 60 * 60_000,
): OperationalStatus {
  const reasons: string[] = [];
  const checkedMs =
    typeof input.checkedIso === "string" ? Date.parse(input.checkedIso) : NaN;

  if (input.reportedStatus !== "ok") reasons.push("upstream-degraded");
  if (!Number.isFinite(checkedMs) || nowMs - checkedMs > healthMaxAgeMs)
    reasons.push("health-stale");

  if (input.backupRequired) {
    const backupMs = input.lastBackupIso
      ? Date.parse(input.lastBackupIso)
      : NaN;
    if (!Number.isFinite(backupMs) || nowMs - backupMs > backupMaxAgeMs)
      reasons.push("backup-stale");
    if (input.lastBackupError) reasons.push("backup-error");
  }

  return {
    status: reasons.length === 0 ? "ok" : "degraded",
    reasons,
  };
}

/** Keep operational status safe and compact when surfacing workflow failures. */
export function sanitizedErrorMessage(error: unknown, maxLength = 500): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/\s+/g, " ").trim().slice(0, maxLength).trimEnd();
}

/** Constant-shape bearer check for the backup/agent endpoints. */
export function bearerAuthorized(
  authHeader: string | null,
  token: string | undefined,
): boolean {
  return Boolean(token) && authHeader === `Bearer ${token}`;
}

/** Twenty webhook payload → queue message fields, or null if malformed. */
export function parseWebhookEvent(
  raw: string,
): { type: string; payload: string } | null {
  if (raw.length === 0 || raw.length > 100_000) return null;
  try {
    const body = JSON.parse(raw) as Record<string, unknown>;
    const type =
      typeof body.event === "string"
        ? body.event
        : typeof body.eventName === "string"
        ? body.eventName
        : typeof body.type === "string"
          ? body.type
          : "unknown";
    return { type, payload: raw };
  } catch {
    return null;
  }
}

function webhookTimestampMs(value: string): number {
  if (/^\d{10,13}$/.test(value)) {
    const numeric = Number(value);
    return value.length === 10 ? numeric * 1000 : numeric;
  }
  return Date.parse(value);
}

function hexBytes(value: string): Uint8Array | null {
  if (!/^[0-9a-f]{64}$/i.test(value)) return null;
  return new Uint8Array(value.match(/../g)!.map(byte => Number.parseInt(byte, 16)));
}

/** Verify Twenty's documented timestamp:raw-body HMAC without parsing first. */
export async function verifyTwentyWebhookSignature(
  raw: string,
  timestamp: string | null,
  signature: string | null,
  secret: string | undefined,
  nowMs = Date.now(),
  replayWindowMs = 5 * 60_000,
): Promise<boolean> {
  if (!secret || !timestamp || !signature) return false;
  const sentAt = webhookTimestampMs(timestamp);
  if (!Number.isFinite(sentAt) || Math.abs(nowMs - sentAt) > replayWindowMs) return false;
  const signatureBytes = hexBytes(signature);
  if (!signatureBytes) return false;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  return crypto.subtle.verify("HMAC", key, signatureBytes, new TextEncoder().encode(`${timestamp}:${raw}`));
}
