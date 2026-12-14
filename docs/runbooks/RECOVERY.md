# D1 and R2 recovery

Use Cloudflare D1 Time Travel/backup capabilities for relational state and R2
object versioning or retained export manifests for files. Restore into isolated
replacement resources first; never overwrite the affected production resource.

Recovery procedure:

1. Record the incident time and stop unsafe writes if required.
2. Create isolated replacement D1/R2 targets.
3. Restore the selected D1 point and verify migration state, counts, tenant
   relationships, and representative values.
4. Verify every R2 artifact against its stored byte count and digest.
5. Run authentication, authorization, CRUD, attachment, Queue, and Workflow
   smoke tests against the isolated targets.
6. Change bindings through the reviewed deployment and retain the originals
   until incident closure.

## Recovery points of the hourly snapshot

Each `backups/<time>-<workflow instance>.sql` artifact (older ones are named
`backups/<minute>.sql`) and its manifest (`recovery.points`) name
one recovery point **per database**. `CRM_DB` and `OPS_DB` are independent: each
is captured in a single D1 transaction, but one after the other, so never treat
them as one atomic cut.

A Worker cannot hold a whole database, so that transaction copies every table
inside D1 to `_backup_<time>_<id>_<n>`. The artifact is then written from those
unchanging copies in small pages, and the copies are dropped. If a backup dies,
the next one drops copies older than an hour; they are never part of a snapshot
and may be dropped by hand when no backup is running.

- `bookmark`: the D1 Time Travel coordinate seen by that read. It is usable for
  as long as D1 retains history (30 days on Workers Paid). A Time
  Travel restore happens in place and is destructive, so it needs incident
  approval. The bookmark is the state right after the copy, so a database
  restored through Time Travel may contain `_backup_*` tables. They are only
  copies and are safe to drop; the next backup also drops them once they are an
  hour old.
- `tables`, `rows`: must match what a restore of the JSON artifact loads.
- `foreignKeyViolations`: must be 0. Otherwise the ledger status is
  `inconsistent` and the last backup error names the database; the artifact is kept
  as a faithful copy, but repair the source rows before relying on it.

The last completed backup, the last attempt and the last error (dump, verification
or foreign keys) are under `backup` in `GET /_status` with the operations bearer
token. `/healthz` and the public `/_status` do not show them, and no alert is sent.

Load an artifact (format 1 or 2) into a new local SQLite file with:

```sh
node scripts/restore-snapshot.mjs snapshot.json crm restored.sqlite
```

It applies the migrations the snapshot lists in `d1_migrations` (all of this
checkout's when it lists none), loads the rows and that list, and checks the row count
against the recovery point. The list keeps `wrangler d1 migrations apply` from
replaying migrations on the restored database. First compare the file's SHA-256 with
its manifest.

A restore is complete or it fails. It exits non-zero and deletes the target file when

- the snapshot holds a table no migration creates (made by hand, or one of D1's own
  such as `_cf_KV`), even an empty one;
- a restored row references a record that does not exist;
- the number of tables in the snapshot differs from `tables` in its recovery point
  (which counts `d1_migrations` but none of SQLite's or D1's own tables); or
- the snapshot has no recovery point, as before format 2. Nothing then shows that the
  file holds every table and row.

A row count that differs from the recovery point always fails, also with `--partial`:
the file is damaged.

The error names every such table with its row or violation count, and the tables the
schema has but the snapshot lacks. Add the missing
migration or repair the source and restore again. When an incomplete copy is good
enough, for example to read some records during an incident, ask for it:

```sh
node scripts/restore-snapshot.mjs snapshot.json crm restored.sqlite --partial
```

The last line of output is JSON. Check `status` before using the file:

- `complete`: every table and row was restored, every reference resolves and the
  recovery point confirms the counts. `missingTables` may still name tables that the
  migrations create but the source database did not have.
- `unverified` (only with `--partial`): nothing is known to be missing, but there is no
  recovery point. Check `missingTables` and compare counts by hand before using it.
- `partial` (only with `--partial`, announced on stderr as `PARTIAL RESTORE, NOT A
  COMPLETE COPY`): `skippedTables` gives each missing table and its rows, which exist
  only in the JSON artifact. `reasons` says why. `restoredRows` and `skippedRows` are counted separately and
  `foreignKeyViolations` is listed by table. Never promote such a file to production.

## Recorded rehearsal

Run the current-native non-destructive rehearsal with:

```sh
npm run test:g13:native-recovery
```

It exports production D1, hashes the artifact, restores it into a disposable
local SQLite database, runs `PRAGMA integrity_check`, compares representative
workspace/contact counts, verifies the latest schema tables, and deletes the
temporary artifact. It does not write to production. The 2026-09-19 rehearsal
passed against Worker `00000000-0000-4000-8000-000000000001`, 66 migrations,
three workspaces, and five contacts. Evidence is
`docs/evidence/g13-native-recovery-rehearsal.json`.
