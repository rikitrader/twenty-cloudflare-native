import { DatabaseSync } from 'node:sqlite';
import { vi } from 'vitest';
import type { CloudflareTwentyJob, Env } from '../../src/types';
vi.mock('cloudflare:workers', () => ({ WorkerEntrypoint: class {}, WorkflowEntrypoint: class {}, DurableObject: class { constructor(public ctx: unknown, public env: unknown) {} } }));
const { TwentyState } = await import('../../src/cloudflare-state/state-do');
const { consumeJobBatch } = await import('../../src/jobs');

/** The real receipt Durable Object on an in-memory SQLite, and queue deliveries through the real runner. */
export function jobRunner(env: Env) {
  const sqlite = new DatabaseSync(':memory:');
  const exec = (sql: string, ...values: never[]) => {
    if (/^\s*(CREATE|DROP|ALTER)/i.test(sql)) { sqlite.exec(sql); return { toArray: () => [], rowsWritten: 0 }; }
    if (/^\s*SELECT/i.test(sql)) { const rows = sqlite.prepare(sql).all(...values); return { toArray: () => rows, one: () => rows[0], rowsWritten: 0 }; }
    return { toArray: () => [], rowsWritten: Number(sqlite.prepare(sql).run(...values).changes) };
  };
  const state = new TwentyState({ storage: { sql: { exec }, transactionSync: (work: () => unknown) => work(), setAlarm: async () => undefined, deleteAlarm: async () => undefined } } as never, env);
  const deadLetters: string[] = [];
  return {
    state, deadLetters,
    receipt: (id: string) => (sqlite.prepare('SELECT status FROM job_executions WHERE job_id=?').get(id) as { status: string } | undefined)?.status ?? null,
    async deliver(job: CloudflareTwentyJob, attempts = 1, overrides: Partial<Env> = {}) {
      const message = { id: 'm', timestamp: new Date(), body: structuredClone(job), attempts, ack: vi.fn(), retry: vi.fn() };
      await consumeJobBatch({ queue: 'twenty-jobs', messages: [message] } as never, { ...env, STATE_DO: { idFromName: () => 'id', get: () => state }, JOBS_DLQ: { send: async (failure: { reason: string }) => { deadLetters.push(failure.reason); } }, ...overrides } as never);
      return { acked: message.ack.mock.calls.length === 1, delay: message.retry.mock.calls[0]?.[0]?.delaySeconds as number | undefined };
    },
  };
}
