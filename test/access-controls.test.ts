import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { compatibilityId } from '../src/compatibility-id';
import { drainMutationOutbox } from '../src/crm-mutation-ledger';
import { handleD1Crm } from '../src/d1-crm';
import { handleGraphql } from '../src/graphql-compat';
import { crmHarness } from './helpers/crm-harness';

// Audit TW01-TW09, TW13, TW14: access, ownership and atomic-write acceptance criteria.
let h: ReturnType<typeof crmHarness>;
let objects: Map<string, string>;
beforeEach(() => {
  objects = new Map();
  h = crmHarness({ STORAGE: { get: async (key: string) => objects.has(key) ? { body: objects.get(key) } : null } } as never);
});
afterEach(() => h.db.close());

const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const ROLE = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', OTHER = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const gql = async (operationName: string, root: string, variables: Record<string, unknown>, role = 'owner') => {
  const response = (await handleGraphql(new Request('https://crm.example.test/graphql', { method: 'POST', headers: h.headers(role), body: JSON.stringify({ operationName, variables, query: `${/^Find/.test(operationName) ? 'query' : 'mutation'} ${operationName} { ${root} { id } }` }) }), h.env))!;
  return { status: response.status, body: await response.json() as Record<string, any> };
};
const rest = async (method: string, path: string, role = 'owner', body?: unknown) =>
  (await handleD1Crm(new Request(`https://crm.example.test${path}`, { method, headers: h.headers(role), ...(body ? { body: JSON.stringify(body) } : {}) }), h.env))!;
const person = (id: string, first: string, email: string | null = null, custom = '{}') =>
  h.db.prepare('INSERT INTO contacts (id,workspace_id,first_name,last_name,email,custom_fields_json,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)').run(id, h.workspace, first, 'Vega', email, custom, h.now, h.now);
const all = (sql: string, ...values: (string | number)[]) => h.db.prepare(sql).all(...values);
/** Gives the harness's member a custom role with every object right. */
const customRole = () => {
  h.db.prepare('INSERT INTO custom_roles VALUES (?,?,?,NULL,NULL,0,0,1,1,1,1,1,0,0,?,?)').run(ROLE, h.workspace, 'Scoped', h.now, h.now);
  h.db.prepare('INSERT INTO role_assignments VALUES (?,?,?,?,?)').run(h.workspace, 'user:member', ROLE, h.now, h.now);
};
const objectId = (name = 'person') => compatibilityId(`object:${h.workspace}:${name}`);
const fieldId = async (name: string, object = 'person') => compatibilityId(`field:${await objectId(object)}:${name}`);
const denyField = async (name: string, read: number, update: number) => h.db.prepare('INSERT INTO field_permissions VALUES (?,?,?,?,?,?,?,?)').run(`fp-${name}`, h.workspace, ROLE, await objectId(), await fieldId(name), read, update, h.now);
const onlyFirstName = async (value: string) => h.db.prepare("INSERT INTO row_permission_predicates VALUES ('p1',?,?,?,?,'IS',?,NULL,NULL,NULL,NULL,0)").run(h.workspace, ROLE, await objectId(), await fieldId('firstName'), JSON.stringify(value));
const onBatch = (before: () => void) => {
  const batch = h.env.CRM_DB!.batch.bind(h.env.CRM_DB); let fired = false;
  h.env.CRM_DB!.batch = (async (statements: D1PreparedStatement[]) => { if (!fired) { fired = true; before(); } return batch(statements); }) as never;
};

describe('TW01 invitation acceptance', () => {
  const token = 'invitation-token-0123456789';
  const invite = (email: string, role = 'admin', expires = '2099-01-01T00:00:00.000Z') => h.db.prepare("INSERT INTO workspace_invitations (id,workspace_id,email,role,token_hash,status,expires_at,created_at) VALUES ('inv',?,?,?,?,'pending',?,?)").run(h.workspace, email, role, createHash('sha256').update(token).digest('hex'), expires, h.now);
  const accept = (role = 'member') => rest('POST', `/api/auth/invitations/${token}`, role);
  const membership = (subject = 'user:member') => h.db.prepare('SELECT role,status FROM workspace_members WHERE identity_subject=?').get(subject);
  const invitation = () => (h.db.prepare("SELECT status FROM workspace_invitations WHERE id='inv'").get() as { status: string }).status;

  it('accepts once, for the invited mailbox only', async () => {
    invite('MEMBER@example.invalid');
    expect((await accept('admin')).status).toBe(400);
    expect(membership('user:admin')).toEqual({ role: 'admin', status: 'active' });
    expect(invitation()).toBe('pending');
    expect((await accept()).status).toBe(200);
    expect(membership()).toEqual({ role: 'admin', status: 'active' });
    expect(invitation()).toBe('accepted');
    expect((await accept()).status).toBe(400);
  });
  it.each([['revoked', "UPDATE workspace_invitations SET status='revoked'"], ['expired', "UPDATE workspace_invitations SET expires_at='2000-01-01T00:00:00.000Z'"], ['claimed by another request', "UPDATE workspace_invitations SET status='accepted'"], ['suspended meanwhile', "UPDATE workspace_members SET status='suspended' WHERE identity_subject='user:member'"]])('changes nothing when %s before commit', async (_label, sql) => {
    invite('member@example.invalid');
    onBatch(() => h.db.exec(sql));
    expect((await accept()).status).toBe(409);
    expect(membership()).toMatchObject({ role: 'member' });
  });
  it('never reactivates a suspended member or demotes an owner', async () => {
    invite('member@example.invalid');
    h.db.exec("UPDATE workspace_members SET status='suspended' WHERE identity_subject='user:member'");
    expect((await accept()).status).toBe(403);
    expect(membership()).toEqual({ role: 'member', status: 'suspended' });
    h.db.exec("UPDATE workspace_invitations SET email='owner@example.invalid'");
    expect(await (await accept('owner')).json()).toMatchObject({ data: { role: 'owner' } });
    expect(membership('user:owner')).toEqual({ role: 'owner', status: 'active' });
  });
});

