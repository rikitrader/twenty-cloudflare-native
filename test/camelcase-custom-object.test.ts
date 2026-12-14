import { afterEach, beforeEach, expect, it } from 'vitest';
import { handleGraphql } from '../src/graphql-compat';
import { crmHarness } from './helpers/crm-harness';

// Codex audit P2 #8: Settings › Data model sends camelCase names (roofJob). The object must
// then appear in metadata and accept records, instead of being stored and silently dropped.
let h: ReturnType<typeof crmHarness>;
beforeEach(() => { h = crmHarness(); });
afterEach(() => h.db.close());
const gql = async (operationName: string, root: string, variables: Record<string, unknown>, query?: string) => {
  const response = (await handleGraphql(new Request('https://crm.example.test/graphql', { method: 'POST', headers: h.headers(), body: JSON.stringify({ operationName, variables, query: query ?? `${operationName.startsWith('Find') ? 'query' : 'mutation'} ${operationName} { ${root} { id } }` }) }), h.env))!;
  const body = await response.json() as Record<string, any>;
  return { status: response.status, body, data: body.data?.[root] };
};

it('lists and serves a camelCase custom object', async () => {
  const made = await gql('CreateOneObjectMetadataItem', 'createOneObject', { input: { nameSingular: 'roofJob', namePlural: 'roofJobs', labelSingular: 'Roof job', labelPlural: 'Roof jobs' } }); expect(made.status, JSON.stringify(made.body)).toBe(200);
  const metadata = await gql('ObjectMetadataItems', 'objects', {}, 'query ObjectMetadataItems { objects { edges { node { id nameSingular namePlural } } } }');
  expect(metadata.data.edges.map((edge: any) => edge.node.nameSingular)).toContain('roofJob');
  expect(metadata.data.edges.find((edge: any) => edge.node.nameSingular === 'roofJob').node.namePlural).toBe('roofJobs');
  const created = await gql('CreateOneRoofJob', 'createRoofJob', { input: { name: 'Glendale tear-off' } });
  expect(created.status, JSON.stringify(created.body)).toBe(200);
  const listed = await gql('FindManyRoofJobs', 'roofJobs', { filter: {} });
  expect(listed.status, JSON.stringify(listed.body)).toBe(200);
  expect(listed.data.edges).toHaveLength(1);
});
