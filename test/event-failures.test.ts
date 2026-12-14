import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
vi.mock('cloudflare:workers', () => ({ WorkerEntrypoint: class {}, WorkflowEntrypoint: class {}, DurableObject: class {} }));
vi.mock('cloudflare:workflows', () => ({ NonRetryableError: class extends Error {} }));
import worker from '../src/index-native';
import { consumeJobFailureBatch, purgeWorkspaceEventFailures, quarantinedEventCounts } from '../src/job-failures';
import { executeNativeJob } from '../src/native-job-executor';
import { consumeJobBatch } from '../src/jobs';
import { drainMutationOutbox } from '../src/crm-mutation-ledger';
import { runOperationsAlertCheck } from '../src/operations-alerts';
import type { CloudflareTwentyJob, Env, WebhookMessage } from '../src/types';
import { crmHarness } from './helpers/crm-harness';

let h: ReturnType<typeof crmHarness>; let env: Env; let jobs: CloudflareTwentyJob[]; let events: WebhookMessage[]; let mail: { subject: string; text: string }[]; let eventsDown: boolean;
let event: WebhookMessage;
beforeEach(() => {
  jobs = []; events = []; mail = []; eventsDown = false; const kv = new Map<string, unknown>();
  const metrics = async () => ({ backlogCount: 0, backlogBytes: 0 });
  h = crmHarness({
    OPS_TOKEN: 'ops-secret', OPS_ALERT_FROM: 'alerts@example.test', OPS_ALERT_TO: 'ops@example.test',
    OPS_ALERT_EMAIL: { send: async (message: never) => { mail.push(message); } },
    STATUS_KV: { get: async (key: string) => kv.get(key) ?? null, put: async (key: string, value: string) => { kv.set(key, JSON.parse(value)); } },
    JOBS_QUEUE: { metrics, send: async (job: CloudflareTwentyJob) => { jobs.push(job); } }, JOBS_DLQ: { metrics },
    EVENTS_QUEUE: { send: async (message: WebhookMessage) => { if (eventsDown) throw new Error('queue down'); events.push(message); } },
  } as never);
  env = { ...h.env, OPS_DB: h.env.CRM_DB } as Env;
  event = { eventId: 'event-1', type: 'crm.create', receivedAt: h.now, payload: JSON.stringify({ workspaceId: h.workspace, action: 'created', objectType: 'person', objectId: 'p1' }) };
});
afterEach(() => h.db.close());

const deliver = async (queue: string, body: unknown, id = 'message-1') => {
  const message = { id, timestamp: new Date(h.now), body, attempts: 1, ack: vi.fn(), retry: vi.fn() };
  await worker.queue({ queue, messages: [message] } as never, env, {} as never);
  return message;
};
const ops = (path: string, body?: unknown, token = 'ops-secret') => worker.fetch(new Request(`https://crm.example.test/_ops/job-failures${path}`, {
  method: body ? 'POST' : 'GET', headers: { ...h.headers('owner'), authorization: `Bearer ${token}` }, body: body ? JSON.stringify(body) : undefined,
}), env);
const ledger = () => h.db.prepare('SELECT id,status,reason,job_id AS eventId,queue_name AS queue,delivery_count AS deliveries,version,replay_count AS replays FROM job_failures').all() as { id: string; status: string; version: number }[];
const replay = (version: number) => ops(`/${encodeURIComponent(ledger()[0].id)}/replay`, { expectedVersion: version, note: 'receiver is healthy again' });

it('records an exhausted event once in the ledger instead of running it as a job', async () => {
  const first = await deliver('acme-crm-events-dlq', event); const again = await deliver('acme-crm-events-dlq', event);
  expect(first.ack).toHaveBeenCalledOnce(); expect(again.ack).toHaveBeenCalledOnce();
  expect(ledger()).toEqual([expect.objectContaining({ status: 'quarantined', reason: 'event-retry-exhausted', eventId: 'event-1', queue: 'acme-crm-events', deliveries: 2, version: 1 })]);
  expect(h.db.prepare('SELECT COUNT(*) AS count FROM job_failure_audit').get()).toEqual({ count: 1 });
  expect(jobs).toEqual([]);
});

