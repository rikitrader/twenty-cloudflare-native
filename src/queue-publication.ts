import { compatibilityId } from './compatibility-id';
import type { CloudflareTwentyJob, Env } from './types';

/** Longer than one insert-and-send, so the cron never races the code that created the row. */
const LEASE_MS = 2 * 60_000;
const BATCH = 20;

export type WorkflowRunPublication = { id: string; workflowId: string; workspaceId: string; actorSubject: string; createdAt: string; generation: number };
export type WebhookPublication = { id: string; workspaceId: string; replayCount: number; createdAt: string };
export type AiChatPublication = { id: string; workspaceId: string; threadId: string; messageId: string; actorSubject: string; createdAt: string; generation: number };
type EventTable = 'native_workflow_runs' | 'webhook_deliveries';
type Table = EventTable | 'ai_chat_executions';

// Only work that has not begun may be sent again. A resend keeps its job id, so a send the queue
// accepted without us recording it is dropped by the job's execution receipt. A run requeued by
// this code has a generation; one requeued by an older Worker does not, and has started before.
const UNSTARTED: Record<Table, string> = {
  native_workflow_runs: "status='queued' AND (started_at IS NULL OR publication_generation>0)",
  // Unary plus keeps the planner on the small pending index instead of the one over every queued row.
  webhook_deliveries: "+status='queued'",
  // A failure code means its job did arrive and now waits for its own automatic retry.
  ai_chat_executions: "+status='queued' AND failure_code IS NULL",
};
// Rows without publication state (older Worker) recover only when their own event is delivered again.
const LEGACY_UNSENT: Record<Table, string> = {
  native_workflow_runs: "publication_state IS NULL AND started_at IS NULL AND (status='queued' OR (status='failed' AND error LIKE 'queue unavailable%'))",
  webhook_deliveries: "publication_state IS NULL AND attempts=0 AND replay_count=0 AND status IN ('queued','failed')",
  ai_chat_executions: '0', // No event creates these; see reclaimAiChat.
};
/** Counts the deliberate sends of one row: run retries and form resumes, delivery replays, or chat retries. */
const GENERATION: Record<Table, string> = { native_workflow_runs: 'publication_generation', webhook_deliveries: 'replay_count', ai_chat_executions: 'publication_generation' };
const ERROR: Record<Table, string> = { native_workflow_runs: 'error', webhook_deliveries: 'last_error', ai_chat_executions: 'failure_message' };

/** For a run row aliased `r` with no snapshot of its own (older Worker): the version it names. */
export const RUN_VERSION_ID = "COALESCE(r.workflow_version_id,json_extract(r.input_json,'$.trigger.workflowVersionId'))";
export const RUN_VERSION_DEFINITION = `(SELECT json_object('trigger',json(v.trigger_json),'steps',json(v.steps_json),'edges',json(v.edges_json)) FROM native_workflow_versions v WHERE v.id=${RUN_VERSION_ID} AND v.workflow_id=r.workflow_id AND v.workspace_id=r.workspace_id)`;

export const publicationLease = (now: Date) => new Date(now.getTime() + LEASE_MS).toISOString();

async function claim(env: Env, table: Table, id: string, workspaceId: string, generation: number, now: Date, legacy: boolean): Promise<boolean> {
  const at = now.toISOString(); const due = `(publication_state='pending' AND publication_lease_until<=? AND ${UNSTARTED[table]})`;
  const claimed = await env.CRM_DB!.prepare(`UPDATE ${table} AS r SET status='queued',publication_state='pending',publication_lease_until=?,updated_at=?${legacy && table === 'native_workflow_runs' ? `,definition_json=COALESCE(r.definition_json,${RUN_VERSION_DEFINITION})` : ''} WHERE id=? AND workspace_id=? AND ${GENERATION[table]}=? AND ${legacy ? `(${due} OR (${LEGACY_UNSENT[table]}))` : due}`)
    .bind(publicationLease(now), at, id, workspaceId, generation, at).run();
  return Number(claimed.meta?.changes ?? 0) === 1;
}

/** Claims an existing, never-started row for the redelivery of the event that created it. The event
 * only ever owns generation 0; retries, resumes and replays belong to the reconciler. */
export const reclaimForEvent = (env: Env, table: EventTable, id: string, workspaceId: string, now: Date) => claim(env, table, id, workspaceId, 0, now, true);

