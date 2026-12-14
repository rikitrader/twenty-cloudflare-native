import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { executeNativeJob } from '../src/native-job-executor';
import { enqueueOutboundWebhooks, executeWebhookDelivery } from '../src/outbound-webhooks';
import { dispatchRecordTriggeredWorkflows } from '../src/queue';
import { reconcileQueuePublication, webhookJobId } from '../src/queue-publication';
import { handleGraphql } from '../src/graphql-compat';
import { handleWorkflowWebhook } from '../src/workflow-webhook';
import { handleWebhookAdminApi } from '../src/webhook-admin';
import { dispatchScheduledWorkflows } from '../src/workflow-triggers';
import type { CloudflareTwentyJob, Env } from '../src/types';
import { crmHarness } from './helpers/crm-harness';
import { jobRunner } from './helpers/job-runner';

type Mode = 'accept' | 'refuse' | 'die-before-send' | 'die-after-send';
let h: ReturnType<typeof crmHarness>; let env: Env; let mode: Mode; let jobs: CloudflareTwentyJob[]; let reached: () => void;
const later = (minutes: number) => new Date(Date.now() + minutes * 60_000);

beforeEach(() => {
  jobs = []; mode = 'accept';
  h = crmHarness({ OUTBOUND_WEBHOOK_SECRET: 'secret', WEBHOOK_ALLOWED_HOSTS: 'hooks.example.test', JOBS_QUEUE: { send: async (job: CloudflareTwentyJob) => {
    if (mode === 'refuse') throw new Error('queue down');
    if (mode !== 'die-before-send') jobs.push(job);
    if (mode !== 'accept') { reached(); await new Promise(() => undefined); }
  } } as never });
  env = h.env;
});
afterEach(() => { h.db.close(); vi.unstubAllGlobals(); });

/** Runs `work` until the queue send, then abandons it there, as an evicted isolate would. */
async function interrupted(how: Mode, work: () => Promise<unknown>) {
  mode = how;
  await new Promise<void>(resolve => { reached = resolve; void work(); });
  mode = 'accept';
}

