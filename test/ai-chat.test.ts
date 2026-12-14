import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { crmHarness } from './helpers/crm-harness';
import { jobRunner } from './helpers/job-runner';
import { handleGraphql } from '../src/graphql-compat';
import { executeNativeJob } from '../src/native-job-executor';
import { reconcileQueuePublication } from '../src/queue-publication';
import type { CloudflareTwentyJob, Env } from '../src/types';

type Mode = 'accept' | 'refuse' | 'die-before-send' | 'die-after-send';
let h: ReturnType<typeof crmHarness>; let env: Env; let mode: Mode; let jobs: CloudflareTwentyJob[]; let reached: () => void;
const model = vi.fn(async (): Promise<unknown> => ({ response: 'Hello back' }));
const thread = '1b9f3c1e-2d4a-4f6b-8c7d-1a2b3c4d5e6f', message = '2b9f3c1e-2d4a-4f6b-8c7d-1a2b3c4d5e6f', other = '3b9f3c1e-2d4a-4f6b-8c7d-1a2b3c4d5e6f';
const later = (minutes: number) => new Date(Date.now() + minutes * 60_000);

beforeEach(() => {
  jobs = []; mode = 'accept'; model.mockReset().mockImplementation(async () => ({ response: 'Hello back' }));
  h = crmHarness({ AI: { run: model } as never, JOBS_QUEUE: { send: async (job: CloudflareTwentyJob) => {
    if (mode === 'refuse') throw new Error('queue down');
    if (mode !== 'die-before-send') jobs.push(job);
    if (mode !== 'accept') { reached(); await new Promise(() => undefined); }
  } } as never });
  env = h.env;
  h.db.prepare("INSERT INTO ai_chat_threads (id,workspace_id,created_by,created_at,updated_at) VALUES (?,?,'user:owner',?,?)").run(thread, h.workspace, h.now, h.now);
});
afterEach(() => { h.db.close(); vi.useRealTimers(); });

