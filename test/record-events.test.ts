import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { handleGraphql } from '../src/graphql-compat';
import { crmHarness } from './helpers/crm-harness';

// Codex audit P1 #15: UI edits to people, companies and opportunities must write the audit
// trail and the event outbox (which feeds record-triggered workflows and outbound webhooks),
// as tasks and notes already do. Names follow Twenty's record events: person.created, ...
let h: ReturnType<typeof crmHarness>;
let sent: { type: string; payload: string }[];
beforeEach(() => {
  sent = [];
  h = crmHarness({ EVENTS_QUEUE: { send: async (message: { type: string; payload: string }) => { sent.push(message); }, sendBatch: async (messages: { body: { type: string; payload: string } }[]) => { for (const message of messages) sent.push(message.body); } } } as never);
});
afterEach(() => h.db.close());

const gql = async (operationName: string, root: string, variables: Record<string, unknown>) => {
  const response = (await handleGraphql(new Request('https://crm.example.test/graphql', { method: 'POST', headers: h.headers(), body: JSON.stringify({ operationName, variables, query: `mutation ${operationName} { ${root} { id } }` }) }), h.env))!;
  const body = await response.json() as Record<string, any>;
  expect(response.status, JSON.stringify(body)).toBe(200);
  return body.data[root];
};
const outbox = () => h.db.prepare('SELECT object_type AS objectType, action, object_id AS objectId, status FROM crm_event_outbox ORDER BY created_at, rowid').all();
const audit = () => h.db.prepare('SELECT object_type AS objectType, action, object_id AS objectId FROM crm_audit_events ORDER BY created_at, rowid').all();

describe.each([['Person', 'person', { name: { firstName: 'Ana', lastName: 'Vega' } }], ['Company', 'company', { name: 'Acme' }], ['Opportunity', 'opportunity', { name: 'Deal' }]])('%s', (S, objectType, input) => {
  it('records created, updated, deleted, restored and destroyed', async () => {
    const id = (await gql(`CreateOne${S}`, `create${S}`, { input })).id;
    await gql(`UpdateOne${S}`, `update${S}`, { idToUpdate: id, input: objectType === 'person' ? { email: 'x@example.test' } : { name: 'Renamed' } });
    await gql(`DeleteOne${S}`, `delete${S}`, { idToDelete: id });
    await gql(`RestoreOne${S}`, `restore${S}`, { idToRestore: id });
    await gql(`DeleteOne${S}`, `delete${S}`, { idToDelete: id });
    await gql(`DestroyOne${S}`, `destroy${S}`, { idToDestroy: id });
    const expected = ['created', 'updated', 'deleted', 'restored', 'deleted', 'destroyed'].map(action => ({ objectType, action, objectId: id }));
    expect(audit()).toEqual(expected);
    expect(outbox()).toEqual(expected.map(row => ({ ...row, status: 'queued' })));
    expect(sent.map(message => message.type)).toEqual(expected.map(row => `crm.${row.action}`));
  });
});

it('records one event per imported row, and upserted rows as updates', async () => {
  const [first] = await gql('CreatePeople', 'createPeople', { data: [{ name: { firstName: 'A', lastName: 'One' } }] });
  await gql('CreatePeople', 'createPeople', { data: [{ id: first.id, name: { firstName: 'A', lastName: 'Uno' } }, { name: { firstName: 'B', lastName: 'Two' } }], upsert: true });
  expect(outbox().map(row => (row as { action: string }).action)).toEqual(['created', 'updated', 'created']);
});

it('records bulk updates per changed record', async () => {
  const a = (await gql('CreateOneCompany', 'createCompany', { input: { name: 'A' } })).id;
  const b = (await gql('CreateOneCompany', 'createCompany', { input: { name: 'B' } })).id;
  await gql('UpdateManyCompanies', 'updateCompanies', { filter: { id: { in: [a, b] } }, data: { name: 'Same' } });
  expect(outbox().filter(row => (row as { action: string }).action === 'updated').map(row => (row as { objectId: string }).objectId).sort()).toEqual([a, b].sort());
});

it('fires a Twenty person.created trigger from a GraphQL create, and from a REST contact event', async () => {
  const { dispatchRecordTriggeredWorkflows } = await import('../src/queue');
  const jobs: unknown[] = [];
  const env = { ...h.env, JOBS_QUEUE: { send: async (job: unknown) => { jobs.push(job); } } } as never;
  h.db.prepare("INSERT INTO native_workflows (id,workspace_id,name,status,definition_json,created_by,created_at,updated_at) VALUES ('wf-p',?,'On person','active','{\"steps\":[]}','user:owner',?,?)").run(h.workspace, h.now, h.now);
  h.db.prepare("INSERT INTO native_workflow_versions (id,workflow_id,workspace_id,version,status,trigger_json,steps_json,edges_json,created_by,created_at,updated_at) VALUES ('wv-p','wf-p',?,1,'ACTIVE','{\"type\":\"DATABASE_EVENT\",\"settings\":{\"eventName\":\"person.created\"}}','[]','[]','user:owner',?,?)").run(h.workspace, h.now, h.now);
  expect(await dispatchRecordTriggeredWorkflows(env, 'event-graphql', { workspaceId: h.workspace, action: 'created', objectType: 'person', objectId: 'p1' })).toBe(1);
  expect(await dispatchRecordTriggeredWorkflows(env, 'event-rest', { workspaceId: h.workspace, action: 'created', objectType: 'contact', objectId: 'p2' })).toBe(1);
  expect(await dispatchRecordTriggeredWorkflows(env, 'event-update', { workspaceId: h.workspace, action: 'updated', objectType: 'person', objectId: 'p1' })).toBe(0);
  expect(jobs).toHaveLength(2);
});