describe('workflow runs', () => {
  const company = () => h.db.prepare("SELECT COUNT(*) AS count FROM companies WHERE name='Made by workflow'").get();
  const run = () => h.db.prepare('SELECT id,status,publication_state AS publication FROM native_workflow_runs').get() as { id: string; status: string; publication: string };
  const payload = () => ({ workspaceId: h.workspace, action: 'created', objectType: 'person', objectId: 'p1' });
  const byEvent = () => dispatchRecordTriggeredWorkflows(env, 'event-1', payload());
  const minute = () => Math.floor(Date.now() / 60_000) * 60_000;
  function workflow(trigger: string, id = 'wf') {
    h.db.prepare("INSERT INTO native_workflows (id,workspace_id,name,status,definition_json,created_by,created_at,updated_at) VALUES (?,?,'W','active','{\"steps\":[]}','user:owner',?,?)").run(id, h.workspace, h.now, h.now);
    h.db.prepare("INSERT INTO native_workflow_versions (id,workflow_id,workspace_id,version,status,trigger_json,steps_json,edges_json,created_by,created_at,updated_at) VALUES (?,?,?,1,'ACTIVE',?,?,'[]','user:owner',?,?)").run(`${id}-v1`, id, h.workspace, trigger, '[{"id":"s","type":"create_record","config":{"objectType":"company","values":{"name":"Made by workflow"}}}]', h.now, h.now);
  }
  const onPerson = '{"type":"DATABASE_EVENT","settings":{"eventName":"person.created"}}';
  const everyMinute = '{"type":"CRON","settings":{"cronExpression":"* * * * *"}}';

  it.each(['die-before-send', 'die-after-send'] as const)('recovers the same run when the dispatcher stops at %s, and runs it once', async how => {
    workflow(onPerson);
    await interrupted(how, byEvent);
    const stranded = run();
    expect(stranded).toMatchObject({ status: 'queued', publication: 'pending' });
    // The lease keeps the cron away from a dispatcher that may still be alive.
    expect(await reconcileQueuePublication(env, later(1))).toEqual({ published: 0, failed: 0 });
    expect(await reconcileQueuePublication(env, later(3))).toEqual({ published: 1, failed: 0 });
    expect(new Set(jobs.map(job => job.id))).toEqual(new Set([stranded.id]));
    for (const job of jobs) expect((await executeNativeJob(job, env)).status).toBe(204);
    expect(run()).toEqual({ id: stranded.id, status: 'completed', publication: 'published' });
    expect(company()).toEqual({ count: 1 });
    expect(await reconcileQueuePublication(env, later(60))).toEqual({ published: 0, failed: 0 });
  });

  it('never resends a run that already started, even if its publication was not recorded', async () => {
    workflow(onPerson);
    await interrupted('die-after-send', byEvent);
    await executeNativeJob(jobs[0], env);
    expect(run()).toMatchObject({ status: 'completed', publication: 'pending' });
    h.db.prepare("UPDATE native_workflow_runs SET status='failed'").run();
    expect(await reconcileQueuePublication(env, later(60))).toEqual({ published: 0, failed: 0 });
    expect(await byEvent()).toBe(0);
    expect(jobs).toHaveLength(1);
  });

  it('keeps every scheduled run of a minute when the queue refuses, and publishes each later', async () => {
    workflow(everyMinute, 'wf-a'); workflow(everyMinute, 'wf-b');
    mode = 'refuse';
    expect(await dispatchScheduledWorkflows(env, minute())).toEqual({ queued: 0, invalid: 0 });
    const ids = h.db.prepare("SELECT id FROM native_workflow_runs WHERE status='queued' ORDER BY id").all().map(row => row.id);
    expect(ids).toHaveLength(2);
    expect(await reconcileQueuePublication(env, later(1))).toEqual({ published: 0, failed: 2 });
    mode = 'accept';
    expect(await dispatchScheduledWorkflows(env, minute())).toEqual({ queued: 0, invalid: 0 });
    expect(await reconcileQueuePublication(env, later(4))).toEqual({ published: 2, failed: 0 });
    expect(jobs.map(job => job.id).sort()).toEqual(ids);
    expect(h.db.prepare('SELECT COUNT(*) AS count FROM native_workflow_runs').get()).toEqual({ count: 2 });
  });

  const token = `twenty_${'a'.repeat(32)}`;
  async function inbound() {
    const digest = [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token)))].map(byte => byte.toString(16).padStart(2, '0')).join('');
    h.db.prepare("INSERT INTO native_api_keys (id,workspace_id,name,token_hash,role,created_at) VALUES ('key',?,'Key',?,'admin',?)").run(h.workspace, digest, h.now);
    workflow('{"type":"WEBHOOK","settings":{"httpMethod":"POST"}}');
  }
  const receive = () => handleWorkflowWebhook(new Request('https://crm.example.test/api/workflows/wf/webhook', { method: 'POST', headers: { authorization: `Bearer ${token}`, 'idempotency-key': 'lead-1' }, body: '{"lead":"Ada"}' }), env, 'wf');
  const gql = (operationName: string, input: unknown) => async () => (await handleGraphql(new Request('https://crm.example.test/graphql', { method: 'POST', headers: h.headers(), body: JSON.stringify({ operationName, query: `mutation ${operationName} { x }`, variables: { input } }) }), env))!;
  const starts = {
    'an inbound webhook': { prepare: inbound, start: receive },
    'RunWorkflow': { prepare: async () => workflow(onPerson), start: gql('RunWorkflow', { workflowId: 'wf' }) },
    'RunWorkflowVersion (the editor)': { prepare: async () => workflow(onPerson), start: gql('RunWorkflowVersion', { workflowVersionId: 'wf-v1' }) },
  };
  describe.each(Object.entries(starts))('started by %s', (_name, { prepare, start }) => {
    beforeEach(prepare);
    it.each(['die-before-send', 'die-after-send'] as const)('recovers the same run after %s and runs it once', async how => {
      await interrupted(how, start);
      const { id } = run();
      expect(await reconcileQueuePublication(env, later(3))).toEqual({ published: 1, failed: 0 });
      expect(new Set(jobs.map(job => job.id))).toEqual(new Set([id]));
      for (const job of jobs) expect((await executeNativeJob(job, env)).status).toBe(204);
      expect(run()).toEqual({ id, status: 'completed', publication: 'published' });
      expect(company()).toEqual({ count: 1 });
    });
    it('accepts the run when the queue refuses it, then publishes that run', async () => {
      mode = 'refuse';
      const response = await start(); expect(response.ok).toBe(true);
      const { id } = run();
      const body = await response.text(); expect(body).toContain(id); expect(body).not.toContain('errors');
      mode = 'accept';
      expect(await reconcileQueuePublication(env, later(1))).toEqual({ published: 1, failed: 0 });
      expect(jobs.map(job => job.id)).toEqual([id]);
    });
  });

  it('answers a repeated webhook receipt with the same run before, during and after recovery', async () => {
    await inbound();
    const receipt = async () => { const response = await receive(); return { status: response.status, data: (await response.json() as { data: unknown }).data }; };
    mode = 'refuse'; await receive();
    const { id } = run();
    expect(await receipt()).toEqual({ status: 202, data: { id, status: 'queued', duplicate: true } });
    mode = 'accept'; await reconcileQueuePublication(env, later(1));
    expect(await receipt()).toEqual({ status: 202, data: { id, status: 'queued', duplicate: true } });
    await executeNativeJob(jobs[0], env);
    expect(await receipt()).toEqual({ status: 200, data: { id, status: 'completed', duplicate: true } });
    expect(jobs).toHaveLength(1); expect(company()).toEqual({ count: 1 });
  });

  // A retry and a form resume both requeue a run that has already started and has completed steps.
  const made = { id: 'made', type: 'create_record', config: { objectType: 'company', values: { name: 'Made by workflow' } } };
  const call = { id: 'call', type: 'http_request', config: { url: 'https://hooks.example.test/step', method: 'POST' } };
  const runId = () => run().id;
  const continuations = {
    'a retry': { steps: [made, call], before: 'failed', act: () => gql('RetryWorkflowRun', { workflowRunId: runId() })() },
    'a form resume': { steps: [made, { id: 'form', type: 'FORM' }, call], before: 'waiting', act: () => gql('SubmitFormStep', { workflowRunId: runId(), stepId: 'form', response: { approved: true } })() },
  };
  describe.each(Object.entries(continuations))('continued by %s', (_name, { steps, before, act }) => {
    let receiver: ReturnType<typeof vi.fn>; let runner: ReturnType<typeof jobRunner>;
    const generation = () => (h.db.prepare('SELECT publication_generation AS value FROM native_workflow_runs').get() as { value: number }).value;
    const deliver = async (job: CloudflareTwentyJob) => (await runner.deliver(job)).acked ? 'acked' : 'retried';
    beforeEach(async () => {
      runner = jobRunner(env); receiver = vi.fn(async () => new Response(null, { status: 500 })); vi.stubGlobal('fetch', receiver);
      workflow(onPerson);
      h.db.prepare('UPDATE native_workflow_versions SET steps_json=?').run(JSON.stringify(steps));
      await byEvent(); await deliver(jobs[0]);
      expect(run().status).toBe(before); expect(company()).toEqual({ count: 1 });
      receiver.mockReset(); receiver.mockImplementation(async () => new Response('{}', { status: 200 }));
    });
    const finishedOnce = () => {
      expect(run()).toMatchObject({ status: 'completed', publication: 'published' });
      expect(receiver).toHaveBeenCalledOnce(); expect(company()).toEqual({ count: 1 });
    };

    it.each(['die-before-send', 'die-after-send'] as const)('recovers after %s without repeating a completed step', async how => {
      await interrupted(how, act);
      expect(run()).toMatchObject({ status: 'queued', publication: 'pending' }); expect(generation()).toBe(1);
      expect(await reconcileQueuePublication(env, later(1))).toEqual({ published: 0, failed: 0 });
      expect(await reconcileQueuePublication(env, later(3))).toEqual({ published: 1, failed: 0 });
      const sent = jobs.slice(1); expect(new Set(sent.map(job => job.id)).size).toBe(1); expect(sent[0].id).not.toBe(jobs[0].id);
      for (const job of sent) expect(await deliver(job)).toBe('acked');
      finishedOnce();
      expect(await reconcileQueuePublication(env, later(60))).toEqual({ published: 0, failed: 0 });
    });

    it('accepts it when the queue refuses, then publishes it once', async () => {
      mode = 'refuse';
      const response = await act(); expect(response.status).toBe(200); expect(await response.text()).not.toContain('errors');
      mode = 'accept';
      expect(await reconcileQueuePublication(env, later(1))).toEqual({ published: 1, failed: 0 });
      expect(jobs).toHaveLength(2); await deliver(jobs[1]);
      finishedOnce();
    });

    it('never repeats work when a resend or an older job meets a run that has started', async () => {
      await interrupted('die-after-send', act);
      await reconcileQueuePublication(env, later(3));
      const [, original, resend] = jobs; const seen: unknown[] = [];
      receiver.mockImplementation(async () => {
        // The run is in the middle of its step: cron, the resent job and the first job all arrive now.
        seen.push(await reconcileQueuePublication(env, later(60)), await deliver(resend), (await executeNativeJob(jobs[0], env)).status);
        return new Response('{}', { status: 200 });
      });
      await deliver(original);
      expect(seen).toEqual([{ published: 0, failed: 0 }, 'retried', 204]);
      expect(await deliver(resend)).toBe('acked');
      finishedOnce();
    });

    it('is not sent by cron once started, even if its publication was never recorded', async () => {
      await interrupted('die-after-send', act);
      await deliver(jobs[1]);
      expect(run()).toMatchObject({ status: 'completed', publication: 'pending' });
      expect(await reconcileQueuePublication(env, later(60))).toEqual({ published: 0, failed: 0 });
      expect(receiver).toHaveBeenCalledOnce();
    });

    it('is recovered by the rollback runbook when an older Worker continued it again', async () => {
      await act(); await deliver(jobs[1]); finishedOnce();
      // The older Worker requeues the run without raising its generation, under a job that names none.
      h.db.prepare("UPDATE native_workflow_runs SET status='queued'").run();
      h.db.prepare("UPDATE native_workflow_run_steps SET status='failed' WHERE step_id='call'").run();
      const { generation: _unnamed, ...data } = jobs[1].data as Record<string, unknown>;
      expect(await deliver({ ...jobs[1], id: 'older-worker-job', data: data as never })).toBe('acked');
      expect(run().status).toBe('queued');
      const [, find, resend] = [...readFileSync(new URL('../docs/runbooks/ROLLBACK.md', import.meta.url), 'utf8').matchAll(/```sql\n([\s\S]*?)```/g)].map(match => match[1]).filter(sql => sql.includes('native_workflow_runs'));
      const found = h.db.prepare(find).all() as { workspace_id: string; id: string; publication_generation: number }[];
      expect(found).toEqual([expect.objectContaining({ id: runId(), publication_generation: 1 })]);
      h.db.exec(resend.replace('<workspace id>', h.workspace).replace('<run id>', found[0].id).replace('<value from the query>', '1'));
      expect(await reconcileQueuePublication(env, later(1))).toEqual({ published: 1, failed: 0 });
      await deliver(jobs[2]);
      expect(run().status).toBe('completed'); expect(receiver).toHaveBeenCalledTimes(2); expect(company()).toEqual({ count: 1 });
    });

    it('leaves it to the reconciler when the original event is delivered again', async () => {
      await interrupted('die-before-send', act);
      h.db.prepare("UPDATE native_workflow_runs SET publication_lease_until='2026-01-01T00:00:00.000Z'").run();
      expect(await byEvent()).toBe(0);
      expect(await reconcileQueuePublication(env, later(3))).toEqual({ published: 1, failed: 0 });
      await deliver(jobs[1]); finishedOnce();
    });

    it('lets only one of two simultaneous requests continue the run', async () => {
      // D1 runs one batch at a time; the in-memory database needs to be told to.
      const batch = env.CRM_DB!.batch.bind(env.CRM_DB); let turn: Promise<unknown> = Promise.resolve();
      env.CRM_DB!.batch = ((statements: never) => { const next = turn.then(() => batch(statements)); turn = next.catch(() => undefined); return next; }) as never;
      const results = await Promise.all([act(), act()]);
      expect(generation()).toBe(1); expect(jobs).toHaveLength(2);
      expect(results.some(response => response.status === 200)).toBe(true);
    });
  });

  it('does not resend a run that an older Worker requeued without a generation', async () => {
    workflow(onPerson); await interrupted('die-after-send', byEvent);
    h.db.prepare("UPDATE native_workflow_runs SET started_at=?").run(h.now);
    expect(await reconcileQueuePublication(env, later(60))).toEqual({ published: 0, failed: 0 });
  });

  it('records every matching workflow when the queue refuses the first, and leaves the sends to the cron', async () => {
    workflow(onPerson, 'wf-a'); workflow(onPerson, 'wf-b'); mode = 'refuse';
    expect(await byEvent()).toBe(2);
    expect(h.db.prepare('SELECT status,publication_state AS publication FROM native_workflow_runs').all()).toEqual([1, 2].map(() => ({ status: 'queued', publication: 'pending' })));
    mode = 'accept';
    expect(await reconcileQueuePublication(env, later(3))).toEqual({ published: 2, failed: 0 });
    for (const job of jobs) await executeNativeJob(job, env);
    expect(company()).toEqual({ count: 2 });
  });

  describe('queued by an older Worker, without a definition', () => {
    const steps = (name: string) => JSON.stringify([{ id: 's', type: 'create_record', config: { objectType: 'company', values: { name } } }]);
    const oldJob = (id = 'old'): CloudflareTwentyJob => ({ schemaVersion: 1, id, queueName: 'twenty-jobs', jobName: 'workflow.run', data: { runId: 'old', workflowId: 'wf', workspaceId: h.workspace }, createdAt: h.now, retryLimit: 3, priority: 0 });
    const made = () => h.db.prepare('SELECT name FROM companies').all();
    const oldRun = (version: string | null, id = 'old') => h.db.prepare("INSERT INTO native_workflow_runs (id,workflow_id,workspace_id,status,input_json,created_by,created_at,updated_at) VALUES (?,'wf',?,'queued',?,'user:owner',?,?)").run(id, h.workspace, JSON.stringify({ trigger: { eventId: 'event-1', ...(version ? { workflowVersionId: version } : {}) } }), h.now, h.now);
    beforeEach(() => {
      workflow(onPerson);
      h.db.prepare("UPDATE native_workflows SET definition_json=?").run(`{"steps":${steps('Current definition')}}`);
    });

    it('runs the version the event selected', async () => {
      oldRun('wf-v1');
      expect((await executeNativeJob(oldJob(), env)).status).toBe(204);
      expect(made()).toEqual([{ name: 'Made by workflow' }]);
    });

    it('fails clearly instead of running another version when that one is gone', async () => {
      oldRun('wf-v0');
      expect((await executeNativeJob(oldJob(), env)).status).toBe(409);
      expect(h.db.prepare('SELECT status,error FROM native_workflow_runs').get()).toEqual({ status: 'failed', error: 'workflow version wf-v0 no longer exists' });
      expect(made()).toEqual([]);
    });

    it('still uses the workflow definition when the run names no version', async () => {
      oldRun(null);
      expect((await executeNativeJob(oldJob(), env)).status).toBe(204);
      expect(made()).toEqual([{ name: 'Current definition' }]);
    });

    it('pins that version when its event is delivered again', async () => {
      await byEvent(); const { id } = run(); h.db.prepare('DELETE FROM native_workflow_runs').run(); jobs.length = 0;
      oldRun('wf-v1', id); await byEvent();
      expect(jobs.map(job => job.id)).toEqual([id]);
      const { definition } = h.db.prepare('SELECT definition_json AS definition FROM native_workflow_runs').get() as { definition: string };
      expect(JSON.parse(definition).steps).toEqual(JSON.parse(steps('Made by workflow')));
    });

    it('never lets an older retry job adopt a newer retry', async () => {
      oldRun('wf-v1'); h.db.prepare('UPDATE native_workflow_runs SET publication_generation=1').run();
      expect((await executeNativeJob(oldJob('random-retry-id'), env)).status).toBe(204);
      expect(made()).toEqual([]);
      h.db.prepare('UPDATE native_workflow_runs SET publication_generation=0').run();
      await executeNativeJob(oldJob('random-retry-id'), env);
      expect(made()).toHaveLength(1);
    });
  });

  it('lets only one of two overlapping passes publish a run', async () => {
    workflow(onPerson);
    await interrupted('die-before-send', byEvent);
    const at = later(3);
    const passes = await Promise.all([reconcileQueuePublication(env, at), reconcileQueuePublication(env, at)]);
    expect(passes[0].published + passes[1].published).toBe(1);
    expect(jobs).toHaveLength(1);
  });

  it('leaves runs from before the migration and runs a person stopped alone', async () => {
    workflow(onPerson);
    const old = h.db.prepare("INSERT INTO native_workflow_runs (id,workflow_id,workspace_id,status,error,input_json,created_by,created_at,updated_at) VALUES (?,'wf',?,?,?,'{}','user:owner',?,?)");
    old.run('old-queued', h.workspace, 'queued', null, h.now, h.now); old.run('old-failed', h.workspace, 'failed', 'queue unavailable: x', h.now, h.now);
    await interrupted('die-before-send', byEvent);
    h.db.prepare("UPDATE native_workflow_runs SET status='stopped' WHERE publication_state='pending'").run();
    expect(await reconcileQueuePublication(env, later(60 * 24))).toEqual({ published: 0, failed: 0 });
    expect(jobs).toHaveLength(0);
  });
});

