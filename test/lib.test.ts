import { describe, expect, it } from "vitest";
import {
  backupKey,
  pickLatest,
  shouldSkipBackup,
  isSnapshotTable,
  bearerAuthorized,
  parseWebhookEvent,
  sanitizedErrorMessage,
  shouldWriteStatus,
  evaluateOperationalStatus,
  boundedReplicaCount,
  hasRecentCustomerActivity,
  isEdgeShellRequest,
} from "../src/lib";

describe("backupKey", () => {
  it("produces sortable timestamped keys", () => {
    const key = backupKey(new Date("2026-07-10T22:05:13.123Z"), "run-1");
    expect(key).toBe("backups/2026-07-10T220513-run-1.sql");
    expect(key > "backups/2026-07-10T2205.sql").toBe(true); // the older name of the same minute
    const later = backupKey(new Date("2026-07-10T23:00:00.000Z"), "a");
    expect(later > key).toBe(true);
  });
});

describe("pickLatest", () => {
  it("returns the newest key and null for empty", () => {
    expect(
      pickLatest([
        "backups/2026-07-10T2205.sql",
        "backups/2026-07-11T0100.sql",
        "backups/2026-07-09T2300.sql",
      ]),
    ).toBe("backups/2026-07-11T0100.sql");
    expect(pickLatest([])).toBeNull();
  });
});

describe("boundedReplicaCount", () => {
  it("defaults invalid input to one and caps configured replicas", () => {
    expect(boundedReplicaCount(undefined)).toBe(1);
    expect(boundedReplicaCount("0")).toBe(1);
    expect(boundedReplicaCount("two")).toBe(1);
    expect(boundedReplicaCount("2")).toBe(2);
    expect(boundedReplicaCount("99", 8)).toBe(8);
  });
});

describe("shouldSkipBackup", () => {
  const now = Date.parse("2026-07-10T13:00:00Z");
  it("always takes the first backup, even with no recorded activity", () => {
    expect(shouldSkipBackup(null, null, now)).toBe(false);
    expect(shouldSkipBackup("2026-07-10T12:00:00Z", null, now)).toBe(false);
  });
  it("skips while a recent backup covers all recorded activity", () => {
    expect(shouldSkipBackup(null, "2026-07-10T11:00:00Z", now)).toBe(true);
    expect(shouldSkipBackup("2026-07-10T10:00:00Z", "2026-07-10T11:00:00Z", now)).toBe(true);
  });
  it("runs when there is activity newer than the last backup", () => {
    expect(shouldSkipBackup("2026-07-10T12:00:00Z", "2026-07-10T11:00:00Z", now)).toBe(false);
  });
  it("takes at least one backup a day and never trusts an unreadable timestamp", () => {
    expect(shouldSkipBackup(null, "2026-07-09T12:59:59Z", now)).toBe(false);
    expect(shouldSkipBackup(null, "not-a-date", now)).toBe(false);
  });
});

describe("isSnapshotTable", () => {
  it("snapshots application tables but never SQLite or D1 internal tables", () => {
    for (const name of ["_backup_contacts", "_backup_1700000000000_ab_0", "native_users", "d1_migrations", "backups", "calendar_sync_outbox"]) expect(isSnapshotTable(name)).toBe(true);
    for (const name of ["_backup_1700000000000_0123abcd_0", "_cf_KV", "_cf_METADATA", "sqlite_sequence", "sqlite_stat1", "bad name", 'x"y']) expect(isSnapshotTable(name)).toBe(false);
  });
});

describe("bearerAuthorized", () => {
  it("accepts only the exact configured bearer token", () => {
    expect(bearerAuthorized("Bearer s3cret", "s3cret")).toBe(true);
    expect(bearerAuthorized("Bearer wrong", "s3cret")).toBe(false);
  });
  it("rejects when no token is configured or header missing", () => {
    expect(bearerAuthorized("Bearer anything", undefined)).toBe(false);
    expect(bearerAuthorized(null, "s3cret")).toBe(false);
  });
});