it('TW02 refuses an import run ID owned by another workspace and still resumes its own', async () => {
  h.db.prepare('INSERT INTO workspaces VALUES (?,?,?)').run(OTHER, 'Other', h.now);
  h.db.prepare("INSERT INTO migration_runs (id,workspace_id,status,cursor,processed,failed,created_at,updated_at) VALUES ('run-1',?,'completed','c9',9,0,?,?)").run(OTHER, h.now, h.now);
  const before = all("SELECT * FROM migration_runs WHERE id='run-1'");
  const body = { objectType: 'company', records: [{ id: A, name: 'Acme' }] };
  expect((await rest('POST', '/api/crm/import', 'owner', { ...body, runId: 'run-1' })).status).toBe(409);
  expect(all("SELECT * FROM migration_runs WHERE id='run-1'")).toEqual(before);
  expect(all('SELECT id FROM companies')).toEqual([]);
  for (const id of [A, B]) expect((await rest('POST', '/api/crm/import', 'owner', { objectType: 'company', runId: 'run-2', records: [{ id, name: 'Acme' }] })).status).toBe(200);
  expect(all("SELECT processed FROM migration_runs WHERE id='run-2'")).toEqual([{ processed: 2 }]);
});

describe('TW03, TW04 merge policy', () => {
  const merge = (dryRun = false) => gql('MergePeople', 'mergePeople', { ids: [A, B], conflictPriorityIndex: 0, dryRun }, 'member');
  const untouched = () => {
    expect(all('SELECT id FROM contacts WHERE deleted_at IS NULL')).toHaveLength(2);
    expect(all('SELECT * FROM crm_event_outbox')).toEqual([]); expect(all('SELECT * FROM crm_audit_events')).toEqual([]);
  };
  it('refuses a source the row policy hides, including one hidden just before commit', async () => {
    customRole(); await onlyFirstName('Ana'); person(A, 'Ana'); person(B, 'Hidden', 'secret@example.test');
    expect((await merge()).status).toBe(404); expect((await merge(true)).status).toBe(404); untouched();
    h.db.prepare("UPDATE contacts SET first_name='Ana' WHERE id=?").run(B);
    onBatch(() => h.db.prepare("UPDATE contacts SET first_name='Hidden' WHERE id=?").run(B));
    expect((await merge()).status).toBe(409); untouched();
  });
  it('refuses to fill a field the role may not update', async () => {
    customRole(); await denyField('email', 1, 0); person(A, 'Ana'); person(B, 'Ana', 'b@example.test');
    const refused = await merge();
    expect(refused.status).toBe(403); expect(refused.body.errors[0].message).toContain('email'); untouched();
    h.db.prepare('UPDATE contacts SET email=NULL').run();
    expect((await merge()).status).toBe(200);
  });
  it('hides unreadable values from native and custom previews', async () => {
    customRole(); await denyField('email', 0, 1);
    h.db.prepare("INSERT INTO custom_fields (id,workspace_id,object_type,field_key,label,field_type,created_at) VALUES ('cf1',?,'contact','secret','Secret','text',?),('cf2',?,'job','secret','Secret','text',?)").run(h.workspace, h.now, h.workspace, h.now);
    h.db.prepare("INSERT INTO field_permissions VALUES ('fp1',?,?,?,'cf1',0,1,?)").run(h.workspace, ROLE, await objectId(), h.now);
    person(A, 'Ana'); person(B, 'Ana', 'hidden@example.test', '{"secret":"hidden-value"}');
    const native = await merge(true);
    expect(native.status, JSON.stringify(native.body)).toBe(200);
    expect(native.body.data.mergePeople).toMatchObject({ id: A, name: { firstName: 'Ana' } });
    expect(JSON.stringify(native.body)).not.toContain('hidden');
    h.db.prepare("INSERT INTO custom_objects (id,workspace_id,object_key,label,plural_label,created_at,updated_at) VALUES ('co1',?,'job','Job','Jobs',?,?)").run(h.workspace, h.now, h.now);
    h.db.prepare("INSERT INTO field_permissions VALUES ('fp2',?,?,'co1','cf2',0,1,?)").run(h.workspace, ROLE, h.now);
    for (const [id, data] of [[A, '{"name":"Roof"}'], [B, '{"name":"Roof","secret":"hidden-value"}']]) h.db.prepare("INSERT INTO custom_records (id,workspace_id,object_key,data_json,created_at,updated_at) VALUES (?,?,'job',?,?,?)").run(id, h.workspace, data, h.now, h.now);
    const custom = await gql('MergeJobs', 'mergeJobs', { ids: [A, B], conflictPriorityIndex: 0, dryRun: true }, 'member');
    expect(custom.status, JSON.stringify(custom.body)).toBe(200);
    expect(custom.body.data.mergeJobs).toMatchObject({ id: A, name: 'Roof' });
    expect(JSON.stringify(custom.body)).not.toContain('hidden');
  });
});

