import { afterEach, beforeEach, expect, it } from 'vitest';
import { handleGraphql } from '../src/graphql-compat';
import { crmHarness } from './helpers/crm-harness';

// Custom-object lists only understood eq/ilike on data fields: filtering by id (relation pickers,
// selection actions), in / comparisons / null checks, and / or groups and trash views failed.
let h: ReturnType<typeof crmHarness>;
const ids = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222', '33333333-3333-4333-8333-333333333333'];
beforeEach(async () => {
  h = crmHarness();
  await list('CreateOneObjectMetadataItem', 'createOneObject', { input: { nameSingular: 'job', namePlural: 'jobs', labelSingular: 'Job', labelPlural: 'Jobs' } });
  h.db.prepare("INSERT INTO custom_fields (id,workspace_id,object_type,field_key,label,field_type,created_at) VALUES ('f-sq',?,'job','squares','Squares','number',?)").run(h.workspace, h.now);
  for (const [index, [name, squares]] of [['Roof A', 10], ['Roof B', 30], ['Gutter', null]].entries())
    h.db.prepare("INSERT INTO custom_records (id,workspace_id,object_key,data_json,created_at,updated_at,deleted_at) VALUES (?,?,'job',?,?,?,?)").run(ids[index], h.workspace, JSON.stringify({ name, squares }), h.now, h.now, index === 2 ? h.now : null);
});
afterEach(() => h.db.close());
async function list(operationName: string, root: string, variables: Record<string, unknown>) {
  const response = (await handleGraphql(new Request('https://crm.example.test/graphql', { method: 'POST', headers: h.headers(), body: JSON.stringify({ operationName, variables, query: `query ${operationName} { ${root} { id } }` }) }), h.env))!;
  return { status: response.status, body: await response.json() as Record<string, any> };
}
const names = async (filter: unknown) => { const result = await list('FindManyJobs', 'jobs', { filter, limit: 200 }); expect(result.status, JSON.stringify(result.body)).toBe(200); return result.body.data.jobs.edges.map((edge: any) => edge.node.name).sort(); };

it('filters by id, in, comparisons, groups and trash', async () => {
  expect(await names({ id: { in: [ids[0]] } })).toEqual(['Roof A']);
  expect(await names({ squares: { gte: 20 } })).toEqual(['Roof B']);
  expect(await names({ or: [{ name: { ilike: '%A%' } }, { squares: { eq: 30 } }] })).toEqual(['Roof A', 'Roof B']);
  expect(await names({ name: { in: ['Roof A', 'Roof B'] }, not: { squares: { lt: 20 } } })).toEqual(['Roof B']);
  expect(await names({ deletedAt: { is: 'NOT_NULL' } })).toEqual(['Gutter']);
});

it('refuses unknown fields', async () => {
  expect((await list('FindManyJobs', 'jobs', { filter: { secret: { eq: 'x' } } })).status).toBe(403);
});
