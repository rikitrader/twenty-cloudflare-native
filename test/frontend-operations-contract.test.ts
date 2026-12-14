import { readFileSync, writeFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { handleGraphql } from '../src/graphql-compat';
import { crmHarness } from './helpers/crm-harness';

// Replays every GraphQL operation the shipped frontend bundle defines (extracted by
// scripts/extract-frontend-operations.mjs) with the bundle's own operation and variable names.
// An operation is broken when it is unrouted (UNSUPPORTED_OPERATION), a stub (NOT_IMPLEMENTED),
// answers without the root field the UI reads (MISSING_ROOT), or crashes (5xx / throw).
// Known gaps are listed, with a category and reason, in fixtures/frontend-contract-gaps.json:
// a new failure fails this test, and so does a listed gap that starts working (remove it).
type Operation = { name: string; type: string; variables: { name: string; type: string }[]; root: string };
const operations = JSON.parse(readFileSync(new URL('./fixtures/frontend-operations.json', import.meta.url), 'utf8')) as Operation[];
const gaps = JSON.parse(readFileSync(new URL('./fixtures/frontend-contract-gaps.json', import.meta.url), 'utf8')) as Record<string, { code: string; category: string; reason: string }>;
const EXPECTED_WITHOUT_PROVIDER = ['PROVIDER_NOT_CONFIGURED', 'CONFIGURATION_ERROR', 'QUEUE_UNAVAILABLE'];

const placeholder = (type: string): unknown => {
  const base = type.replace(/[!\[\]]/g, ''); const list = type.includes('[');
  const value = base === 'UUID' || base === 'ID' ? '00000000-0000-4000-8000-000000000001' : base === 'Int' || base === 'Float' ? 1 : base === 'Boolean' ? false : ['String', 'DateTime', 'Date'].includes(base) ? 'x' : {};
  return list ? [value] : value;
};

async function replay(operation: Operation) {
  const h = crmHarness();
  try {
    const variables = Object.fromEntries(operation.variables.map(variable => [variable.name, placeholder(variable.type)]));
    const response = await handleGraphql(new Request('https://crm.example.test/graphql', { method: 'POST', headers: h.headers(), body: JSON.stringify({ operationName: operation.name, query: `${operation.type} ${operation.name} { ${operation.root} }`, variables }) }), h.env);
    const body = await response?.json().catch(() => ({})) as Record<string, any>;
    const code = body?.errors?.[0]?.extensions?.code ?? (!body?.errors && body?.data && !(operation.root in body.data) ? 'MISSING_ROOT' : '');
    return { status: response?.status ?? 0, code };
  } catch (error) {
    return { status: -1, code: String(error).slice(0, 80) };
  } finally { h.db.close(); }
}
const broken = ({ status, code }: { status: number; code: string }) => status === -1 || ['UNSUPPORTED_OPERATION', 'NOT_IMPLEMENTED', 'MISSING_ROOT'].includes(code) || (status >= 500 && !EXPECTED_WITHOUT_PROVIDER.includes(code));

it('serves every frontend operation, except the listed gaps', async () => {
  const results = new Map<string, { status: number; code: string }>();
  for (const operation of operations) results.set(operation.name, await replay(operation));
  if (process.env.CONTRACT_SURVEY) writeFileSync(process.env.CONTRACT_SURVEY, JSON.stringify(Object.fromEntries(results), null, 1));
  const failing = [...results].filter(([, result]) => broken(result)).map(([name]) => name);
  const regressions = failing.filter(name => !gaps[name]).map(name => `${name} ${JSON.stringify(results.get(name))}`);
  const nowWorking = Object.keys(gaps).filter(name => results.has(name) && !failing.includes(name));
  expect(regressions, 'operations that broke (fix them, or justify a gap entry)').toEqual([]);
  expect(nowWorking, 'gaps that now work (remove them from frontend-contract-gaps.json)').toEqual([]);
  expect(operations.length).toBeGreaterThan(300);
}, 600_000);