describe("shouldWriteStatus", () => {
  it("writes health transitions and coalesces unchanged status", () => {
    expect(shouldWriteStatus(1_000, 0, true, undefined, 60_000)).toBe(true);
    expect(shouldWriteStatus(30_000, 1_000, true, true, 60_000)).toBe(false);
    expect(shouldWriteStatus(30_000, 1_000, false, true, 60_000)).toBe(true);
    expect(shouldWriteStatus(61_001, 1_000, true, true, 60_000)).toBe(true);
  });
});

describe("hasRecentCustomerActivity", () => {
  const now = Date.parse("2026-07-26T02:00:00Z");

  it("keeps containers warm only inside the bounded activity window", () => {
    expect(
      hasRecentCustomerActivity(now, "2026-07-26T01:45:00Z"),
    ).toBe(true);
    expect(
      hasRecentCustomerActivity(now, "2026-07-26T01:30:00Z"),
    ).toBe(false);
    expect(hasRecentCustomerActivity(now, null)).toBe(false);
    expect(hasRecentCustomerActivity(now, "not-a-date")).toBe(false);
  });
});

describe("isEdgeShellRequest", () => {
  it("accepts browser navigations but excludes APIs, internals, and assets", () => {
    expect(isEdgeShellRequest("GET", "/", "text/html")).toBe(true);
    expect(isEdgeShellRequest("GET", "/objects/people", "text/html")).toBe(true);
    expect(isEdgeShellRequest("POST", "/", "text/html")).toBe(false);
    expect(isEdgeShellRequest("GET", "/graphql", "text/html")).toBe(false);
    expect(isEdgeShellRequest("GET", "/_status", "text/html")).toBe(false);
    expect(isEdgeShellRequest("GET", "/assets/app.js", "text/html")).toBe(false);
    expect(isEdgeShellRequest("GET", "/", "application/json")).toBe(false);
  });
});

describe("evaluateOperationalStatus", () => {
  const now = Date.parse("2026-07-24T05:00:00Z");

  it("accepts fresh health and backup evidence", () => {
    expect(
      evaluateOperationalStatus(now, {
        reportedStatus: "ok",
        checkedIso: "2026-07-24T04:55:00Z",
        lastBackupIso: "2026-07-24T04:00:00Z",
        lastBackupError: null,
        backupRequired: true,
      }),
    ).toEqual({ status: "ok", reasons: [] });
  });

  it("fails closed for stale health or backup errors", () => {
    expect(
      evaluateOperationalStatus(now, {
        reportedStatus: "ok",
        checkedIso: "2026-07-24T04:00:00Z",
        lastBackupIso: "2026-07-24T04:00:00Z",
        lastBackupError: "dump failed",
        backupRequired: true,
      }),
    ).toEqual({
      status: "degraded",
      reasons: ["health-stale", "backup-error"],
    });
  });

  it("does not require local backups in external service mode", () => {
    expect(
      evaluateOperationalStatus(now, {
        reportedStatus: "ok",
        checkedIso: "2026-07-24T04:55:00Z",
        lastBackupIso: null,
        lastBackupError: null,
        backupRequired: false,
      }),
    ).toEqual({ status: "ok", reasons: [] });
  });
});

describe("sanitizedErrorMessage", () => {
  it("flattens whitespace and bounds stored errors", () => {
    expect(sanitizedErrorMessage(new Error("dump\n failed\t503"), 12)).toBe(
      "dump failed",
    );
  });
});

describe("parseWebhookEvent", () => {
  it("extracts eventName from valid Twenty payloads", () => {
    const raw = JSON.stringify({ eventName: "company.created", record: { id: 1 } });
    expect(parseWebhookEvent(raw)).toEqual({ type: "company.created", payload: raw });
  });
  it("rejects malformed, empty, and oversized payloads", () => {
    expect(parseWebhookEvent("not-json{")).toBeNull();
    expect(parseWebhookEvent("")).toBeNull();
    expect(parseWebhookEvent(`{"a":"${"x".repeat(100_001)}"}`)).toBeNull();
  });
});