it('keeps the message when the ledger cannot be written', async () => {
  env = { ...env, OPS_DB: { prepare: h.env.CRM_DB!.prepare, batch: async () => { throw new Error('d1 down'); } } } as never;
  const message = await deliver('acme-crm-events-dlq', event);
  expect(message.ack).not.toHaveBeenCalled(); expect(message.retry).toHaveBeenCalledWith({ delaySeconds: 2 });
});

it('replays the original event and completes only the work that was missing', async () => {
  h.db.prepare("INSERT INTO native_workflows (id,workspace_id,name,status,definition_json,created_by,created_at,updated_at) VALUES ('wf',?,'W','active','{\"steps\":[]}','user:owner',?,?)").run(h.workspace, h.now, h.now);
  h.db.prepare("INSERT INTO native_workflow_versions (id,workflow_id,workspace_id,version,status,trigger_json,steps_json,edges_json,created_by,created_at,updated_at) VALUES ('wf-v1','wf',?,1,'ACTIVE','{\"settings\":{\"eventName\":\"person.created\"}}','[]','[]','user:owner',?,?)").run(h.workspace, h.now, h.now);
  await deliver('acme-crm-events', event);
  expect(jobs.map(job => job.jobName)).toEqual(['workflow.run']);
  // The webhook half never happened; the event ends in the DLQ.
  h.db.prepare("INSERT INTO native_webhooks (id,workspace_id,name,url,events_json,active,created_at,updated_at) VALUES ('hook',?,'Hook','https://hooks.example.test/x','[]',1,?,?)").run(h.workspace, h.now, h.now);
  await deliver('acme-crm-events-dlq', event);
  expect((await replay(1)).status).toBe(202);
  expect(events).toEqual([event]);
  expect(ledger()).toEqual([expect.objectContaining({ status: 'replayed', replays: 1 })]);
  await deliver('acme-crm-events', events[0]);
  expect(jobs.map(job => job.jobName)).toEqual(['workflow.run', 'webhook.deliver']);
  await deliver('acme-crm-events', events[0]);
  expect(jobs).toHaveLength(2);
});

it('recovers a dead-lettered CRM event through the admin outbox replay, without OPS_TOKEN', async () => {
  env = { ...env, OPS_TOKEN: undefined };
  const eventId = '0b9f3c1e-2d4a-4f6b-8c7d-1a2b3c4d5e6f'; event = { ...event, eventId };
  h.db.prepare("INSERT INTO crm_event_outbox (event_id,workspace_id,actor_subject,action,object_type,object_id,payload_json,status,attempts,created_at,updated_at) VALUES (?,?,'user:owner','create','person','p1',?,'queued',1,?,?)").run(eventId, h.workspace, event.payload, h.now, h.now);
  h.db.prepare("INSERT INTO native_workflows (id,workspace_id,name,status,definition_json,created_by,created_at,updated_at) VALUES ('wf',?,'W','active','{\"steps\":[]}','user:owner',?,?)").run(h.workspace, h.now, h.now);
  h.db.prepare("INSERT INTO native_workflow_versions (id,workflow_id,workspace_id,version,status,trigger_json,steps_json,edges_json,created_by,created_at,updated_at) VALUES ('wf-v1','wf',?,1,'ACTIVE','{\"settings\":{\"eventName\":\"person.created\"}}','[]','[]','user:owner',?,?)").run(h.workspace, h.now, h.now);
  await deliver('acme-crm-events', event);
  h.db.prepare("INSERT INTO native_webhooks (id,workspace_id,name,url,events_json,active,created_at,updated_at) VALUES ('hook',?,'Hook','https://hooks.example.test/x','[]',1,?,?)").run(h.workspace, h.now, h.now);
  await deliver('acme-crm-events-dlq', event);

  const replayOutbox = (role: string) => worker.fetch(new Request(`https://crm.example.test/api/crm/outbox/${eventId}/replay`, { method: 'POST', headers: h.headers(role) }), env);
  expect((await replayOutbox('member')).status).toBe(403);
  expect((await replayOutbox('admin')).status).toBe(200);
  expect(await drainMutationOutbox(env)).toEqual({ queued: 1, failed: 0 });
  expect(events).toEqual([{ ...event, receivedAt: expect.any(String) }]);
  // Queued is not recovered: the row closes only when the event has really been processed.
  expect(ledger()[0].status).toBe('quarantined');
  await deliver('acme-crm-events', events[0], 'message-replay');
  expect(jobs.map(job => job.jobName)).toEqual(['workflow.run', 'webhook.deliver']);
  expect(ledger()).toEqual([expect.objectContaining({ status: 'replayed', replays: 1, version: 2 })]);
  expect(h.db.prepare("SELECT actor,to_status AS status FROM job_failure_audit WHERE action='replay_enqueued'").all()).toEqual([{ actor: 'system:event-consumer', status: 'replayed' }]);
  await deliver('acme-crm-events', events[0], 'message-replay');
  expect(jobs).toHaveLength(2); expect(ledger()[0].version).toBe(2);
});