it('upserts imported tasks and notes that already exist instead of failing the import', async () => {
  for (const [P, field] of [['Tasks', 'createTasks'], ['Notes', 'createNotes']]) {
    const [first] = await gql(`Create${P}`, field, { data: [{ title: 'Original' }] });
    const again = await gql(`Create${P}`, field, { data: [{ id: first.id, title: 'Re-imported' }, { title: 'Fresh' }], upsert: true });
    expect(again.map((row: { title: string }) => row.title)).toEqual(['Re-imported', 'Fresh']);
  }
});

it('re-queues a triggered run whose first queue send failed when the event is redelivered', async () => {
  const { dispatchRecordTriggeredWorkflows } = await import('../src/queue');
  let fail = true; const jobs: unknown[] = [];
  const env = { ...h.env, JOBS_QUEUE: { send: async (job: unknown) => { if (fail) throw new Error('queue down'); jobs.push(job); } } } as never;
  h.db.prepare("INSERT INTO native_workflows (id,workspace_id,name,status,definition_json,created_by,created_at,updated_at) VALUES ('wf-q',?,'On company','active','{\"steps\":[]}','user:owner',?,?)").run(h.workspace, h.now, h.now);
  h.db.prepare("INSERT INTO native_workflow_versions (id,workflow_id,workspace_id,version,status,trigger_json,steps_json,edges_json,created_by,created_at,updated_at) VALUES ('wv-q','wf-q',?,1,'ACTIVE','{\"type\":\"DATABASE_EVENT\",\"settings\":{\"eventName\":\"company.created\"}}','[]','[]','user:owner',?,?)").run(h.workspace, h.now, h.now);
  const payload = { workspaceId: h.workspace, action: 'created', objectType: 'company', objectId: 'c1' };
  expect(await dispatchRecordTriggeredWorkflows(env, 'event-q', payload)).toBe(1);
  // The run itself has not failed: only its publication is unconfirmed.
  expect(h.db.prepare("SELECT status,publication_state AS publication FROM native_workflow_runs WHERE workflow_id='wf-q'").get()).toEqual({ status: 'queued', publication: 'pending' });
  fail = false;
  expect(await dispatchRecordTriggeredWorkflows(env, 'event-q', payload)).toBe(1);
  expect(h.db.prepare("SELECT status, error FROM native_workflow_runs WHERE workflow_id='wf-q'").get()).toEqual({ status: 'queued', error: null });
  expect(jobs).toHaveLength(1);
  expect(await dispatchRecordTriggeredWorkflows(env, 'event-q', payload)).toBe(0);
});

it('runs the version the event selected even after a newer version is activated', async () => {
  const { dispatchRecordTriggeredWorkflows } = await import('../src/queue');
  const { executeNativeJob } = await import('../src/native-job-executor');
  const jobs: never[] = [];
  const env = { ...h.env, JOBS_QUEUE: { send: async (job: never) => { jobs.push(job); } } } as never;
  const trigger = '{"type":"DATABASE_EVENT","settings":{"eventName":"company.created"}}';
  const steps = (name: string) => JSON.stringify([{ id: name, type: 'create_record', config: { objectType: 'company', values: { name } } }]);
  const definition = (name: string) => `{"trigger":${trigger},"steps":${steps(name)},"edges":[]}`;
  h.db.prepare("INSERT INTO native_workflows (id,workspace_id,name,status,definition_json,created_by,created_at,updated_at) VALUES ('wf-v',?,'On company','active',?,'user:owner',?,?)").run(h.workspace, definition('from v1'), h.now, h.now);
  const version = h.db.prepare("INSERT INTO native_workflow_versions (id,workflow_id,workspace_id,version,status,trigger_json,steps_json,edges_json,created_by,created_at,updated_at) VALUES (?,'wf-v',?,?,?,?,?,'[]','user:owner',?,?)");
  version.run('wv-1', h.workspace, 1, 'ACTIVE', trigger, steps('from v1'), h.now, h.now);
  expect(await dispatchRecordTriggeredWorkflows(env, 'event-v', { workspaceId: h.workspace, action: 'created', objectType: 'company', objectId: 'c1' })).toBe(1);
  // v2 goes live while the v1 run is still waiting in the queue.
  h.db.prepare("UPDATE native_workflow_versions SET status='ARCHIVED' WHERE id='wv-1'").run();
  version.run('wv-2', h.workspace, 2, 'ACTIVE', trigger, steps('from v2'), h.now, h.now);
  h.db.prepare("UPDATE native_workflows SET definition_json=? WHERE id='wf-v'").run(definition('from v2'));
  expect((await executeNativeJob(jobs[0], env)).status).toBe(204);
  expect(h.db.prepare("SELECT workflow_version_id AS version,status FROM native_workflow_runs WHERE workflow_id='wf-v'").get()).toEqual({ version: 'wv-1', status: 'completed' });
  expect(h.db.prepare("SELECT name FROM companies WHERE name LIKE 'from v%'").all()).toEqual([{ name: 'from v1' }]);
});
