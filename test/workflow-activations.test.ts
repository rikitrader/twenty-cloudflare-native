import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { crmHarness } from './helpers/crm-harness';
import { handleGraphql } from '../src/graphql-compat';
import { dispatchRecordTriggeredWorkflows } from '../src/queue';
import { loadSnapshot } from '../scripts/restore-snapshot.mjs';
import type { Env } from '../src/types';

let h: ReturnType<typeof crmHarness>; let env: Env; let events = 0;
beforeEach(() => { h = crmHarness({ JOBS_QUEUE: { send: async () => undefined } as never }); env = h.env; });
afterEach(() => h.db.close());

const at = (hour: number) => `2026-11-01T${String(hour).padStart(2, '0')}:00:00.000Z`;
const trigger = '{"settings":{"eventName":"person.created"}}';
function workflow(createdHour = 1, status = 'draft') {
  h.db.prepare("INSERT INTO native_workflows (id,workspace_id,name,status,definition_json,created_by,created_at,updated_at) VALUES ('wf',?,'W',?,'{}','user:owner',?,?)").run(h.workspace, status, at(createdHour), at(createdHour));
}
const version = (id: string, number: number, hour: number, status = 'DRAFT') => h.db.prepare("INSERT INTO native_workflow_versions (id,workflow_id,workspace_id,version,status,trigger_json,created_by,created_at,updated_at) VALUES (?,'wf',?,?,?,?,'user:owner',?,?)").run(id, h.workspace, number, status, trigger, at(hour), at(hour));
/** The writes of the workflow editor, at a chosen time. */
const activate = (id: string, hour: number) => {
  h.db.prepare("UPDATE native_workflow_versions SET status='DEACTIVATED',updated_at=? WHERE workflow_id='wf' AND status='ACTIVE'").run(at(hour));
  h.db.prepare("UPDATE native_workflow_versions SET status='ACTIVE',published_at=?,updated_at=? WHERE id=?").run(at(hour), at(hour), id);
  h.db.prepare("UPDATE native_workflows SET status='active',updated_at=? WHERE id='wf'").run(at(hour));
};
const deactivate = (id: string, hour: number) => {
  h.db.prepare("UPDATE native_workflow_versions SET status='DEACTIVATED',updated_at=? WHERE id=? AND status='ACTIVE'").run(at(hour), id);
  h.db.prepare("UPDATE native_workflows SET status='inactive',updated_at=? WHERE id='wf'").run(at(hour));
};
/** The version an event from `time` starts, if any. */
async function started(time: string | null) {
  h.db.prepare('DELETE FROM native_workflow_runs').run();
  await dispatchRecordTriggeredWorkflows(env, `event-${++events}`, { workspaceId: h.workspace, action: 'created', objectType: 'person', objectId: 'p' }, time);
  return (h.db.prepare('SELECT workflow_version_id AS id FROM native_workflow_runs').all() as { id: string }[]).map(run => run.id).join() || null;
}
const history = () => h.db.prepare('SELECT version_id AS v,active_from AS f,active_to AS t FROM native_workflow_activations ORDER BY id').all();

describe('the version an event starts', () => {
  it('is none while the workflow was a draft, then the one active at the event time', async () => {
    workflow(); version('v1', 1, 1); activate('v1', 5); version('v2', 2, 6); activate('v2', 10);
    expect(await started(at(3))).toBe(null);
    expect(await started(at(5))).toBe('v1');
    expect(await started(at(9))).toBe('v1');
    expect(await started(at(10))).toBe('v2');
    expect(await started(at(12))).toBe('v2');
  });

  it('follows a version through several activations, and is none in between', async () => {
    workflow(); version('v1', 1, 1); activate('v1', 2); deactivate('v1', 4); activate('v1', 6); activate('v1', 8);
    expect(history()).toEqual([{ v: 'v1', f: at(2), t: at(4) }, { v: 'v1', f: at(6), t: at(8) }, { v: 'v1', f: at(8), t: null }]);
    expect(await started(at(3))).toBe('v1');
    expect(await started(at(5))).toBe(null);
    expect(await started(at(7))).toBe('v1');
  });

  it('respects a pause of the workflow alone', async () => {
    workflow(); version('v1', 1, 1); activate('v1', 2);
    h.db.prepare("UPDATE native_workflows SET status='disabled',updated_at=?").run(at(4));
    h.db.prepare("UPDATE native_workflows SET status='active',updated_at=?").run(at(6));
    expect(await started(at(3))).toBe('v1');
    expect(await started(at(5))).toBe(null);
    expect(await started(at(6))).toBe('v1');
  });

  it('is logged when an event matches an active workflow that was not active then', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    workflow(); version('v1', 1, 1); activate('v1', 5); version('v2', 2, 6); activate('v2', 10);
    await started(at(7)); await started(at(12)); expect(warn).not.toHaveBeenCalled();
    expect(await started(at(3))).toBe(null);
    expect(warn.mock.calls).toEqual([[expect.stringContaining('not active when it happened'), expect.any(String), at(3), 'wf']]);
    warn.mockRestore();
  });

  it('is none once the workflow is deactivated or deleted, whatever was active then', async () => {
    workflow(); version('v1', 1, 1); activate('v1', 2); deactivate('v1', 4);
    expect(await started(at(3))).toBe(null);
    h.db.prepare("UPDATE native_workflows SET status='archived'").run(); expect(await started(at(3))).toBe(null);
  });

  it('is the one active now for an event without a known time', async () => {
    workflow(); version('v1', 1, 1); activate('v1', 2); version('v2', 2, 3); activate('v2', 4);
    expect(await started(null)).toBe('v2');
  });
});

