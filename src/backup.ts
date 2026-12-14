import { WorkflowEntrypoint, WorkflowStep, WorkflowEvent } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import { backupKey, sanitizedErrorMessage, shouldSkipBackup } from "./lib";
import {
  backupManifestKey,
  checksumHex,
  createBackupManifest,
  type RecoveryPoint,
} from "./backup-manifest";
import { writeSnapshot } from "./backup-snapshot";
import type { Env } from "./types";

export interface BackupParams {
  force?: boolean;
}

/**
 * Durable backup pipeline (CF Workflows):
 *   check-idle → snapshot D1 → R2 put → verify → D1 ledger
 * Each step retries independently; a dump that races the boot-time restore
 * returns 503 from the agent and is retried by the step engine.
 */
export class BackupWorkflow extends WorkflowEntrypoint<Env, BackupParams> {
  async run(event: WorkflowEvent<BackupParams>, step: WorkflowStep) {
    const skip = await step.do("check-idle", async () => {
      if (event.payload?.force) return "";
      const lastActivity =
        await this.env.STATUS_KV.get("last-customer-activity");
      const lastBackup = await this.env.STATUS_KV.get("last-backup");
      return shouldSkipBackup(lastActivity, lastBackup, new Date(event.timestamp).getTime()) ? "idle" : "";
    });
    if (skip) return { skipped: skip };

    await step.do("record-attempt", async () => {
      await this.env.STATUS_KV.put(
        "last-backup-attempt",
        new Date(event.timestamp).toISOString(),
      );
    });

    let artifact: {
      key: string;
      manifestKey: string;
      bytes: number;
      sha256: string;
      createdAt: string;
      recoveryPoints: RecoveryPoint[];
    };
    try {
      artifact = await step.do(
        "dump-to-r2",
        { retries: { limit: 5, delay: "30 seconds", backoff: "exponential" } },
        async () => {
          const createdAt = new Date(event.timestamp).toISOString();
          const key = backupKey(new Date(event.timestamp), event.instanceId);
          const manifestKey = backupManifestKey(key);
          // A finished instance that is restarted by hand runs this step again under the same key. Its
          // artifact is already in the ledger and must not be replaced; a step retry has no row yet.
          if (await this.env.OPS_DB.prepare("SELECT 1 FROM backups WHERE r2_key = ?").bind(key).first())
            throw new NonRetryableError(`${key} is already in the backup ledger; start a new backup instead of restarting this one`);
          const { bytes, sha256, recoveryPoints } = await writeSnapshot(this.env, key, createdAt);

          const manifest = createBackupManifest({
            createdAt,
            key,
            bytes,
            sha256,
            recoveryPoints,
          });
          await this.env.STORAGE.put(
            manifestKey,
            JSON.stringify(manifest, null, 2),
            {
              httpMetadata: { contentType: "application/json" },
              customMetadata: {
                backupSchemaVersion: "1",
                artifactKey: key,
                sha256,
              },
            },
          );
          return { key, manifestKey, bytes, sha256, createdAt, recoveryPoints };
        },
      );

      await step.do("verify-and-ledger", async () => {
        const stored = await this.env.STORAGE.get(artifact.key);
        if (!stored || stored.size !== artifact.bytes)
          throw new Error(`artifact verify failed for ${artifact.key}`);
        // R2 keeps no SHA-256 for a multipart object, so the stored bytes are streamed and hashed again.
        const digest = new crypto.DigestStream("SHA-256");
        await stored.body.pipeTo(digest);
        if (checksumHex(await digest.digest) !== artifact.sha256)
          throw new Error(`artifact verify failed for ${artifact.key}`);
        const manifestObject = await this.env.STORAGE.get(artifact.manifestKey);
        if (!manifestObject)
          throw new Error(`manifest missing for ${artifact.key}`);
        const manifest = createBackupManifest({
          createdAt: artifact.createdAt,
          key: artifact.key,
          bytes: artifact.bytes,
          sha256: artifact.sha256,
          recoveryPoints: artifact.recoveryPoints,
        });
        if (JSON.stringify(await manifestObject.json()) !== JSON.stringify(manifest))
          throw new Error(`manifest verify failed for ${artifact.key}`);
        // A snapshot that carries foreign-key violations is kept, because it is still a faithful copy,
        // but it is never called verified and the backup error stays visible in health.
        const violations = artifact.recoveryPoints.filter((point) => point.foreignKeyViolations > 0);
        const status = violations.length ? "inconsistent" : "verified";
        // r2_key is unique, so a retry after this commit finds the row it already wrote.
        await this.env.OPS_DB.prepare(
          `INSERT INTO backups
            (r2_key, bytes, status, manifest_key, sha256)
           VALUES (?, ?, ?, ?, ?) ON CONFLICT(r2_key) DO NOTHING`,
        )
          .bind(
            artifact.key,
            artifact.bytes,
            status,
            artifact.manifestKey,
            artifact.sha256,
          )
          .run();
        const recorded = await this.env.OPS_DB.prepare(
          "SELECT bytes, status, manifest_key AS manifestKey, sha256 FROM backups WHERE r2_key = ?",
        )
          .bind(artifact.key)
          .first<{ bytes: number; status: string; manifestKey: string | null; sha256: string | null }>();
        if (
          recorded?.bytes !== artifact.bytes ||
          recorded.sha256 !== artifact.sha256 ||
          recorded.manifestKey !== artifact.manifestKey ||
          recorded.status !== status
        )
          throw new Error(`backup ledger already holds a different artifact for ${artifact.key}`);
        await this.env.STATUS_KV.put("last-backup", new Date().toISOString());
        if (violations.length)
          await this.env.STATUS_KV.put(
            "last-backup-error",
            violations.map((point) => `${point.database}: ${point.foreignKeyViolations} foreign key violations`).join("; "),
          );
        else await this.env.STATUS_KV.delete("last-backup-error");
      });
    } catch (error) {
      await step.do("record-failure", async () => {
        await this.env.STATUS_KV.put(
          "last-backup-error",
          sanitizedErrorMessage(error),
        );
      });
      throw error;
    }

    return artifact;
  }
}
