# Job failure and dead-letter operations

D1 is the searchable failure/audit ledger and Cloudflare Queues are the durable
transport. Messages use deterministic IDs and execution receipts so duplicate
delivery cannot repeat a completed side effect.

Triage oldest failures first. Inspect the failure reason and provider state,
record an operator note, then use the authenticated replay endpoint. Ambiguous
external outcomes require reconciliation before replay. Never change an
expected version merely to bypass a conflict.

If replay controls are suspected: rotate the operator credential, disable the
operations route, keep Queue ingestion active, reconcile all pending IDs, and
roll back only after preserving the audit evidence.

## Exhausted CRM events

`<prefix>-events-dlq` carries event envelopes, not jobs. Its consumer records them
in the same ledger with reason `event-retry-exhausted`, one row per event id, and
the operations alert reports them for 24 hours. `POST /_ops/job-failures/<id>/replay`
sends the original envelope back to the event queue: workflow runs and webhook
deliveries the event already created are skipped, missing ones are created. An
event that fails again reopens its row. `invalid-event-envelope` rows cannot be
replayed. These routes need a signed-in identity and the `OPS_TOKEN` bearer, and
fail closed while that secret is unset.

Without `OPS_TOKEN`, a workspace owner or admin uses
`POST /api/crm/outbox/<event id>/replay`; the alert email lists the newest event
ids. The 15-minute outbox drain resends the event under the same id, and the
ledger row closes once the event is processed. Events received by
`/webhooks/twenty` have no outbox row and cannot be replayed this way.

If the same DLQ message is delivered twice, it counts again but does not reopen a
resolved row. Deleting a workspace deletes its event rows and their audit.

A late or replayed event is judged by the time it happened: the payload's
`occurredAt`, else its `crm_event_outbox` row, else the message's first receipt.

- **Workflows** run the version that was active at that time, even if another
  version is active now. Nothing starts if the workflow was a draft or paused then,
  or if it is deactivated or deleted now. An event without any known time runs the
  version active now.
- **Webhooks** receive it if they were created before that time and are active now.
  `native_webhooks.active` has no history. The Settings page cannot change it, but
  the SQL in `ROLLBACK.md` can, and so can an administrator's direct API call under
  an operation name Settings does not use. A webhook switched off and on again also
  receives late events from the time it was off.

Activation periods are in `native_workflow_activations` (migration 0087), one row
per period, `active_to` NULL while it lasts. Database triggers write them from the
status and `updated_at` of `native_workflows` and `native_workflow_versions`. If you
ever change a status by hand, set `updated_at` in the same statement.

Earlier periods are unknown. A version active when 0087 was applied starts at the
later of its `published_at` and its workflow's `updated_at`, which a rename also
moves. An older event therefore starts nothing for that workflow, and the Worker
logs `event matches workflows that were not active when it happened` with the event
and workflow ids. Start the run by hand from the workflow editor if it is still needed.

### Before applying migration 0087

An event still waiting when 0087 is applied can be older than that estimated start.
On each CRM, first:

1. Check that the events queue and its dead-letter queue are empty (Cloudflare
   dashboard, Queues, backlog), and that this returns nothing in `CRM_DB`:
   `SELECT event_id,status FROM crm_event_outbox WHERE status IN ('pending','failed');`
2. List the active workflows whose start will be later than their real activation:

```sql
SELECT w.workspace_id,w.id,w.name,v.published_at,w.updated_at
  FROM native_workflows w JOIN native_workflow_versions v ON v.workflow_id=w.id AND v.status='ACTIVE'
  WHERE w.status='active' AND w.updated_at>COALESCE(v.published_at,v.updated_at);
```

If events are waiting, let them finish first. Keep the list: replaying an event from
between the two times starts nothing for those workflows.

Before rolling back to a version without this consumer, pause the queue as
described in `ROLLBACK.md`. If that was missed, the older version filed the events
as `invalid-queue-envelope`. The current version counts those rows in the alert,
closes them once their event is processed, and can replay them.

## Jobs with an uncertain outcome

Immediately before a webhook POST, workflow HTTP step, logic function or email,
the job's receipt is marked as started. If the Worker then dies or cannot save
the result, the job is not repeated: after its 16-minute lease it is quarantined
as `executor-outcome-ambiguous`. The delivery or run becomes `failed` with
`outcome unknown`. Check the receiver first, then replay the delivery or retry the
run; completed steps are not repeated. An email stays `sending`. Failures before
the request, or after a workflow step's result is stored, are retried automatically.

A webhook delivery is retried automatically only when the receiver says it did not
process the request:

| Answer | Result |
|---|---|
| 425, 429 | retried |
| 503 with the header `x-twenty-delivery: not-processed` | retried |
| any other 503 (even with `Retry-After`), 408, other 5xx, timeout, lost connection | quarantined, outcome unknown |
| other 4xx, 3xx | `dead` |

`Retry-After` sets the delay of a retry, up to one hour; alone it does not allow one.
A receiver must send the header only if it stored and forwarded nothing. Workflow
HTTP steps are never repeated automatically, whatever the answer.

Every delivery carries `x-twenty-webhook-delivery-id`, the id of its
`webhook_deliveries` row. It is unique per webhook and event and stays the same on
retries and replays, so receivers should use it to drop duplicates.
`x-twenty-webhook-id` is the event id, shared by all webhooks of that event. The
signature covers the timestamp and body, not these headers.

A delivery whose webhook is deactivated becomes `dead` and can be replayed.

## Unconfirmed queue publication

New workflow runs (record, schedule, inbound webhook, manual) and webhook deliveries store
`publication_state` (migration 0082). The minute cron resends at most 20 pending,
never-started rows per table under their original job id once their lease expires.
Rows with a NULL state predate the migration and are never resent by the cron.
Retries and form resumes raise `publication_generation` (migration 0083) in the
write that requeues the run. A job only runs its own generation, so a run that is
`queued` at generation N has not started N and is safe to resend.

AI chat replies (`ai_chat_executions`, migration 0087) work the same way. The
message, its quota charge and its execution are stored in one transaction, or not at
all. The message is accepted even if the queue refuses the job: the cron sends it.
If the author sends the same message id again, the answer gives the real `status`,
and `queued` is true only while a job is waiting. Each Retry is a new generation.
Queued rows from before the migration are sent again only when their author does
that. Sending a message again whose job was already sent also starts a new
generation, because that job may be lost, but only after a minute without progress.

While an automatic retry is waiting, the reply is `queued` with the last error in
`failure_code`; Stop and Delete cancel it. When its job ends without an answer, the
reply becomes `failed` and its author can press Retry. If D1 is down at that moment
the row stays `queued` or `running`. The minute cron then marks it `failed` with
`NO_PROGRESS` after 6 hours without progress. A live job cannot be silent that long:
at most 11 deliveries, each held back up to 16 minutes by the lease of one that died,
is about 3 hours. The cron never repeats the model call, which may have been answered.
Retry starts a new generation, so use it instead of replaying the dead-lettered job.