async function publish(env: Env, table: Table, id: string, workspaceId: string, generation: number, job: CloudflareTwentyJob, now: Date): Promise<void> {
  const error = ERROR[table];
  try { await env.JOBS_QUEUE.send(job); } catch (cause) {
    // Release the lease but keep the intent: the next redelivery or cron pass sends the same job.
    await env.CRM_DB!.prepare(`UPDATE ${table} SET ${error}=?,publication_lease_until=?,updated_at=? WHERE id=? AND workspace_id=? AND ${GENERATION[table]}=? AND publication_state='pending' AND ${UNSTARTED[table]}`)
      .bind(`queue unavailable: ${String(cause).slice(0, 300)}`, now.toISOString(), now.toISOString(), id, workspaceId, generation).run();
    throw cause;
  }
  // The job may already have run; only clear the error while the row is still waiting.
  await env.CRM_DB!.prepare(`UPDATE ${table} SET publication_state='published',publication_lease_until=NULL,${error}=CASE WHEN status='queued' THEN NULL ELSE ${error} END WHERE id=? AND workspace_id=? AND ${GENERATION[table]}=? AND publication_state='pending'`)
    .bind(id, workspaceId, generation).run();
}

/** Sends a workflow run's job; the caller holds its publication lease. Each retry or resume is its
 * own job; every resend of it is the same one. */
export async function publishWorkflowRun(env: Env, run: WorkflowRunPublication, now: Date): Promise<void> {
  return publish(env, 'native_workflow_runs', run.id, run.workspaceId, run.generation, { schemaVersion: 1, id: run.generation ? await compatibilityId(`workflow-run:${run.id}:${run.generation}`) : run.id, queueName: 'twenty-jobs', jobName: 'workflow.run', data: { runId: run.id, workflowId: run.workflowId, workspaceId: run.workspaceId, actorSubject: run.actorSubject, generation: run.generation }, createdAt: run.createdAt, retryLimit: 3, priority: 0 }, now);
}

/** Sends the job of a row that is already stored. A refused send is left to the minute cron, so it
 * never stops the rows after it. */
export async function publishStored(id: string, send: () => Promise<void>): Promise<void> {
  try { await send(); } catch (error) { console.error('queue publication deferred', id, error instanceof Error ? error.message : String(error)); }
}

export const webhookDedupeKey = (id: string, replayCount: number) => replayCount ? `webhook:${id}:replay:${replayCount}` : `webhook:${id}`;
export const webhookJobId = async (id: string, replayCount: number) => replayCount ? compatibilityId(`webhook-replay:${id}:${replayCount}`) : id;

/** Sends a delivery's job. Each administrator replay is its own job; every resend of it is the same one. */
export async function publishWebhookDelivery(env: Env, delivery: WebhookPublication, now: Date): Promise<void> {
  const { id, workspaceId, replayCount } = delivery;
  return publish(env, 'webhook_deliveries', id, workspaceId, replayCount, { schemaVersion: 1, id: await webhookJobId(id, replayCount), queueName: 'twenty-jobs', jobName: 'webhook.deliver', data: { deliveryId: id, workspaceId, replayCount }, createdAt: delivery.createdAt, retryLimit: 8, priority: 0, dedupeKey: webhookDedupeKey(id, replayCount), retainDedupe: true }, now);
}

/** Every send, claim and failure of a reply moves its updated_at, and its automatic retries wait 16
 * seconds at most, so a reply that was quiet for a minute may have lost its job. Until then, pressing
 * Send again must not restart it: each restart can cost another model call. */
const CHAT_RESEND_MS = 60_000;
/** Claims a queued chat reply for its author sending the message again; returns the generation to send,
 * or null when it is no longer queued, its first send is still under way, or it made progress in the last
 * minute. A job that was sent, or may have been by an older Worker, can have been lost since, so the row
 * gets a new generation: the new job is certain to exist, and the old one can no longer run. */
export async function reclaimAiChat(env: Env, id: string, workspaceId: string, generation: number, now: Date): Promise<number | null> {
  if (await claim(env, 'ai_chat_executions', id, workspaceId, generation, now, false)) return generation;
  const raised = await env.CRM_DB!.prepare("UPDATE ai_chat_executions SET publication_generation=publication_generation+1,publication_state='pending',publication_lease_until=?,failure_code=NULL,failure_message=NULL,updated_at=? WHERE id=? AND workspace_id=? AND publication_generation=? AND (publication_state IS NOT 'pending' OR failure_code IS NOT NULL) AND status='queued' AND updated_at<=?")
    .bind(publicationLease(now), now.toISOString(), id, workspaceId, generation, new Date(now.getTime() - CHAT_RESEND_MS).toISOString()).run();
  return Number(raised.meta?.changes ?? 0) === 1 ? generation + 1 : null;
}