const gql = async (operationName: string, variables: Record<string, unknown>) => {
  const response = (await handleGraphql(new Request('https://crm.example.test/graphql', { method: 'POST', headers: h.headers(), body: JSON.stringify({ operationName, query: `mutation ${operationName} { x }`, variables }) }), env))!;
  return { status: response.status, body: await response.json() as any };
};
const send = async (messageId = message, text = 'Hello') => { const { status, body } = await gql('SendChatMessage', { threadId: thread, messageId, text }); return { http: status, ...body.data?.sendChatMessage, code: body.errors?.[0]?.extensions?.code }; };
const retry = () => gql('RetryChatMessage', { threadId: thread });
const stop = () => gql('StopAgentChatStream', { threadId: thread });
const remove = async () => (await gql('DeleteQueuedChatMessage', { messageId: message })).body.data.deleteQueuedChatMessage;
const run = (job: CloudflareTwentyJob) => executeNativeJob(job, env);
const execution = () => h.db.prepare('SELECT status,failure_code AS code FROM ai_chat_executions').get() as { status: string; code: string | null } | undefined;
/** Lets `seconds` pass since the reply's last progress. */
const quiet = (seconds: number) => h.db.prepare('UPDATE ai_chat_executions SET updated_at=?').run(new Date(Date.now() - seconds * 1000).toISOString());
const count = (table: string, where = '1') => (h.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`).get() as { n: number }).n;
const replies = () => count('ai_chat_messages', "role='assistant'");
const charged = () => (h.db.prepare('SELECT requests AS n FROM ai_daily_usage').get() as { n: number } | undefined)?.n ?? 0;
/** Runs `work` until the queue send, then abandons it there, as an evicted isolate would. */
async function interrupted(how: Mode, work: () => Promise<unknown>) { mode = how; await new Promise<void>(resolve => { reached = resolve; void work(); }); mode = 'accept'; }
const legacyMessage = () => h.db.prepare("INSERT INTO ai_chat_messages (id,thread_id,workspace_id,role,content,created_at) VALUES (?,?,?,'user','Hello',?)").run(message, thread, h.workspace, h.now);
const legacyExecution = (status: string, attempts: number) => h.db.prepare("INSERT INTO ai_chat_executions (id,workspace_id,thread_id,message_id,actor_subject,status,model,input_characters,attempts,created_at,updated_at) VALUES ('old',?,?,?,'user:owner',?,'m',5,?,?,?)").run(h.workspace, thread, message, status, attempts, h.now, h.now);

describe('sending a message', () => {
  it.each(['die-before-send', 'die-after-send'] as const)('is recovered by the cron after %s, answered once and charged once', async how => {
    await interrupted(how, send);
    expect(await reconcileQueuePublication(env, later(1))).toEqual({ published: 0, failed: 0 });
    expect(await reconcileQueuePublication(env, later(3))).toEqual({ published: 1, failed: 0 });
    expect(new Set(jobs.map(job => `${job.id} ${job.dedupeKey}`)).size).toBe(1);
    for (const job of jobs) expect((await run(job)).status).toBe(204);
    expect(model).toHaveBeenCalledOnce(); expect(replies()).toBe(1); expect(charged()).toBe(1);
    expect(execution()).toEqual({ status: 'completed', code: null });
    expect(await reconcileQueuePublication(env, later(60))).toEqual({ published: 0, failed: 0 });
  });

  it('keeps an accepted message when a write after the queue send fails', async () => {
    const prepare = env.CRM_DB!.prepare;
    env = { ...env, CRM_DB: { ...env.CRM_DB, prepare: (sql: string) => { if (jobs.length && /^UPDATE/.test(sql)) throw new Error('d1 down'); return prepare(sql); } } } as never;
    expect(await send()).toMatchObject({ http: 202, queued: true });
    env = h.env;
    expect((await run(jobs[0])).status).toBe(204);
    expect(replies()).toBe(1);
  });

  it('keeps a message whose queue send was refused, and sends it when the author tries again', async () => {
    mode = 'refuse';
    expect(await send()).toMatchObject({ http: 202, queued: true, messageId: message });
    expect(execution()).toEqual({ status: 'queued', code: null });
    mode = 'accept';
    expect(await send()).toMatchObject({ http: 202, queued: true });
    expect(jobs.map(job => job.id)).toEqual([message]); expect(charged()).toBe(1);
  });

  it.each([0, 1, 2, 3])('stores nothing when write %i of the batch fails', async failing => {
    env = { ...env, CRM_DB: { ...env.CRM_DB, batch: (statements: unknown[]) => h.env.CRM_DB!.batch(statements.map((statement, index) => index === failing ? { run: async () => { throw new Error('d1 down'); } } : statement) as never) } } as never;
    await send().catch(() => undefined);
    expect([count('ai_chat_messages'), count('ai_chat_executions'), count('ai_daily_usage'), jobs.length]).toEqual([0, 0, 0, 0]);
    env = h.env;
    expect(await send()).toMatchObject({ http: 202, queued: true });
    expect(charged()).toBe(1);
  });

  it('stores nothing over the daily limit, and still answers for the accepted message', async () => {
    env = { ...env, AI_DAILY_REQUEST_LIMIT: '1' };
    await send();
    const touched = h.db.prepare('SELECT updated_at FROM ai_chat_threads').get();
    expect(await send(other)).toMatchObject({ http: 429, code: 'USAGE_LIMIT_EXCEEDED' });
    expect([count('ai_chat_messages'), count('ai_chat_executions'), charged(), jobs.length]).toEqual([1, 1, 1, 1]);
    expect(h.db.prepare('SELECT updated_at FROM ai_chat_threads').get()).toEqual(touched);
    expect(await send()).toMatchObject({ http: 202, queued: true });
  });

  it('refuses changed content under the same id', async () => {
    await send();
    expect((await send(message, 'Something else')).http).toBe(409);
    expect(jobs).toHaveLength(1);
  });

  it('reports what became of the message instead of claiming it is queued', async () => {
    await send(); await run(jobs[0]);
    expect(await send()).toMatchObject({ http: 200, queued: false });
    for (const status of ['completed', 'failed', 'cancelled', 'running']) {
      h.db.prepare('UPDATE ai_chat_executions SET status=?').run(status);
      const { body } = await gql('SendChatMessage', { threadId: thread, messageId: message, text: 'Hello' });
      expect(body.data.sendChatMessage).toMatchObject({ queued: false, status });
    }
    expect(jobs).toHaveLength(1);
  });

  it('sends a new job for a queued message whose job may be lost, and only the new one runs', async () => {
    await send(); quiet(61); expect(await send()).toMatchObject({ http: 202, queued: true });
    expect(jobs).toHaveLength(2); expect(jobs[1].id).not.toBe(jobs[0].id);
    for (const job of jobs) await run(job);
    expect(model).toHaveBeenCalledOnce(); expect(replies()).toBe(1); expect(charged()).toBe(1);
  });

  it('does not restart the job each time Send is pressed within a minute', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const runner = jobRunner(env); await send(); model.mockRejectedValueOnce(new Error('model overloaded')); await runner.deliver(jobs[0]);
    for (let press = 0; press < 50; press++) { vi.setSystemTime(Date.now() + 1000); expect(await send()).toMatchObject({ http: 202, queued: true }); }
    expect(jobs).toHaveLength(1);
    // Pressing does not extend the minute, so a lost job is still replaced.
    vi.setSystemTime(Date.now() + 11_000);
    expect(await send()).toMatchObject({ http: 202, queued: true }); expect(jobs).toHaveLength(2);
    expect(await send()).toMatchObject({ http: 202, queued: true }); expect(jobs).toHaveLength(2);
    expect(execution()).toEqual({ status: 'queued', code: null });
    expect((await retry()).status).toBe(404); // the new job has not failed
    await run(jobs[1]); expect(execution()!.status).toBe('completed'); expect(charged()).toBe(1);
  });

  it('does not bring back a message that was deleted', async () => {
    await send(); expect(await remove()).toBe(true);
    expect(await send()).toMatchObject({ queued: false });
    expect(count('ai_chat_messages')).toBe(0); expect(charged()).toBe(1);
  });
});

describe('rows from an older Worker', () => {
  it('restores the missing execution of a stranded message without charging again', async () => {
    legacyMessage();
    expect(await send()).toMatchObject({ http: 202, queued: true });
    expect(jobs).toHaveLength(1); expect(charged()).toBe(0);
    expect((await run(jobs[0])).status).toBe(204); expect(replies()).toBe(1);
  });

  it.each([0, 1])('sends a queued execution after %i attempts again, and only that job runs', async attempts => {
    legacyMessage(); legacyExecution('queued', attempts);
    expect(await send()).toMatchObject({ http: 202, queued: true });
    expect(jobs).toHaveLength(1);
    const old = { ...jobs[0], id: message, data: { workspaceId: h.workspace, threadId: thread, messageId: message } };
    expect((await run(old)).status).toBe(204); expect(model).not.toHaveBeenCalled();
    expect((await run(jobs[0])).status).toBe(204); expect(model).toHaveBeenCalledOnce();
  });

  it('still runs the job an older Worker queued', async () => {
    legacyMessage(); legacyExecution('queued', 0);
    await run({ schemaVersion: 1, id: message, queueName: 'twenty-jobs', jobName: 'ai.chat', data: { workspaceId: h.workspace, threadId: thread, messageId: message }, createdAt: h.now, retryLimit: 5, priority: 0 });
    expect(execution()!.status).toBe('completed');
  });

  it('are never sent by the cron', async () => {
    legacyMessage(); legacyExecution('queued', 0);
    expect(await reconcileQueuePublication(env, later(60 * 24))).toEqual({ published: 0, failed: 0 });
    expect(jobs).toEqual([]);
  });
});

describe('retry, stop and delete', () => {
  it('runs a retry although the first job already ended, and never the first job again', async () => {
    const runner = jobRunner(env);
    await send(); model.mockRejectedValueOnce(new Error('model overloaded'));
    await runner.deliver(jobs[0]);
    expect(execution()).toEqual({ status: 'queued', code: 'PROVIDER_ERROR' });
    expect((await retry()).body.data.retryChatMessage).toMatchObject({ messageId: message, queued: true });
    expect((await run(jobs[0])).status).toBe(204); // the old job, in any form, is stale
    expect(model).toHaveBeenCalledTimes(1);
    expect((await runner.deliver(jobs[1])).acked).toBe(true);
    expect(execution()).toEqual({ status: 'completed', code: null });
    expect(model).toHaveBeenCalledTimes(2); expect(replies()).toBe(1); expect(charged()).toBe(1);
  });

  it.each(['refuse', 'die-before-send'] as const)('finishes a retry after %s through the cron', async how => {
    await send(); h.db.prepare("UPDATE ai_chat_executions SET status='failed',attempts=1").run();
    if (how === 'refuse') { mode = how; expect((await retry()).status).toBe(200); mode = 'accept'; } else await interrupted(how, retry);
    expect((await retry()).status).toBe(404);
    expect(await reconcileQueuePublication(env, later(3))).toEqual({ published: 1, failed: 0 });
    await run(jobs[1]);
    expect(execution()!.status).toBe('completed');
  });

  it.each([['stopped', stop], ['deleted', remove]] as const)('never sends or runs a message that was %s', async (_name, end) => {
    await interrupted('die-after-send', send); await end();
    expect(await reconcileQueuePublication(env, later(60))).toEqual({ published: 0, failed: 0 });
    expect((await run(jobs[0])).status).toBe(204);
    expect(model).not.toHaveBeenCalled(); expect(execution()!.status).toBe('cancelled');
  });

  it.each([['stopped', stop], ['deleted', remove]] as const)('never runs the automatic retry of a reply that was %s meanwhile', async (_name, end) => {
    const runner = jobRunner(env); await send(); model.mockRejectedValueOnce(new Error('model overloaded'));
    expect((await runner.deliver(jobs[0])).acked).toBe(false);
    await end();
    expect((await runner.deliver(jobs[0], 2)).acked).toBe(true);
    expect(model).toHaveBeenCalledOnce(); expect(replies()).toBe(0);
    expect(execution()).toEqual({ status: 'cancelled', code: 'USER_CANCELLED' });
  });

  it('keeps the message when a job claims it just before the delete commits', async () => {
    await send(); const batch = env.CRM_DB!.batch;
    env = { ...env, CRM_DB: { ...env.CRM_DB, batch: (statements: never[]) => { h.db.prepare("UPDATE ai_chat_executions SET status='running'").run(); return batch(statements); } } } as never;
    expect(await remove()).toBe(false);
    expect(count('ai_chat_messages')).toBe(1); expect(execution()!.status).toBe('running');
  });

  it.each([['answers', async () => ({ response: 'Too late' })], ['fails', async () => { throw new Error('model overloaded'); }]] as const)('stays stopped when the model %s afterwards', async (_name, outcome) => {
    await send(); model.mockImplementation(async () => { await stop(); return outcome(); });
    await run(jobs[0]).catch(() => undefined);
    expect(execution()).toEqual({ status: 'cancelled', code: 'USER_CANCELLED' }); expect(replies()).toBe(0);
  });

  it('is claimed by only one of two simultaneous deliveries', async () => {
    await send();
    await Promise.all([run(jobs[0]), run(jobs[0])]);
    expect(model).toHaveBeenCalledOnce();
  });

  it('is taken over by the next delivery after the Worker died, and the late answer is dropped', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const runner = jobRunner(env); await send(); let answer!: (value: unknown) => void; let first!: Promise<unknown>;
    await new Promise<void>(resolve => { model.mockImplementationOnce(() => { resolve(); return new Promise(done => { answer = done; }); }); first = runner.deliver(jobs[0]); });
    expect((await runner.deliver(jobs[0], 2)).acked).toBe(false);
    vi.setSystemTime(Date.now() + 17 * 60_000);
    expect((await runner.deliver(jobs[0], 2)).acked).toBe(true);
    answer({ response: 'Late' }); await first;
    expect(h.db.prepare("SELECT content FROM ai_chat_messages WHERE role='assistant'").all()).toEqual([{ content: 'Hello back' }]);
    expect(execution()!.status).toBe('completed');
  });

  it('can be retried when the reply could not be stored on the last attempt', async () => {
    await send();
    const runner = jobRunner({ ...env, CRM_DB: { ...env.CRM_DB, batch: async () => { throw new Error('d1 down'); } } } as never);
    vi.spyOn(runner.state, 'abandonReservedJobExecution').mockResolvedValue(false);
    expect((await runner.deliver(jobs[0], jobs[0].retryLimit + 1)).acked).toBe(true);
    expect(execution()).toEqual({ status: 'failed', code: 'OUTCOME_UNKNOWN' });
    expect((await retry()).status).toBe(200); await run(jobs[1]);
    expect(execution()!.status).toBe('completed'); expect(replies()).toBe(1);
  });

  it('keeps the reason when every automatic retry failed', async () => {
    const runner = jobRunner(env); await send(); model.mockRejectedValue(new Error('model overloaded'));
    for (let attempt = 1; attempt <= jobs[0].retryLimit + 1; attempt++) await runner.deliver(jobs[0], attempt);
    expect(runner.deadLetters).toHaveLength(1);
    expect(execution()).toEqual({ status: 'failed', code: 'PROVIDER_ERROR' });
  });

  it('is marked failed, not left running, when the model returns nothing', async () => {
    await send(); model.mockResolvedValueOnce({ response: '' });
    expect((await run(jobs[0])).status).toBe(502);
    expect(execution()).toEqual({ status: 'failed', code: 'PROVIDER_ERROR' });
  });
});

describe('a reply whose job is gone', () => {
  const down = (match: RegExp) => ({ ...env, CRM_DB: { ...env.CRM_DB, prepare: (sql: string) => { if (match.test(sql)) throw new Error('d1 down'); return h.env.CRM_DB!.prepare(sql); } } }) as Env;
  const exhaust = async (broken: Env) => { const runner = jobRunner(broken); for (let attempt = 1; attempt <= jobs[0].retryLimit + 1; attempt++) await runner.deliver(jobs[0], attempt); expect(runner.deadLetters).toEqual(['executor-outcome-ambiguous']); };

  it('fails with its job when no attempt could claim it, and can be retried', async () => {
    await send(); await exhaust(down(/SET status='running'/));
    expect(execution()).toEqual({ status: 'failed', code: 'NOT_STARTED' });
    expect(await send()).toMatchObject({ http: 200, queued: false, status: 'failed' });
    expect((await retry()).status).toBe(200); await run(jobs[1]);
    expect(execution()!.status).toBe('completed'); expect(model).toHaveBeenCalledOnce();
  });

  it('fails by the cron when D1 was down until the end, without running anything', async () => {
    await send(); await exhaust(down(/./));
    expect(execution()!.status).toBe('queued');
    await reconcileQueuePublication(env, later(5 * 60)); expect(execution()!.status).toBe('queued');
    expect(await reconcileQueuePublication(env, later(6 * 60 + 1))).toEqual({ published: 0, failed: 0 });
    expect(execution()).toEqual({ status: 'failed', code: 'NO_PROGRESS' });
    expect(jobs).toHaveLength(1); expect(model).not.toHaveBeenCalled();
    expect(await send()).toMatchObject({ http: 200, queued: false, status: 'failed' });
    expect((await retry()).status).toBe(200);
    await run(jobs[0]); expect(model).not.toHaveBeenCalled(); // a late first job
    await run(jobs[1]); expect(execution()!.status).toBe('completed');
  });

  it('is sent again when its author resends the message before the cron ends it', async () => {
    await send(); await exhaust(down(/./)); quiet(61);
    expect(await send()).toMatchObject({ http: 202, queued: true });
    expect((await run(jobs[1])).status).toBe(204); expect(replies()).toBe(1);
  });

  it.each(['running', 'queued'])('fails by the cron when left %s, also from before the migration', async status => {
    legacyMessage(); legacyExecution(status, 1);
    h.db.prepare('UPDATE ai_chat_executions SET updated_at=?').run(new Date().toISOString());
    await reconcileQueuePublication(env, later(5 * 60)); expect(execution()!.status).toBe(status);
    await reconcileQueuePublication(env, later(6 * 60 + 1));
    expect(execution()).toEqual({ status: 'failed', code: 'NO_PROGRESS' }); expect(jobs).toEqual([]);
  });

  it('is not ended by the cron in the pass that sends it after a long queue outage', async () => {
    mode = 'refuse'; await send(); mode = 'accept';
    expect(await reconcileQueuePublication(env, later(24 * 60))).toEqual({ published: 1, failed: 0 });
    expect(execution()!.status).toBe('queued');
    await run(jobs[0]); expect(execution()!.status).toBe('completed');
  });

  it('does not fail a newer retry when an older job is dead-lettered', async () => {
    await send(); h.db.prepare("UPDATE ai_chat_executions SET status='failed'").run(); await retry();
    await exhaust(down(/SELECT attempts/));
    expect(execution()!.status).toBe('queued');
  });

  describe('when the send was never recorded and its job then failed once', () => {
    let runner: ReturnType<typeof jobRunner>;
    beforeEach(async () => {
      env = down(/SET publication_state='published'/); await send(); env = h.env;
      runner = jobRunner(env); model.mockRejectedValueOnce(new Error('model overloaded')); await runner.deliver(jobs[0]);
      expect(h.db.prepare('SELECT status,publication_state AS p,failure_code AS code FROM ai_chat_executions').get()).toEqual({ status: 'queued', p: 'pending', code: 'PROVIDER_ERROR' });
    });

    it('is left to the automatic retry, not sent by the cron', async () => {
      expect(await reconcileQueuePublication(env, later(3))).toEqual({ published: 0, failed: 0 });
      expect(jobs).toHaveLength(1);
      await runner.deliver(jobs[0], 2); expect(execution()!.status).toBe('completed');
    });

    it('is still ended by the cron if that retry never comes', async () => {
      await reconcileQueuePublication(env, later(6 * 60 + 1));
      expect(execution()!.status).toBe('failed'); expect(jobs).toHaveLength(1);
    });

    it('is sent again when its author resends the message after a minute', async () => {
      await send(); expect(jobs).toHaveLength(1);
      quiet(61); expect(await send()).toMatchObject({ http: 202, queued: true }); expect(jobs).toHaveLength(2);
      await run(jobs[1]); expect(execution()!.status).toBe('completed');
    });
  });

  it('lets the thread be deleted with its messages', async () => {
    await send();
    expect((await gql('DeleteChatThread', { threadId: thread, id: thread })).body.errors).toBeUndefined();
    expect(count('ai_chat_threads')).toBe(0);
  });
});