it('TW05 hides unreadable fields in single and bulk destroy responses', async () => {
  customRole(); await denyField('email', 0, 1);
  for (const id of [A, B]) person(id, 'Ana', 'hidden@example.test');
  h.db.prepare('UPDATE contacts SET deleted_at=?').run(h.now);
  const one = await gql('DestroyOnePerson', 'destroyPerson', { idToDestroy: A }, 'member');
  const many = await gql('DestroyManyPeople', 'destroyPeople', { filter: { id: { in: [B] } } }, 'member');
  expect([one.status, many.status]).toEqual([200, 200]);
  expect(one.body.data.destroyPerson.id).toBe(A); expect(many.body.data.destroyPeople[0].id).toBe(B);
  expect(JSON.stringify([one.body, many.body])).not.toContain('hidden');
});

it('TW06 applies linked-record access to every file URL and keeps pictures visible', async () => {
  const file = (id: string) => { objects.set(`k/${id}`, id); h.db.prepare("INSERT INTO crm_files (id,workspace_id,object_key,filename,content_type,bytes,created_at) VALUES (?,?,?,?,'image/png',1,?)").run(id, h.workspace, `k/${id}`, `${id}.png`, h.now); };
  customRole(); await onlyFirstName('Ana'); person(A, 'Ana'); person(B, 'Hidden');
  for (const id of ['visible', 'hidden', 'linkonly', 'loose', 'avatar']) file(id);
  for (const [id, target] of [['visible', A], ['hidden', B]]) h.db.prepare("INSERT INTO crm_attachments (id,workspace_id,file_id,name,target_type,target_id,created_by,created_at,updated_at) VALUES (?,?,?,?,'person',?,'user:owner',?,?)").run(`a-${id}`, h.workspace, id, id, target, h.now, h.now);
  h.db.prepare("INSERT INTO crm_file_links VALUES ('linkonly',?,'contact',?,?)").run(h.workspace, B, h.now);
  h.db.prepare("INSERT INTO workspace_member_pictures VALUES (?,'user:owner','/file/core-picture/avatar','k/avatar',?)").run(h.workspace, h.now);
  for (const prefix of ['/api/crm/files/', '/file/core-picture/']) {
    const status = async (id: string, role: string) => (await rest('GET', prefix + id, role)).status;
    expect([await status('visible', 'member'), await status('avatar', 'member')]).toEqual([200, 200]);
    expect([await status('hidden', 'member'), await status('linkonly', 'member'), await status('loose', 'member')]).toEqual([404, 404, 404]);
    for (const id of ['visible', 'hidden', 'linkonly', 'loose']) expect(await status(id, 'owner')).toBe(200);
  }
  expect((await rest('GET', '/api/crm/files', 'member')).status).toBe(403);
  await rest('DELETE', '/file/core-picture/visible', 'member').catch(() => null);
  expect(all("SELECT id FROM crm_files WHERE id='visible'")).toHaveLength(1);
});

