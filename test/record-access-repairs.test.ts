import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { compatibilityId } from '../src/compatibility-id';
import { handleD1Crm } from '../src/d1-crm';
import { handleGraphql } from '../src/graphql-compat';
import { crmHarness } from './helpers/crm-harness';

// Audit RA01, RA05, RA06, RA07: one policy decision for search, realtime, attachments and file links.
let h: ReturnType<typeof crmHarness>;
let objects: Map<string, string>;
beforeEach(() => {
  objects = new Map();
  h = crmHarness({ STORAGE: {
    get: async (key: string) => objects.has(key) ? { body: objects.get(key) } : null,
    put: async (key: string, body: BodyInit) => { const text = await new Response(body).text(); objects.set(key, text); return { size: text.length }; },
    delete: async (key: string) => { objects.delete(key); },
  } } as never);
});
afterEach(() => h.db.close());

const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', GONE = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const ROLE = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const gql = async (operationName: string, root: string, variables: Record<string, unknown>, role = 'member', selection = `${root} { id }`) => {
  const response = (await handleGraphql(new Request('https://crm.example.test/graphql', { method: 'POST', headers: h.headers(role), body: JSON.stringify({ operationName, variables, query: `${/^(Find|Search|Combined)/.test(operationName) ? 'query' : 'mutation'} ${operationName} { ${selection} }` }) }), h.env))!;
  return { status: response.status, body: await response.json() as Record<string, any> };
};
const rest = async (method: string, path: string, role = 'owner', body?: unknown, headers: Record<string, string> = {}) =>
  (await handleD1Crm(new Request(`https://crm.example.test${path}`, { method, headers: { ...h.headers(role), ...headers }, ...(body ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}) }), h.env))!;
const person = (id: string, first: string) => h.db.prepare('INSERT INTO contacts (id,workspace_id,first_name,last_name,created_at,updated_at) VALUES (?,?,?,?,?,?)').run(id, h.workspace, first, 'Vega', h.now, h.now);
const all = (sql: string, ...values: string[]) => h.db.prepare(sql).all(...values);
/** Gives the harness's member a custom role with every object right. */
const customRole = () => {
  h.db.prepare('INSERT INTO custom_roles VALUES (?,?,?,NULL,NULL,0,0,1,1,1,1,1,0,0,?,?)').run(ROLE, h.workspace, 'Scoped', h.now, h.now);
  h.db.prepare('INSERT INTO role_assignments VALUES (?,?,?,?,?)').run(h.workspace, 'user:member', ROLE, h.now, h.now);
};
const objectId = (name: string) => compatibilityId(`object:${h.workspace}:${name}`);
const fieldId = async (object: string, name: string) => compatibilityId(`field:${await objectId(object)}:${name}`);
const rights = async (object: string, read: number, update: number) => h.db.prepare('INSERT INTO object_permissions VALUES (?,?,?,?,?,?,?,?)').run(h.workspace, ROLE, await objectId(object), read, update, read, read, h.now);
const group = (id: string, object: string, parent: string | null = null, operator = 'AND') => h.db.prepare('INSERT INTO row_permission_groups VALUES (?,?,?,?,?,?,0)').run(id, h.workspace, ROLE, object, parent, operator);
const rule = (id: string, object: string, field: string, value: unknown, parent: string | null = null, operand = 'IS', sub: string | null = null) => h.db.prepare('INSERT INTO row_permission_predicates VALUES (?,?,?,?,?,?,?,?,NULL,NULL,?,0)').run(id, h.workspace, ROLE, object, field, operand, value === undefined ? null : JSON.stringify(value), sub, parent);
const onlyAna = async () => rule('ana', await objectId('person'), await fieldId('person', 'firstName'), 'Ana');
const jobs = () => {
  h.db.prepare("INSERT INTO custom_objects (id,workspace_id,object_key,label,plural_label,created_at,updated_at) VALUES ('co1',?,'job','Job','Jobs',?,?)").run(h.workspace, h.now, h.now);
  h.db.prepare("INSERT INTO custom_fields (id,workspace_id,object_type,field_key,label,field_type,created_at) VALUES ('cf1',?,'job','name','Name','text',?)").run(h.workspace, h.now);
  for (const [id, name] of [[A, 'Vega one'], [B, 'Vega two'], [GONE, 'Vega three']]) h.db.prepare("INSERT INTO custom_records (id,workspace_id,object_key,data_json,created_at,updated_at) VALUES (?,?,'job',?,?,?)").run(id, h.workspace, JSON.stringify({ name }), h.now, h.now);
};
const file = (id: string, uploadedBy: string | null = null) => { objects.set(`k/${id}`, id); h.db.prepare("INSERT INTO crm_files (id,workspace_id,object_key,filename,content_type,bytes,created_at) VALUES (?,?,?,?,'image/png',1,?)").run(id, h.workspace, `k/${id}`, `${id}.png`, h.now); if (uploadedBy) h.db.prepare('UPDATE crm_files SET uploaded_by=? WHERE id=?').run(uploadedBy, id); };
const attachmentRow = (id: string, fileId: string, targetId: string) => h.db.prepare("INSERT INTO crm_attachments (id,workspace_id,file_id,name,target_type,target_id,created_by,created_at,updated_at) VALUES (?,?,?,'x','person',?,'user:owner',?,?)").run(id, h.workspace, fileId, targetId, h.now, h.now);

describe('RA01 search uses the record policy compiler', () => {
  const searched = async (object: string) => ((await gql('Search', 'search', { searchInput: 'Vega', includedObjectNameSingulars: [object] })).body.data.search.edges as any[]).map(edge => edge.node.recordId).sort();
  const listed = async (plural: string) => ((await gql(`FindMany${plural}`, plural.toLowerCase(), {}, 'member', `${plural.toLowerCase()} { edges { node { id } } }`)).body.data[plural.toLowerCase()].edges as any[]).map(edge => edge.node.id).sort();
  const picked = async () => ((await gql('CombinedFindManyRecords', 'people', {}, 'member', 'people(filter: $filterPerson) { edges { node { id } } }')).body.data.people.edges as any[]).map(edge => edge.node.id).sort();

  it.each(['cycle', 'group without rules', 'rule in an unreachable group', 'missing field', 'list value'])('denies a malformed policy everywhere: %s', async kind => {
    customRole(); jobs(); person(A, 'Ana');
    for (const [object, field] of [['co1', 'cf1'], [await objectId('person'), await fieldId('person', 'firstName')]]) {
      const id = (name: string) => `${name}-${object}`;
      if (kind === 'missing field') rule(id('r'), object, 'no-such-field', 'x');
      else if (kind === 'list value') rule(id('r'), object, field, ['Ana']);
      else {
        group(id('g'), object);
        if (kind !== 'group without rules') { rule(id('r'), object, field, 'Ana', id('g')); h.db.prepare('UPDATE row_permission_groups SET parent_group_id=? WHERE id=?').run(id('g'), id('g')); }
        if (kind === 'rule in an unreachable group') rule(id('root'), object, field, object === 'co1' ? 'Vega one' : 'Ana');
      }
    }
    expect(await searched('job')).toEqual([]); expect(await listed('Jobs')).toEqual([]);
    expect(await searched('person')).toEqual([]); expect(await listed('People')).toEqual([]); expect(await picked()).toEqual([]);
  });
  it('agrees on a valid nested policy', async () => {
    customRole(); jobs(); person(A, 'Ana'); person(B, 'Bo'); person(GONE, 'Cy');
    const name = await fieldId('person', 'firstName'), people = await objectId('person');
    for (const [object, field, one, two] of [['co1', 'cf1', 'Vega one', 'Vega two'], [people, name, 'Ana', 'Bo']]) {
      group(`root-${object}`, object); group(`child-${object}`, object, `root-${object}`, 'OR');
      rule(`1-${object}`, object, field, one, `child-${object}`); rule(`2-${object}`, object, field, two, `child-${object}`);
    }
    for (const ids of [await searched('job'), await listed('Jobs'), await searched('person'), await listed('People'), await picked()]) expect(ids).toEqual([A, B]);
  });
});