describe('outbound webhook deliveries', () => {
  const payload = () => ({ workspaceId: h.workspace, action: 'created', objectType: 'person', objectId: 'p1' });
  const enqueue = () => enqueueOutboundWebhooks(env, 'event-1', 'crm.create', payload());
  const delivery = () => h.db.prepare('SELECT id,status,publication_state AS publication FROM webhook_deliveries').get() as { id: string; status: string; publication: string };
  beforeEach(() => { h.db.prepare("INSERT INTO native_webhooks (id,workspace_id,name,url,events_json,active,created_at,updated_at) VALUES ('hook',?,'Hook','https://hooks.example.test/x','[]',1,?,?)").run(h.workspace, h.now, h.now); });

  it.each(['die-before-send', 'die-after-send'] as const)('recovers the original delivery after %s and calls the receiver once', async how => {
    const receiver = vi.fn(async () => new Response(null, { status: 200 })); vi.stubGlobal('fetch', receiver);
    await interrupted(how, enqueue);
    const { id } = delivery();
    expect(await reconcileQueuePublication(env, later(3))).toEqual({ published: 1, failed: 0 });
    expect(new Set(jobs.map(job => job.id))).toEqual(new Set([id]));
    expect(new Set(jobs.map(job => job.dedupeKey))).toEqual(new Set([`webhook:${id}`]));
    for (const job of jobs) expect((await executeWebhookDelivery(job, env)).status).toBe(204);
    expect(receiver).toHaveBeenCalledOnce();
    expect(delivery()).toEqual({ id, status: 'delivered', publication: 'published' });
    expect(await reconcileQueuePublication(env, later(60))).toEqual({ published: 0, failed: 0 });
  });

  it('recovers a refused delivery by event redelivery or by cron, never both', async () => {
    mode = 'refuse';
    await enqueue();
    const { id } = delivery();
    expect(delivery()).toEqual({ id, status: 'queued', publication: 'pending' });
    mode = 'accept';
    await enqueue(); await enqueue();
    expect(await reconcileQueuePublication(env, later(60))).toEqual({ published: 0, failed: 0 });
    expect(jobs.map(job => job.id)).toEqual([id]);
    expect(h.db.prepare('SELECT last_error AS error FROM webhook_deliveries').get()).toEqual({ error: null });
  });

  it('finishes an administrator replay whose send was refused, as one replay job', async () => {
    await enqueue();
    h.db.prepare("UPDATE webhook_deliveries SET status='dead',attempts=1").run();
    mode = 'refuse';
    const replay = () => handleWebhookAdminApi(new Request(`https://crm.example.test/api/admin/webhook-deliveries/${delivery().id}/replay`, { method: 'POST', headers: h.headers('admin'), body: '{"confirm":true}' }), env);
    const response = await replay(); const body = await response!.json() as { data: { jobId: string } };
    expect(response!.status).toBe(202);
    mode = 'accept';
    expect((await replay())!.status).toBe(409);
    expect(await reconcileQueuePublication(env, later(3))).toEqual({ published: 1, failed: 0 });
    expect(jobs[1]).toMatchObject({ id: body.data.jobId, dedupeKey: `webhook:${delivery().id}:replay:1` });
  });

  const replayNow = () => handleWebhookAdminApi(new Request(`https://crm.example.test/api/admin/webhook-deliveries/${delivery().id}/replay`, { method: 'POST', headers: h.headers('admin'), body: '{"confirm":true}' }), env);

  it('lets a replay take over from a pending retry, whichever of the two runs first', async () => {
    const answers = [429]; const receiver = vi.fn(async () => new Response(null, { status: answers.shift() ?? 200 })); vi.stubGlobal('fetch', receiver);
    await enqueue();
    expect((await executeWebhookDelivery(jobs[0], env)).headers.get('x-twenty-execution-outcome')).toBe('not-started');
    expect((await replayNow())!.status).toBe(202);
    // The old retry fires first: it must leave the delivery to the replay.
    expect((await executeWebhookDelivery(jobs[0], env)).status).toBe(204);
    expect(receiver).toHaveBeenCalledTimes(1);
    expect((await executeWebhookDelivery(jobs[1], env)).status).toBe(204);
    expect((await executeWebhookDelivery(jobs[0], env)).status).toBe(204);
    expect(receiver).toHaveBeenCalledTimes(2);
    expect(delivery().status).toBe('delivered');
  });

  it('does not send a retry that was overtaken by a replay after it had read the row', async () => {
    const receiver = vi.fn(async () => new Response(null, { status: 200 })); vi.stubGlobal('fetch', receiver);
    await enqueue();
    h.db.prepare("UPDATE webhook_deliveries SET status='failed',attempts=1").run();
    const prepare = env.CRM_DB!.prepare.bind(env.CRM_DB); let replayed = false;
    const racing = { ...env, CRM_DB: { ...env.CRM_DB, prepare: (sql: string) => {
      const statement = prepare(sql);
      if (!sql.includes("status='delivering'")) return statement;
      return { bind: (...values: unknown[]) => ({ run: async () => { if (!replayed) { replayed = true; await replayNow(); } return statement.bind(...values).run(); } }) };
    } } } as never;
    expect((await executeWebhookDelivery(jobs[0], racing)).status).toBe(204);
    expect(receiver).not.toHaveBeenCalled();
    await executeWebhookDelivery(jobs[1], env);
    expect(receiver).toHaveBeenCalledOnce();
  });

  it('refuses a replay while a send is in progress', async () => {
    let status: number | undefined;
    vi.stubGlobal('fetch', async () => { status = (await replayNow())!.status; return new Response(null, { status: 200 }); });
    await enqueue(); await executeWebhookDelivery(jobs[0], env);
    expect(status).toBe(409); expect(jobs).toHaveLength(1);
  });

  it('keeps an interrupted replay recoverable when the original event is delivered again', async () => {
    await enqueue(); h.db.prepare("UPDATE webhook_deliveries SET status='dead',attempts=1").run();
    await interrupted('die-before-send', async () => replayNow());
    h.db.prepare("UPDATE webhook_deliveries SET publication_lease_until='2026-01-01T00:00:00.000Z'").run();
    await enqueue(); expect(jobs).toHaveLength(1);
    expect(await reconcileQueuePublication(env, later(3))).toEqual({ published: 1, failed: 0 });
    expect(jobs[1].data).toMatchObject({ replayCount: 1 });
  });

  it('records every matching webhook when the queue refuses the first, and leaves the sends to the cron', async () => {
    h.db.prepare("INSERT INTO native_webhooks (id,workspace_id,name,url,events_json,active,created_at,updated_at) VALUES ('hook-2',?,'Hook','https://hooks.example.test/y','[]',1,?,?)").run(h.workspace, h.now, h.now);
    mode = 'refuse'; await enqueue(); mode = 'accept';
    expect(await reconcileQueuePublication(env, later(3))).toEqual({ published: 2, failed: 0 });
    expect(new Set(jobs.map(job => job.id)).size).toBe(2);
  });

  it('matches a job from an older Worker to its own send only', async () => {
    const receiver = vi.fn(async () => new Response(null, { status: 200 })); vi.stubGlobal('fetch', receiver);
    await enqueue(); const { id } = delivery();
    const old = async (count: number, extra: Partial<CloudflareTwentyJob> = {}) => ({ ...jobs[0], id: await webhookJobId(id, count), data: { deliveryId: id, workspaceId: h.workspace }, dedupeKey: count ? `webhook:${id}:replay:${count}` : `webhook:${id}`, ...extra });
    h.db.prepare("UPDATE webhook_deliveries SET status='queued',replay_count=2").run();
    for (const count of [0, 1]) expect((await executeWebhookDelivery(await old(count), env)).status).toBe(204);
    expect(receiver).not.toHaveBeenCalled();
    await executeWebhookDelivery(await old(2), env);
    expect(receiver).toHaveBeenCalledTimes(1);
    // The operations ledger sends the old job again under a new id, but keeps its dedupe key.
    h.db.prepare("UPDATE webhook_deliveries SET status='failed'").run();
    await executeWebhookDelivery(await old(1, { id: 'ledger-replay' }), env);
    expect(receiver).toHaveBeenCalledTimes(1);
    await executeWebhookDelivery(await old(2, { id: 'ledger-replay' }), env);
    expect(receiver).toHaveBeenCalledTimes(2);
  });

  it('settles a delivery whose webhook was deactivated, and can still replay it later', async () => {
    const receiver = vi.fn(async () => new Response(null, { status: 200 })); vi.stubGlobal('fetch', receiver);
    mode = 'refuse'; await enqueue(); mode = 'accept';
    h.db.prepare('UPDATE native_webhooks SET active=0').run();
    expect(await reconcileQueuePublication(env, later(3))).toEqual({ published: 1, failed: 0 });
    expect((await executeWebhookDelivery(jobs[0], env)).status).toBe(204);
    expect(h.db.prepare('SELECT status,last_error AS error FROM webhook_deliveries').get()).toEqual({ status: 'dead', error: 'webhook is deactivated' });
    expect(receiver).not.toHaveBeenCalled();
    h.db.prepare('UPDATE native_webhooks SET active=1').run();
    expect((await replayNow())!.status).toBe(202);
    await executeWebhookDelivery(jobs[1], env);
    expect(delivery().status).toBe('delivered');
  });

  it('never resends deliveries that predate the publication columns', async () => {
    const old = h.db.prepare("INSERT INTO webhook_deliveries (id,webhook_id,workspace_id,event_id,event_type,status,payload_json,created_at,updated_at) VALUES (?,'hook',?,?,'crm.create',?,'{}',?,?)");
    for (const status of ['queued', 'failed', 'dead']) old.run(`old-${status}`, h.workspace, `old-${status}`, status, h.now, h.now);
    expect(await reconcileQueuePublication(env, later(60 * 24))).toEqual({ published: 0, failed: 0 });
    expect(jobs).toHaveLength(0);
  });
});

it('reads only the pending rows on each reconcile pass', async () => {
  const queries: string[] = []; const prepare = env.CRM_DB!.prepare;
  await reconcileQueuePublication({ ...env, CRM_DB: { ...env.CRM_DB, prepare: (sql: string) => { queries.push(sql); return prepare(sql); } } } as never);
  const plans = queries.map(sql => (h.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all('now') as { detail: string }[]).map(row => row.detail).join());
  expect(plans).toEqual([expect.stringContaining('idx_workflow_runs_publication_pending'), expect.stringContaining('idx_webhook_deliveries_publication_pending'), expect.stringContaining('idx_ai_chat_executions_publication_pending'), expect.stringContaining('idx_ai_chat_executions_open')]);
});