describe('TW07 realtime chat privacy', () => {
  const chat = { type: 'ai.chat.message', threadId: 't1', content: 'private answer' };
  const read = async (role: string, stub: Record<string, unknown>, until: string) => {
    const env = { ...h.env, PUBSUB_DO: { idFromName: (id: string) => id, get: () => stub } } as never;
    const reader = (await handleGraphql(new Request(`https://crm.example.test/metadata?workspaceId=${h.workspace}`, { headers: h.headers(role) }), env))!.body!.getReader();
    let text = ''; for (let i = 0; i < 12 && !text.includes(until); i++) { const chunk = await reader.read(); if (chunk.done) break; text += new TextDecoder().decode(chunk.value); }
    await reader.cancel().catch(() => null); return text;
  };
  beforeEach(() => h.db.prepare("INSERT INTO ai_chat_threads (id,workspace_id,created_by,created_at,updated_at) VALUES ('t1',?,'user:owner',?,?)").run(h.workspace, h.now, h.now));
  it.each(['replay', 'live'])('delivers %s chat events to the author only, and other events to everyone', async mode => {
    const events = [{ id: 1, payload: chat }, { id: 2, payload: { action: 'updated', objectId: 'marker' } }];
    const stub = () => mode === 'replay'
      ? { replay: async (_c: string, after: number) => ({ events: events.filter(event => event.id > after), latestCursor: 2, retentionFloor: 0, gap: false, truncated: false }), poll: async () => null }
      : { poll: async (_c: string, after: number) => events.find(event => event.id > after) ?? null };
    expect(await read('owner', stub(), 'marker')).toContain('private answer');
    const other = await read('admin', stub(), 'marker');
    expect(other).toContain('marker'); expect(other).not.toContain('private answer');
  });
  it('sends nothing from a poll that outlived the access it started with', async () => {
    const text = await read('owner', { poll: async () => { h.db.exec("UPDATE workspace_members SET status='suspended' WHERE identity_subject='user:owner'"); return { id: 1, payload: { action: 'updated', objectId: 'late' } }; } }, 'authorization_revoked');
    expect(text).toContain('authorization_revoked'); expect(text).not.toContain('late');
  });
});

describe('TW08 row policy graphs', () => {
  const save = async (predicateGroups: unknown[], predicates: unknown[]) => gql('UpsertRowLevelPermissionPredicates', 'upsertRowLevelPermissionPredicates', { input: { roleId: ROLE, objectMetadataId: await objectId(), predicateGroups, predicates } });
  const group = (id: string, parent: string | null = null) => ({ id, logicalOperator: 'AND', parentRowLevelPermissionPredicateGroupId: parent });
  const rule = async (groupId: string | null) => ({ fieldMetadataId: await fieldId('firstName'), operand: 'IS', value: 'Ana', rowLevelPermissionPredicateGroupId: groupId });
  const visible = async () => (await gql('FindManyPeople', 'people', {}, 'member')).body.data.people.totalCount;
  beforeEach(() => { customRole(); person(A, 'Ana'); person(B, 'Hidden'); });

  it('saves a nested policy whatever order its groups arrive in', async () => {
    expect((await save([group('child', 'root'), group('root')], [await rule('child')])).status).toBe(200);
    expect(await visible()).toBe(1);
  });
  it('rejects broken graphs without replacing the policy in force', async () => {
    expect((await save([group('root')], [await rule('root')])).status).toBe(200);
    const stored = all('SELECT * FROM row_permission_groups');
    for (const [groups, rules] of [
      [[group('a', 'b'), group('b', 'a')], [await rule('a')]], [[group('a', 'a')], [await rule('a')]], [[group('a', 'gone')], [await rule('a')]],
      [[group('a')], [await rule('gone')]], [[group('a')], []], [[group('a'), group('a')], [await rule('a')]],
    ]) expect((await save(groups, rules)).status).toBe(400);
    expect(all('SELECT * FROM row_permission_groups')).toEqual(stored);
    expect(await visible()).toBe(1);
  });
  it('cannot reuse a group of another role, and leaves both policies alone', async () => {
    h.db.prepare("INSERT INTO custom_roles VALUES (?,?,'Other',NULL,NULL,0,0,1,1,1,1,1,0,0,?,?)").run(OTHER, h.workspace, h.now, h.now);
    h.db.prepare("INSERT INTO row_permission_groups VALUES ('foreign',?,?,?,NULL,'AND',0)").run(h.workspace, OTHER, await objectId());
    expect((await save([group('mine')], [await rule('mine')])).status).toBe(200);
    expect((await save([group('foreign')], [await rule('foreign')])).status).toBe(400);
    expect(all("SELECT role_id FROM row_permission_groups WHERE id='foreign'")).toEqual([{ role_id: OTHER }]);
    expect(await visible()).toBe(1);
  });
  it.each(['cycle', 'foreign parent', 'group without rules'])('denies every row when a stored policy is invalid: %s', async kind => {
    const insert = async (id: string, parent: string | null, role = ROLE) => h.db.prepare("INSERT INTO row_permission_groups VALUES (?,?,?,?,?,'AND',0)").run(id, h.workspace, role, await objectId(), parent);
    if (kind === 'foreign parent') { h.db.prepare("INSERT INTO custom_roles VALUES (?,?,'Other',NULL,NULL,0,0,1,1,1,1,1,0,0,?,?)").run(OTHER, h.workspace, h.now, h.now); await insert('p', null, OTHER); await insert('g', 'p'); }
    else { await insert('g', null); if (kind === 'cycle') h.db.exec("UPDATE row_permission_groups SET parent_group_id='g'"); }
    if (kind !== 'group without rules') h.db.prepare("INSERT INTO row_permission_predicates VALUES ('p9',?,?,?,?,'IS','\"Ana\"',NULL,NULL,NULL,'g',0)").run(h.workspace, ROLE, await objectId(), await fieldId('firstName'));
    expect(await visible()).toBe(0);
    expect((await gql('UpdateOnePerson', 'updatePerson', { idToUpdate: A, input: { email: 'x@example.test' } }, 'member')).status).toBe(404);
  });
});

