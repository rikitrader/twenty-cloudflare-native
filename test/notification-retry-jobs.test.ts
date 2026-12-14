import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
vi.mock('cloudflare:workers', () => ({ DurableObject: class { constructor(public ctx: unknown, public env: unknown) {} } }));
import { TwentyState } from '../src/cloudflare-state/state-do';
import { crmNotifications } from '../src/crm-notifications';
import { consumeJobBatch } from '../src/jobs';
import type { CloudflareTwentyJob, Env } from '../src/types';
import { crmHarness } from './helpers/crm-harness';

// The real job consumer and the real receipt Durable Object class, over SQLite as in production.
let h: ReturnType<typeof crmHarness>, receipts: DatabaseSync, env: Env;
let queued: CloudflareTwentyJob[], dead: { reason: string }[]; const send = vi.fn();
const recipient = 'user:owner', id = 'delivery-1';
beforeEach(() => {
  queued = []; dead = []; send.mockReset(); h = crmHarness(); receipts = new DatabaseSync(':memory:');
  const sql = { exec: (text: string, ...values: never[]) => {
    if (!values.length && /;\s*\S/.test(text)) { receipts.exec(text); return { toArray: () => [] }; }
    const statement = receipts.prepare(text);
    if (/^\s*SELECT/i.test(text)) { const rows = statement.all(...values); return { toArray: () => rows, one: () => rows[0] }; }
    return { rowsWritten: Number(statement.run(...values).changes), toArray: () => [] };
  } };
  const storage = { sql, transactionSync: (body: () => void) => { receipts.exec('BEGIN'); try { body(); receipts.exec('COMMIT'); } catch (error) { receipts.exec('ROLLBACK'); throw error; } }, setAlarm: async () => undefined, deleteAlarm: async () => undefined };
  const state = new TwentyState({ storage } as never, {} as Env);
  env = { ...h.env, CRM_EMAIL: { send }, CRM_EMAIL_FROM: 'crm@example.test', STATE_DO: { idFromName: () => 'x', get: () => state }, JOBS_QUEUE: { send: async (job: CloudflareTwentyJob) => { queued.push(structuredClone(job)); } }, JOBS_DLQ: { send: async (failure: { reason: string }) => { dead.push(failure); } } } as unknown as Env;
  h.db.prepare("INSERT INTO crm_notifications (id,workspace_id,recipient_subject,notification_type,title,data_json,created_at,updated_at) VALUES ('n',?,?,'T','Title','{}',?,?)").run(h.workspace, recipient, h.now, h.now);
  h.db.prepare("INSERT INTO crm_notification_deliveries (id,notification_id,workspace_id,channel,status,attempts,updated_at) VALUES (?,'n',?,'email','pending',0,?)").run(id, h.workspace, h.now);
  h.db.prepare("INSERT INTO email_deliveries (id,workspace_id,actor_subject,recipient_json,subject,body_html,status,created_at,updated_at) VALUES (?,?,?,?,'Title','<p>x</p>','queued',?,?)").run(id, h.workspace, recipient, '{"to":["a@example.test"],"cc":[],"bcc":[]}', h.now, h.now);
  // As enqueueEmail queues the first attempt.
  queued.push({ schemaVersion: 1, id, queueName: 'twenty-jobs', jobName: 'email.send', data: { deliveryId: id, workspaceId: h.workspace }, createdAt: h.now, retryLimit: 5, priority: 0, dedupeKey: `notification-email:${id}`, retainDedupe: true });
});
afterEach(() => { h.db.close(); receipts.close(); });

const consume = async () => { for (const body of queued.splice(0)) await consumeJobBatch({ messages: [{ id: 'm', body, attempts: 1, ack: vi.fn(), retry: vi.fn() }] } as never, env); };
const retry = async (input: Record<string, unknown> = {}) => (await crmNotifications('RetryNotificationDelivery', 'mutation { retryNotificationDelivery { id } }', { input: { id, ...input } }, env, h.workspace, 'owner', recipient))!.status;
const mail = () => h.db.prepare('SELECT status FROM email_deliveries WHERE id=?').get(id);
const shown = () => h.db.prepare('SELECT status FROM crm_notification_deliveries WHERE id=?').get(id);

it('sends a failed email when it is retried, every time it is retried', async () => {
  send.mockRejectedValueOnce(new Error('provider 503')).mockRejectedValueOnce(new Error('provider 503')).mockResolvedValue({ messageId: 'm' });
  await consume();
  expect(dead.map(failure => failure.reason)).toEqual(['executor-outcome-ambiguous']); // its job id is quarantined now
  expect(mail()).toEqual({ status: 'failed' });
  expect(await retry()).toBe(200); await consume();
  expect(send).toHaveBeenCalledTimes(2); expect(mail()).toEqual({ status: 'failed' });
  expect(await retry()).toBe(200); await consume();
  expect(send).toHaveBeenCalledTimes(3); expect(mail()).toEqual({ status: 'sent' }); expect(shown()).toEqual({ status: 'delivered' });
});

it('sends an email that was cut off while sending when it is retried', async () => {
  send.mockRejectedValueOnce(new Error('connection lost')).mockResolvedValue({ messageId: 'm' });
  await consume(); // quarantines the first job
  h.db.prepare("UPDATE email_deliveries SET status='sending',updated_at=? WHERE id=?").run(new Date(Date.now() - 11 * 60_000).toISOString(), id);
  expect(await retry({ confirmPossibleDuplicate: true })).toBe(200); await consume();
  expect(send).toHaveBeenCalledTimes(2); expect(mail()).toEqual({ status: 'sent' }); expect(shown()).toEqual({ status: 'delivered' });
});

it('queues again after a retry that ended before the send, without reusing its dedupe claim', async () => {
  send.mockRejectedValueOnce(new Error('provider 503')).mockResolvedValue({ messageId: 'm' });
  await consume(); expect(await retry()).toBe(200);
  const first = queued[0]; await consume(); // claims the first retry's dedupe key
  h.db.prepare("UPDATE email_deliveries SET status='failed' WHERE id=?").run(id);
  h.db.prepare("UPDATE crm_notification_deliveries SET status='failed',attempts=1 WHERE id=?").run(id); // the attempt was not counted
  expect(await retry()).toBe(200);
  expect(queued[0].dedupeKey).not.toBe(first.dedupeKey);
  await consume(); expect(send).toHaveBeenCalledTimes(3); expect(mail()).toEqual({ status: 'sent' });
});
