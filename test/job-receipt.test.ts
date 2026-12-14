import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CloudflareTwentyJob, Env } from '../src/types';
import { crmHarness } from './helpers/crm-harness';
import { jobRunner } from './helpers/job-runner';

let h: ReturnType<typeof crmHarness>; let env: Env; let runner: ReturnType<typeof jobRunner>; let receiver: ReturnType<typeof vi.fn>;
const job = (jobName: string, id: string, data: Record<string, unknown> = {}): CloudflareTwentyJob => ({ schemaVersion: 1, id, queueName: 'twenty-jobs', jobName, data: { workspaceId: h.workspace, ...data } as never, createdAt: h.now, retryLimit: 3, priority: 0 });
beforeEach(() => {
  h = crmHarness({ OUTBOUND_WEBHOOK_SECRET: 'secret', WEBHOOK_ALLOWED_HOSTS: 'hooks.example.test' });
  env = h.env; runner = jobRunner(env); receiver = vi.fn(async () => new Response('{}', { status: 200 })); vi.stubGlobal('fetch', receiver);
});
afterEach(() => { h.db.close(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

/** D1 that stops answering once `after` is true, as it would for a Worker that just lost its connection. */
const failingD1 = (after: () => boolean) => ({ CRM_DB: {
  prepare: (sql: string) => { if (after()) throw new Error('d1 down'); return env.CRM_DB!.prepare(sql); },
  batch: (statements: never) => { if (after()) throw new Error('d1 down'); return env.CRM_DB!.batch(statements); },
} as never });
const afterLease = () => { const now = Date.now(); vi.spyOn(Date, 'now').mockReturnValue(now + 17 * 60_000); };
/** Starts a delivery that never returns, as an evicted isolate would, once `reached` is called. */
async function crash(body: CloudflareTwentyJob, arm: (reached: () => never) => Partial<Env>) {
  await new Promise<void>(resolve => { void runner.deliver(body, 1, arm(() => { resolve(); return new Promise(() => undefined) as never; })); });
}

function webhook() {
  h.db.prepare("INSERT INTO native_webhooks (id,workspace_id,name,url,events_json,active,created_at,updated_at) VALUES ('hook',?,'Hook','https://hooks.example.test/x','[]',1,?,?)").run(h.workspace, h.now, h.now);
  h.db.prepare("INSERT INTO webhook_deliveries (id,webhook_id,workspace_id,event_id,event_type,status,payload_json,created_at,updated_at) VALUES ('delivery','hook',?,'event','crm.create','queued','{\"a\":1}',?,?)").run(h.workspace, h.now, h.now);
  return job('webhook.deliver', 'delivery', { deliveryId: 'delivery', replayCount: 0 });
}
const company = { id: 'made', type: 'create_record', config: { objectType: 'company', values: { name: 'Made' } } };
const http = { id: 'call', type: 'HTTP_REQUEST', settings: { input: { url: 'https://hooks.example.test/step', method: 'POST', body: {} } } };
const logic = { id: 'code', type: 'CODE', config: { dispatchName: 'fn' } };
function workflow(steps: unknown[]) {
  h.db.prepare("INSERT INTO native_workflows (id,workspace_id,name,status,definition_json,created_by,created_at,updated_at) VALUES ('wf',?,'W','active','{}','user:owner',?,?)").run(h.workspace, h.now, h.now);
  h.db.prepare("INSERT INTO native_workflow_runs (id,workflow_id,workspace_id,status,input_json,created_by,created_at,updated_at,definition_json) VALUES ('run','wf',?,'queued','{}','user:owner',?,?,?)").run(h.workspace, h.now, h.now, JSON.stringify({ steps }));
  return job('workflow.run', 'run', { runId: 'run', workflowId: 'wf', generation: 0 });
}
const run = () => h.db.prepare('SELECT status,error FROM native_workflow_runs').get() as { status: string; error: string | null };
const companies = () => (h.db.prepare("SELECT COUNT(*) AS n FROM companies WHERE name='Made'").get() as { n: number }).n;

describe('an external request whose outcome was lost', () => {
  it.each([
    ['webhook POST', webhook, () => h.db.prepare('SELECT status,last_error AS error FROM webhook_deliveries').get()],
    ['workflow HTTP step', () => workflow([company, http]), run],
  ] as const)('%s: is quarantined, not repeated, when D1 fails after it', async (_name, create, row) => {
    const body = create();
    const first = await runner.deliver(body, 1, failingD1(() => receiver.mock.calls.length > 0));
    expect(first.acked).toBe(false); expect(runner.receipt(body.id)).toBe('running');
    expect((await runner.deliver(body, 2)).acked).toBe(false); // still leased
    afterLease();
    expect((await runner.deliver(body, 3)).acked).toBe(true);
    expect(receiver).toHaveBeenCalledOnce(); expect(runner.deadLetters).toEqual(['executor-outcome-ambiguous']);
    // The row says so itself and can be retried by a person.
    expect(row()).toEqual({ status: 'failed', error: expect.stringContaining('outcome unknown') });
  });

  it.each([
    ['webhook POST', webhook, (stop: () => never) => { receiver.mockImplementation(stop); return {}; }],
    ['workflow HTTP step', () => workflow([http]), (stop: () => never) => { receiver.mockImplementation(stop); return {}; }],
    ['logic function', () => workflow([logic]), (stop: () => never) => ({ LOGIC_DISPATCH: { get: () => ({ fetch: receiver.mockImplementation(stop) }) } }) as never],
    ['email', email, (stop: () => never) => ({ CRM_EMAIL_FROM: 'crm@example.test', CRM_EMAIL: { send: receiver.mockImplementation(stop) } }) as never],
  ] as const)('%s: is quarantined, not repeated, when the Worker dies during it', async (_name, create, arm) => {
    const body = create(); let overrides: Partial<Env> = {};
    await crash(body, stop => overrides = arm(stop));
    expect(runner.receipt(body.id)).toBe('running');
    afterLease();
    expect((await runner.deliver(body, 2, overrides)).acked).toBe(true);
    expect(receiver).toHaveBeenCalledOnce(); expect(runner.deadLetters).toEqual(['executor-outcome-ambiguous']);
  });
});

function email() {
  h.db.prepare("INSERT INTO email_deliveries (id,workspace_id,actor_subject,recipient_json,subject,body_html,status,created_at,updated_at) VALUES ('mail',?,'user:owner','{\"to\":[\"a@example.test\"],\"cc\":[],\"bcc\":[]}','Hi','<p>Hi</p>','queued',?,?)").run(h.workspace, h.now, h.now);
  return job('email.send', 'mail', { deliveryId: 'mail' });
}

describe('work that is safe to repeat', () => {
  it('recovers by itself when D1 fails before the external request', async () => {
    const body = workflow([company, http]);
    expect((await runner.deliver(body, 1, failingD1(() => companies() > 0))).delay).toBe(1);
    expect((await runner.deliver(body, 2)).acked).toBe(true);
    expect(run().status).toBe('completed'); expect(companies()).toBe(1); expect(receiver).toHaveBeenCalledOnce(); expect(runner.deadLetters).toEqual([]);
  });

  it('recovers after a stored external step without repeating that step', async () => {
    const body = workflow([http, company]); let reads = 0;
    const stored = () => (h.db.prepare("SELECT COUNT(*) AS n FROM native_workflow_run_steps WHERE step_id='call' AND status='completed'").get() as { n: number }).n > 0;
    expect((await runner.deliver(body, 1, failingD1(() => stored() && ++reads > 1))).delay).toBe(1);
    expect((await runner.deliver(body, 2)).acked).toBe(true);
    expect(run().status).toBe('completed'); expect(companies()).toBe(1); expect(receiver).toHaveBeenCalledOnce();
  });

  it.each([['webhook', webhook], ['workflow', () => workflow([http])], ['email', email]] as const)('%s: sends nothing, and is retried, when its receipt cannot be marked', async (_name, create) => {
    const send = vi.fn(async () => ({ messageId: 'm' })); const mail = { CRM_EMAIL_FROM: 'crm@example.test', CRM_EMAIL: { send } } as never;
    const body = create(); const mark = vi.spyOn(runner.state, 'markJobExecutionStarted').mockRejectedValueOnce(new Error('state unavailable'));
    expect((await runner.deliver(body, 1, mail)).delay).toBe(1);
    expect(receiver).not.toHaveBeenCalled(); expect(send).not.toHaveBeenCalled();
    expect((await runner.deliver(body, 2, mail)).acked).toBe(true);
    expect(mark).toHaveBeenCalledTimes(2); expect(receiver.mock.calls.length + send.mock.calls.length).toBe(1); expect(runner.deadLetters).toEqual([]);
  });

  it('does not send after another delivery has taken over its expired lease', async () => {
    const body = webhook(); vi.spyOn(runner.state, 'markJobExecutionStarted').mockResolvedValueOnce(false);
    await runner.deliver(body); expect(receiver).not.toHaveBeenCalled();
  });
});

describe('a lost receipt call', () => {
  it('continues to the next external step when the settled call is lost, for the same lease holder only', async () => {
    const body = workflow([http, { ...http, id: 'second' }]);
    vi.spyOn(runner.state, 'markJobExecutionSettled').mockRejectedValueOnce(new Error('state unavailable'));
    receiver.mockImplementationOnce(async () => new Response('{}')).mockImplementationOnce(async () => {
      expect(runner.receipt('run')).toBe('running');
      expect(await runner.state.markJobExecutionStarted({ jobId: 'run', owner: 'someone else' })).toBe(false);
      return new Response('{}');
    });
    expect((await runner.deliver(body)).acked).toBe(true);
    expect(run()).toEqual({ status: 'completed', error: null }); expect(receiver).toHaveBeenCalledTimes(2); expect(runner.deadLetters).toEqual([]);
  });

  it.each(['reserved', 'running'])('refuses to start a %s receipt whose lease has expired', async status => {
    const holder = { jobId: 'j', owner: 'a' };
    await runner.state.beginJobExecution({ ...holder, leaseMs: 1000, retentionMs: 1000 });
    if (status === 'running') expect(await runner.state.markJobExecutionStarted(holder)).toBe(true);
    afterLease();
    expect(await runner.state.markJobExecutionStarted(holder)).toBe(false); expect(runner.receipt('j')).toBe(status);
  });

  const deliveryStatus = (table: string) => () => (h.db.prepare(`SELECT status FROM ${table}`).get() as { status: string }).status;
  it.each([
    ['a delivered webhook', webhook, 200, deliveryStatus('webhook_deliveries'), 'delivered'],
    ['a rejected webhook', webhook, 400, deliveryStatus('webhook_deliveries'), 'dead'],
    ['a sent email', email, 200, deliveryStatus('email_deliveries'), 'sent'],
  ] as const)('does not quarantine %s when its completion is not saved', async (_name, create, code, status, stored) => {
    const send = vi.fn(async () => ({ messageId: 'm' })); const mail = { CRM_EMAIL_FROM: 'crm@example.test', CRM_EMAIL: { send } } as never;
    receiver.mockImplementation(async () => new Response(null, { status: code }));
    const body = create(); vi.spyOn(runner.state, 'completeJobExecution').mockRejectedValueOnce(new Error('state unavailable'));
    expect((await runner.deliver(body, 1, mail)).delay).toBe(1);
    expect((await runner.deliver(body, 2, mail)).acked).toBe(true);
    expect(status()).toBe(stored); expect(receiver.mock.calls.length + send.mock.calls.length).toBe(1); expect(runner.deadLetters).toEqual([]);
  });

  it('never repeats a workflow HTTP step that answered 503', async () => {
    receiver.mockImplementation(async () => new Response(null, { status: 503, headers: { 'retry-after': '1' } }));
    const body = workflow([http]);
    expect((await runner.deliver(body, 1)).acked).toBe(true); expect((await runner.deliver(body, 2)).acked).toBe(true);
    expect(receiver).toHaveBeenCalledOnce(); expect(run().status).toBe('failed');
  });

  it('never repeats an HTTP 500, even when its quarantine could not be saved', async () => {
    receiver.mockImplementation(async () => new Response(null, { status: 500 }));
    const body = webhook(); vi.spyOn(runner.state, 'quarantineJobExecution').mockRejectedValueOnce(new Error('state unavailable'));
    expect((await runner.deliver(body, 1)).acked).toBe(false);
    afterLease();
    expect((await runner.deliver(body, 2)).acked).toBe(true);
    expect(receiver).toHaveBeenCalledOnce(); expect(runner.deadLetters).toEqual(['executor-outcome-ambiguous']);
  });

  it('sends again to a receiver that refused, even when its receipt could not be released', async () => {
    receiver.mockImplementationOnce(async () => new Response(null, { status: 429 }));
    const body = webhook(); vi.spyOn(runner.state, 'abandonJobExecution').mockRejectedValueOnce(new Error('state unavailable'));
    expect((await runner.deliver(body, 1)).delay).toBe(1);
    expect((await runner.deliver(body, 2)).acked).toBe(true);
    expect(deliveryStatus('webhook_deliveries')()).toBe('delivered'); expect(runner.deadLetters).toEqual([]);
  });
});

describe('Retry-After', () => {
  const answer = (status: number, value: string) => receiver.mockImplementation(async () => new Response(null, { status, headers: { 'retry-after': value, 'x-twenty-delivery': 'not-processed' } }));
  it.each([[429, '120', 120], [503, '120', 120], [429, '999999', 3600], [429, '0', 1], [429, 'soon', 1], [429, '-5', 1]])('HTTP %i with "%s" waits %i seconds', async (status, value, delay) => {
    answer(status, value);
    expect((await runner.deliver(webhook())).delay).toBe(delay);
  });
  it('accepts an HTTP date', async () => {
    answer(503, new Date(Date.now() + 600_000).toUTCString());
    const { delay } = await runner.deliver(webhook());
    expect(delay).toBeGreaterThan(590); expect(delay).toBeLessThanOrEqual(600);
  });
});