describe('TW09 atomic record events', () => {
  it.each(['crm_audit_events', 'crm_event_outbox'])('rolls every change back when %s cannot be written', async table => {
    person(A, 'Ana', 'old@example.test'); person(B, 'Trashed'); h.db.prepare('UPDATE contacts SET deleted_at=? WHERE id=?').run(h.now, B);
    h.db.exec(`CREATE TRIGGER fail_ledger BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT,'ledger down'); END`);
    const before = all('SELECT * FROM contacts ORDER BY id');
    const filter = (id: string) => ({ filter: { id: { in: [id] } } });
    for (const [op, root, vars] of [
      ['UpdateOnePerson', 'updatePerson', { idToUpdate: A, input: { email: 'new@example.test' } }], ['DeleteOnePerson', 'deletePerson', { idToDelete: A }],
      ['RestoreOnePerson', 'restorePerson', { idToRestore: B }], ['DestroyOnePerson', 'destroyPerson', { idToDestroy: B }],
      ['UpdateManyPeople', 'updatePeople', { ...filter(A), data: { email: 'new@example.test' } }], ['DeleteManyPeople', 'deletePeople', filter(A)],
      ['RestoreManyPeople', 'restorePeople', filter(B)], ['DestroyManyPeople', 'destroyPeople', filter(B)],
    ] as const) expect((await gql(op, root, vars)).status, op).toBe(409);
    expect(all('SELECT * FROM contacts ORDER BY id')).toEqual(before);
  });
  it('keeps a committed change retryable when the queue is down', async () => {
    person(A, 'Ana'); (h.env as { EVENTS_QUEUE?: unknown }).EVENTS_QUEUE = { sendBatch: async () => { throw new Error('queue down'); } };
    expect((await gql('UpdateOnePerson', 'updatePerson', { idToUpdate: A, input: { email: 'new@example.test' } })).status).toBe(200);
    expect(all('SELECT action,status FROM crm_event_outbox')).toEqual([{ action: 'updated', status: 'failed' }]);
  });
});

describe('TW13 final owner', () => {
  const owners = () => all("SELECT m.identity_subject AS s FROM workspace_members m WHERE role='owner' AND status='active' AND NOT EXISTS (SELECT 1 FROM role_assignments r WHERE r.identity_subject=m.identity_subject)");
  const second = () => h.db.exec("UPDATE workspace_members SET role='owner' WHERE identity_subject='user:admin'");
  const demoteSecond = () => h.db.exec("UPDATE workspace_members SET role='member' WHERE identity_subject='user:admin'");
  it.each([
    ['role change', () => gql('UpdateWorkspaceMemberRole', 'updateWorkspaceMemberRole', { workspaceMemberId: 'user:owner', roleId: 'member' }, 'admin')],
    ['custom role', () => gql('UpdateWorkspaceMemberRole', 'updateWorkspaceMemberRole', { workspaceMemberId: 'user:owner', roleId: ROLE }, 'admin')],
    ['suspension', () => rest('PUT', '/api/crm/members/user%3Aowner', 'admin', { status: 'suspended' })],
    ['removal', () => gql('DeleteUserWorkspace', 'deleteUserFromWorkspace', { workspaceMemberIdToDelete: 'user:owner' }, 'admin')],
    ['account deletion', () => gql('DeleteUserAccount', 'deleteUser', {}, 'owner')],
  ])('%s loses the race against another owner stepping down', async (_label, change) => {
    h.db.prepare('INSERT INTO custom_roles VALUES (?,?,?,NULL,NULL,0,0,1,1,1,1,1,0,0,?,?)').run(ROLE, h.workspace, 'Scoped', h.now, h.now);
    second(); onBatch(demoteSecond);
    expect((await change()).status).toBe(409);
    expect(owners()).toEqual([{ s: 'user:owner' }]);
  });
  it('does not count an owner whose custom role replaces ownership', async () => {
    customRole(); second(); h.db.prepare("UPDATE role_assignments SET identity_subject='user:admin'").run();
    for (const [op, root, vars] of [['DeleteUserWorkspace', 'deleteUserFromWorkspace', { workspaceMemberIdToDelete: 'user:owner' }], ['DeleteUserAccount', 'deleteUser', {}]] as const) expect((await gql(op, root, vars)).status).toBe(409);
    expect(owners()).toEqual([{ s: 'user:owner' }]);
  });
  it('still lets one of two owners step down', async () => {
    second();
    expect((await rest('PUT', '/api/crm/members/user%3Aowner', 'admin', { role: 'admin' })).status).toBe(200);
    expect(owners()).toEqual([{ s: 'user:admin' }]);
  });
});