it('reopens the same row when a replayed event fails again, but not a dismissed one', async () => {
  await deliver('acme-crm-events-dlq', event);
  await replay(1);
  await deliver('acme-crm-events-dlq', event, 'message-2');
  const [row] = ledger();
  expect(ledger()).toEqual([expect.objectContaining({ status: 'quarantined', deliveries: 2, replays: 1, version: 4 })]);
  expect((await ops(`/${encodeURIComponent(row.id)}/dismiss`, { expectedVersion: row.version, note: 'no longer needed' })).status).toBe(200);
  await deliver('acme-crm-events-dlq', event, 'message-3');
  expect(ledger()[0].status).toBe('dismissed');
});

it('refuses replay without the operations token, with a stale version, or when the queue refuses', async () => {
  await deliver('acme-crm-events-dlq', event);
  expect((await ops('', undefined, 'wrong')).status).toBe(401);
  env = { ...env, OPS_TOKEN: undefined };
  expect((await replay(1)).status).toBe(401);
  env = { ...env, OPS_TOKEN: 'ops-secret' };
  expect((await replay(9)).status).toBe(409);
  eventsDown = true;
  expect((await replay(1)).status).toBe(503);
  expect(events).toEqual([]);
  expect(ledger()[0].status).toBe('quarantined');
});

it('keeps a malformed envelope for inspection but never replays it', async () => {
  await deliver('acme-crm-events-dlq', { type: 'crm.create', payload: '{}' });
  expect(ledger()).toEqual([expect.objectContaining({ status: 'quarantined', reason: 'invalid-event-envelope' })]);
  expect((await replay(1)).status).toBe(409);
  expect(events).toEqual([]);
});

it('alerts on a quarantined event, stops repeating after a day, and says when some remain', async () => {
  await runOperationsAlertCheck(env); expect(mail).toHaveLength(0);
  await deliver('acme-crm-events-dlq', event);
  await runOperationsAlertCheck(env); await runOperationsAlertCheck(env);
  expect(mail).toHaveLength(1);
  expect(mail[0]).toMatchObject({ subject: expect.stringContaining('[CRITICAL]'), text: expect.stringContaining('events-quarantined: 1 CRM event(s)') });
  await runOperationsAlertCheck(env, Date.now() + 25 * 60 * 60_000);
  expect(mail[1].text).toContain('1 quarantined CRM event(s) still await replay or dismissal.');
});

