import { afterEach, beforeEach, expect, it } from 'vitest';
import { handleGraphql } from '../src/graphql-compat';
import { crmHarness } from './helpers/crm-harness';

// Claude audit D-11: Merge records and Find duplicates, with the bundle's runtime operations:
//   Merge${Plural}($ids, $conflictPriorityIndex, $dryRun) → merge${Plural}
//   FindDuplicate${Singular}($ids)                      → ${singular}Duplicates (one connection per id)
let h: ReturnType<typeof crmHarness>;
beforeEach(() => { h = crmHarness(); });
afterEach(() => h.db.close());
const gql = async (operationName: string, root: string, variables: Record<string, unknown>, role = 'owner') => {
  const type = operationName.startsWith('Find') ? 'query' : 'mutation';
  const response = (await handleGraphql(new Request('https://crm.example.test/graphql', { method: 'POST', headers: h.headers(role), body: JSON.stringify({ operationName, variables, query: `${type} ${operationName} { ${root} { id } }` }) }), h.env))!;
  return { status: response.status, body: await response.json() as Record<string, any> };
};
const person = (id: string, first: string, last: string, email: string | null) =>
  h.db.prepare('INSERT INTO contacts (id,workspace_id,first_name,last_name,email,created_at,updated_at) VALUES (?,?,?,?,?,?,?)').run(id, h.workspace, first, last, email, h.now, h.now);
const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', C = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

it('finds people sharing an email or a full name', async () => {
  person(A, 'Ana', 'Vega', 'ana@example.test'); person(B, 'Ana', 'Vega', null); person(C, 'Other', 'Person', 'ANA@example.test');
  const result = await gql('FindDuplicatePerson', 'personDuplicates', { ids: [A] });
  expect(result.status, JSON.stringify(result.body)).toBe(200);
  expect(result.body.data.personDuplicates).toHaveLength(1);
  expect(result.body.data.personDuplicates[0].edges.map((edge: any) => edge.node.id).sort()).toEqual([B, C].sort());
});

it('previews a merge without writing (dryRun)', async () => {
  person(A, 'Ana', 'Vega', null); person(B, 'Ana', 'Vega', 'ana@example.test');
  const preview = await gql('MergePeople', 'mergePeople', { ids: [A, B], conflictPriorityIndex: 0, dryRun: true });
  expect(preview.status, JSON.stringify(preview.body)).toBe(200);
  expect(preview.body.data.mergePeople).toMatchObject({ id: A, email: 'ana@example.test' });
  expect(h.db.prepare('SELECT COUNT(*) AS n FROM contacts WHERE deleted_at IS NULL').get()).toEqual({ n: 2 });
});

it('merges into the priority record, fills its blanks, re-points relations and trashes the rest', async () => {
  person(A, 'Ana', 'Vega', null); person(B, 'Ana María', 'Vega', 'ana@example.test');
  h.db.prepare("INSERT INTO opportunities (id,workspace_id,name,point_of_contact_id,created_at,updated_at) VALUES ('d1',?,'Deal',?,?,?)").run(h.workspace, B, h.now, h.now);
  h.db.prepare("INSERT INTO crm_tasks (id,workspace_id,position,title,status,created_by,updated_by,created_at,updated_at) VALUES ('t1',?,0,'Call','TODO','user:owner','user:owner',?,?)").run(h.workspace, h.now, h.now);
  for (const [id, target] of [['tt1', A], ['tt2', B]]) h.db.prepare("INSERT INTO crm_task_targets (id,workspace_id,task_id,target_type,target_id,created_at,updated_at) VALUES (?,?,'t1','person',?,?,?)").run(id, h.workspace, target, h.now, h.now);
  const merged = await gql('MergePeople', 'mergePeople', { ids: [A, B], conflictPriorityIndex: 0, dryRun: false });
  expect(merged.status, JSON.stringify(merged.body)).toBe(200);
  expect(merged.body.data.mergePeople).toMatchObject({ id: A, name: { firstName: 'Ana' }, email: 'ana@example.test' });
  expect(h.db.prepare('SELECT id FROM contacts WHERE deleted_at IS NULL').all()).toEqual([{ id: A }]);
  expect(h.db.prepare("SELECT point_of_contact_id AS id FROM opportunities WHERE id='d1'").get()).toEqual({ id: A });
  expect(h.db.prepare("SELECT target_id FROM crm_task_targets WHERE deleted_at IS NULL").all()).toEqual([{ target_id: A }]);
  expect(h.db.prepare("SELECT COUNT(*) AS n FROM crm_event_outbox WHERE object_type='person'").get()).toEqual({ n: 2 });
});

it('requires update and delete rights and two to ten live records', async () => {
  person(A, 'Ana', 'Vega', null); person(B, 'Ana', 'Vega', null);
  h.db.prepare("INSERT OR REPLACE INTO workspace_settings VALUES (?,'permissions',?,?,'user:owner')").run(h.workspace, JSON.stringify({ owner: { read: true, create: true, update: true, delete: true }, admin: { read: true, create: true, update: true, delete: true }, member: { read: true, create: true, update: true, delete: false } }), h.now);
  expect((await gql('MergePeople', 'mergePeople', { ids: [A, B], conflictPriorityIndex: 0 }, 'member')).status).toBe(403);
  expect((await gql('MergePeople', 'mergePeople', { ids: [A], conflictPriorityIndex: 0 })).status).toBe(400);
  expect((await gql('MergePeople', 'mergePeople', { ids: [A, C], conflictPriorityIndex: 0 })).status).toBe(404);
});

it('finds duplicate companies by domain and merges custom objects', async () => {
  h.db.prepare("INSERT INTO companies (id,workspace_id,name,domain,created_at,updated_at) VALUES (?,?,'Acme','acme.test',?,?),(?,?,'ACME Inc','acme.test',?,?)").run(A, h.workspace, h.now, h.now, B, h.workspace, h.now, h.now);
  const companies = await gql('FindDuplicateCompany', 'companyDuplicates', { ids: [A] });
  expect(companies.body.data.companyDuplicates[0].edges.map((edge: any) => edge.node.id)).toEqual([B]);
  await gql('CreateOneObjectMetadataItem', 'createOneObject', { input: { nameSingular: 'job', namePlural: 'jobs', labelSingular: 'Job', labelPlural: 'Jobs' } });
  for (const [id, name] of [[A, 'Roof'], [B, 'Roof']]) h.db.prepare("INSERT INTO custom_records (id,workspace_id,object_key,data_json,created_at,updated_at) VALUES (?,?,'job',?,?,?)").run(id, h.workspace, JSON.stringify({ name }), h.now, h.now);
  expect((await gql('FindDuplicateJob', 'jobDuplicates', { ids: [A] })).body.data.jobDuplicates[0].edges.map((edge: any) => edge.node.id)).toEqual([B]);
  const merged = await gql('MergeJobs', 'mergeJobs', { ids: [A, B], conflictPriorityIndex: 1 });
  expect(merged.status, JSON.stringify(merged.body)).toBe(200);
  expect(h.db.prepare("SELECT id FROM custom_records WHERE deleted_at IS NULL").all()).toEqual([{ id: B }]);
});
