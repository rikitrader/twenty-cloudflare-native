import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { handleGraphql } from '../src/graphql-compat';
import { crmHarness } from './helpers/crm-harness';

// Record CRUD exactly as the shipped frontend generates it at runtime (index-*.js / useFindManyRecords):
//   CreateOne${S}($input)            → create${S}(data: $input)
//   Create${P}($data, $upsert)       → create${P}(data: $data, upsert: $upsert)
//   UpdateOne${S}($idToUpdate,$input)→ update${S}(id: $idToUpdate, data: $input)
//   DeleteOne${S}($idToDelete)       → delete${S}(id: $idToDelete)
//   DestroyOne${S}($idToDestroy)     → destroy${S}(id: $idToDestroy)
//   FindOne${S}($objectRecordId)     → ${singular}(filter: { id: { eq: $objectRecordId } })
//   FindMany${P}($filter,$orderBy,$lastCursor,$limit,$offset) → ${plural}(…, first: $limit, after: $lastCursor)
//   GroupBy${P}($groupBy,$filter,…)  → ${plural}GroupBy(…)
type Harness = ReturnType<typeof crmHarness>;
let h: Harness;
beforeEach(() => { h = crmHarness(); });
afterEach(() => h.db.close());

const cap = (value: string) => value[0].toUpperCase() + value.slice(1);
const gql = async (operationName: string, root: string, variables: Record<string, unknown>, type = operationName.startsWith('Find') || operationName.startsWith('GroupBy') ? 'query' : 'mutation') => {
  const response = (await handleGraphql(new Request('https://crm.example.test/graphql', { method: 'POST', headers: h.headers(), body: JSON.stringify({ operationName, variables, query: `${type} ${operationName} { ${root} { id } }` }) }), h.env))!;
  const body = await response.json() as Record<string, any>;
  return { status: response.status, body, data: body.data?.[root] };
};

const objects: { singular: string; plural: string; input: (n: number) => Record<string, unknown>; custom?: boolean }[] = [
  { singular: 'person', plural: 'people', input: n => ({ name: { firstName: `Ana${n}`, lastName: 'Vega' }, email: `ana${n}@example.test` }) /* metadata declares Person.email as TEXT */ },
  { singular: 'company', plural: 'companies', input: n => ({ name: `Acme ${n}` }) },
  { singular: 'opportunity', plural: 'opportunities', input: n => ({ name: `Deal ${n}` }) },
  { singular: 'task', plural: 'tasks', input: n => ({ title: `Call ${n}`, status: n % 2 ? 'DONE' : 'TODO' }) },
  { singular: 'note', plural: 'notes', input: n => ({ title: `Note ${n}` }) },
  { singular: 'job', plural: 'jobs', input: n => ({ name: `Job ${n}` }), custom: true },
];

async function createCustomObject() {
  const created = await gql('CreateOneObjectMetadataItem', 'createOneObject', { input: { nameSingular: 'job', namePlural: 'jobs', labelSingular: 'Job', labelPlural: 'Jobs', icon: 'IconBriefcase' } });
  expect(created.status).toBe(200);
}