/** Sends a chat reply's job. Each retry is its own job; every resend of it is the same one. */
export async function publishAiChat(env: Env, chat: AiChatPublication, now: Date): Promise<void> {
  const { id, workspaceId, threadId, messageId, actorSubject, generation } = chat;
  return publish(env, 'ai_chat_executions', id, workspaceId, generation, { schemaVersion: 1, id: generation ? await compatibilityId(`ai-chat:${id}:${generation}`) : messageId, queueName: 'twenty-jobs', jobName: 'ai.chat', data: { workspaceId, threadId, messageId, actorSubject, generation }, createdAt: chat.createdAt, retryLimit: 5, priority: 0, dedupeKey: `ai.chat:${workspaceId}:${messageId}${generation ? `:${generation}` : ''}`, retainDedupe: true }, now);
}

/** Ends a chat reply whose job has ended without an answer, so its author can press Retry. */
export async function failEndedAiChat(env: Env, job: CloudflareTwentyJob): Promise<void> {
  const data = job.data as { workspaceId?: string; messageId?: string; generation?: number };
  await env.CRM_DB?.prepare("UPDATE ai_chat_executions SET failure_code=COALESCE(failure_code,CASE status WHEN 'running' THEN 'OUTCOME_UNKNOWN' ELSE 'NOT_STARTED' END),failure_message=COALESCE(failure_message,'the job ended before a reply was stored'),status='failed',updated_at=? WHERE workspace_id=? AND message_id=? AND publication_generation=? AND status IN ('queued','running')")
    .bind(new Date().toISOString(), String(data.workspaceId ?? ''), String(data.messageId ?? job.id), typeof data.generation === 'number' ? data.generation : 0).run();
}

/** The queue delivers a job at most 11 times (max_retries 10), and a delivery that dies holds the next
 * one back for its 16-minute receipt lease, so a live job shows progress or ends within about 3 hours.
 * Twice that leaves room for a slow queue. */
const CHAT_STALE_MS = 6 * 60 * 60_000;
/** Backstop for when failEndedAiChat itself could not write. The model may have answered, so nothing is
 * run again here: the row fails, and its new generation stops a very late job from running it. The row
 * keeps its updated_at, because Retry takes the reply that failed last. */
async function failStaleAiChats(env: Env, now: Date): Promise<void> {
  await env.CRM_DB!.prepare("UPDATE ai_chat_executions SET status='failed',failure_code='NO_PROGRESS',failure_message='no progress for 6 hours; retry to ask again',publication_generation=publication_generation+1 WHERE status IN ('queued','running') AND updated_at<=? AND (status='running' OR publication_state IS NOT 'pending' OR failure_code IS NOT NULL)")
    .bind(new Date(now.getTime() - CHAT_STALE_MS).toISOString()).run();
}

/** Minute cron: resends jobs whose publication was interrupted or refused, oldest lease first. */
export async function reconcileQueuePublication(env: Env, now = new Date()): Promise<{ published: number; failed: number }> {
  if (!env.CRM_DB || !env.JOBS_QUEUE) return { published: 0, failed: 0 };
  const due = <T>(table: Table, columns: string) => env.CRM_DB!.prepare(`SELECT id,workspace_id as workspaceId,${columns} FROM ${table} WHERE publication_state='pending' AND publication_lease_until<=? AND ${UNSTARTED[table]} ORDER BY publication_lease_until LIMIT ${BATCH}`).bind(now.toISOString()).all<T>();
  const runs = await due<WorkflowRunPublication>('native_workflow_runs', 'workflow_id as workflowId,created_by as actorSubject,created_at as createdAt,publication_generation as generation');
  const deliveries = await due<WebhookPublication>('webhook_deliveries', 'replay_count as replayCount,COALESCE(last_replayed_at,created_at) as createdAt');
  const chats = await due<AiChatPublication>('ai_chat_executions', 'thread_id as threadId,message_id as messageId,actor_subject as actorSubject,created_at as createdAt,publication_generation as generation');
  let published = 0, failed = 0;
  const resend = async (table: Table, row: { id: string; workspaceId: string }, generation: number, send: () => Promise<void>) => {
    try { if (await claim(env, table, row.id, row.workspaceId, generation, now, false)) { await send(); published++; } }
    catch (error) { failed++; console.error('queue publication retry failed', table, row.id, error instanceof Error ? error.message : String(error)); }
  };
  for (const run of runs.results) await resend('native_workflow_runs', run, run.generation, () => publishWorkflowRun(env, run, now));
  for (const delivery of deliveries.results) await resend('webhook_deliveries', delivery, delivery.replayCount, () => publishWebhookDelivery(env, delivery, now));
  for (const chat of chats.results) await resend('ai_chat_executions', chat, chat.generation, () => publishAiChat(env, chat, now));
  await failStaleAiChats(env, now);
  return { published, failed };
}