it('gives every production event dead-letter queue its own consumer', () => {
  for (const [file, prefix] of [['wrangler.jsonc', 'twenty'], ['wrangler.acme.jsonc', 'acme-crm'], ['wrangler.globex.jsonc', 'globex-crm']]) {
    const config = readFileSync(resolve(file), 'utf8'); const consumers = config.slice(config.indexOf('"consumers"'), config.indexOf('"workflows"'));
    expect([...consumers.matchAll(/"queue": "([^"]+)"/g)].map(match => match[1])).toEqual(['events', 'jobs', 'jobs-dlq', 'events-dlq'].map(name => `${prefix}-${name}`));
  }
});

const workflow = (id: string, createdAt: string) => {
  h.db.prepare("INSERT INTO native_workflows (id,workspace_id,name,status,definition_json,created_by,created_at,updated_at) VALUES (?,?,'W','active','{\"steps\":[]}','user:owner',?,?)").run(id, h.workspace, createdAt, createdAt);
  h.db.prepare("INSERT INTO native_workflow_versions (id,workflow_id,workspace_id,version,status,trigger_json,steps_json,edges_json,created_by,created_at,updated_at) VALUES (?,?,?,1,'ACTIVE','{\"settings\":{\"eventName\":\"person.created\"}}','[]','[]','user:owner',?,?)").run(`${id}-v1`, id, h.workspace, createdAt, createdAt);
};
const hook = (id: string, createdAt: string) => h.db.prepare("INSERT INTO native_webhooks (id,workspace_id,name,url,events_json,active,created_at,updated_at) VALUES (?,?,'Hook','https://hooks.example.test/x','[]',1,?,?)").run(id, h.workspace, createdAt, createdAt);
const before = '2026-10-26T11:00:00.000Z', after = '2026-10-26T13:00:00.000Z';

it.each([
  ['its payload', () => { event.payload = JSON.stringify({ ...JSON.parse(event.payload), occurredAt: h.now }); event.receivedAt = after; }],
  ['its outbox row', () => { h.db.prepare("INSERT INTO crm_event_outbox (event_id,workspace_id,actor_subject,action,object_type,object_id,payload_json,status,attempts,created_at,updated_at) VALUES ('event-1',?,'user:owner','created','person','p1',?,'queued',1,?,?)").run(h.workspace, event.payload, h.now, after); event.receivedAt = after; }],
  ['its first receipt', () => undefined],
])('starts only workflows and webhooks that existed at the time given by %s', async (_name, arrange) => {
  arrange(); workflow('old', before); workflow('new', after); hook('old', before); hook('new', after);
  expect((await deliver('acme-crm-events', event)).ack).toHaveBeenCalledOnce();
  expect(h.db.prepare('SELECT workflow_id AS id FROM native_workflow_runs').all()).toEqual([{ id: 'old' }]);
  expect(h.db.prepare('SELECT webhook_id AS id FROM webhook_deliveries').all()).toEqual([{ id: 'old' }]);
});

it('does not reopen a resolved row when the queue delivers the same message again', async () => {
  await deliver('acme-crm-events-dlq', event); await deliver('acme-crm-events', event, 'processed');
  const [resolved] = ledger(); expect(resolved.status).toBe('replayed');
  await deliver('acme-crm-events-dlq', event);
  expect(ledger()).toEqual([{ ...resolved, deliveries: 2 }]);
  expect(h.db.prepare('SELECT resolved_at IS NOT NULL AS resolved FROM job_failures').get()).toEqual({ resolved: 1 });
  await deliver('acme-crm-events-dlq', event, 'message-2');
  expect(ledger()[0].status).toBe('quarantined');
});

it('recognises an event that an older Worker filed as an unknown job during a rollback', async () => {
  // That Worker's own path: its job consumer gets the events dead-letter queue, then its job dead-letter queue.
  const message = (id: string, body: unknown) => ({ id, timestamp: new Date(h.now), body, attempts: 1, ack: vi.fn(), retry: vi.fn() }); const filed: unknown[] = [];
  await consumeJobBatch({ queue: 'acme-crm-events-dlq', messages: [message('m1', event), message('m2', { eventId: 'not an event' })] } as never, { ...env, JOBS_DLQ: { send: async (failure: unknown) => { filed.push(failure); } } } as never);
  await consumeJobFailureBatch({ queue: 'acme-crm-jobs-dlq', messages: filed.map((body, index) => message(`d${index}`, body)) } as never, env);
  expect(await quarantinedEventCounts(env, h.now)).toEqual({ total: 1, recent: 1, eventIds: 'event-1' });
  await deliver('acme-crm-events', event, 'processed');
  expect(h.db.prepare('SELECT status,COUNT(*) AS count FROM job_failures GROUP BY status').all()).toEqual([{ status: 'quarantined', count: 1 }, { status: 'replayed', count: 1 }]);
  expect(await quarantinedEventCounts(env, h.now)).toEqual({ total: 0, recent: 0, eventIds: '' });
});

it('deletes the kept events of a workspace when it is deleted, and nobody else\'s', async () => {
  const other = { ...event, eventId: 'event-2', payload: JSON.stringify({ workspaceId: 'other' }) };
  await deliver('acme-crm-events-dlq', event, 'a'); await deliver('acme-crm-events-dlq', other, 'b'); await deliver('acme-crm-events-dlq', { broken: true }, 'c');
  const kept = () => h.db.prepare('SELECT event_id AS id FROM events ORDER BY event_id').all();
  for (const [id, payload] of [['e1', event.payload], ['e2', other.payload], ['e3', 'not json']]) h.db.prepare("INSERT INTO events (event_id,type,payload,received_at) VALUES (?,'crm.create',?,?)").run(id, payload, h.now);
  const remove = { schemaVersion: 1, id: 'delete', queueName: 'twenty-jobs', jobName: 'workspace.delete', data: { workspaceId: h.workspace, actorSubject: 'user:owner' }, createdAt: h.now, retryLimit: 3, priority: 0 } as CloudflareTwentyJob;
  const deleting = { ...env, STORAGE: { list: async () => ({ objects: [], truncated: false }) } } as never;
  // A job for a workspace that is not being deleted changes nothing.
  expect((await executeNativeJob(remove, deleting)).status).toBe(204); expect(ledger()).toHaveLength(3); expect(kept()).toHaveLength(3);
  h.db.prepare("INSERT INTO workspace_lifecycle (workspace_id,activation_status,updated_at) VALUES (?,'DELETING',?) ON CONFLICT(workspace_id) DO UPDATE SET activation_status='DELETING'").run(h.workspace, h.now);
  expect((await executeNativeJob(remove, deleting)).status).toBe(204);
  expect(h.db.prepare('SELECT COUNT(*) AS count FROM workspaces WHERE id=?').get(h.workspace)).toEqual({ count: 0 });
  expect(kept()).toEqual([{ id: 'e2' }, { id: 'e3' }]);
  expect(h.db.prepare('SELECT job_id AS id FROM job_failures ORDER BY job_id').all()).toEqual([{ id: null }, { id: 'event-2' }]);
  expect(h.db.prepare('SELECT COUNT(*) AS count FROM job_failure_audit').get()).toEqual({ count: 2 });
});

it('deletes stored events in bounded ranges, and finishes after being interrupted', async () => {
  const insert = h.db.prepare("INSERT INTO events (id,event_id,type,payload,received_at) VALUES (?,?,'crm.create',?,?)");
  const other = JSON.stringify({ workspaceId: 'other' }); const ids = [3, 5002, 5003, 12_000, 20_003];
  for (const id of ids) { insert.run(id, `mine-${id}`, event.payload, h.now); insert.run(id + 1_000, `other-${id}`, other, h.now); }
  h.db.prepare('DELETE FROM workspaces WHERE id=?').run(h.workspace);
  const ranges: number[][] = []; let failAt = 3; const prepare = env.OPS_DB.prepare.bind(env.OPS_DB);
  const watched = { ...env, OPS_DB: { ...env.OPS_DB, prepare: (sql: string) => sql.startsWith('DELETE FROM events') ? { bind: (...values: unknown[]) => ({ run: async () => {
    if (ranges.push(values as number[]) === failAt) throw new Error('d1 down');
    return prepare(sql).bind(...values).run();
  } }) } : prepare(sql) } } as never;
  await expect(purgeWorkspaceEventFailures(watched, h.workspace)).rejects.toThrow('d1 down');
  failAt = 0; await purgeWorkspaceEventFailures(watched, h.workspace);
  expect(h.db.prepare('SELECT payload,COUNT(*) AS count FROM events GROUP BY payload').all()).toEqual([{ payload: other, count: ids.length }]);
  for (const [from, to] of ranges) expect(to - from).toBe(5_000);
  const plan = h.db.prepare('EXPLAIN QUERY PLAN DELETE FROM events WHERE id >= ? AND id < ?').all(1, 2) as { detail: string }[];
  expect(plan[0].detail).toContain('INTEGER PRIMARY KEY');
});
