# Cloudflare-native CRM deployment runbook

This runbook applies the checked-in D1 migrations and activates the native CRM
route only after a verified export and preview test. It never deletes or
modifies the PostgreSQL source.

## Preflight

```sh
npm ci
npm run typecheck
npm test -- --run
npm run db:migrations:check
npm run security:production:check
npx wrangler whoami
npx wrangler deploy --dry-run
```

The account printed by `wrangler whoami` must own the configured D1, R2,
Queues, Workflow, and Access resources. Stop if it does not.

## Create and migrate D1

Run once with the authorized production account:

```sh
npx wrangler d1 create twenty-crm
# Add the returned database_id to wrangler.jsonc.
npx wrangler d1 migrations apply CRM_DB --remote
```

For an isolated preview database, add `preview_database_id` and apply with
`--preview`. Verify the migration output reaches the latest checked-in file
(`0020_record_ownership.sql` or newer).

## Data transfer

1. Produce a read-only PostgreSQL NDJSON export using the approved exporter.
2. Run `npm run verify:crm-export -- --input export.ndjson --expected counts.json`.
3. Transfer with `npm run migrate:crm -- --input export.ndjson --endpoint https://<preview-host> --workspace-id <id> --access-token <token>`.
4. Poll `/api/crm/import/:runId` and compare counts and representative values.
5. Repeat against production during the approved write freeze. Keep the source
   database and attachments unchanged until rollback sign-off.

### Batches, retries and errors of `POST /api/crm/import`

A batch is written and counted once, however often it is sent. Its receipt is in
`import_batches` (migration 0089, apply it before the Worker).

- **Identity.** Send a `runId` with every batch and, if you can, a `batchId` (up to 128
  letters, digits, `_ : . -`) that is unique in the run. Without a `batchId` the `cursor`
  identifies the batch, and without either its whole payload: type, mapping, records,
  `total` and `done`. Give every batch of a run its own `batchId` or `cursor`. Otherwise
  an identical second batch is taken as a retry. A closing call without records may repeat
  the last cursor.
- **No `runId`.** The same batch (same `batchId`, or same payload) sent within one hour
  joins the run of the first one. If a record the first one wrote was edited or deleted
  since, it is imported again in a new run.
- **Retry.** The same batch returns the first result with `replayed: true`. A `batchId` or
  `cursor` used again in the run for other content (also another `total` or `done`)
  returns 409 once its batch was counted.
- **503.** The database or storage failed. Nothing was counted; send the same batch again
  with the `runId` from the answer. `index` names the record it stopped at.
- **Rows without an `id`** get one derived from the run, the `batchId` (or the `cursor`)
  and their own content, so a retry rewrites them.
- **Who uploaded a file.** A `file` record may carry `uploadedBy`, the identity subject of a
  member of the workspace, for example `user:<id>`; any other value refuses the row. The
  `uploaded_by` of our own exports may also name someone who left, an API key or a service:
  that file is imported without an uploader. The uploader is stored when the file is first imported. A later import never changes or fills it. Without
  it the uploader stays empty. Apply migration 0086 before the Worker.
- **Ended runs.** A batch sent to a completed run is still written and counted, but the
  run stays completed. A cancelled run needs `resume: true`.
- **Overlapping batches.** Records are written in the order the requests reach them. If two
  copies of a batch overlap, the slower one can overwrite what a newer batch wrote to the
  same record, although it is counted once. Wait for the answer to a batch, or for its
  retry, before you send another one that changes the same records.

**Correcting a record (REST).** If a batch keeps returning 503 at the same `index`, change
only that record and send the batch again with the same `runId` and the same `batchId` (or
`cursor`). The other rows keep their IDs. Wait for the 503 first: it means the original
has stopped. If the original is still running, only the corrected batch is counted and the
original gets a 409, but a row of the original that was replaced may already be written.
Records before `index` are already written too: if you change one that has no `id`, you
get a second copy. With neither `batchId` nor `cursor`, a correction writes the rows
before it again.

**Uploaded files.** A bad row, also a line that is not valid UTF-8, is recorded with its
`byte` position and skipped. Any other failure is retried by the Workflow from the same
cursor and then leaves the run `failed`, with the byte position and ID of the record in
`error`. `POST /api/crm/import/:id/resume` continues from there. A stored file cannot be
changed. To correct the record it stops at, leave that run failed and upload a new file
that starts with the corrected record at that byte, followed by the rest of the old file.
Uploading the whole file again would write rows without an `id` a second time.

`GET /api/crm/import/:id/errors` returns at most 5,000 errors (`limit` lowers that). While
`nextCursor` is not null, ask again with `?cursor=<nextCursor>`. `complete` is true only on
the last page of a run that has ended; with `complete: false` and no `nextCursor`, the run
(`runStatus`) can still add errors, so read it again later. Error files with unpadded
numbers, from before this version, come first.

### Composed email

`sendEmail` takes an `operationId`; the same ID never sends twice. While an earlier
delivery of the same email has no known outcome, a new one is refused with `outcome:
"unknown"` and the time of the attempt, however old it is. To send another copy anyway,
send `confirmPossibleDuplicate: true` with an `operationId` that has not started a send
itself; a new one is safest. In the composer: press Send again and confirm the question. An
email that was sent blocks an identical one for ten minutes. An `operationId` that was
answered `repeated` stays so, also later; a new email needs a new ID.

A refusal carries `outcome: "rejected"`, in `data.sendEmail` or, if it came before the
provider was called, in the error's `extensions`: that request sent nothing. Any other
error, a bare 503 included, leaves the outcome open. After 50 emails without a clear answer
the composer asks before it sends a new one, and then forgets the oldest of them, which the
question names. For that the tab keeps the To address and the time of each such email, and
nothing else of it.

The composer keeps one operation per email in the tab until the answer arrives. **Not
covered:** the server sent the email, the answer was lost, and the same email is sent
again more than ten minutes later from somewhere that no longer has the operation: the tab
was closed, the person signed out, or another tab, browser or device is used. The server
then knows the first one as sent and cannot tell a retry from a second email that is meant
to go out, so it sends it. If storage is blocked in the browser, a reload counts as closing
the tab.

## Activation and rollback

Pause imports around the release that adds migration 0089, and around a rollback past it:
start none, and let the running ones finish or cancel them. The previous Worker ignores
batch receipts, so a batch retried across the change can be counted twice. See
`docs/runbooks/ROLLBACK.md`.

Set `D1_NATIVE_MODE=true` only in the approved preview or production release.
Run the browser workflow and security gates, then monitor the outbox, export,
and migration status endpoints. Roll back by setting `D1_NATIVE_MODE=false`
and restoring the previous Worker version; do not delete D1 rows or source
records. Post-cutover writes must be reconciled before any retry.

For standard Observatorio members authenticated by Cloudflare Access, member
provisioning is an explicit change-control step: set
  `AUTO_PROVISION_ACCESS_MEMBERS=true` only after approving the target shared
  workspace and membership policy. It is enabled in the checked-in production
  configuration following that approval. Native password users must still be
  imported or created through the Twenty signup flow.

## Operations

- Failed CRM events: `GET /api/crm/outbox`, then replay with
  `POST /api/crm/outbox/:eventId/replay`.
- Export status: `GET /api/crm/exports/:id`; artifacts are tenant-prefixed in R2.
- D1 backups and Cloudflare audit logs are required before destructive changes.
- Invitations and profile settings are workspace-scoped and require Access
  identity plus active membership.
