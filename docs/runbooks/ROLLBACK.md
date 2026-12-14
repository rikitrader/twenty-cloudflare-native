# Current-native Worker rollback

## Runtime sequence

1. Record the active production version with `wrangler versions list`.
2. Pause or rate-limit producers if the incident requires it; do not alter D1,
   R2, Queue, Workflow, or Durable Object bindings during a code rollback.
3. Run `wrangler rollback <known-good-version-id>` for the affected Worker.
4. Verify `/_status`, `/healthz`, authentication, tenant isolation, Queue and
   Workflow receipts, and representative CRM reads/writes.
5. Reconcile ambiguous receipts before replay. Never replay a mutation merely
   because its client timed out.
6. Restore forward with a reviewed deployment after the incident is closed.

## Rolling back past migration 0082

Versions older than migrations 0082 and 0083 have no consumer for
`<prefix>-events-dlq`. They run its messages as jobs and file each one as an
`invalid-queue-envelope` failure. `wrangler rollback` does not change queue
consumers, so stop that queue yourself. `<prefix>` is `twenty`, `acme-crm` or
`globex-crm`; check the deployment's Wrangler file.

1. Before step 3 above, run
   `npx wrangler queues pause-delivery <prefix>-events-dlq`. Messages wait in the
   queue, but only for its retention period (4 days by default).
2. Roll back. Leave the migrations in place: the older version ignores the new
   columns. Do not delete rows or edit `publication_state`.
3. While rolled back, nothing resends a row whose `publication_state` is
   `pending`. The older version also skips its event, because the row exists.
   To see how many are waiting, in `CRM_DB`:

   ```sql
   SELECT 'run' AS kind, COUNT(*), MIN(created_at) FROM native_workflow_runs
     WHERE publication_state='pending' AND status='queued'
   UNION ALL SELECT 'delivery', COUNT(*), MIN(created_at) FROM webhook_deliveries
     WHERE publication_state='pending' AND status='queued';
   ```

4. Rolling forward resends those rows within minutes, 20 per table per minute,
   however old they are. Before deploying, stop any run that must no longer
   happen (Stop in the workflow run view) and deactivate any webhook that must
   not receive late deliveries. Settings cannot do that: it ignores `active`. Run
   this in `CRM_DB` (`npx wrangler d1 execute <database> --remote --command "..."`):

   ```sql
   UPDATE native_webhooks SET active=0,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
     WHERE workspace_id='<workspace id>' AND id='<webhook id>';
   ```

   It must change exactly one row. Its waiting deliveries then end as `dead`; to
   use the webhook again, run the same statement with `active=1` and replay them.
   Do not delete the webhook instead: that also deletes all its deliveries.
   Before deploying, also run the query in step 6.
5. Deploy the newer version, then run
   `npx wrangler queues resume-delivery <prefix>-events-dlq`.
6. The newer version accepts a retry, form answer or replay that the older version
   queued, with one exception: a run that the newer version had already retried or
   resumed (`publication_generation` 1 or higher) and that was retried, or had a
   form answered, during the rollback. Its job does not name a generation, so the
   newer version drops it and the run stays `queued`. Find these runs in `CRM_DB`:

   ```sql
   SELECT workspace_id,id,workflow_id,publication_generation,updated_at
     FROM native_workflow_runs
     WHERE status='queued' AND publication_generation>0 ORDER BY updated_at;
   ```

   Before rolling forward, let the older version finish them: repeat the query
   until it returns nothing. If a run is still `queued` five minutes after the
   newer version is live, send it again as a new generation. Completed steps and
   the form answer are kept. Never do this while the older version is live: it
   ignores the generation and could run the same work twice.

   ```sql
   UPDATE native_workflow_runs SET publication_generation=publication_generation+1,
     publication_state='pending',publication_lease_until=strftime('%Y-%m-%dT%H:%M:%fZ','now')
     WHERE workspace_id='<workspace id>' AND id='<run id>' AND status='queued'
       AND publication_generation=<value from the query>;
   ```

## Rolling back across the staged backup (migrations 0084 and 0085)

Versions before the staged backup do not know its `_backup_<time>_<id>_<n>`
working copies and would include leftovers in their own snapshots.

1. Make sure no backup is running: `wrangler workflows instances list <backup
   workflow>` shows no running or queued instance. Backups start on the hour, so
   do this right after one finished.
2. In **both** `CRM_DB` and `OPS_DB`, list the leftovers and drop each one:

   ```sql
   SELECT name FROM sqlite_master WHERE type = 'table'
     AND name GLOB '_backup_[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]_????????_[0-9]*';
   DROP TABLE "<name>";
   ```

3. Roll the Worker back as above.
4. Leave migrations 0084 (`intake_identities`) and 0085 (two nullable
   `email_deliveries` columns and their indexes) in place. They are additive, the
   older version ignores them, and removing them would break the roll forward.

