import { afterEach, beforeEach, expect, it } from 'vitest';
import { handleGraphql } from '../src/graphql-compat';
import { compatibilityId } from '../src/compatibility-id';
import { crmHarness } from './helpers/crm-harness';

// Codex audit P2 #5 (relation half): expanding a record's relations must apply the related
// object's read permission for a custom role, not leak it through the parent record.
let h: ReturnType<typeof crmHarness>;
const gql = async (operationName: string, root: string, variables: Record<string, unknown>, role = 'owner') => {
  const response = (await handleGraphql(new Request('https://crm.example.test/graphql', { method: 'POST', headers: h.headers(role), body: JSON.stringify({ operationName, variables, query: `${operationName.startsWith('Find') ? 'query' : 'mutation'} ${operationName} { ${root} { id } }` }) }), h.env))!;
  const body = await response.json() as Record<string, any>;
  expect(response.status, JSON.stringify(body)).toBe(200);
  return body.data[root];
};
let person: string; let company: string;
beforeEach(async () => {
  h = crmHarness();
  person = (await gql('CreateOnePerson', 'createPerson', { input: { name: { firstName: 'Ana', lastName: 'Vega' } } })).id;
  company = (await gql('CreateOneCompany', 'createCompany', { input: { name: 'Acme' } })).id;
  await gql('CreateOneOpportunity', 'createOpportunity', { input: { name: 'Secret deal', pointOfContactId: person, companyId: company } });
  h.db.prepare("INSERT INTO custom_roles (id,workspace_id,label,can_read_all_object_records,created_at,updated_at) VALUES ('r1',?,'Crew',1,?,?)").run(h.workspace, h.now, h.now);
  h.db.prepare('INSERT INTO object_permissions (workspace_id,role_id,object_metadata_id,can_read_object_records,updated_at) VALUES (?,?,?,0,?)').run(h.workspace, 'r1', await compatibilityId(`object:${h.workspace}:opportunity`), h.now);
  h.db.prepare("INSERT INTO role_assignments (workspace_id,identity_subject,role_id,created_at,updated_at) VALUES (?,'user:member','r1',?,?)").run(h.workspace, h.now, h.now);
});
afterEach(() => h.db.close());

it('does not expand opportunities a custom role cannot read', async () => {
  const owner = await gql('FindOnePerson', 'person', { objectRecordId: person });
  expect(owner.opportunities.totalCount).toBe(1);
  const crew = await gql('FindOnePerson', 'person', { objectRecordId: person }, 'member');
  expect(crew.opportunities.totalCount).toBe(0);
  expect(JSON.stringify(crew)).not.toContain('Secret deal');
  const crewCompany = await gql('FindOneCompany', 'company', { objectRecordId: company }, 'member');
  expect(JSON.stringify(crewCompany)).not.toContain('Secret deal');
});