describe('TW14 merge associations', () => {
  const seedLinks = (type: string) => {
    for (const id of ['f1', 'f2']) h.db.prepare("INSERT INTO crm_files (id,workspace_id,object_key,filename,content_type,bytes,created_at) VALUES (?,?,?,?,'text/plain',1,?)").run(id, h.workspace, `k/${type}/${id}`, id, h.now);
    for (const [file, record] of [['f1', A], ['f1', B], ['f2', B]]) h.db.prepare('INSERT INTO crm_file_links VALUES (?,?,?,?,?)').run(file, h.workspace, type, record, h.now);
    for (const [id, s, t] of [['r1', A, 'x'], ['r2', B, 'x'], ['r3', B, 'y']]) h.db.prepare("INSERT INTO record_relationships VALUES (?,?,?,?,'company',?,'related',?)").run(id, h.workspace, type, s, t, h.now);
    h.db.prepare("INSERT INTO record_relationships VALUES ('r4',?,?,?,?,?,'related',?)").run(h.workspace, type, A, type, B, h.now);
  };
  const expectMoved = (type: string) => {
    expect(all('SELECT file_id AS f,record_type AS t,record_id AS r FROM crm_file_links ORDER BY f')).toEqual([{ f: 'f1', t: type, r: A }, { f: 'f2', t: type, r: A }]);
    expect(all('SELECT source_id AS s,target_id AS t FROM record_relationships ORDER BY t')).toEqual([{ s: A, t: 'x' }, { s: A, t: 'y' }]);
  };
  it('moves native file links and relationships without duplicates', async () => {
    person(A, 'Ana'); person(B, 'Ana'); seedLinks('contact');
    expect((await gql('MergePeople', 'mergePeople', { ids: [A, B], conflictPriorityIndex: 0 })).status).toBe(200);
    expectMoved('contact');
  });
  it('moves custom-object links and records history, all or nothing', async () => {
    h.db.prepare("INSERT INTO custom_objects (id,workspace_id,object_key,label,plural_label,created_at,updated_at) VALUES ('co1',?,'job','Job','Jobs',?,?)").run(h.workspace, h.now, h.now);
    for (const id of [A, B]) h.db.prepare("INSERT INTO custom_records (id,workspace_id,object_key,data_json,created_at,updated_at) VALUES (?,?,'job','{\"name\":\"Roof\"}',?,?)").run(id, h.workspace, h.now, h.now);
    seedLinks('custom:job');
    const merge = () => gql('MergeJobs', 'mergeJobs', { ids: [A, B], conflictPriorityIndex: 0 });
    h.db.exec("CREATE TRIGGER fail_ledger BEFORE INSERT ON crm_event_outbox BEGIN SELECT RAISE(ABORT,'ledger down'); END");
    await merge().catch(() => null);
    expect(all('SELECT id FROM custom_records WHERE deleted_at IS NULL')).toHaveLength(2); expect(all('SELECT * FROM crm_file_links')).toHaveLength(3);
    h.db.exec('DROP TRIGGER fail_ledger');
    expect((await merge()).status).toBe(200);
    expectMoved('custom:job');
    expect(all("SELECT action,object_type AS t,object_id AS id FROM crm_event_outbox ORDER BY rowid")).toEqual([{ action: 'updated', t: 'job', id: A }, { action: 'deleted', t: 'job', id: B }]);
    expect(all('SELECT action FROM crm_audit_events')).toHaveLength(2);
  });
});

