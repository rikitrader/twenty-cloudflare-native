import { afterEach, beforeEach, expect, it } from 'vitest';
import { handleGraphql } from '../src/graphql-compat';
import { compatibilityId } from '../src/compatibility-id';
import { crmHarness } from './helpers/crm-harness';

// Codex audit P2 #10 (reproduced): an imported custom field key reached the row-policy SQL
// unvalidated. A hostile key must deny the rows, never widen or break the query.
let h: ReturnType<typeof crmHarness>;
const hostile = "x') OR 1=1 OR ('";
beforeEach(async () => {
  h = crmHarness();
  h.db.prepare("INSERT INTO contacts (id,workspace_id,first_name,last_name,email,created_at,updated_at) VALUES ('p1',?,'Ana','Vega','ana@example.invalid',?,?)").run(h.workspace, h.now, h.now);
  h.db.prepare("INSERT INTO custom_fields (id,workspace_id,object_type,field_key,label,field_type,created_at) VALUES ('f-hostile',?,'contact',?,'Imported','text',?)").run(h.workspace, hostile, h.now);
  h.db.prepare("INSERT INTO custom_roles (id,workspace_id,label,can_read_all_object_records,created_at,updated_at) VALUES ('r1',?,'Crew',1,?,?)").run(h.workspace, h.now, h.now);
  h.db.prepare("INSERT INTO row_permission_predicates (id,workspace_id,role_id,object_metadata_id,field_metadata_id,operand,value_json) VALUES ('rp1',?,'r1',?,'f-hostile','IS','\"nomatch\"')").run(h.workspace, await compatibilityId(`object:${h.workspace}:person`));
  h.db.prepare("INSERT INTO role_assignments (workspace_id,identity_subject,role_id,created_at,updated_at) VALUES (?,'user:member','r1',?,?)").run(h.workspace, h.now, h.now);
});
afterEach(() => h.db.close());

it('denies rows instead of interpolating a hostile field key', async () => {
  const response = (await handleGraphql(new Request('https://crm.example.test/graphql', { method: 'POST', headers: h.headers('member'), body: JSON.stringify({ operationName: 'FindManyPeople', variables: { filter: {} }, query: 'query FindManyPeople { people { edges { node { id } } } }' }) }), h.env))!;
  const body = await response.json() as Record<string, any>;
  expect(response.status, JSON.stringify(body)).toBe(200);
  expect(body.data.people.edges).toEqual([]);
});