describe('row rules mean the same for native and custom fields', () => {
  const fields: Record<string, string> = { name: 'text', size: 'number', price: 'currency', tags: 'multi_select', stage: 'select', parent: 'relation', day: 'date', seen: 'date_time', ok: 'boolean', owner: 'actor', words: 'array', place: 'address' };
  const deals: Record<string, Record<string, unknown>> = {
    d1: { name: 'Vega 100%_a', size: 5000, price: '5000.5', tags: ['A', 'B'], stage: 'won', parent: 'p1', day: '2026-01-01', seen: '2026-01-01T10:00:00.000Z', ok: true, owner: 'user:member', words: ['Red fox'], place: { addressCity: 'Reno', addressCountry: 'US' } },
    d2: { name: 'Vega Hidden', size: 50, price: { amountMicros: 50_000_000, currencyCode: 'USD' }, tags: ['C'], stage: 'lost', parent: 'p2', day: '2026-02-01', seen: '2026-02-01T10:00:00.000Z', ok: false, owner: { workspaceMemberId: 'm2', name: 'Bo' }, words: ['Blue'], place: { addressCity: 'Lima', addressCountry: 'PE' } },
    d3: { name: 'Vega none', tags: [] },
  };
  const setup = () => {
    customRole();
    h.db.prepare("INSERT INTO custom_objects (id,workspace_id,object_key,label,plural_label,created_at,updated_at) VALUES ('co2',?,'deal','Deal','Deals',?,?)").run(h.workspace, h.now, h.now);
    for (const [type, prefix] of [['deal', 'c'], ['company', 'n']]) for (const [key, kind] of Object.entries(fields)) if (type === 'deal' || key !== 'name') h.db.prepare('INSERT INTO custom_fields (id,workspace_id,object_type,field_key,label,field_type,created_at) VALUES (?,?,?,?,?,?,?)').run(`${prefix}-${key}`, h.workspace, type, key, key, kind, h.now);
    for (const [id, data] of Object.entries(deals)) {
      h.db.prepare("INSERT INTO custom_records (id,workspace_id,object_key,data_json,created_at,updated_at) VALUES (?,?,'deal',?,?,?)").run(id, h.workspace, JSON.stringify(data), h.now, h.now);
      h.db.prepare('INSERT INTO companies (id,workspace_id,name,custom_fields_json,created_at,updated_at) VALUES (?,?,?,?,?,?)').run(id, h.workspace, String(data.name), JSON.stringify(data), h.now, h.now);
    }
  };
  const ids = async (op: string, plural: string) => ((await gql(op, plural, {}, 'member', `${plural} { edges { node { id } } }`)).body.data[plural].edges as any[]).map(edge => edge.node.id).sort();
  const found = async (object: string) => ((await gql('Search', 'search', { searchInput: 'Vega', includedObjectNameSingulars: [object] })).body.data.search.edges as any[]).map(edge => edge.node.recordId).sort();
  type Rule = [field: string, operand: string, value?: unknown, sub?: string | null, parent?: string | null];
  const target = async (object: 'deal' | 'company', field: string) => object === 'deal' ? ['co2', `c-${field}`] : [await objectId('company'), field === 'name' ? await fieldId('company', 'name') : `n-${field}`];
  const visible = async (rules: Rule[], groups: [string, string | null, string][] = []) => {
    const seen: string[][] = [];
    for (const object of ['deal', 'company'] as const) {
      const [id] = await target(object, 'name');
      for (const [name, parent, operator] of groups) group(`${object}-${name}`, id, parent && `${object}-${parent}`, operator);
      for (const [index, [field, operand, value, sub, parent]] of rules.entries()) rule(`${object}-${index}`, id, (await target(object, field))[1], value, parent ? `${object}-${parent}` : null, operand, sub ?? null);
      seen.push(object === 'deal' ? await ids('FindManyDeals', 'deals') : await ids('FindManyCompanies', 'companies'), await found(object));
    }
    h.db.exec('DELETE FROM row_permission_predicates; DELETE FROM row_permission_groups');
    for (const other of seen) expect(other, JSON.stringify(rules)).toEqual(seen[0]);
    return seen[0];
  };

  it('evaluates the values the role editor stores', async () => {
    setup();
    const cases: [Rule, string[]][] = [
      [['name', 'CONTAINS', 'hidden'], ['d2']], [['name', 'DOES_NOT_CONTAIN', 'Hidden'], ['d1', 'd3']], [['name', 'CONTAINS', '0%_A'], ['d1']], [['name', 'CONTAINS', 'V%a'], []],
      [['name', 'CONTAINS', `Vega ${'x'.repeat(200)}`], []], [['name', 'DOES_NOT_CONTAIN', `Vega ${'x'.repeat(200)}`], ['d1', 'd2', 'd3']],
      [['size', 'LESS_THAN_OR_EQUAL', '100'], ['d2']], [['size', 'GREATER_THAN_OR_EQUAL', '100'], ['d1']], [['size', 'IS', 50], ['d2']], [['size', 'IS_NOT', '50'], ['d1']],
      [['price', 'LESS_THAN_OR_EQUAL', '100', 'amountMicros'], ['d2']], [['price', 'GREATER_THAN_OR_EQUAL', '100'], ['d1']], [['price', 'IS', '["USD"]', 'currencyCode'], ['d2']],
      [['tags', 'CONTAINS', '["B","C"]'], ['d1', 'd2']], [['tags', 'CONTAINS', ['B']], ['d1']], [['tags', 'DOES_NOT_CONTAIN', '["B","X"]'], ['d2', 'd3']], [['tags', 'CONTAINS', '["","C"]'], ['d2', 'd3']], [['tags', 'IS_EMPTY', ''], ['d3']],
      [['stage', 'IS', '["won","x"]'], ['d1']], [['stage', 'IS', 'won'], ['d1']], [['stage', 'IS_NOT', '["won"]'], ['d2']], [['stage', 'IS', '[""]'], ['d3']],
      [['parent', 'IS', '{"isCurrentWorkspaceMemberSelected":false,"selectedRecordIds":["p1","p9"]}'], ['d1']], [['parent', 'IS_NOT', '["p1"]'], ['d2']],
      [['owner', 'IS', '{"isCurrentWorkspaceMemberSelected":true,"selectedRecordIds":[]}', 'workspaceMemberId'], ['d1']], [['owner', 'IS', '["m2"]', 'workspaceMemberId'], ['d2']], [['owner', 'CONTAINS', 'bo', 'name'], ['d2']],
      [['day', 'IS', '2026-01-01'], ['d1']], [['day', 'IS_BEFORE', '2026-02-01'], ['d1']], [['day', 'IS_AFTER', '2026-02-01'], ['d2']], [['day', 'IS_IN_FUTURE', ''], []],
      [['seen', 'IS', '2026-02-01'], ['d2']], [['seen', 'IS_BEFORE', '2026-01-01T11:00:00Z'], ['d1']], [['ok', 'IS', 'false'], ['d2']], [['ok', 'IS', true], ['d1']],
      [['words', 'CONTAINS', 'red'], ['d1']], [['place', 'CONTAINS', 'lim'], ['d2']], [['place', 'CONTAINS', 'addressCity'], []], [['place', 'CONTAINS', '["US"]', 'addressCountry'], ['d1']],
    ];
    for (const [one, expected] of cases) expect(await visible([one]), JSON.stringify(one)).toEqual(expected);
  });
  it('denies the whole policy when a rule has a value its operator or field cannot use', async () => {
    setup();
    const broken: Rule[] = [
      ['name', 'CONTAINS', []], ['name', 'CONTAINS', ''], ['name', 'CONTAINS'], ['name', 'DOES_NOT_CONTAIN', ['Vega', 'Hidden']], ['name', 'IS_NOT', { a: 1 }], ['name', 'IS_NOT'], ['name', 'IS_EMPTY', '', 'x'], ['name', 'NO_SUCH', 'x'],
      ['size', 'LESS_THAN_OR_EQUAL', 'many'], ['size', 'IS_NOT', ['5']], ['size', 'CONTAINS', '5'], ['size', 'IS_NOT', '5', 'x'], ['tags', 'DOES_NOT_CONTAIN', '[]'], ['tags', 'IS_NOT', '["A"]'], ['tags', 'DOES_NOT_CONTAIN', [1]],
      ['stage', 'IS_NOT', '[]'], ['stage', 'IS_NOT', '{"a":1}'], ['parent', 'IS_NOT', '{"selectedRecordIds":[]}'], ['parent', 'IS_NOT', '["{{x}}"]'], ['day', 'IS_NOT', 'soon'], ['day', 'IS_AFTER', '2026-02-31'], ['day', 'IS_RELATIVE', 'THIS_1_DAY'], ['ok', 'IS_NOT', 'maybe'], ['place', 'IS_EMPTY', '', 'adressCity'],
    ];
    for (const one of broken) {
      expect(await visible([one]), JSON.stringify(one)).toEqual([]);
      const nested = [...one]; nested[3] ??= null; nested[4] = 'in';
      expect(await visible([nested as unknown as Rule, ['name', 'CONTAINS', 'Vega', null, 'in']], [['out', null, 'AND'], ['in', 'out', 'OR']]), JSON.stringify(one)).toEqual([]);
    }
  });
  it('denies a damaged list or a placeholder, and negative text that could be one', async () => {
    setup();
    const refused: Rule[] = [
      ...['["won"', '[won,lost]', '{"a"', '{{x}}'].flatMap((value): Rule[] => [['stage', 'IS', value], ['stage', 'IS_NOT', value], ['tags', 'CONTAINS', value], ['tags', 'DOES_NOT_CONTAIN', value], ['parent', 'IS_NOT', value]]),
      ...['["a"]', '{"a":1}', 'a {{x}} b', '  '].flatMap((value): Rule[] => [['name', 'CONTAINS', value], ['name', 'DOES_NOT_CONTAIN', value], ['name', 'IS_NOT', value], ['words', 'CONTAINS', value], ['words', 'DOES_NOT_CONTAIN', value]]),
      ...['["a"', '[VIP] x', '{x'].flatMap((value): Rule[] => [['name', 'DOES_NOT_CONTAIN', value], ['name', 'IS_NOT', value], ['words', 'DOES_NOT_CONTAIN', value]]),
    ];
    for (const one of refused) expect(await visible([one]), JSON.stringify(one)).toEqual([]);
    // Looking for such text is harmless, so it stays possible.
    for (const table of ['companies', 'custom_records']) h.db.exec(table === 'companies' ? "UPDATE companies SET name='[VIP] Vega' WHERE id='d1'" : "UPDATE custom_records SET data_json=json_set(data_json,'$.name','[VIP] Vega') WHERE id='d1'");
    expect(await visible([['name', 'CONTAINS', '[vip] v']])).toEqual(['d1']);
    const save = async (operand: string, value: string, field = 'c-name') => (await gql('UpsertRowLevelPermissionPredicates', 'x', { input: { roleId: ROLE, objectMetadataId: 'co2', predicates: [{ fieldMetadataId: field, operand, value }], predicateGroups: [] } }, 'owner'));
    expect((await save('DOES_NOT_CONTAIN', '[VIP] x')).body.errors[0].message).toMatch(/excludes text cannot start with "\[" or "\{"/);
    expect((await save('CONTAINS', '["a"]')).body.errors[0].message).toMatch(/plain text/); expect((await save('IS_NOT', '["won"', 'c-stage')).body.errors[0].message).toMatch(/damaged/);
    expect((await save('CONTAINS', '[VIP] x')).status).toBe(200);
  });
  it('refuses a choice the field does not have, and a "Me" flag that is not true or false', async () => {
    setup(); const save = (field: string, operand: string, value: unknown) => gql('UpsertRowLevelPermissionPredicates', 'x', { input: { roleId: ROLE, objectMetadataId: 'co2', predicates: [{ fieldMetadataId: field, operand, value }], predicateGroups: [] } }, 'owner');
    // Without stored options any choice is accepted.
    expect(await visible([['stage', 'IS', ['won', 'other']]])).toEqual(await visible([['stage', 'IS', 'won']])); expect(await visible([['stage', 'IS', 'won']])).not.toEqual([]);
    const won = await visible([['stage', 'IS', 'won']]), tagged = await visible([['tags', 'CONTAINS', ['B']]]), blank = await visible([['stage', 'IS', ['']]]);
    h.db.exec(`UPDATE custom_fields SET options_json='["won","lost"]' WHERE field_key='stage'; UPDATE custom_fields SET options_json='[{"value":"A","label":"First"},{"value":"B","label":"Second"},{"value":"C","label":"Third"}]' WHERE field_key='tags'`);
    expect(await visible([['stage', 'IS', 'won']])).toEqual(won); expect(await visible([['tags', 'CONTAINS', ['B']]])).toEqual(tagged); expect(await visible([['stage', 'IS', ['']]])).toEqual(blank);
    for (const [field, operand] of [['stage', 'IS'], ['stage', 'IS_NOT'], ['tags', 'CONTAINS'], ['tags', 'DOES_NOT_CONTAIN']] as const) for (const value of ['A"]', 'gone', ['won', 'A', 'gone'], 'First']) {
      expect(await visible([[field, operand, value]]), `${field} ${operand} ${value}`).toEqual([]); expect((await save(`c-${field}`, operand, value)).status).toBe(400);
    }
    expect((await save('c-stage', 'IS_NOT', ['won', 'gone'])).body.errors[0].message).toContain('"gone" is not, or is no longer, an option of stage');
    for (const flag of ['true', 1, null]) for (const key of ['isCurrentWorkspaceMemberSelected', 'isCurrentRecordSelected']) {
      const value = JSON.stringify({ [key]: flag, selectedRecordIds: ['m2'] });
      for (const operand of ['IS', 'IS_NOT']) expect(await visible([['owner', operand, value, 'workspaceMemberId']])).toEqual([]);
      expect((await save('c-owner', 'IS_NOT', value)).body.errors[0].message).toContain(`${key} must be true or false`);
    }
  });
  it('checks a choice without stored options against the built-in list, or refuses pieces of a list', async () => {
    customRole(); const opportunity = await objectId('opportunity'), activity = await objectId('activity'), stage = await fieldId('opportunity', 'stage'), type = await fieldId('activity', 'type');
    h.db.prepare("INSERT INTO opportunities (id,workspace_id,name,stage,created_at,updated_at) VALUES ('o1',?,'Vega','won',?,?)").run(h.workspace, h.now, h.now);
    h.db.prepare("INSERT INTO activities (id,workspace_id,type,title,created_at,updated_at) VALUES ('a1',?,'call','Vega',?,?)").run(h.workspace, h.now, h.now);
    const check = async (object: string, field: string, plural: string, operand: string, value: unknown) => {
      rule('one', object, field, value, null, operand); const seen = await ids(`FindMany${plural}`, plural.toLowerCase()); h.db.exec('DELETE FROM row_permission_predicates');
      const saved = await gql('UpsertRowLevelPermissionPredicates', 'x', { input: { roleId: ROLE, objectMetadataId: object, predicates: [{ fieldMetadataId: field, operand, value }], predicateGroups: [] } }, 'owner'); h.db.exec('DELETE FROM row_permission_predicates');
      return [seen, saved.status, saved.body.errors?.[0].message];
    };
    expect(await check(opportunity, stage, 'Opportunities', 'IS_NOT', ['lost'])).toEqual([['o1'], 200, undefined]); expect(await check(activity, type, 'Activities', 'IS', ['call'])).toEqual([['a1'], 200, undefined]);
    for (const value of ['lost"]', ['lost', 'closed']]) for (const operand of ['IS', 'IS_NOT']) expect(await check(opportunity, stage, 'Opportunities', operand, value)).toEqual([[], 400, expect.stringMatching(/^Opportunities: .*an option of stage/)]);
    expect(await check(activity, type, 'Activities', 'IS_NOT', 'call"]')).toEqual([[], 400, expect.stringMatching(/an option of type/)]);
    h.db.exec('DELETE FROM opportunities; DELETE FROM activities; DELETE FROM role_assignments; DELETE FROM custom_roles'); setup();
    for (const value of ['A"]', 'A]', '"A', 'A}', ['won', 'x{']]) for (const [field, operand, sub] of [['stage', 'IS'], ['stage', 'IS_NOT'], ['tags', 'CONTAINS'], ['tags', 'DOES_NOT_CONTAIN'], ['owner', 'IS_NOT', 'source'], ['parent', 'IS_NOT']] as const) expect(await visible([[field, operand, value, sub]]), `${field} ${operand} ${value}`).toEqual([]);
    const saved = await gql('UpsertRowLevelPermissionPredicates', 'x', { input: { roleId: ROLE, objectMetadataId: 'co2', predicates: [{ fieldMetadataId: 'c-stage', operand: 'IS_NOT', value: 'A"]' }], predicateGroups: [] } }, 'owner'); expect(saved.status).toBe(400); expect(saved.body.errors[0].message).toMatch(/damaged list/);
  });
  it('accepts "Me" only as the member itself, on a field that holds members', async () => {
    setup(); h.db.exec("UPDATE custom_fields SET settings_json='{\"targetObjectKey\":\"company\"}' WHERE field_key='parent'");
    h.db.prepare("INSERT INTO custom_fields (id,workspace_id,object_type,field_key,label,field_type,settings_json,created_at) VALUES ('c-lead',?,'deal','lead','Lead','relation','{\"targetObjectKey\":\"workspaceMember\"}',?)").run(h.workspace, h.now);
    const me = await compatibilityId(`member:${h.workspace}:user:member`); h.db.prepare("UPDATE custom_records SET data_json=json_set(data_json,'$.lead',?) WHERE id=?").run(me, 'd1'); h.db.prepare("UPDATE custom_records SET data_json=json_set(data_json,'$.lead','someone') WHERE id='d2'").run();
    const id = await fieldId('workspaceMember', 'id'), mine = '{"isCurrentWorkspaceMemberSelected":true,"selectedRecordIds":[]}';
    const check = async (field: string, operand: string, member: string | null, value: unknown = null, part: string | null = null) => {
      rule('me', 'co2', field, value, null, operand); h.db.prepare('UPDATE row_permission_predicates SET workspace_member_field_metadata_id=?,workspace_member_sub_field_name=?').run(member, part);
      const seen = await found('deal'); expect(await ids('FindManyDeals', 'deals')).toEqual(seen); h.db.exec('DELETE FROM row_permission_predicates');
      const saved = await gql('UpsertRowLevelPermissionPredicates', 'x', { input: { roleId: ROLE, objectMetadataId: 'co2', predicates: [{ fieldMetadataId: field, operand, value, workspaceMemberFieldMetadataId: member, workspaceMemberSubFieldName: part }], predicateGroups: [] } }, 'owner');
      h.db.exec('DELETE FROM row_permission_predicates'); return [seen, saved.status, saved.body.errors?.[0].message];
    };
    for (const [field, operand, expected] of [['c-owner', 'IS', ['d1']], ['c-owner', 'IS_NOT', ['d2']], ['c-lead', 'IS', ['d1']], ['c-lead', 'IS_NOT', ['d2']]] as const) expect(await check(field, operand, id), field).toEqual([expected, 200, undefined]);
    expect(await check('c-lead', 'IS', null, mine)).toEqual([['d1'], 200, undefined]);
    for (const name of ['userEmail', 'name', 'userId', 'locale']) for (const [field, operand] of [['c-name', 'IS_NOT'], ['c-name', 'DOES_NOT_CONTAIN'], ['c-owner', 'IS_NOT'], ['c-owner', 'IS']]) expect(await check(field, operand, await fieldId('workspaceMember', name), null, name === 'name' ? 'firstName' : null)).toEqual([[], 400, expect.stringMatching(/"Me"/)]);
    for (const [field, operand] of [['c-name', 'IS_NOT'], ['c-name', 'DOES_NOT_CONTAIN'], ['c-parent', 'IS_NOT'], ['c-stage', 'IS_NOT']]) expect(await check(field, operand, id), field).toEqual([[], 400, expect.stringMatching(/"Me"/)]);
    expect(await check('c-parent', 'IS_NOT', null, mine)).toEqual([[], 400, expect.stringMatching(/"Me"/)]);
  });
  it('refuses rules for record types that do not enforce them, but not a role that already has some', async () => {
    setup(); const save = (objectMetadataId: string, predicates: unknown[]) => gql('UpsertRowLevelPermissionPredicates', 'x', { input: { roleId: ROLE, objectMetadataId, predicates, predicateGroups: [] } }, 'owner');
    const ruleIds = () => all('SELECT id FROM row_permission_predicates ORDER BY id').map(row => row.id);
    for (const object of ['task', 'note', 'attachment']) { const refused = await save(await objectId(object), [{ fieldMetadataId: 'f', operand: 'IS', value: 'x' }]); expect(refused.status).toBe(400); expect(refused.body.errors[0].message).toMatch(/not supported for this record type yet/); }
    const task = await objectId('task'); rule('t1', task, 'f', 'x'); rule('t2', task, 'f', 'y'); const old = [['t1', 'x'], ['t2', 'y']].map(([id, value]) => ({ id, fieldMetadataId: 'f', operand: 'IS', value }));
    // The editor saves every object of the role when one changes.
    expect((await save(task, old)).status).toBe(200); expect((await save('co2', [{ id: 'd', fieldMetadataId: 'c-name', operand: 'CONTAINS', value: 'Vega' }])).status).toBe(200); expect(ruleIds()).toEqual(['d', 't1', 't2']);
    expect((await save(task, [{ ...old[0], value: 'z' }])).status).toBe(400); expect((await save(task, [old[0]])).status).toBe(200); expect(ruleIds()).toEqual(['d', 't1']);
    expect((await save(task, [])).status).toBe(200); expect(ruleIds()).toEqual(['d']);
  });
  it('lets a role keep a stored policy that is no longer valid while another object is edited', async () => {
    customRole(); person(A, 'Ana'); person(B, 'Bo');
    const company = await objectId('company'), people = await objectId('person'), name = await fieldId('company', 'name'), first = await fieldId('person', 'firstName');
    group('g', company, null, 'OR'); rule('c1', company, name, '["a"]', 'g', 'DOES_NOT_CONTAIN'); rule('c2', company, name, 'x', 'g'); group('empty', company, 'g'); h.db.prepare("INSERT INTO companies (id,workspace_id,name,created_at,updated_at) VALUES ('k',?,'x',?,?)").run(h.workspace, h.now, h.now);
    const save = (objectMetadataId: string, predicates: unknown[], predicateGroups: unknown[] = [], extra = {}) => gql('UpsertRowLevelPermissionPredicates', 'upsertRowLevelPermissionPredicates', { input: { roleId: ROLE, objectMetadataId, predicates, predicateGroups, ...extra } }, 'owner');
    const stored = () => [all('SELECT * FROM row_permission_groups WHERE object_metadata_id=? ORDER BY id', company), all('SELECT * FROM row_permission_predicates WHERE object_metadata_id=? ORDER BY id', company)], before = stored();
    const old = (groupId: string) => [{ id: 'n2', fieldMetadataId: name, operand: 'IS', value: 'x', rowLevelPermissionPredicateGroupId: groupId }, { id: 'n1', fieldMetadataId: name, operand: 'DOES_NOT_CONTAIN', value: '["a"]', rowLevelPermissionPredicateGroupId: groupId }];
    const either = { id: 'new', logicalOperator: 'OR' };
    const kept = await save(company, old('new'), [either]); expect(kept.status).toBe(200); expect(kept.body.data.upsertRowLevelPermissionPredicates.predicates.map((row: any) => row.id).sort()).toEqual(['c1', 'c2']); expect(stored()).toEqual(before);
    expect((await save(people, [{ fieldMetadataId: first, operand: 'IS', value: 'Ana' }])).status).toBe(200);
    expect((await gql('FindManyPeople', 'people', {}, 'member', 'people { edges { node { id } } }')).body.data.people.edges).toHaveLength(1);
    expect((await gql('FindManyCompanies', 'companies', {}, 'member', 'companies { edges { node { id } } }')).body.data.companies.edges).toEqual([]);
    // Nor does a JSON round trip change a policy.
    h.db.prepare("UPDATE row_permission_predicates SET value_json='{\"a\":1,\"b\":{\"c\":null,\"d\":[2]}}' WHERE id='c1'").run();
    expect((await save(company, [old('new')[0], { ...old('new')[1], value: { b: { d: [2] }, a: 1 } }], [either])).status).toBe(200);
    expect((await save(company, [old('new')[0], { ...old('new')[1], value: { b: { d: [3] }, a: 1 } }], [either])).status).toBe(400);
    h.db.prepare("UPDATE row_permission_predicates SET value_json=? WHERE id='c1'").run(JSON.stringify('["a"]')); expect(stored()).toEqual(before);
    // Anything but the same policy is judged as new, removing one of its rules included.
    for (const [rules, groups] of [[old('new'), [{ ...either, logicalOperator: 'AND' }]], [[old('new')[1]], [either]], [[{ ...old('new')[0], value: 'y' }, old('new')[1]], [either]]]) expect((await save(company, rules, groups)).status).toBe(400);
    expect(stored()).toEqual(before);
    expect((await save(company, [])).status).toBe(200); expect(stored()).toEqual([[], []]);
    // A loop, which no save could create today, must not block the role either.
    group('l', company); rule('r', company, name, 'x', 'l'); h.db.exec("UPDATE row_permission_groups SET parent_group_id='l' WHERE id='l'");
    expect((await save(company, [{ id: 'r', fieldMetadataId: name, operand: 'IS', value: 'x', rowLevelPermissionPredicateGroupId: 'l' }], [{ id: 'l', logicalOperator: 'AND', parentRowLevelPermissionPredicateGroupId: 'l' }])).status).toBe(200);
  });
  it('names the object in a refusal the web client can show, and can check without saving', async () => {
    setup(); rule('keep', 'co2', 'c-name', 'Vega', null, 'CONTAINS'); const before = all('SELECT * FROM row_permission_predicates');
    const save = async (objectMetadataId: string, predicates: unknown[], validateOnly = false) => (await handleGraphql(new Request('https://crm.example.test/graphql', { method: 'POST', headers: h.headers('owner'), body: JSON.stringify({ operationName: 'UpsertRowLevelPermissionPredicates', query: 'mutation UpsertRowLevelPermissionPredicates { x }', variables: { input: { roleId: ROLE, objectMetadataId, predicates, predicateGroups: [], validateOnly } } }) }), h.env))!;
    const bad = [{ fieldMetadataId: 'c-stage', operand: 'IS', value: '["won"' }];
    for (const [object, rules, only, text] of [['co2', bad, false, /^Deals: .*damaged\. Other permission changes from the same save may already be applied\.$/], ['co2', bad, true, /^Deals: .*damaged\. Nothing was saved\.$/], [await objectId('task'), bad, false, /^Tasks: .*not supported/], [await objectId('workflow'), bad, false, /^Workflows: .*not supported/]] as const) {
      const response = await save(object, rules as never, only); expect(response.status).toBe(400); expect(response.headers.get('content-type')).toBe('application/graphql-response+json');
      const [error] = (await response.json() as any).errors; expect(error.message).toMatch(text); expect(error.extensions.userFriendlyMessage).toBe(error.message);
    }
    for (const rules of ['x', [1], Array(101).fill({}), [{ ...bad[0], rowLevelPermissionPredicateGroupId: 'gone' }]]) { const response = await save('co2', rules as never); expect(response.status).toBe(400); expect((await response.json() as any).errors[0].message).toMatch(/^Deals: .*may already be applied\.$/); }
    for (const rules of [[], [{ fieldMetadataId: 'c-name', operand: 'IS', value: 'Vega' }]]) expect((await save('co2', rules, true)).status).toBe(200);
    expect(all('SELECT * FROM row_permission_predicates')).toEqual(before);
  });
  it('checks the rules of a role that does not exist yet, and writes nothing', async () => {
    setup(); const check = (predicates: unknown[], roleId = 'new-role', validateOnly = true, role = 'owner') => gql('UpsertRowLevelPermissionPredicates', 'x', { input: { roleId, objectMetadataId: 'co2', predicates, predicateGroups: [], validateOnly } }, role);
    const good = [{ id: 'n', fieldMetadataId: 'c-name', operand: 'IS', value: 'Vega' }], bad = [{ ...good[0], value: '["a"]' }];
    expect((await check(good)).status).toBe(200); expect((await check(bad)).body.errors[0].message).toMatch(/^Deals: .*Nothing was saved\.$/);
    expect((await check(good, 'new-role', false)).body.errors[0].message).toBe('Custom role not found'); expect((await check(good, 'owner')).status).toBe(400); expect((await check(good, '')).status).toBe(400);
    expect((await check(good, 'new-role', true, 'member')).status).toBe(403);
    expect(all('SELECT id FROM row_permission_predicates')).toEqual([]); expect(all('SELECT id FROM custom_roles')).toHaveLength(1);
  });
  it.each([true, false])('refuses a rule or group ID that is repeated or used elsewhere (check only: %s)', async validateOnly => {
    setup(); const company = await objectId('company'); group('g1', company); rule('r1', company, await fieldId('company', 'name'), 'x', 'g1'); rule('own', 'co2', 'c-name', 'Vega');
    const before = all('SELECT id FROM row_permission_predicates ORDER BY id');
    const save = async (ids: string[], groupId?: string) => gql('UpsertRowLevelPermissionPredicates', 'x', { input: { roleId: ROLE, objectMetadataId: 'co2', validateOnly, predicates: ids.map(id => ({ id, fieldMetadataId: 'c-name', operand: 'IS', value: 'Vega', rowLevelPermissionPredicateGroupId: groupId })), predicateGroups: groupId ? [{ id: groupId, logicalOperator: 'AND' }] : [] } }, 'owner');
    for (const refused of [await save(['a', 'a']), await save(['r1']), await save(['a'], 'g1')]) { expect(refused.status).toBe(400); expect(refused.body.errors[0].message).toMatch(/^Deals: a rule or group ID is repeated or already used/); }
    expect(all('SELECT id FROM row_permission_predicates ORDER BY id')).toEqual(before);
    expect((await save(['own', 'a'], 'g2')).status).toBe(200);
  });
  it('says clearly that a role name is taken or the role exists', async () => {
    customRole(); const create = (id: string, label: string) => gql('CreateOneRole', 'x', { createRoleInput: { id, label } }, 'owner');
    expect((await create('r2', 'Scoped')).body.errors[0].extensions.userFriendlyMessage).toMatch(/^A role named "Scoped" already exists/);
    expect((await create('r2', 'Other')).status).toBe(200); expect((await create('r2', 'Third')).body.errors[0].message).toMatch(/^This role was already created/);
    const renamed = await gql('UpdateOneRole', 'x', { updateRoleInput: { id: 'r2', update: { label: 'Scoped' } } }, 'owner'); expect(renamed.status).toBe(400); expect(renamed.body.errors[0].message).toMatch(/already exists/);
  });
  it('names the role and the object when a policy runs into a D1 time limit, and fails the request', async () => {
    setup(); rule('r', 'co2', 'c-name', 'Vega', null, 'CONTAINS'); const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const prepare = h.env.CRM_DB!.prepare; h.env.CRM_DB!.prepare = ((sql: string) => { if (/tsRank/.test(sql) && /FROM custom_records/.test(sql)) throw new Error('D1_ERROR: D1 DB exceeded its CPU time limit and was reset.'); return prepare(sql); }) as never;
    await expect(gql('Search', 'search', { searchInput: 'Vega' })).rejects.toThrow(/CPU time limit/);
    expect(log).toHaveBeenCalledWith(expect.stringMatching(/time limit/), expect.objectContaining({ role: `custom:${ROLE}`, objectType: 'deal' })); log.mockRestore();
  });
  it('compares an opportunity amount in currency units', async () => {
    customRole(); const object = await objectId('opportunity');
    for (const [id, cents] of [['o1', 5000], ['o2', 500000]] as const) h.db.prepare("INSERT INTO opportunities (id,workspace_id,name,amount_cents,stage,created_at,updated_at) VALUES (?,?,'Vega',?,'won',?,?)").run(id, h.workspace, cents, h.now, h.now);
    rule('a', object, await fieldId('opportunity', 'amount'), '100', null, 'LESS_THAN_OR_EQUAL');
    expect(await found('opportunity')).toEqual(['o1']);
  });
  it('evaluates a policy of 100 rules within the limits of D1', async () => {
    setup(); const rules = Array.from({ length: 100 }, (_, index): Rule => ['name', 'DOES_NOT_CONTAIN', index ? `nothing ${index} ${'y'.repeat(60)}` : 'Hidden']);
    const prepare = h.env.CRM_DB!.prepare; let most = 0;
    h.env.CRM_DB!.prepare = ((sql: string) => { const statement = prepare(sql); return { ...statement, bind: (...values: unknown[]) => { most = Math.max(most, values.length); return statement.bind(...values); } }; }) as never;
    expect(await visible(rules)).toEqual(['d1', 'd3']); expect(most).toBeLessThan(100);
  });
  it('refuses an invalid rule on save, and still lets a broken policy be replaced', async () => {
    setup(); const save = (predicates: unknown[], objectMetadataId = 'co2') => gql('UpsertRowLevelPermissionPredicates', 'upsertRowLevelPermissionPredicates', { input: { roleId: ROLE, objectMetadataId, predicates, predicateGroups: [] } }, 'owner');
    rule('old', 'co2', 'c-name', ['Ana'], null, 'DOES_NOT_CONTAIN');
    const people = await objectId('person'), first = await fieldId('person', 'firstName');
    for (const [object, predicate, message] of [
      ['co2', { fieldMetadataId: 'c-size', operand: 'IS', value: 'many' }, /"size".*number/], ['co2', { fieldMetadataId: 'c-name', operand: 'CONTAINS', value: null }, /"name".*text/], ['co2', { fieldMetadataId: 'nope', operand: 'IS', value: 'x' }, /field/],
      [people, { fieldMetadataId: first, operand: 'IS', value: 'Ana', subFieldName: 'x' }, /"firstName".*part/],
    ] as const) { const refused = await save([predicate], object); expect(refused.status).toBe(400); expect(refused.body.errors[0].message).toMatch(message); }
    expect(all('SELECT id FROM row_permission_predicates')).toEqual([{ id: 'old' }]);
    expect((await save([{ fieldMetadataId: 'c-tags', operand: 'CONTAINS', value: '["A"]' }])).status).toBe(200); expect(await found('deal')).toEqual(['d1']);
    expect((await save([{ fieldMetadataId: 'c-owner', operand: 'IS', value: null, workspaceMemberFieldMetadataId: await fieldId('workspaceMember', 'id') }])).status).toBe(200); expect(await found('deal')).toEqual(['d1']);
    expect((await save([])).status).toBe(200); expect(await found('deal')).toEqual(['d1', 'd2', 'd3']);
  });
  it('searches for text longer than a D1 pattern, and treats % and _ as text', async () => {
    setup(); const long = `Vega ${'long title '.repeat(8)}`; h.db.prepare("UPDATE companies SET name=? WHERE id='d3'").run(long);
    const prepare = h.env.CRM_DB!.prepare; const sent: string[] = []; h.env.CRM_DB!.prepare = ((sql: string) => { sent.push(sql); return prepare(sql); }) as never;
    const search = async (searchInput: string) => ((await gql('Search', 'search', { searchInput })).body.data.search.edges as any[]).map(edge => edge.node.recordId).sort();
    expect(await search(long)).toEqual(['d3']); expect(await search('100%_A')).toEqual(['d1', 'd1']); expect(await search('V%a')).toEqual([]);
    expect(sent.filter(sql => /tsRank/.test(sql) && /\bLIKE\b/.test(sql))).toEqual([]);
  });
  it('ignores case in search and in CONTAINS rules exactly as LIKE did, accented names included', async () => {
    setup(); const names = { d1: 'José Peña Vega', d2: 'MARÍA LÓPEZ VEGA', d3: 'Zoë vega' };
    for (const [id, name] of Object.entries(names)) { h.db.prepare('UPDATE companies SET name=? WHERE id=?').run(name, id); h.db.prepare("UPDATE custom_records SET data_json=json_set(data_json,'$.name',?) WHERE id=?").run(name, id); }
    const like = (text: string) => all('SELECT id FROM companies WHERE name LIKE ? ORDER BY id', `%${text}%`).map(row => row.id);
    for (const [text, expected] of [['JOSé', ['d1']], ['josé peña', ['d1']], ['PEñA', ['d1']], ['marÍa lÓpez', ['d2']], ['ZOë', ['d3']], ['vEGA', ['d1', 'd2', 'd3']]] as const) {
      expect(like(text), text).toEqual(expected); expect(await visible([['name', 'CONTAINS', text]]), text).toEqual(expected);
      expect(await visible([['name', 'DOES_NOT_CONTAIN', text]]), text).toEqual(['d1', 'd2', 'd3'].filter(id => !(expected as readonly string[]).includes(id)));
      for (const object of ['company', 'deal']) expect(((await gql('Search', 'search', { searchInput: text, includedObjectNameSingulars: [object] })).body.data.search.edges as any[]).map(edge => edge.node.recordId).sort(), text).toEqual(expected);
    }
    // SQLite folds A-Z only, so an accented capital never matched its small letter, before or now.
    expect(like('maría')).toEqual([]); expect(await visible([['name', 'CONTAINS', 'maría']])).toEqual([]);
  });
  it('hides only the object whose policy D1 refuses, and still reports a passing failure', async () => {
    setup(); person(A, 'Vega'); h.db.prepare("UPDATE companies SET custom_fields_json='{broken' WHERE id='d1'").run(); rule('r', await objectId('company'), 'n-size', '1', null, 'GREATER_THAN_OR_EQUAL');
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const search = () => gql('Search', 'search', { searchInput: 'Vega' });
    const names = new Set(((await search()).body.data.search.edges as any[]).map(edge => edge.node.objectNameSingular));
    expect([...names].sort()).toEqual(['deal', 'person']); expect(log).toHaveBeenCalled(); log.mockRestore();
    const prepare = h.env.CRM_DB!.prepare; h.env.CRM_DB!.prepare = ((sql: string) => { if (/tsRank/.test(sql) && /FROM companies/.test(sql)) throw new Error('D1_ERROR: Network connection lost.'); return prepare(sql); }) as never;
    await expect(search()).rejects.toThrow(/Network/);
  });
});

