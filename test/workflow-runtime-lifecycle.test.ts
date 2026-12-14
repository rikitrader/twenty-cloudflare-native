import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { handleGraphql } from '../src/graphql-compat';
import type { Env } from '../src/types';

const workspaceId = 'a26a3bfd-df78-4db4-a508-a2fe68526eea';
const userId = 'd4dca5f2-273f-444a-802a-08b007db3819';
const workflowId = 'd5484e7c-6369-42d1-9f2e-80c5a845734a';
const runId = '93224751-8c5e-4975-9392-1844b4ed51dd';
const now = '2026-09-18T12:00:00.000Z';
const sessionId = 'workflow-runtime-session';
let db: DatabaseSync;
let env: Env;

beforeEach(() => {
  db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys=ON');
  for (const name of readdirSync(new URL('../migrations/', import.meta.url)).filter(name => name.endsWith('.sql')).sort()) {
    db.exec(readFileSync(new URL(`../migrations/${name}`, import.meta.url), 'utf8'));
  }
  const prepare = (sql: string) => ({
    bind(...values: unknown[]) {
      const statement = db.prepare(sql);
      return {
        first: async <T>() => statement.get(...values as never[]) as T ?? null,
        all: async <T>() => ({ results: statement.all(...values as never[]) as T[] }),
        run: async () => ({ success: true, meta: statement.run(...values as never[]) }),
      };
    },
  });
  env = {
    ACCESS_REQUIRED: 'true',
    WEBHOOK_ALLOWED_HOSTS: 'hooks.example.com',
    CRM_DB: {
      prepare,
      batch: async (statements: { run: () => Promise<unknown> }[]) => {
        db.exec('BEGIN');
        try {
          const output = [];
          for (const statement of statements) output.push(await statement.run());
          db.exec('COMMIT');
          return output;
        } catch (cause) {
          db.exec('ROLLBACK');
          throw cause;
        }
      },
    },
    JOBS_QUEUE: { send: vi.fn() },
  } as unknown as Env;
  db.prepare('INSERT INTO workspaces (id,name,created_at) VALUES (?,?,?)').run(workspaceId, 'Runtime', now);
  db.prepare('INSERT INTO native_users (id,email,password_hash,password_salt,created_at,updated_at) VALUES (?,?,?,?,?,?)').run(userId, 'owner@example.invalid', 'x', 'x', now, now);
  db.prepare("INSERT INTO workspace_members (workspace_id,identity_subject,role,status,created_at) VALUES (?,?,'owner','active',?)").run(workspaceId, `user:${userId}`, now);
  db.prepare('INSERT INTO native_sessions (id,workspace_id,identity_subject,created_at,last_seen_at,expires_at,revoked_at) VALUES (?,?,?,?,?,?,NULL)').run(sessionId, workspaceId, `user:${userId}`, now, now, '2099-01-01T00:00:00.000Z');
  db.prepare("INSERT INTO native_workflows (id,workspace_id,name,status,definition_json,created_by,created_at,updated_at) VALUES (?,?,?,'active',?,?,?,?)").run(workflowId, workspaceId, 'Runtime workflow', JSON.stringify({ steps: [{ id: 'form-step', type: 'FORM' }] }), `user:${userId}`, now, now);
});

afterEach(() => db.close());

function insertRun(status: string, definition = JSON.stringify({ steps: [{ id: 'form-step', type: 'FORM' }] })) {
  db.prepare('INSERT INTO native_workflow_runs (id,workflow_id,workspace_id,status,input_json,created_by,created_at,updated_at,definition_json) VALUES (?,?,?,?,?,?,?,?,?)').run(runId, workflowId, workspaceId, status, '{}', `user:${userId}`, now, now, definition);
}

async function mutation(operationName: string, root: string, variables: Record<string, unknown> = {}) {
  const response = (await handleGraphql(new Request('https://crm.test/graphql', {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: `twenty_session=${sessionId}`, 'x-workspace-id': workspaceId },
    body: JSON.stringify({ operationName, query: `mutation ${operationName} { ${root} }`, variables }),
  }), env))!;
  return { response, json: await response.json() as Record<string, any> };
}

it('retries only failed runs and durably queues the retry', async () => {
  insertRun('failed');
  db.prepare("INSERT INTO native_workflow_run_steps (run_id,step_id,workspace_id,status,error,started_at) VALUES (?,?,?,'failed','boom',?)").run(runId, 'failed-step', workspaceId, now);
  const { response, json } = await mutation('RetryWorkflowRun', 'retryWorkflowRun { id status }', { workflowRunId: runId });
  expect(response.status).toBe(200);
  expect(json.data.retryWorkflowRun.status).toBe('ENQUEUED');
  expect(db.prepare('SELECT status,error FROM native_workflow_runs WHERE id=?').get(runId)).toEqual({ status: 'queued', error: null });
  expect(env.JOBS_QUEUE.send).toHaveBeenCalledOnce();
});

it('stops an active workflow run idempotently', async () => {
  insertRun('running');
  const first = await mutation('StopWorkflowRun', 'stopWorkflowRun { id status }', { workflowRunId: runId });
  const second = await mutation('StopWorkflowRun', 'stopWorkflowRun { id status }', { workflowRunId: runId });
  expect(first.json.data.stopWorkflowRun.status).toBe('STOPPED');
  expect(second.json.data.stopWorkflowRun.status).toBe('STOPPED');
  expect(db.prepare('SELECT status,ended_at FROM native_workflow_runs WHERE id=?').get(runId)).toMatchObject({ status: 'stopped', ended_at: expect.any(String) });
});