describe.each(objects)('$plural', ({ singular, plural, input, custom }) => {
  const S = cap(singular); const P = cap(plural);
  beforeEach(async () => { if (custom) await createCustomObject(); });

  it('creates, updates in place, finds, deletes and destroys one record', async () => {
    const created = await gql(`CreateOne${S}`, `create${S}`, { input: input(1) });
    expect(created.status, JSON.stringify(created.body)).toBe(200);
    const id = created.data.id as string;
    const updated = await gql(`UpdateOne${S}`, `update${S}`, { idToUpdate: id, input: singular === 'person' ? { email: 'renamed@example.test' } : singular === 'task' || singular === 'note' ? { title: 'Renamed' } : { name: 'Renamed' } });
    expect(updated.status, JSON.stringify(updated.body)).toBe(200);
    expect(updated.data.id).toBe(id);
    const found = await gql(`FindOne${S}`, singular, { objectRecordId: id });
    expect(found.status, JSON.stringify(found.body)).toBe(200);
    expect(found.data.id).toBe(id);
    const deleted = await gql(`DeleteOne${S}`, `delete${S}`, { idToDelete: id });
    expect(deleted.status, JSON.stringify(deleted.body)).toBe(200);
    expect(deleted.data.id).toBe(id);
    const destroyed = await gql(`DestroyOne${S}`, `destroy${S}`, { idToDestroy: id });
    expect(destroyed.status, JSON.stringify(destroyed.body)).toBe(200);
  });

  it(`imports in bulk through Create${P}`, async () => {
    const imported = await gql(`Create${P}`, `create${P}`, { data: [input(2), input(3)], upsert: true });
    expect(imported.status, JSON.stringify(imported.body)).toBe(200);
    expect(imported.data).toHaveLength(2);
  });

  it('pages with $lastCursor without repeating rows', async () => {
    for (let n = 10; n < 15; n++) expect((await gql(`CreateOne${S}`, `create${S}`, { input: input(n) })).status).toBe(200);
    const first = await gql(`FindMany${P}`, plural, { filter: {}, orderBy: [{ createdAt: 'AscNullsFirst' }], limit: 3 });
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.data.edges).toHaveLength(3);
    expect(first.data.pageInfo.hasNextPage).toBe(true);
    const second = await gql(`FindMany${P}`, plural, { filter: {}, orderBy: [{ createdAt: 'AscNullsFirst' }], limit: 3, lastCursor: first.data.pageInfo.endCursor });
    const seen = new Set(first.data.edges.map((edge: any) => edge.node.id));
    expect(second.data.edges.length).toBe(2);
    for (const edge of second.data.edges) expect(seen.has(edge.node.id)).toBe(false);
    expect(second.data.pageInfo.hasNextPage).toBe(false);
  });
});

describe('filters and grouping', () => {
  it('applies a task status filter', async () => {
    for (let n = 1; n <= 4; n++) await gql('CreateOneTask', 'createTask', { input: { title: `T${n}`, status: n % 2 ? 'DONE' : 'TODO' } });
    const done = await gql('FindManyTasks', 'tasks', { filter: { status: { in: ['DONE'] } }, limit: 60 });
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(done.data.edges.map((edge: any) => edge.node.status)).toEqual(['DONE', 'DONE']);
  });

  it.each([['People', 'people', 'email'], ['Companies', 'companies', 'name'], ['Opportunities', 'opportunities', 'stage']])('groups %s under the requested root', async (P, plural, field) => {
    const grouped = await gql(`GroupBy${P}`, `${plural}GroupBy`, { groupBy: [{ [field]: true }], filter: {} });
    expect(grouped.status, JSON.stringify(grouped.body)).toBe(200);
    expect(Array.isArray(grouped.data)).toBe(true);
  });
});

describe('attachments', () => {
  it.each([['Task', 'task', 'targetTaskId', { title: 'Inspect roof' }], ['Note', 'note', 'targetNoteId', { title: 'Site notes' }]])('attaches an uploaded file to a %s', async (S, singular, targetField, input) => {
    const created = await gql(`CreateOne${S}`, `create${S}`, { input });
    expect(created.status).toBe(200);
    h.db.prepare('INSERT INTO crm_files (id,workspace_id,object_key,filename,content_type,bytes,created_at) VALUES (?,?,?,?,?,?,?)').run(`file-${singular}`, h.workspace, `files/${singular}.pdf`, `${singular}.pdf`, 'application/pdf', 10, h.now);
    const attached = await gql('CreateOneAttachment', 'createAttachment', { input: { name: `${singular}.pdf`, file: [{ fileId: `file-${singular}`, label: `${singular}.pdf` }], [targetField]: created.data.id } });
    expect(attached.status, JSON.stringify(attached.body)).toBe(200);
    expect(h.db.prepare('SELECT target_type, target_id FROM crm_attachments').get()).toEqual({ target_type: singular, target_id: created.data.id });
  });
});
