import { parseWebhookEvent, verifyTwentyWebhookSignature } from "./lib";
import type { Env, WebhookMessage } from "./types";
import { enqueueOutboundWebhooks } from './outbound-webhooks';
import { resolveEventFailure } from './job-failures';
import { publicationLease, publishStored, publishWorkflowRun, reclaimForEvent, type WorkflowRunPublication } from './queue-publication';

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function triggerEventNames(trigger: unknown): string[] {
  const names = new Set<string>();
  const visit = (value: unknown, depth = 0) => {
    if (depth > 6 || value == null) return;
    if (typeof value === 'string') {
      if (/^[a-z][a-z0-9_-]*\.[a-z][a-z0-9_-]*$/i.test(value)) names.add(value.toLowerCase());
      return;
    }
    if (Array.isArray(value)) { for (const entry of value.slice(0, 100)) visit(entry, depth + 1); return; }
    if (typeof value === 'object') for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (/^(eventName|event|events|recordEvent)$/i.test(key)) visit(entry, depth + 1);
      else if (/^(settings|config|type|name)$/i.test(key)) visit(entry, depth + 1);
    }
  };
  visit(trigger);
  return [...names];
}

async function deterministicRunId(eventId: string, workflowId: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${eventId}:${workflowId}`));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('').slice(0, 32);
}

export async function dispatchRecordTriggeredWorkflows(env: Env, eventId: string, payload: Record<string, unknown>, occurredAt: string | null = null): Promise<number> {
  if (!env.CRM_DB || !env.JOBS_QUEUE || typeof payload.workspaceId !== 'string') return 0;
  const action = String(payload.action ?? '').toLowerCase();
  const objectType = String(payload.objectType ?? '').toLowerCase();
  if (!action || !objectType) return 0;
  // Emitters disagree on tense (task.create vs person.created) and REST says contact where
  // Twenty says person; a trigger written either way must still fire.
  const tenses: Record<string, string> = { create: 'created', update: 'updated', delete: 'deleted', destroy: 'destroyed', restore: 'restored', upsert: 'upserted' };
  const past = tenses[action] ?? action; const present = Object.keys(tenses).find(verb => tenses[verb] === action) ?? action;
  const objects = objectType === 'contact' || objectType === 'person' ? ['person', 'contact'] : [objectType];
  const eventNames = new Set(objects.flatMap(object => [action, past, present].map(verb => `${object}.${verb}`)));
  const eventName = `${objectType}.${action}`;
  const columns = 'SELECT v.id as versionId,v.workflow_id as workflowId,v.trigger_json as triggerJson,v.steps_json as stepsJson,v.edges_json as edgesJson,w.created_by as createdBy';
  // The version that was active when the event happened, however late the event arrives, as long as
  // its workflow is still active. Only an event without a known time takes the version active now.
  const versions = await (occurredAt
    ? env.CRM_DB.prepare(`WITH then_active AS (SELECT version_id FROM native_workflow_activations WHERE workspace_id=? AND active_from<=? AND (active_to IS NULL OR active_to>?)) ${columns},v.id IN then_active as selected FROM native_workflow_versions v JOIN native_workflows w ON w.id=v.workflow_id AND w.workspace_id=v.workspace_id WHERE v.workspace_id=? AND w.status='active' AND (v.status='ACTIVE' OR v.id IN then_active)`).bind(payload.workspaceId, occurredAt, occurredAt, payload.workspaceId)
    : env.CRM_DB.prepare(`${columns},1 as selected FROM native_workflow_versions v JOIN native_workflows w ON w.id=v.workflow_id AND w.workspace_id=v.workspace_id WHERE v.workspace_id=? AND v.status='ACTIVE' AND w.status='active'`).bind(payload.workspaceId)
  ).all<{versionId:string;workflowId:string;triggerJson:string|null;stepsJson:string;edgesJson:string;createdBy:string;selected:number}>();
  const covered = new Set(versions.results.filter(version => version.selected).map(version => version.workflowId)); const skipped: string[] = [];
  const stored: { run: WorkflowRunPublication; now: Date }[] = [];
  for (const version of versions.results) {
    let trigger: unknown;
    try { trigger = version.triggerJson ? JSON.parse(version.triggerJson) : null; } catch { continue; }
    if (!triggerEventNames(trigger).some(name => eventNames.has(name))) continue;
    if (!version.selected) { if (!covered.has(version.workflowId)) skipped.push(version.workflowId); continue; }
    const runId = await deterministicRunId(eventId, version.workflowId);
    const now = new Date(); const at = now.toISOString(); const actorSubject = String(payload.actorSubject ?? version.createdBy);
    // Snapshot the version this event selected: publishing another version must not change a waiting run.
    const definition = JSON.stringify({ trigger, steps: JSON.parse(version.stepsJson), edges: JSON.parse(version.edgesJson) });
    const inserted = await env.CRM_DB.prepare("INSERT OR IGNORE INTO native_workflow_runs (id,workflow_id,workspace_id,status,input_json,created_by,created_at,updated_at,workflow_version_id,definition_json,publication_state,publication_lease_until) VALUES (?,?,?,'queued',?,?,?,?,?,?,'pending',?)")
      .bind(runId, version.workflowId, payload.workspaceId, JSON.stringify({ trigger: { eventId, eventName, workflowVersionId: version.versionId }, record: payload }), actorSubject, at, at, version.versionId, definition, publicationLease(now)).run();
    // A redelivered event reclaims a run whose queue send was never confirmed; any other existing
    // run (published, running, done) is left alone, so delivery stays exactly-once per run.
    if (Number(inserted.meta?.changes ?? 0) !== 1 && !(await reclaimForEvent(env, 'native_workflow_runs', runId, payload.workspaceId, now))) continue;
    stored.push({ run: { id: runId, workflowId: version.workflowId, workspaceId: payload.workspaceId, actorSubject, createdAt: at, generation: 0 }, now });
  }
  if (skipped.length) console.warn('event matches workflows that were not active when it happened', eventId, occurredAt, skipped.join());
  for (const { run, now } of stored) await publishStored(run.id, () => publishWorkflowRun(env, run, now));
  return stored.length;
}

/**
 * Twenty webhook → CF Queue producer. Configure in Twenty:
 * Settings → API & Webhooks → target URL:
 *   https://twenty-crm.example.workers.dev/webhooks/twenty
 * Twenty signs `${timestamp}:${rawBody}` with HMAC SHA-256.  WEBHOOK_TOKEN is
 * the server-side HMAC secret and is never accepted in a URL or bearer header.
 */
export async function handleWebhook(
  request: Request,
  env: Env,
): Promise<Response> {
  if (request.method !== "POST")
    return new Response("method not allowed", { status: 405 });
  const declaredLength=Number(request.headers.get('content-length')??0);
  if(!Number.isFinite(declaredLength)||declaredLength<0||declaredLength>100_000)return new Response('payload too large',{status:413});
  const raw=await request.text();
  const timestamp=request.headers.get('x-twenty-webhook-timestamp');
  const signature=request.headers.get('x-twenty-webhook-signature');
  if(!(await verifyTwentyWebhookSignature(raw,timestamp,signature,env.WEBHOOK_TOKEN)))return new Response('invalid webhook signature',{status:401});
  const parsed = parseWebhookEvent(raw);
  if (!parsed) return new Response("malformed payload", { status: 400 });
  const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(`${timestamp}:${raw}`));
  const eventId=[...new Uint8Array(digest)].map(byte=>byte.toString(16).padStart(2,'0')).join('');
  await env.EVENTS_QUEUE.send({
    eventId,
    type: parsed.type,
    payload: parsed.payload,
    receivedAt: new Date().toISOString(),
  });
  return new Response("queued", {
    status: 202,headers:{'cache-control':'no-store'},
  });
}

/** Every deployment names its CRM event queue `<prefix>-events` (twenty-events,
 * acme-crm-events, globex-crm-events); job queues and DLQs never end that way. */
export const isEventsQueue = (name: string) => name.endsWith('-events');
/** Each deployment's job dead-letter queue is `<prefix>-jobs-dlq`. */
export const isJobsDlq = (name: string) => name.endsWith('-jobs-dlq');
/** Each deployment's event dead-letter queue is `<prefix>-events-dlq`; it carries events, not jobs. */
export const isEventsDlq = (name: string) => name.endsWith('-events-dlq');

/** When the event happened, however often it is sent again: its payload, its outbox row (a drain
 * renews receivedAt), or, for upstream webhooks, the first receipt. Null when none is a date. */
async function eventOccurredAt(env: Env, event: WebhookMessage, payload: Record<string, unknown>): Promise<string | null> {
  const outbox = payload.occurredAt || !env.CRM_DB ? null : await env.CRM_DB.prepare('SELECT created_at as createdAt FROM crm_event_outbox WHERE event_id=?').bind(event.eventId ?? '').first<{ createdAt: string }>();
  const at = new Date(String(payload.occurredAt || outbox?.createdAt || event.receivedAt));
  return Number.isNaN(at.getTime()) ? null : at.toISOString();
}

/** Queue consumer → D1 events table. Per-message retry; DLQ after max retries. */
export async function consumeBatch(
  batch: MessageBatch<WebhookMessage>,
  env: Env,
): Promise<void> {
  const stmt = env.OPS_DB.prepare(
    "INSERT OR IGNORE INTO events (event_id, type, payload, received_at) VALUES (?, ?, ?, ?)",
  );
  for (const msg of batch.messages) {
    try {
      await stmt
        .bind(msg.body.eventId || msg.id, msg.body.type, msg.body.payload, msg.body.receivedAt)
        .run();
      const payload = object(JSON.parse(msg.body.payload));
      if (env.PUBSUB_DO) {
        if (typeof payload.workspaceId === 'string') {
          const stub = env.PUBSUB_DO.get(env.PUBSUB_DO.idFromName(payload.workspaceId));
          await stub.publish(`workspace:${payload.workspaceId}`, payload);
        }
      }
      const occurredAt = await eventOccurredAt(env, msg.body, payload);
      await dispatchRecordTriggeredWorkflows(env, msg.body.eventId || msg.id, payload, occurredAt);
      await enqueueOutboundWebhooks(env,msg.body.eventId||msg.id,msg.body.type,payload,occurredAt);
      await resolveEventFailure(env, msg.body.eventId || msg.id, msg.id);
      msg.ack();
    } catch (e) {
      console.log("event insert failed, retrying:", e);
      msg.retry();
    }
  }
}