it('accepts one form response and rejects replay', async () => {
  insertRun('waiting');
  db.prepare("INSERT INTO native_workflow_run_steps (run_id,step_id,workspace_id,status,started_at) VALUES (?,?,?,'waiting',?)").run(runId, 'form-step', workspaceId, now);
  const variables = { input: { workflowRunId: runId, stepId: 'form-step', response: { approved: true } } };
  const accepted = await mutation('SubmitFormStep', 'submitFormStep', variables);
  expect(accepted.response.status).toBe(200);
  expect(accepted.json.data.submitFormStep).toBe(true);
  const replay = await mutation('SubmitFormStep', 'submitFormStep', variables);
  expect(replay.response.status).toBe(409);
});

it('rejects internal HTTP test destinations and reports an unconfigured isolated logic runtime', async () => {
  const http = await mutation('TestHttpRequest', 'testHttpRequest { success }', { input: { url: 'http://127.0.0.1/admin', method: 'GET' } });
  expect(http.response.status).toBe(400);
  expect(http.json.errors[0].extensions.code).toBe('INVALID_DESTINATION');
  const logic = await mutation('ExecuteOneLogicFunction', 'executeOneLogicFunction { status }', { input: { id: 'function-id', payload: {} } });
  expect(logic.response.status).toBe(503);
  expect(logic.json.errors[0].extensions.code).toBe('PROVIDER_NOT_CONFIGURED');
});

it('dispatches active logic functions with bounded CPU and subrequest limits', async () => {
  const logicId = '65ff2f6a-774a-4c20-88b4-a04d1d80fc0d';
  const fetch = vi.fn(async () => Response.json({ value: 42 }));
  const get = vi.fn(() => ({ fetch }));
  env.LOGIC_DISPATCH = { get } as unknown as Env['LOGIC_DISPATCH'];
  db.prepare('INSERT INTO native_automation_resources (id,workspace_id,kind,name,status,config_json,created_by,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)').run(
    logicId,
    workspaceId,
    'logic_function',
    'Bounded logic',
    'active',
    JSON.stringify({ dispatchName: 'bounded-logic' }),
    `user:${userId}`,
    now,
    now,
  );

  const { response, json } = await mutation(
    'ExecuteOneLogicFunction',
    'executeOneLogicFunction { status data }',
    { input: { id: logicId, payload: { answer: true } } },
  );

  expect(response.status).toBe(200);
  expect(json.data.executeOneLogicFunction).toMatchObject({ status: 'SUCCESS', data: { value: 42 } });
  expect(get).toHaveBeenCalledWith('bounded-logic', {}, { limits: { cpuMs: 50, subRequests: 10 } });
  expect(fetch).toHaveBeenCalledOnce();
});

it('returns tenant-scoped workflow run detail and history with persisted step output', async () => {
  insertRun('completed', JSON.stringify({ trigger: { type: 'MANUAL', name: 'Launch manually', settings: {} }, steps: [{ id: 'form-step', type: 'FORM' }, { id: 'later-step', type: 'CODE' }] }));
  db.prepare("UPDATE native_workflow_runs SET output_json=?,started_at=?,ended_at=? WHERE id=?").run(JSON.stringify({ steps: { 'form-step': { approved: true } } }), now, now, runId);
  db.prepare("INSERT INTO native_workflow_run_steps (run_id,step_id,workspace_id,status,output_json,started_at,completed_at) VALUES (?,?,?,'completed',?,?,?)").run(runId, 'form-step', workspaceId, JSON.stringify({ approved: true }), now, now);

  const detail = await mutation('GetWorkflowRun', 'getWorkflowRun { id status }', { workflowRunId: runId });
  expect(detail.response.status).toBe(200);
  expect(detail.json.data.getWorkflowRun).toMatchObject({
    id: runId,
    status: 'COMPLETED',
    deletedAt: null,
    state: {
      flow: { trigger: { type: 'MANUAL' }, steps: [{ id: 'form-step' }, { id: 'later-step' }] },
      stepInfos: { trigger: { status: 'SUCCESS' }, 'form-step': { status: 'SUCCESS', result: { approved: true } }, 'later-step': { status: 'NOT_STARTED' } },
    },
  });

  const history = await mutation('GetWorkflowRuns', 'getWorkflowRuns { totalCount }', { workflowId, limit: 10 });
  expect(history.response.status).toBe(200);
  expect(history.json.data.getWorkflowRuns.totalCount).toBe(1);
  expect(history.json.data.getWorkflowRuns.nodes[0].id).toBe(runId);

  const otherWorkspace = 'fe5fa3b0-7b02-4dca-b5fa-0598eaad8434';
  db.prepare('INSERT INTO workspaces (id,name,created_at) VALUES (?,?,?)').run(otherWorkspace, 'Other', now);
  const denied = await mutation('GetWorkflowRun', 'getWorkflowRun { id }', { workflowRunId: 'foreign-run' });
  expect(denied.response.status).toBe(404);
});

it('denies workflow run inputs and outputs to ordinary workspace members', async () => {
  insertRun('completed');
  db.prepare("UPDATE workspace_members SET role='member' WHERE workspace_id=? AND identity_subject=?").run(workspaceId, `user:${userId}`);
  const detail = await mutation('GetWorkflowRun', 'getWorkflowRun { id status }', { workflowRunId: runId });
  expect(detail.response.status).toBe(403);
  expect(detail.json.errors[0].extensions.code).toBe('FORBIDDEN');
});
