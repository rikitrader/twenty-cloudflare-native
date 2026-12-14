export const BACKUP_MANIFEST_SCHEMA_VERSION = 2 as const;

/** Where one database can be recovered to. Points of different databases are not one atomic cut. */
export interface RecoveryPoint {
  database: "CRM_DB" | "OPS_DB";
  /** D1 Time Travel bookmark of the state the snapshot read; D1 honours it for 30 days. */
  bookmark: string | null;
  capturedAt: string;
  consistency: "single-transaction";
  tables: number;
  rows: number;
  foreignKeyViolations: number;
}

export interface BackupManifest {
  schemaVersion: typeof BACKUP_MANIFEST_SCHEMA_VERSION;
  createdAt: string;
  source: {
    engine: "sqlite";
    logicalExporter: "d1-snapshot";
  };
  artifact: {
    key: string;
    bytes: number;
    sha256: string;
    format: "sqlite-json";
    contentType: "application/json";
  };
  recovery: {
    points: RecoveryPoint[];
    crossDatabaseAtomic: false;
  };
  encryption: {
    atRest: "r2-provider-managed";
    inTransit: "tls";
  };
}

export function backupManifestKey(backupKey: string): string {
  return `${backupKey}.manifest.json`;
}

export function isSha256Hex(value: string | null): value is string {
  return value !== null && /^[a-f0-9]{64}$/.test(value);
}

export function checksumHex(value: ArrayBuffer | undefined): string | null {
  if (!value) return null;
  return Array.from(new Uint8Array(value), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

export function createBackupManifest(input: {
  createdAt: string;
  key: string;
  bytes: number;
  sha256: string;
  recoveryPoints: RecoveryPoint[];
}): BackupManifest {
  if (input.bytes < 1) throw new Error("backup manifest requires bytes");
  if (!isSha256Hex(input.sha256))
    throw new Error("backup manifest requires a SHA-256 digest");
  if (!input.recoveryPoints.length)
    throw new Error("backup manifest requires a recovery point");
  return {
    schemaVersion: BACKUP_MANIFEST_SCHEMA_VERSION,
    createdAt: input.createdAt,
    source: {
      engine: "sqlite",
      logicalExporter: "d1-snapshot",
    },
    artifact: {
      key: input.key,
      bytes: input.bytes,
      sha256: input.sha256,
      format: "sqlite-json",
      contentType: "application/json",
    },
    recovery: { points: input.recoveryPoints, crossDatabaseAtomic: false },
    encryption: {
      atRest: "r2-provider-managed",
      inTransit: "tls",
    },
  };
}
