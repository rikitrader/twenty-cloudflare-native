import { afterEach, beforeEach, expect, it } from 'vitest';
import { handleGraphql } from '../src/graphql-compat';
import { crmPermissions } from '../src/crm-records';
import { crmHarness } from './helpers/crm-harness';

// Codex audit P2 #5: a custom role's permission rows are written under the object id the
// metadata API exposes (custom_objects.id). The lookups must honour that id, while still
// honouring rows seeded under the deterministic compatibility id.
let h: ReturnType<typeof crmHarness>;
const gql = async (operationName: string, root: string, variables: Record<string, unknown>, role = 'owner') => {
  const response = (await handleGraphql(new Request('https://crm.example.test/graphql', { method: 'POST', headers: h.headers(role), body: JSON.stringify({ operationName, variables, query: `${operationName.startsWith('Find') ? 'query' : 'mutation'} ${operationName} { ${root} { id } }` }) }), h.env))!;
  return { status: response.status, body: await response.json() as Record<string, any> };
};
beforeEach(async () => {
  h = crmHarness();
  expect((await gql('CreateOneObjectMetadataItem', 'createOneObject', { input: { nameSingular: 'job', namePlural: 'jobs', labelSingular: 'Job', labelPlural: 'Jobs' } })).status).toBe(200);
  h.db.prepare("INSERT INTO custom_roles (id,workspace_id,label,can_read_all_object_records,can_update_all_object_records,created_at,updated_at) VALUES ('r1',?,'Crew',1,1,?,?)").run(h.workspace, h.now, h.now);
  h.db.prepare("INSERT INTO role_assignments (workspace_id,identity_subject,role_id,created_at,updated_at) VALUES (?,'user:member','r1',?,?)").run(h.workspace, h.now, h.now);
});
afterEach(() => h.db.close());
const metadataId = () => (h.db.prepare("SELECT id FROM custom_objects WHERE object_key='job'").get() as { id: string }).id;

it('applies an object permission saved under the metadata object id', async () => {
  h.db.prepare('INSERT INTO object_permissions (workspace_id,role_id,object_metadata_id,can_read_object_records,updated_at) VALUES (?,?,?,0,?)').run(h.workspace, 'r1', metadataId(), h.now);
  expect((await crmPermissions(h.env, h.workspace, 'custom:r1', 'job')).read).toBe(false);
  expect((await gql('FindManyJobs', 'jobs', { filter: {} }, 'member')).status).toBe(403);
});

it('still applies a row seeded under the compatibility id when nothing uses the metadata id', async () => {
  const { compatibilityId } = await import('../src/compatibility-id');
  h.db.prepare('INSERT INTO object_permissions (workspace_id,role_id,object_metadata_id,can_read_object_records,updated_at) VALUES (?,?,?,0,?)').run(h.workspace, 'r1', await compatibilityId(`object:${h.workspace}:job`), h.now);
  expect((await crmPermissions(h.env, h.workspace, 'custom:r1', 'job')).read).toBe(false);
});