describe('review findings', () => {
  const customObject = () => h.db.prepare("INSERT INTO custom_objects (id,workspace_id,object_key,label,plural_label,created_at,updated_at) VALUES ('co1',?,'job','Job','Jobs',?,?)").run(h.workspace, h.now, h.now);
  const customRecord = (id: string) => h.db.prepare("INSERT INTO custom_records (id,workspace_id,object_key,data_json,created_at,updated_at) VALUES (?,?,'job','{\"name\":\"Roof\"}',?,?)").run(id, h.workspace, h.now, h.now);
  const events = () => all('SELECT action AS a, object_type AS t FROM crm_event_outbox ORDER BY rowid');

  it('keeps a live task link when the survivor once had the same task removed', async () => {
    person(A, 'Ana'); person(B, 'Ana');
    h.db.prepare("INSERT INTO crm_tasks (id,workspace_id,title,created_by,updated_by,created_at,updated_at) VALUES ('t1',?,'Call','u','u',?,?)").run(h.workspace, h.now, h.now);
    for (const [id, target, deleted] of [['l1', A, h.now], ['l2', B, null]] as const) h.db.prepare("INSERT INTO crm_task_targets VALUES (?,?,'t1','person',?,?,?,?)").run(id, h.workspace, target, h.now, h.now, deleted);
    expect((await gql('MergePeople', 'mergePeople', { ids: [A, B], conflictPriorityIndex: 0 })).status).toBe(200);
    expect(all('SELECT target_id AS t FROM crm_task_targets WHERE deleted_at IS NULL')).toEqual([{ t: A }]);
  });

  it('records history for custom-object and REST writes, and rolls back without it', async () => {
    customObject(); customRecord(A); person(B, 'Ana');
    h.db.prepare("INSERT INTO custom_fields (id,workspace_id,object_type,field_key,label,field_type,created_at) VALUES ('cf1',?,'job','name','Name','text',?)").run(h.workspace, h.now);
    h.db.exec("CREATE TRIGGER fail_ledger BEFORE INSERT ON crm_event_outbox BEGIN SELECT RAISE(ABORT,'ledger down'); END");
    const steps = [
      () => gql('UpdateOneJob', 'updateJob', { idToUpdate: A, input: { name: 'New' } }), () => gql('DeleteOneJob', 'deleteJob', { idToDelete: A }),
      () => gql('RestoreOneJob', 'restoreJob', { idToRestore: A }), () => gql('DestroyOneJob', 'destroyJob', { idToDestroy: A }),
      () => rest('PUT', `/api/crm/contacts/${B}`, 'owner', { firstName: 'Eva', lastName: 'Vega' }), () => rest('DELETE', `/api/crm/contacts/${B}`),
    ];
    const before = [all('SELECT * FROM custom_records'), all('SELECT * FROM contacts')];
    for (const index of [0, 1, 3, 4, 5]) await steps[index]().catch(() => null);
    expect([all('SELECT * FROM custom_records'), all('SELECT * FROM contacts')]).toEqual(before);
    h.db.exec('DROP TRIGGER fail_ledger');
    for (const step of steps) expect((await step()).status).toBe(200);
    expect(events()).toEqual([...['updated', 'deleted', 'restored', 'destroyed'].map(a => ({ a, t: 'job' })), { a: 'updated', t: 'contact' }, { a: 'destroyed', t: 'contact' }]);
    expect(all('SELECT id FROM crm_audit_events')).toHaveLength(6);
    expect((await gql('DestroyOneJob', 'destroyJob', { idToDestroy: A })).status).toBe(404);
    expect((await rest('DELETE', `/api/crm/contacts/${B}`)).status).toBe(404);
    expect(events()).toHaveLength(6);
  });

  it('hides a denied field under every name it is served as', async () => {
    customRole();
    const object = await objectId('opportunity');
    for (const name of ['company', 'amount']) h.db.prepare('INSERT INTO field_permissions VALUES (?,?,?,?,?,0,1,?)').run(`o-${name}`, h.workspace, ROLE, object, await fieldId(name, 'opportunity'), h.now);
    await denyField('name', 0, 1);
    h.db.prepare("INSERT INTO companies (id,workspace_id,name,created_at,updated_at) VALUES ('c1',?,'SecretCo',?,?)").run(h.workspace, h.now, h.now);
    for (const id of [A, B]) h.db.prepare("INSERT INTO opportunities (id,workspace_id,name,amount_cents,stage,company_id,created_at,updated_at) VALUES (?,?,'Deal',123456,'new','c1',?,?)").run(id, h.workspace, h.now, h.now);
    person(A, 'Hiddenfirst');
    const bodies = [
      await gql('MergeOpportunities', 'mergeOpportunities', { ids: [A, B], conflictPriorityIndex: 0, dryRun: true }, 'member'),
      await gql('FindManyOpportunities', 'opportunities', {}, 'member'), await gql('FindOnePerson', 'person', { objectRecordId: A }, 'member'),
    ];
    expect(bodies.map(body => body.status)).toEqual([200, 200, 200]);
    expect(JSON.stringify(bodies)).toContain('Deal');
    for (const secret of ['SecretCo', '"c1"', '1234', 'Hiddenfirst', 'Vega']) expect(JSON.stringify(bodies)).not.toContain(secret);
  });

  it('returns chat turns to their author only', async () => {
    h.db.prepare("INSERT INTO ai_chat_threads (id,workspace_id,created_by,created_at,updated_at) VALUES ('t1',?,'user:owner',?,?)").run(h.workspace, h.now, h.now);
    h.db.prepare("INSERT INTO ai_chat_messages (id,thread_id,workspace_id,role,content,created_at) VALUES ('m1','t1',?,'user','private question',?)").run(h.workspace, h.now);
    expect(JSON.stringify((await gql('GetAgentTurns', 'agentTurns', { threadId: 't1' })).body)).toContain('private question');
    expect(JSON.stringify((await gql('GetAgentTurns', 'agentTurns', { threadId: 't1' }, 'member')).body)).not.toContain('private question');
  });

  it('cannot reach a hidden file by attaching it to a visible record', async () => {
    customRole(); await onlyFirstName('Ana'); person(A, 'Ana'); person(B, 'Hidden');
    for (const id of ['hidden', 'fresh']) { objects.set(`k/${id}`, id); h.db.prepare("INSERT INTO crm_files (id,workspace_id,object_key,filename,content_type,bytes,created_at) VALUES (?,?,?,?,'image/png',1,?)").run(id, h.workspace, `k/${id}`, id, h.now); }
    h.db.prepare("INSERT INTO crm_file_links VALUES ('hidden',?,'contact',?,?)").run(h.workspace, B, h.now);
    const attach = (fileId: string) => gql('CreateOneAttachment', 'createAttachment', { input: { name: 'x', file: [{ fileId }], targetPersonId: A } }, 'member');
    expect((await attach('hidden')).status).toBe(400);
    expect((await rest('GET', '/api/crm/files/hidden', 'member')).status).toBe(404);
    // Nobody is on record as the uploader, and a custom role could not download it either.
    expect((await attach('fresh')).status).toBe(400);
    h.db.exec("UPDATE crm_files SET uploaded_by='user:member' WHERE id='fresh'");
    expect((await attach('fresh')).status).toBe(200);
  });

  it('rejects a malformed row policy instead of saving an empty one', async () => {
    customRole(); await onlyFirstName('Ana');
    for (const input of [{ predicates: 'garbage' }, { predicates: ['x', null] }, { predicates: [], predicateGroups: [null] }]) expect((await gql('UpsertRowLevelPermissionPredicates', 'upsertRowLevelPermissionPredicates', { input: { roleId: ROLE, objectMetadataId: await objectId(), ...input } })).status).toBe(400);
    expect(all('SELECT id FROM row_permission_predicates')).toEqual([{ id: 'p1' }]);
  });

  it('denies a custom object whose stored policy has groups but no rules', async () => {
    customRole(); customObject(); customRecord(A);
    expect((await gql('FindManyJobs', 'jobs', {}, 'member')).body.data.jobs.totalCount).toBe(1);
    h.db.prepare("INSERT INTO row_permission_groups VALUES ('g',?,?,'co1',NULL,'AND',0)").run(h.workspace, ROLE);
    expect((await gql('FindManyJobs', 'jobs', {}, 'member')).body.data.jobs.totalCount).toBe(0);
  });

  it('really resends a replayed event that had used up its attempts', async () => {
    person(A, 'Ana'); const sent: unknown[] = [];
    (h.env as { EVENTS_QUEUE?: unknown }).EVENTS_QUEUE = { send: async (message: unknown) => { sent.push(message); }, sendBatch: async () => { throw new Error('queue down'); } };
    await gql('UpdateOnePerson', 'updatePerson', { idToUpdate: A, input: { email: 'n@example.test' } });
    h.db.exec("UPDATE crm_event_outbox SET status='failed', attempts=10");
    const { id } = all('SELECT event_id AS id FROM crm_event_outbox')[0] as { id: string };
    await drainMutationOutbox(h.env); expect(sent).toHaveLength(0);
    expect((await rest('POST', `/api/crm/outbox/${id}/replay`)).status).toBe(200);
    await drainMutationOutbox(h.env);
    expect(sent).toMatchObject([{ eventId: id }]);
  });

  it('applies a denial of phone numbers and reverse relations from Settings', async () => {
    customRole(); await denyField('phones', 0, 0); await denyField('opportunities', 0, 1);
    person(A, 'Ana', null, JSON.stringify({ phones: { primaryPhoneNumber: '5550001', primaryPhoneCallingCode: '+1' }, phone: '+15550001' }));
    h.db.prepare("INSERT INTO opportunities (id,workspace_id,name,stage,point_of_contact_id,created_at,updated_at) VALUES ('o1',?,'SecretDeal','new',?,?,?)").run(h.workspace, A, h.now, h.now);
    const found = await gql('FindManyPeople', 'people', {}, 'member');
    expect(found.body.data.people.totalCount).toBe(1);
    expect(JSON.stringify(found.body)).not.toMatch(/555|SecretDeal/);
    expect((await gql('FindManyPeople', 'people', { filter: { phones: { primaryPhoneNumber: { like: '%555%' } } } }, 'member')).status).toBe(403);
    expect((await gql('UpdateOnePerson', 'updatePerson', { idToUpdate: A, input: { phones: { primaryPhoneNumber: '5559999', primaryPhoneCountryCode: 'US', primaryPhoneCallingCode: '+1' } } }, 'member')).status).toBe(403);
  });

  it('refuses an update of a trashed custom record and a policy without predicates', async () => {
    customObject(); customRecord(A); customRole(); await onlyFirstName('Ana');
    h.db.prepare('UPDATE custom_records SET deleted_at=?').run(h.now);
    expect((await gql('UpdateOneJob', 'updateJob', { idToUpdate: A, input: {} })).status).toBe(404);
    expect(events()).toEqual([]);
    expect((await gql('UpsertRowLevelPermissionPredicates', 'upsertRowLevelPermissionPredicates', { input: { roleId: ROLE, objectMetadataId: await objectId(), predicate: [] } })).status).toBe(400);
    expect(all('SELECT id FROM row_permission_predicates')).toHaveLength(1);
  });
});