describe('RA05 realtime record events', () => {
  type Event = { id: number; payload: Record<string, unknown> };
  const event = (objectType: string, objectId: string, action = 'updated') => ({ action, objectType, objectId, actorSubject: 'user:owner', eventId: `${objectType}:${objectId}` });
  const END = { kind: 'end-marker' };
  const read = async (payloads: Record<string, unknown>[], mode: string, headers = h.headers('member'), during?: (id: number) => void) => {
    const events: Event[] = [...payloads, END].map((payload, index) => ({ id: index + 1, payload }));
    const asked: number[] = []; let queries = 0;
    const next = (after: number) => { asked.push(after); return events.find(item => item.id > after) ?? null; };
    const stub = mode === 'replay'
      ? { replay: async (_c: string, after: number) => ({ events: events.filter(item => item.id > after), latestCursor: events.length, retentionFloor: 0, gap: false, truncated: false }), poll: async (_c: string, after: number) => { asked.push(after); return null; } }
      : { poll: async (_c: string, after: number) => { const found = next(after); if (found) during?.(found.id); return found; } };
    const db = h.env.CRM_DB!; const env = { ...h.env, CRM_DB: { batch: db.batch, prepare: (sql: string) => { queries++; return db.prepare(sql); } }, PUBSUB_DO: { idFromName: (id: string) => id, get: () => stub } } as never;
    const reader = (await handleGraphql(new Request(`https://crm.example.test/metadata?workspaceId=${h.workspace}`, { headers }), env))!.body!.getReader();
    let text = ''; for (let i = 0; i < 60 && !text.includes('end-marker'); i++) { const chunk = await reader.read(); if (chunk.done) break; text += new TextDecoder().decode(chunk.value); }
    const spent = queries; await reader.cancel().catch(() => null);
    expect(text).toContain('end-marker');
    return { got: [...text.matchAll(/"eventId":"([^"]+)"/g)].map(match => match[1]), asked, queries: spent };
  };
  const companies = () => h.db.prepare("INSERT INTO companies (id,workspace_id,name,created_at,updated_at) VALUES ('c1',?,'Acme',?,?)").run(h.workspace, h.now, h.now);

  it.each(['replay', 'live'])('follows object and row policy in %s', async mode => {
    customRole(); await onlyAna(); await rights('opportunity', 0, 0); await rights('note', 0, 0); jobs(); rule('j', 'co1', 'cf1', 'Vega one'); companies();
    person(A, 'Ana'); person(B, 'Hidden'); h.db.prepare('UPDATE contacts SET deleted_at=?').run(h.now);
    file('f'); attachmentRow('seen', 'f', A); file('g'); attachmentRow('unseen', 'g', B);
    const result = await read([
      event('person', A), event('contact', A, 'deleted'), event('person', B), event('contact', B), event('person', GONE, 'destroyed'),
      event('company', 'c1'), event('company', 'destroyed', 'destroyed'), event('opportunity', 'o1'), event('task', 't1'), event('note', 'n1'), event('taskTarget', 'l1'),
      event('attachment', 'seen'), event('attachment', 'unseen'), event('job', A), event('job', B), event('mystery', 'm1'),
      { eventId: 'untyped', objectId: A }, { eventId: 'upstream', eventName: 'person.updated', record: { id: A, email: 'hidden@example.test' } }, { eventId: 'plain' },
    ], mode);
    expect(result.got).toEqual([`person:${A}`, `contact:${A}`, 'company:c1', 'company:destroyed', 'task:t1', 'taskTarget:l1', 'attachment:seen', `job:${A}`, 'plain']);
    // Withheld events are passed, never asked for again.
    expect(Math.max(...result.asked)).toBeGreaterThanOrEqual(mode === 'replay' ? 20 : 19);
  });
  it('denies everything but plain events under a malformed policy', async () => {
    customRole(); person(A, 'Ana'); group('g', await objectId('person')); jobs(); rule('j', 'co1', 'cf1', ['Vega one']);
    expect((await read([event('person', A), event('job', A), { eventId: 'plain' }], 'replay')).got).toEqual(['plain']);
  });
  it.each(['replay', 'live'])('withholds only the object whose policy cannot run, and moves on, in %s', async mode => {
    customRole(); person(A, 'Ana'); companies(); rule('x', await objectId('person'), await fieldId('person', 'firstName'), 'Ana', null, 'IS', 'x');
    h.db.prepare("INSERT INTO custom_fields (id,workspace_id,object_type,field_key,label,field_type,created_at) VALUES ('o-size',?,'opportunity','size','Size','number',?)").run(h.workspace, h.now);
    h.db.prepare("INSERT INTO opportunities (id,workspace_id,name,stage,custom_fields_json,created_at,updated_at) VALUES ('o1',?,'x','won','{broken',?,?)").run(h.workspace, h.now, h.now); rule('y', await objectId('opportunity'), 'o-size', 1);
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect((await read([event('person', A), event('opportunity', 'o1'), event('company', 'c1'), event('opportunity', 'o1')], mode)).got).toEqual(['company:c1']);
    expect(log.mock.calls.filter(call => /Row policy/.test(String(call[0]))).length).toBeLessThanOrEqual(1); log.mockRestore();
  });
  it.each(['replay', 'live'])('ends the stream without passing events when D1 is unavailable, in %s', async mode => {
    customRole(); person(A, 'Ana'); await onlyAna();
    const payload = event('person', A), db = h.env.CRM_DB!; let text = '';
    const env = { ...h.env, CRM_DB: { batch: db.batch, prepare: (sql: string) => { if (/FROM contacts WHERE workspace_id=\? AND id IN/.test(sql)) throw new Error('D1_ERROR: Network connection lost.'); return db.prepare(sql); } }, PUBSUB_DO: { idFromName: (id: string) => id, get: () => mode === 'live' ? { poll: async () => ({ id: 1, payload }) } : { replay: async () => ({ events: [{ id: 1, payload }], latestCursor: 1, retentionFloor: 0, gap: false, truncated: false }), poll: async () => null } } } as never;
    const reader = (await handleGraphql(new Request(`https://crm.example.test/metadata?workspaceId=${h.workspace}`, { headers: h.headers('member') }), env))!.body!.getReader();
    await expect((async () => { for (let i = 0; i < 10; i++) { const chunk = await reader.read(); if (chunk.done) return; text += new TextDecoder().decode(chunk.value); } })()).rejects.toThrow(/realtime delivery failed/);
    expect(text).not.toContain('id: 1');
  });
  it('uses the role held when the event arrives', async () => {
    companies(); person(B, 'Hidden');
    const demote = (id: number) => { if (id === 2) { customRole(); h.db.prepare('UPDATE custom_roles SET can_read_all_object_records=0').run(); } };
    expect((await read([event('person', B), event('company', 'c1')], 'live', h.headers('member'), demote)).got).toEqual([`person:${B}`]);
  });
  it('keeps built-in roles on their object permission, API keys included', async () => {
    const token = `twenty_${'a'.repeat(48)}`; const key = { authorization: `Bearer ${token}` };
    h.db.prepare("INSERT INTO native_api_keys (id,workspace_id,name,token_hash,created_at,role) VALUES ('k1',?,'agent',?,?,'member')").run(h.workspace, createHash('sha256').update(token).digest('hex'), h.now);
    const sent = [event('person', GONE, 'destroyed'), event('mystery', 'm1'), { eventId: 'upstream', record: { id: A } }, { eventId: 'plain' }];
    for (const headers of [h.headers('member'), key]) expect((await read(sent, 'replay', headers as never)).got).toEqual([`person:${GONE}`, 'mystery:m1', 'upstream', 'plain']);
    h.db.prepare("UPDATE workspace_settings SET value_json=? WHERE setting_key='permissions'").run(JSON.stringify({ member: { read: false, create: true, update: true } }));
    for (const headers of [h.headers('member'), key]) expect((await read(sent, 'replay', headers as never)).got).toEqual(['plain']);
  });
  it('judges a full replay page with a fixed number of queries', async () => {
    customRole(); await onlyAna(); person(A, 'Ana');
    const small = await read([event('person', A)], 'replay');
    const large = await read(Array.from({ length: 999 }, (_, index) => event('person', index ? `p${index}` : A)), 'replay');
    expect(large.got).toEqual([`person:${A}`]); expect(large.queries).toBe(small.queries);
  });
});

describe('RA06 attachment changes need update access to the record', () => {
  const change = (action: string, id: string, role = 'member') => gql(`${action}OneAttachment`, `${action.toLowerCase()}Attachment`, { [`idTo${action}`]: id, input: { name: 'renamed' } }, role);
  const state = (id: string) => all('SELECT name,deleted_at AS d FROM crm_attachments WHERE id=?', id);

  it('refuses update, delete, restore and destroy with read access only', async () => {
    customRole(); await rights('person', 1, 0); person(A, 'Ana'); file('f'); file('g'); attachmentRow('live', 'f', A); attachmentRow('trashed', 'g', A);
    h.db.prepare("UPDATE crm_attachments SET deleted_at=? WHERE id='trashed'").run(h.now);
    for (const [action, id] of [['Update', 'live'], ['Delete', 'live'], ['Restore', 'trashed'], ['Destroy', 'trashed']]) expect((await change(action, id)).status, action).toBe(404);
    expect([state('live'), state('trashed')]).toEqual([[{ name: 'x', d: null }], [{ name: 'x', d: h.now }]]);
    expect((await gql('FindOneAttachment', 'attachment', { objectRecordId: 'live' })).body.data.attachment.id).toBe('live');
    h.db.prepare('UPDATE object_permissions SET can_update_object_records=1').run();
    for (const [action, id] of [['Update', 'live'], ['Restore', 'trashed'], ['Delete', 'trashed'], ['Destroy', 'trashed']]) expect((await change(action, id)).status, action).toBe(200);
  });
  it('lets only an owner or admin clean up after a destroyed record', async () => {
    file('f'); attachmentRow('orphan', 'f', GONE); person(A, 'Ana'); file('g'); attachmentRow('parked', 'g', A); h.db.prepare('UPDATE contacts SET deleted_at=?').run(h.now);
    expect((await change('Delete', 'orphan')).status).toBe(404); expect((await change('Update', 'orphan', 'admin')).status).toBe(404);
    expect((await change('Delete', 'parked', 'owner')).status).toBe(404);
    expect((await change('Delete', 'orphan', 'admin')).status).toBe(200); expect((await change('Restore', 'orphan', 'admin')).status).toBe(404);
    expect((await change('Destroy', 'orphan', 'owner')).status).toBe(200); expect(state('orphan')).toEqual([]);
  });
  it('applies the same rule to the REST file routes', async () => {
    h.db.prepare("UPDATE workspace_settings SET value_json=? WHERE setting_key='permissions'").run(JSON.stringify({ member: { read: true, create: true, update: false, delete: true } }));
    person(A, 'Ana'); file('f'); attachmentRow('a', 'f', A); file('loose');
    expect((await rest('POST', '/api/crm/files', 'member', 'data', { 'content-type': 'text/plain', 'x-file-name': 'a.txt', 'x-record-type': 'contact', 'x-record-id': A })).status).toBe(403);
    expect((await rest('DELETE', '/api/crm/files/f', 'member')).status).toBe(403);
    expect((await rest('DELETE', '/api/crm/files/loose', 'member')).status).toBe(204);
    expect(all('SELECT id FROM crm_files')).toEqual([{ id: 'f' }]); expect(all('SELECT * FROM crm_file_links')).toEqual([]);
  });
});

it('refuses to delete a file in use as a member picture or the workspace logo', async () => {
  for (const id of ['avatar', 'logo', 'late', 'loose']) file(id);
  const picture = (id: string, subject: string) => h.db.prepare('INSERT INTO workspace_member_pictures VALUES (?,?,?,?,?)').run(h.workspace, subject, `/file/core-picture/${id}`, `k/${id}`, h.now);
  picture('avatar', 'user:member');
  h.db.prepare("INSERT INTO workspace_lifecycle (workspace_id,activation_status,logo_object_key,updated_at) VALUES (?,'ACTIVE','k/logo',?)").run(h.workspace, h.now);
  const remove = (id: string) => rest('DELETE', `/api/crm/files/${id}`);
  for (const id of ['avatar', 'logo']) { const response = await remove(id); expect(response.status).toBe(409); expect((await response.json() as { error: string }).error).toMatch(/member picture or the workspace logo/); }
  // Put to use after the route looked the file up, just before the delete runs.
  const prepare = h.env.CRM_DB!.prepare; h.env.CRM_DB!.prepare = ((sql: string) => { if (sql.startsWith('DELETE FROM crm_files')) picture('late', 'user:admin'); return prepare(sql); }) as never;
  expect((await remove('late')).status).toBe(409); h.env.CRM_DB!.prepare = prepare;
  expect((await remove('loose')).status).toBe(204);
  expect(all('SELECT id FROM crm_files ORDER BY id')).toEqual([{ id: 'avatar' }, { id: 'late' }, { id: 'logo' }]);
  expect([...objects.keys()].sort()).toEqual(['k/avatar', 'k/late', 'k/logo']);
  // The picture's own route still removes it.
  expect((await gql('UpdateWorkspaceMemberSettings', 'updateWorkspaceMemberSettings', { input: { workspaceMemberId: await compatibilityId(`member:${h.workspace}:user:member`), update: { avatarUrl: null } } })).status).toBe(200);
  expect(all("SELECT id FROM crm_files WHERE id='avatar'")).toEqual([]); expect(objects.has('k/avatar')).toBe(false);
});

describe('RA07 linking an unlinked file', () => {
  const attach = (fileId: string, role = 'member', target = A) => gql('CreateOneAttachment', 'createAttachment', { input: { name: 'x', file: [{ fileId }], targetPersonId: target } }, role);
  const link = async (fileId: string, role = 'member') => (await rest('POST', '/api/crm/file-links', role, { fileId, recordType: 'contact', recordId: A })).status;
  const onBatch = (before: () => void) => { const batch = h.env.CRM_DB!.batch.bind(h.env.CRM_DB); let fired = false; h.env.CRM_DB!.batch = (async (statements: D1PreparedStatement[]) => { if (!fired) { fired = true; before(); } return batch(statements); }) as never; };
  const links = () => all('SELECT file_id AS f FROM crm_attachments UNION ALL SELECT file_id FROM crm_file_links').length;
  beforeEach(() => person(A, 'Ana'));

  it('is open to the uploader, owner and admin on both routes', async () => {
    for (const id of ['theirs', 'mine', 'mine2', 'x1', 'x2']) file(id, id.startsWith('mine') ? 'user:member' : 'user:other');
    expect((await attach('theirs')).status).toBe(400); expect(await link('theirs')).toBe(404); expect(links()).toBe(0);
    expect((await attach('mine')).status).toBe(200); expect(await link('mine2')).toBe(201);
    expect((await attach('x1', 'admin')).status).toBe(200); expect(await link('x2', 'owner')).toBe(201);
  });
  it('treats a file without an uploader like its download', async () => {
    file('old'); file('old2'); expect((await attach('old')).status).toBe(200); // built-in member: could download it
    customRole(); expect((await attach('old2')).status).toBe(400);
  });
  it('lets a custom role attach and download its own upload only while nothing hides it', async () => {
    customRole(); await onlyAna(); person(B, 'Hidden'); file('mine', 'user:member'); file('theirs', 'user:other');
    const status = async (id: string) => (await rest('GET', `/api/crm/files/${id}`, 'member')).status;
    expect([await status('mine'), await status('theirs')]).toEqual([200, 404]);
    expect((await attach('mine', 'owner', B)).status).toBe(200);
    expect(await status('mine')).toBe(404); expect((await attach('mine')).status).toBe(400);
    // Trashed there, it belongs to no record again, so it is its uploader's to use.
    const trash = all('SELECT id FROM crm_attachments')[0].id; expect((await gql('DeleteOneAttachment', 'deleteAttachment', { idToDelete: trash }, 'owner')).status).toBe(200);
    expect(await status('mine')).toBe(200); expect((await attach('mine')).status).toBe(200);
  });
  it('keeps a file its uploader\'s once no live link is left', async () => {
    file('admins', 'user:admin'); const made = (await attach('admins', 'admin')).body.data.createAttachment.id;
    expect((await gql('DeleteOneAttachment', 'deleteAttachment', { idToDelete: made }, 'admin')).status).toBe(200); h.db.exec('DELETE FROM crm_file_links');
    expect((await attach('admins')).status).toBe(400); expect(await link('admins')).toBe(404);
    expect(await link('admins', 'admin')).toBe(201);
  });
  it('takes the link away with the attachment, and brings it back on restore', async () => {
    customRole(); await onlyAna(); file('f', 'user:other');
    const get = async () => (await rest('GET', '/api/crm/files/f', 'member')).status, linked = () => all('SELECT record_type AS t,record_id AS r FROM crm_file_links');
    const change = async (action: string, id: string) => (await gql(`${action}OneAttachment`, `${action.toLowerCase()}Attachment`, { [`idTo${action}`]: id }, 'owner')).status;
    const made = (await attach('f', 'owner')).body.data.createAttachment.id; expect([await get(), linked()]).toEqual([200, [{ t: 'contact', r: A }]]);
    expect(await change('Delete', made)).toBe(200); expect([await get(), linked()]).toEqual([404, []]);
    expect(await change('Restore', made)).toBe(200); expect([await get(), linked()]).toEqual([200, [{ t: 'contact', r: A }]]);
    expect(await change('Delete', made)).toBe(200); expect(await change('Destroy', made)).toBe(200); expect([await get(), linked()]).toEqual([404, []]);
  });
  it.each(['before', 'after'])('keeps a link made on its own %s the attachment', async order => {
    customRole(); await onlyAna(); file('f', 'user:owner'); const pause = () => new Promise(done => setTimeout(done, 5));
    if (order === 'before') { expect(await link('f', 'owner')).toBe(201); await pause(); }
    const made = (await attach('f', 'owner')).body.data.createAttachment.id;
    if (order === 'after') { await pause(); expect(await link('f', 'owner')).toBe(201); }
    for (const action of ['Delete', 'Destroy']) { expect((await gql(`${action}OneAttachment`, 'x', { [`idTo${action}`]: made }, 'owner')).status).toBe(200); expect((await rest('GET', '/api/crm/files/f', 'member')).status).toBe(200); }
  });
  it.each([['survivor', 0], ['merged record', 1]])('keeps the link made on its own when a merge collides with one on the %s', async (_where, index) => {
    person(B, 'Ana'); file('f', 'user:owner'); file('only', 'user:owner'); const [explicit, attached] = index ? [B, A] : [A, B];
    h.db.prepare("INSERT INTO crm_file_links VALUES ('f',?,'contact',?,'2026-01-01T00:00:00.000Z')").run(h.workspace, explicit);
    const made = (await attach('f', 'owner', attached)).body.data.createAttachment.id, other = (await attach('only', 'owner', B)).body.data.createAttachment.id;
    expect((await gql('MergePeople', 'mergePeople', { ids: [A, B], conflictPriorityIndex: 0 }, 'owner')).status).toBe(200);
    const linked = () => all('SELECT file_id AS f,record_id AS r FROM crm_file_links ORDER BY f'); expect(linked()).toEqual([{ f: 'f', r: A }, { f: 'only', r: A }]);
    for (const id of [made, other]) expect((await gql('DeleteOneAttachment', 'x', { idToDelete: id }, 'owner')).status).toBe(200);
    expect(linked()).toEqual([{ f: 'f', r: A }]);
  });
  it('keeps the link made on its own when neither of the two linked records survives', async () => {
    person(B, 'Ana'); person(GONE, 'Ana'); file('f', 'user:owner');
    const made = (await attach('f', 'owner', B)).body.data.createAttachment.id; h.db.prepare("INSERT INTO crm_file_links VALUES ('f',?,'contact',?,'2026-01-01T00:00:00.000Z')").run(h.workspace, GONE);
    expect((await gql('MergePeople', 'mergePeople', { ids: [A, B, GONE], conflictPriorityIndex: 0 }, 'owner')).status).toBe(200);
    expect((await gql('DeleteOneAttachment', 'x', { idToDelete: made }, 'owner')).status).toBe(200);
    expect(all('SELECT file_id AS f,record_id AS r FROM crm_file_links')).toEqual([{ f: 'f', r: A }]);
  });
  it('gives nothing through a link an older version left behind a trashed attachment', async () => {
    customRole(); await onlyAna(); file('f', 'user:other'); attachmentRow('a', 'f', A);
    h.db.prepare("INSERT INTO crm_file_links VALUES ('f',?,'contact',?,?)").run(h.workspace, A, h.now);
    const get = async () => (await rest('GET', '/api/crm/files/f', 'member')).status;
    const listed = async () => (await (await rest('GET', `/api/crm/file-links?recordType=contact&recordId=${A}`, 'owner')).json() as { data: unknown[] }).data.length;
    expect([await get(), await listed()]).toEqual([200, 1]);
    h.db.exec("UPDATE crm_attachments SET deleted_at='2026-11-01'"); expect([await get(), await listed(), (await attach('f')).status]).toEqual([404, 0, 400]);
    expect((await gql('DestroyOneAttachment', 'x', { idToDestroy: 'a' }, 'owner')).status).toBe(200); expect(all('SELECT * FROM crm_file_links')).toEqual([]);
  });
  it('writes nothing when the file is linked or claimed between check and write', async () => {
    person(B, 'Hidden');
    const steal = (id: string) => () => h.db.prepare("INSERT INTO crm_file_links VALUES (?,?,'contact',?,?)").run(id, h.workspace, B, h.now);
    file('f1', 'user:member'); onBatch(steal('f1')); expect((await attach('f1')).status).toBe(409);
    file('f2', 'user:member'); onBatch(steal('f2')); expect(await link('f2')).toBe(409);
    file('f3'); onBatch(() => h.db.exec("UPDATE crm_files SET uploaded_by='user:other' WHERE id='f3'")); expect((await attach('f3')).status).toBe(409);
    expect(all('SELECT record_id AS r FROM crm_file_links')).toEqual([{ r: B }, { r: B }]); expect(all('SELECT id FROM crm_attachments')).toEqual([]);
  });
  it('writes nothing when the record is trashed between check and write', async () => {
    jobs(); file('f', 'user:member'); file('old', 'user:member');
    const made = (await attach('old')).body.data.createAttachment.id; expect((await gql('DeleteOneAttachment', 'x', { idToDelete: made })).status).toBe(200);
    const trash = (table: string) => () => h.db.prepare(`UPDATE ${table} SET deleted_at=?`).run(h.now), back = () => h.db.exec('UPDATE contacts SET deleted_at=NULL');
    onBatch(trash('contacts')); expect((await attach('f')).status).toBe(409); back();
    onBatch(trash('contacts')); expect(await link('f')).toBe(409); back();
    onBatch(trash('contacts')); expect((await gql('RestoreOneAttachment', 'x', { idToRestore: made })).status).toBe(409);
    onBatch(trash('custom_records')); expect((await rest('POST', '/api/crm/file-links', 'member', { fileId: 'f', recordType: 'custom:job', recordId: A })).status).toBe(409);
    expect(all('SELECT * FROM crm_file_links')).toEqual([]); expect(all('SELECT id FROM crm_attachments WHERE deleted_at IS NULL')).toEqual([]);
  });
  it('says whether an uploaded file reached its record', async () => {
    person(B, 'Trashed'); h.db.prepare('UPDATE contacts SET deleted_at=? WHERE id=?').run(h.now, B);
    const upload = async (headers: Record<string, string>) => { const response = await rest('POST', '/api/crm/files', 'member', 'data', { 'content-type': 'text/plain', 'x-file-name': 'a.txt', ...headers }); const { linked, reason } = (await response.json() as { data: Record<string, unknown> }).data; return [response.status, linked, reason]; };
    const to = (type: string, id: string) => upload({ 'x-record-type': type, 'x-record-id': id });
    expect(await to('contact', A)).toEqual([201, true, undefined]);
    for (const id of [B, GONE]) expect(await to('contact', id)).toEqual([201, false, 'The record was not found or is in the trash']);
    expect(await to('task', A)).toEqual([201, false, 'The record type or ID is not valid']); expect(await upload({})).toEqual([201, false, 'No record was given']);
    expect(all('SELECT record_id AS r FROM crm_file_links')).toEqual([{ r: A }]);
  });
  it('writes nothing when the link that made the file readable is removed first', async () => {
    customRole(); await onlyAna(); file('f', 'user:other'); attachmentRow('a', 'f', A);
    onBatch(() => h.db.exec("DELETE FROM crm_attachments WHERE id='a'"));
    expect((await attach('f')).status).toBe(409); expect(links()).toBe(0);
  });
  it('records the uploader on every upload path', async () => {
    expect((await rest('POST', '/api/crm/files', 'member', 'data', { 'content-type': 'text/plain', 'x-file-name': 'a.txt', 'x-record-type': 'contact', 'x-record-id': A })).status).toBe(201);
    const target = (await gql('CreateFileUpload', 'createFileUpload', { filename: 'b.txt', size: 4 })).body.data.createFileUpload;
    const url = new URL(target.uploadUrl);
    expect((await handleD1Crm(new Request(url, { method: 'PUT', body: 'data', headers: { 'content-type': target.contentType } }), h.env))!.status).toBe(204);
    expect(all('SELECT filename AS f,uploaded_by AS u FROM crm_files ORDER BY f')).toEqual([{ f: 'a.txt', u: 'user:member' }, { f: 'b.txt', u: 'user:member' }]);
    expect(all('SELECT record_id AS r FROM crm_file_links')).toEqual([{ r: A }]);
  });
});