describe('activation history', () => {
  it('is written by the editor, the archive and inserts, without changing their answers', async () => {
    const gql = async (operationName: string, variables: unknown) => (await (await handleGraphql(new Request('https://crm.example.test/graphql', { method: 'POST', headers: h.headers(), body: JSON.stringify({ operationName, query: `mutation ${operationName} { x }`, variables }) }), env))!.json()) as any;
    workflow(); version('v1', 1, 1);
    expect((await gql('ActivateWorkflowVersion', { workflowVersionId: 'v1' })).data.activateWorkflowVersion).toBe(true);
    expect(history()).toEqual([{ v: 'v1', f: (h.db.prepare("SELECT published_at AS p FROM native_workflow_versions").get() as any).p, t: null }]);
    expect((await gql('DeactivateWorkflowVersion', { workflowVersionId: 'v1' })).data.deactivateWorkflowVersion).toBe(true);
    await gql('ActivateWorkflowVersion', { workflowVersionId: 'v1' });
    await gql('DeleteCoreWorkflows', { input: { coreWorkflowIds: ['wf'] } });
    expect(history()).toEqual([{ v: 'v1', f: expect.any(String), t: expect.any(String) }, { v: 'v1', f: expect.any(String), t: expect.any(String) }]);
  });

  it('does not turn a successful status change into "not found" because D1 counts trigger writes', async () => {
    workflow(); version('v1', 1, 1); activate('v1', 2);
    const response = (await handleGraphql(new Request('https://crm.example.test/graphql', { method: 'POST', headers: h.headers(), body: JSON.stringify({ operationName: 'UpdateWorkflow', query: 'mutation UpdateWorkflow { x }', variables: { workflowId: 'wf', input: { status: 'inactive' } } }) }), env))!;
    expect(response.status).toBe(200); expect(history()).toMatchObject([{ t: expect.any(String) }]);
  });

  it('is removed with its workspace', () => {
    workflow(); version('v1', 1, 1); activate('v1', 2);
    expect(history()).toHaveLength(1);
    h.db.prepare('DELETE FROM workspaces WHERE id=?').run(h.workspace);
    expect(history()).toEqual([]);
  });

  it('survives a restore, without the load itself adding rows, and keeps being written', async () => {
    workflow(); version('v1', 1, 1); activate('v1', 2); version('v2', 2, 3); activate('v2', 4);
    const tables = (h.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[]).map(table => table.name);
    const crm = Object.fromEntries(tables.map(name => [name, h.db.prepare(`SELECT * FROM "${name}"`).all()]));
    const snapshot = { schemaVersion: 2, crm, recoveryPoints: [{ database: 'CRM_DB', tables: tables.length, rows: Object.values(crm).flat().length }] };
    const before = history(); const source = h.db;
    const restored = crmHarness(); expect(loadSnapshot(restored.db, snapshot, 'crm').status).toBe('complete'); source.close(); h = { ...restored, workspace: h.workspace };
    expect(history()).toEqual(before);
    env = { ...restored.env, JOBS_QUEUE: env.JOBS_QUEUE };
    expect(await started(at(3))).toBe('v1');
    deactivate('v2', 6); expect(history()).toEqual([before[0], { ...before[1] as object, t: at(6) }]);
  });
});

it('starts history at the earliest activation the old schema proves', () => {
  const db = new DatabaseSync(':memory:'); const directory = new URL('../migrations/', import.meta.url);
  const files = readdirSync(directory).filter(name => name.endsWith('.sql')).sort(); const apply = (names: string[]) => names.forEach(name => db.exec(readFileSync(new URL(name, directory), 'utf8')));
  apply(files.filter(name => name < '0087'));
  db.prepare("INSERT INTO workspaces VALUES ('w','W',?)").run(at(0));
  const add = (id: string, workflowStatus: string, workflowUpdated: number, status: string, published: number | null) => {
    db.prepare("INSERT INTO native_workflows (id,workspace_id,name,status,definition_json,created_by,created_at,updated_at) VALUES (?,'w','W',?,'{}','u',?,?)").run(id, workflowStatus, at(1), at(workflowUpdated));
    db.prepare("INSERT INTO native_workflow_versions (id,workflow_id,workspace_id,version,status,created_by,created_at,updated_at,published_at) VALUES (?,?,'w',1,?,'u',?,?,?)").run(`${id}-v`, id, status, at(1), at(3), published === null ? null : at(published));
  };
  add('published', 'active', 5, 'ACTIVE', 5); add('touched', 'active', 8, 'ACTIVE', 5); add('unpublished', 'active', 2, 'ACTIVE', null);
  add('paused', 'inactive', 5, 'ACTIVE', 5); add('draft', 'draft', 5, 'DRAFT', null);
  apply(files.filter(name => name >= '0087'));
  expect(db.prepare('SELECT workflow_id AS w,active_from AS f,active_to AS t FROM native_workflow_activations ORDER BY w').all()).toEqual([{ w: 'published', f: at(5), t: null }, { w: 'touched', f: at(8), t: null }, { w: 'unpublished', f: at(3), t: null }]);
  db.close();
});
