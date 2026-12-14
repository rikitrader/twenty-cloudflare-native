import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { compatibilityId } from '../src/compatibility-id';
import { handleGraphql } from '../src/graphql-compat';
import { handleRecordRules } from '../src/record-rules';
import { ITEM, addRecordRules } from '../scripts/patch-twenty-record-rules.mjs';
import { crmHarness } from './helpers/crm-harness';

let h: ReturnType<typeof crmHarness>;
const ROLE = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
let people: string, deals: string;
const field = (object: string, name: string) => compatibilityId(`field:${object}:${name}`);
const call = async (method: string, query = '', body?: unknown, role = 'owner', headers: Record<string, string> = {}) => {
  const response = (await handleRecordRules(new Request(`https://crm.example.test/api/record-rules${query}`, { method, headers: { ...h.headers(role), ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }), h.env))!;
  return { status: response.status, body: await response.json() as Record<string, any> };
};
const revision = async (objectId = people) => (await read(objectId)).body.data.revision;
const put = async (rules: unknown[], match = 'all', objectId = people, role = 'owner') => call('PUT', '', { roleId: ROLE, objectId, match, revision: await revision(objectId), rules }, role);
const read = (objectId = people) => call('GET', `?roleId=${ROLE}&objectId=${objectId}`);
const stored = () => [h.db.prepare('SELECT * FROM row_permission_predicates ORDER BY position').all(), h.db.prepare('SELECT * FROM row_permission_groups').all()];
const seen = async (op = 'FindManyPeople', root = 'people') => {
  const response = (await handleGraphql(new Request('https://crm.example.test/graphql', { method: 'POST', headers: h.headers('member'), body: JSON.stringify({ operationName: op, variables: {}, query: `query ${op} { ${root} { edges { node { id } } } }` }) }), h.env))!;
  return ((await response.json() as any).data[root].edges as any[]).map(edge => edge.node.id).sort();
};

beforeEach(async () => {
  h = crmHarness();
  people = await compatibilityId(`object:${h.workspace}:person`); deals = await compatibilityId(`object:${h.workspace}:opportunity`);
  h.db.prepare('INSERT INTO custom_roles VALUES (?,?,?,NULL,NULL,0,0,1,1,1,1,1,0,0,?,?)').run(ROLE, h.workspace, 'Scoped', h.now, h.now);
  h.db.prepare('INSERT INTO role_assignments VALUES (?,?,?,?,?)').run(h.workspace, 'user:member', ROLE, h.now, h.now);
  for (const [id, first] of [[A, 'Ana'], [B, 'Bob']]) h.db.prepare('INSERT INTO contacts (id,workspace_id,first_name,last_name,created_at,updated_at) VALUES (?,?,?,?,?,?)').run(id, h.workspace, first, 'Vega', h.now, h.now);
});
afterEach(() => h.db.close());

describe('record rules page', () => {
  it('lists roles and the fields rules may use, to owners and admins only', async () => {
    for (const role of ['owner', 'admin']) {
      const { status, body } = await call('GET', '', undefined, role);
      expect(status).toBe(200);
      expect(body.data.roles).toEqual([{ id: ROLE, label: 'Scoped', members: 1 }]);
      const item = body.data.objects.find((object: any) => object.id === people);
      expect(item.fields.length).toBeGreaterThan(2);
      expect(body.data.objects.find((object: any) => object.id === deals).fields.find((entry: any) => entry.input === 'options').options.length).toBeGreaterThan(0);
    }
    expect((await call('GET', '', undefined, 'member')).status).toBe(403);
    expect((await put([], 'all', people, 'member')).status).toBe(403);
    expect((await call('GET', '', undefined, 'owner', { cookie: '' })).status).toBe(401);
    const page = (role: string) => handleRecordRules(new Request('https://crm.example.test/settings/record-rules', { headers: h.headers(role) }), h.env);
    expect((await page('member'))!.headers.get('location')).toBe('https://crm.example.test/settings/profile');
    // Signed out, the app's own sign-in takes over.
    expect(await handleRecordRules(new Request('https://crm.example.test/settings/record-rules'), h.env)).toBeNull();
    expect((await page('owner'))!.headers.get('content-security-policy')).toContain("'sha256-");
  });

  it('a saved rule limits what the role sees, and removing it lifts the limit', async () => {
    const firstName = await field(people, 'name');
    expect(await seen()).toEqual([A, B]);
    expect((await put([{ fieldId: firstName, operand: 'IS', value: 'Ana Vega' }])).body).toMatchObject({ data: { blocked: false, editable: true, match: 'all', rules: [{ fieldId: firstName, operand: 'IS', value: 'Ana Vega' }], count: 1 } });
    expect(await seen()).toEqual([A]);
    expect((await put([])).body.data.count).toBe(0);
    expect(await seen()).toEqual([A, B]);
  });

  it('keeps "any" and "all" apart', async () => {
    const id = await field(people, 'name'), rules = [{ fieldId: id, operand: 'IS', value: 'Ana Vega' }, { fieldId: id, operand: 'IS', value: 'Bob Vega' }];
    expect((await put(rules, 'any')).body.data).toMatchObject({ editable: true, match: 'any', rules, count: 2 });
    expect(await seen()).toEqual([A, B]);
    expect((await put(rules, 'all')).body.data.match).toBe('all');
    expect(await seen()).toEqual([]);
  });

  it('every offered condition is one the engine accepts, and reads back as saved', async () => {
    const { objects } = (await call('GET')).body.data;
    let tried = 0;
    for (const object of objects) for (const item of object.fields) for (const operand of item.operands) {
      const none = /EMPTY|TODAY|IN_PAST|IN_FUTURE/.test(operand);
      const value = none ? null : ({ text: 'x', number: '5', date: '2026-01-31', boolean: 'true', options: item.options.slice(0, 1).map((option: any) => option.value), me: 'me' } as any)[item.input];
      const rule = { fieldId: item.id, operand, value };
      const { status, body } = await put([rule], 'all', object.id);
      expect({ object: object.label, field: item.label, operand, status, body }).toMatchObject({ status: 200, body: { data: { editable: true, rules: [rule] } } });
      tried++;
    }
    expect(tried).toBeGreaterThan(50);
  }, 30_000);

  it('a refused save changes nothing', async () => {
    const id = await field(people, 'name');
    await put([{ fieldId: id, operand: 'IS', value: 'Ana Vega' }]);
    const before = stored(), good = { fieldId: id, operand: 'IS', value: 'Bob Vega' };
    for (const rules of [[good, { fieldId: 'missing', operand: 'IS', value: 'x' }], [good, { fieldId: id, operand: 'IS_TODAY', value: null }], [good, { fieldId: id, operand: 'IS' }], [good, { fieldId: id, operand: 'IS', value: null }], [good, { fieldId: id, operand: 'IS', value: ['x'] }], [good, { fieldId: id, operand: 'IS', value: '' }], [good, null], Array(101).fill(good)]) {
      const { status, body } = await put(rules);
      expect(status, JSON.stringify(rules).slice(0, 120)).toBeGreaterThanOrEqual(400);
      expect(typeof body.error).toBe('string');
      expect(stored()).toEqual(before);
    }
    expect((await call('PUT', '', { roleId: ROLE, objectId: people, match: 'all' })).status).toBe(400);
    expect((await call('PUT', '', { roleId: 'admin', objectId: people, match: 'all', revision: await revision(), rules: [good] })).status).toBeGreaterThanOrEqual(400);
    expect((await call('PUT', '', { roleId: ROLE, objectId: people, match: 'all', rules: [] }, 'owner', { 'content-type': 'text/plain' })).status).toBe(415);
    expect((await call('PUT', '', { roleId: ROLE, objectId: people, match: 'all', revision: await revision(), rules: [] }, 'owner', { origin: 'https://evil.test' })).status).toBe(403);
    expect(stored()).toEqual(before);
  });

  it("cannot undo another admin's change unseen", async () => {
    const old = await revision(), id = await field(people, 'name');
    await put([{ fieldId: id, operand: 'IS', value: 'Ana Vega' }]);
    const stale = await call('PUT', '', { roleId: ROLE, objectId: people, match: 'all', revision: old, rules: [] });
    expect([stale.status, stale.body.error]).toEqual([409, expect.stringMatching(/changed by someone else/)]);
    expect(await seen()).toEqual([A]);
  });

  it('does not show or reach roles of another workspace', async () => {
    h.db.prepare("INSERT INTO workspaces VALUES ('other','Other',?)").run(h.now);
    h.db.prepare("INSERT INTO custom_roles VALUES ('foreign','other','Foreign',NULL,NULL,0,0,1,1,1,1,1,0,0,?,?)").run(h.now, h.now);
    expect((await call('GET')).body.data.roles.map((role: any) => role.id)).toEqual([ROLE]);
    expect((await call('GET', `?roleId=foreign&objectId=${people}`)).status).toBe(404);
    expect((await call('PUT', '', { roleId: 'foreign', objectId: people, match: 'all', rules: [] })).status).toBeGreaterThanOrEqual(400);
  });

  it('shows rules it cannot edit as such, instead of hiding or rewriting them', async () => {
    const id = await field(people, 'name');
    h.db.prepare('INSERT INTO row_permission_groups VALUES (?,?,?,?,?,?,0)').run('outer', h.workspace, ROLE, people, null, 'OR');
    h.db.prepare('INSERT INTO row_permission_groups VALUES (?,?,?,?,?,?,0)').run('inner', h.workspace, ROLE, people, 'outer', 'AND');
    h.db.prepare("INSERT INTO row_permission_predicates VALUES ('r',?,?,?,?,'IS','\"Ana\"','inner',NULL,NULL,NULL,0)").run(h.workspace, ROLE, people, id);
    expect((await read()).body.data).toMatchObject({ editable: false, rules: [], count: 1 });
  });

  it('limits a record type made in this CRM too', async () => {
    h.db.prepare("INSERT INTO custom_objects (id,workspace_id,object_key,label,plural_label,created_at,updated_at) VALUES ('co1',?,'job','Job','Jobs',?,?)").run(h.workspace, h.now, h.now);
    h.db.prepare("INSERT INTO custom_fields (id,workspace_id,object_type,field_key,label,field_type,created_at) VALUES ('cf1',?,'job','name','Name','text',?)").run(h.workspace, h.now);
    for (const [id, name] of [[A, 'North'], [B, 'South']]) h.db.prepare("INSERT INTO custom_records (id,workspace_id,object_key,data_json,created_at,updated_at) VALUES (?,?,'job',?,?,?)").run(id, h.workspace, JSON.stringify({ name }), h.now, h.now);
    const job = (await call('GET')).body.data.objects.find((object: any) => object.label === 'Jobs');
    expect((await put([{ fieldId: 'cf1', operand: 'IS', value: 'North' }], 'all', job.id)).status).toBe(200);
    expect((await read(job.id)).body.data.count).toBe(1);
    expect(await seen('FindManyJobs', 'jobs')).toEqual([A]);
    // Saved under the object's other id, as the provisioner does: the next permission saved must not switch the rule off.
    const old = await compatibilityId(`object:${h.workspace}:job`);
    const gql = (operationName: string, variables: object) => handleGraphql(new Request('https://crm.example.test/graphql', { method: 'POST', headers: h.headers(), body: JSON.stringify({ operationName, variables, query: `mutation ${operationName} { x }` }) }), h.env);
    const saves = [['UpsertObjectPermissions', { upsertObjectPermissionsInput: { roleId: ROLE, objectPermissions: [{ objectMetadataId: 'co1', canReadObjectRecords: true, canUpdateObjectRecords: false }] } }], ['UpsertFieldPermissions', { upsertFieldPermissionsInput: { roleId: ROLE, fieldPermissions: [{ objectMetadataId: old, fieldMetadataId: 'cf1', canReadFieldValue: true }] } }]] as const;
    for (const [operation, variables] of saves) {
      h.db.prepare('DELETE FROM object_permissions').run(); h.db.prepare('DELETE FROM field_permissions').run();
      h.db.prepare('UPDATE row_permission_predicates SET object_metadata_id=?').run(old);
      expect(await seen('FindManyJobs', 'jobs')).toEqual([A]);
      expect((await gql(operation, variables))!.status).toBe(200);
      expect(await seen('FindManyJobs', 'jobs')).toEqual([A]);
      expect((await read(job.id)).body.data.count).toBe(1);
    }
    expect((await put([], 'all', job.id)).body.data.count).toBe(0);
    expect(await seen('FindManyJobs', 'jobs')).toEqual([A, B]);
  });

  it('older operations do not go around a rule', async () => {
    await put([{ fieldId: await field(people, 'name'), operand: 'IS', value: 'Ana Vega' }]);
    h.db.prepare("INSERT INTO activities (id,workspace_id,contact_id,title,type,created_at,updated_at) VALUES ('act',?,?,'Bob secret','note',?,?)").run(h.workspace, B, h.now, h.now);
    const ask = async (operationName: string, role = 'member') => (await handleGraphql(new Request('https://crm.example.test/graphql', { method: 'POST', headers: h.headers(role), body: JSON.stringify({ operationName, variables: { searchTerm: 'Bob', searchInput: 'Bob', objectRecordId: B }, query: `query ${operationName} { x }` }) }), h.env))!.text();
    for (const operation of ['GlobalSearch', 'SearchRecords', 'XCombinedFindManyRecords', 'GetTimelineThreadsFromPersonId', 'GetTimelineCalendarEventsFromPersonId', 'CountPeople', 'ObjectRecordCounts', 'UsageAnalytics', 'MostlyEmptyFieldMetadataIds']) expect(await ask(operation), operation).not.toMatch(/Bob|bbbbbbbb|"count":[1-9]|"used":[1-9]/);
    // The same questions do have answers, so the checks above are not empty.
    expect(await ask('GlobalSearch', 'owner')).toContain('Bob');
    expect(await ask('GetTimelineThreadsFromPersonId', 'owner')).toContain('Bob secret');
  });

  it('workflow changes under any operation name need an admin', async () => {
    h.db.prepare("INSERT INTO native_workflows (id,workspace_id,name,description,status,definition_json,created_by,created_at,updated_at) VALUES ('wf',?,'Keep','','draft','{}','x',?,?)").run(h.workspace, h.now, h.now);
    const before = h.db.prepare('SELECT * FROM native_workflows').all();
    for (const operationName of ['CreateCoreWorkflowX', 'XDuplicateWorkflow', 'XUpdateCoreWorkflowX', 'ActivateWorkflowVersionX', 'DeactivateWorkflowVersionX', 'XDeleteCoreWorkflowsX', 'DiscardCoreWorkflowDraftX', 'XRunWorkflow', 'TriggerMyWorkflow'])
      expect((await handleGraphql(new Request('https://crm.example.test/graphql', { method: 'POST', headers: h.headers('member'), body: JSON.stringify({ operationName, variables: { id: 'wf', input: { name: 'Changed' } }, query: `mutation ${operationName} { x }` }) }), h.env))!.status, operationName).toBe(403);
    expect(h.db.prepare('SELECT * FROM native_workflows').all()).toEqual(before);
  });

  it('a record that the rule hides from its own author is created once, without a false failure', async () => {
    await put([{ fieldId: await field(people, 'name'), operand: 'IS', value: 'Ana Vega' }]);
    const response = (await handleGraphql(new Request('https://crm.example.test/graphql', { method: 'POST', headers: h.headers('member'), body: JSON.stringify({ operationName: 'CreateOnePerson', variables: { input: { firstName: 'Zed', lastName: 'Q' } }, query: 'mutation CreateOnePerson($input: PersonCreateInput!) { createPerson(data: $input) { id } }' }) }), h.env))!;
    expect((await response.json() as any).data.createPerson.id).toBeTruthy();
    expect(await seen()).toEqual([A]);
  });

  it('compares a name without a last name as it is written', async () => {
    h.db.prepare("UPDATE contacts SET last_name='' WHERE id=?").run(B);
    await put([{ fieldId: await field(people, 'name'), operand: 'IS_NOT', value: 'Bob' }]);
    expect(await seen()).toEqual([A]);
  });

  it('does not offer to edit a value it would change, and warns when a rule uses a hidden field', async () => {
    const created = await field(people, 'createdAt'), stage = await field(deals, 'stage'), email = await field(people, 'email');
    const rule = (id: string, object: string, fieldId: string, operand: string, value: unknown) => h.db.prepare('INSERT INTO row_permission_predicates VALUES (?,?,?,?,?,?,?,NULL,NULL,NULL,NULL,0)').run(id, h.workspace, ROLE, object, fieldId, operand, JSON.stringify(value));
    rule('time', people, created, 'IS_AFTER', '2026-01-31T15:00:00.000Z'); rule('stage', deals, stage, 'IS_NOT', ['']);
    for (const object of [people, deals]) expect((await read(object)).body.data).toMatchObject({ editable: false, count: 1, blocked: false });
    await put([]);
    await put([{ fieldId: email, operand: 'IS', value: 'x@example.test' }]);
    h.db.prepare("INSERT INTO field_permissions VALUES ('f',?,?,?,?,0,0,?)").run(h.workspace, ROLE, people, email, h.now);
    expect((await read()).body.data.blocked).toBe(true);
  });
});

describe('settings menu entry', () => {
  const bundle = readFileSync(new URL('../frontend/assets/index-D6X3OEUa.js', import.meta.url), 'utf8');
  it('is added once, for people who manage roles', () => {
    const once = addRecordRules(bundle);
    expect(once.split(ITEM).length).toBe(2);
    expect(addRecordRules(once)).toBe(once);
    expect(() => addRecordRules('changed')).toThrow('Expected one');
  });
  it("leaves Twenty's paid rule editor locked", () => {
    expect(ITEM).not.toMatch(/billing|entitlement/i);
    expect(readFileSync(new URL('../src/current-user.ts', import.meta.url), 'utf8')).toMatch(/billingEntitlements:\s*\[\]/);
  });
});