## Rolling back across the file access repairs (migration 0086)

Leave migration 0086 in place. It adds one nullable column, `uploaded_by`, to
`crm_files` and to `pending_file_uploads`. The older version ignores both, and
removing them would break the roll forward: the newer version needs them.

While the older version is live it does **not**:

- record who uploaded a file. Files uploaded during the rollback, or between
  applying the migration and deploying the new version, keep `uploaded_by` NULL
  for good. While such a file is linked to no record, any built-in role that may
  read attachments, members included, can link it; a custom role cannot until it
  is linked to a record they can read;
- take an attachment's file link away when the attachment is trashed or
  destroyed. After the roll forward, a link left by a trashed attachment grants
  nothing, but one left by a destroyed attachment looks like a link made on its
  own: it stays live, and whoever can read the record can still open the file.
  Remove it with `DELETE /api/crm/file-links/<file id>` if it is not wanted. The
  same holds for attachments destroyed before this version was first deployed;
- check the uploader when an unlinked file is attached or linked;
- require update access to the record to rename, trash, restore or destroy its
  attachments, or to delete a linked file;
- filter realtime record events by role: every active member receives them;
- deny global search on custom objects when a stored row policy is malformed;
- know the role editor's check-only request (`validateOnly`) and would save it.
  The matching frontend is deployed with the Worker, so only a role page left open
  across the rollback sends it: reload it before saving a role;
- refuse to delete a file in use as a member picture or the workspace logo.

Keep the rollback short if the workspace uses custom roles.

## Rolling back past migration 0087

Leave the migration in place. It adds nullable or defaulted columns to
`ai_chat_executions`, the table `native_workflow_activations` and its triggers. The
triggers keep recording activations while the older version runs, so do not drop
them. While rolled back:

- A late or replayed event again starts the version active at that moment.
- Nothing resends a chat reply whose `publication_state` is `pending`, and sending
  the message again only answers that it is queued. Rolling forward sends it within
  minutes. To drop one first, use Stop in that chat.
- The older version retries webhook deliveries after any 503.
- D1 counts rows written by triggers. The older version's unused generic
  `UpdateWorkflow` and `DeleteWorkflow` GraphQL fallbacks can therefore answer
  "workflow not found" although the change was saved. The app does not use them.

A chat reply that the newer version had already retried (`publication_generation` 1
or higher) and that the older version retried again is dropped by the newer version
and stays `queued` until the cron marks it `failed` after 6 hours; its author can then
press Retry. To send it sooner, find these rows in `CRM_DB` after the newer version is
live for five minutes:

```sql
SELECT workspace_id,id,publication_generation,updated_at FROM ai_chat_executions
  WHERE status='queued' AND publication_state='published' ORDER BY updated_at;
```

Send one again as a new generation. Never do this while the older version is live:

```sql
UPDATE ai_chat_executions SET publication_generation=publication_generation+1,
  publication_state='pending',publication_lease_until=strftime('%Y-%m-%dT%H:%M:%fZ','now'),
  failure_code=NULL,failure_message=NULL
  WHERE workspace_id='<workspace id>' AND id='<execution id>' AND status='queued'
    AND publication_generation=<value from the query>;
```

## Rolling back across import receipts and email operations (migrations 0089 and 0090)

Leave `import_batches` and `email_delivery_operations` in place; the older version ignores
them, so it writes and counts a retried import batch again. It also leaves no receipt for
the batches it counts, so the newer version does not recognise those either. Therefore pause
imports for the release and for a rollback:

1. Before you deploy or roll back, stop starting imports, including `npm run migrate:crm` and
   API clients, and let the running ones finish or cancel them. This query lists what is still open:

   ```sql
   SELECT id,workspace_id,status,updated_at FROM migration_runs WHERE status IN ('pending','running');
   ```

   A batch import that was never closed stays `running`. If its `updated_at` is old, cancel it
   with `POST /api/crm/import/<id>/cancel`. Go on when the query returns nothing.

2. Deploy or roll back.
3. Start imports again once the newer version is live. Do not retry a batch that was sent to
   the older version: compare the run's counts with the source first. While the older version
   stays live, import only what cannot wait, and never retry a batch after a lost answer.

## Drill

```sh
npm run test:g12:rollback
```

The drill deploys two versions of the current native Worker to the isolated
`twenty-crm-native-recovery-canary`, rolls the canary back to its explicit
baseline version, checks the version reported by `/_status`, records timing,
and verifies that the production Worker version never changed.

Pass criteria are rollback completion under 15 minutes, a healthy rolled-back
canary, and an unchanged production version. The 2026-09-19 rehearsal passed in
4.040 seconds; evidence is `docs/evidence/g12-rollback-drill.json`.
