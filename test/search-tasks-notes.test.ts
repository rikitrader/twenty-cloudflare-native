import { afterEach, beforeEach, expect, it } from 'vitest';
import { handleGraphql } from '../src/graphql-compat';
import { crmHarness } from './helpers/crm-harness';

// Codex audit P2 #4: the command-menu Search must find tasks and notes.
let h: ReturnType<typeof crmHarness>;
beforeEach(() => {
  h = crmHarness();
  h.db.prepare("INSERT INTO crm_tasks (id,workspace_id,position,title,body_v2_json,status,created_by,updated_by,created_at,updated_at) VALUES ('t1',?,0,'Inspect roof','{\"blocknote\":\"[]\",\"markdown\":\"bring ladder\"}','TODO','user:owner','user:owner',?,?)").run(h.workspace, h.now, h.now);
  h.db.prepare("INSERT INTO crm_notes (id,workspace_id,position,title,body_v2_json,created_by,updated_by,created_at,updated_at) VALUES ('n1',?,0,'Site visit','{\"blocknote\":\"[]\",\"markdown\":\"roof has hail damage\"}','user:owner','user:owner',?,?)").run(h.workspace, h.now, h.now);
});
afterEach(() => h.db.close());

const search = async (searchInput: string, role = 'owner') => {
  const response = (await handleGraphql(new Request('https://crm.example.test/graphql', { method: 'POST', headers: h.headers(role), body: JSON.stringify({ operationName: 'Search', variables: { searchInput, limit: 20, excludedObjectNameSingulars: ['workspaceMember'] }, query: 'query Search($searchInput: String!, $limit: Int!) { search(searchInput: $searchInput, limit: $limit) { edges { node { recordId objectNameSingular } } } }' }) }), h.env))!;
  const body = await response.json() as Record<string, any>;
  expect(response.status, JSON.stringify(body)).toBe(200);
  return body.data.search.edges.map((edge: any) => `${edge.node.objectNameSingular}:${edge.node.recordId}`).sort();
};

it('finds tasks by title and notes by body text', async () => {
  expect(await search('roof')).toEqual(['note:n1', 'task:t1']);
});

it('does not match on the rich-text JSON keys', async () => {
  expect(await search('blocknote')).toEqual([]);
});

it('hides tasks and notes from a custom role that cannot read them', async () => {
  const { compatibilityId } = await import('../src/compatibility-id');
  h.db.prepare("INSERT INTO custom_roles (id,workspace_id,label,can_read_all_object_records,created_at,updated_at) VALUES ('r1',?,'Field crew',1,?,?)").run(h.workspace, h.now, h.now);
  for (const object of ['task', 'note']) h.db.prepare('INSERT INTO object_permissions (workspace_id,role_id,object_metadata_id,can_read_object_records,updated_at) VALUES (?,?,?,0,?)').run(h.workspace, 'r1', await compatibilityId(`object:${h.workspace}:${object}`), h.now);
  h.db.prepare("INSERT INTO role_assignments (workspace_id,identity_subject,role_id,created_at,updated_at) VALUES (?,'user:member','r1',?,?)").run(h.workspace, h.now, h.now);
  expect(await search('roof', 'member')).toEqual([]);
});

it('never builds a compound SELECT (D1 caps its terms; the live search 500d at six objects)', async () => {
  const prepare = (h.env as any).CRM_DB.prepare;
  (h.env as any).CRM_DB.prepare = (sql: string) => { if (/\bUNION\b/i.test(sql)) throw new Error('D1_ERROR: too many terms in compound SELECT'); return prepare(sql); };
  expect(await search('roof')).toEqual(['note:n1', 'task:t1']);
});
