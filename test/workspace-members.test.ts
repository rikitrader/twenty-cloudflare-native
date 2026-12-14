import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { compatibilityId } from '../src/compatibility-id';
import { handleGraphql } from '../src/graphql-compat';
import type { Env } from '../src/types';

const workspaceId = '1b792a92-9ae1-4c91-bda4-67f020cb807a';
const otherWorkspaceId = 'a112f918-49c5-423f-ae3a-63bbfce66a02';
const ownerId = 'cfdf2ef6-8bc2-498d-8f70-41e5c40c1e32';
const memberId = '5b4e8aa3-0a61-4267-9f01-85213b0f35bf';
const ownerSession = 'workspace-member-owner-session';
const memberSession = 'workspace-member-standard-session';
const now = '2026-09-18T20:00:00.000Z';
let db: DatabaseSync;
let env: Env;

function d1(database: DatabaseSync) {
  const prepare = (sql: string) => ({ bind(...values: unknown[]) { const statement = database.prepare(sql); return {
    first: async <T>() => statement.get(...values as never[]) as T ?? null,
    all: async <T>() => ({ results: statement.all(...values as never[]) as T[] }),
    run: async () => ({ success: true, meta: statement.run(...values as never[]) }),
  }; } });
  return { prepare, batch: async (statements: { run: () => Promise<unknown> }[]) => {
    database.exec('BEGIN');
    try { const output = []; for (const statement of statements) output.push(await statement.run()); database.exec('COMMIT'); return output; }
    catch (error) { database.exec('ROLLBACK'); throw error; }
  } };
}

beforeEach(() => {
  db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys=ON');
  for (const name of readdirSync(new URL('../migrations/', import.meta.url)).filter(name => name.endsWith('.sql')).sort()) {
    db.exec(readFileSync(new URL(`../migrations/${name}`, import.meta.url), 'utf8'));
  }
  env = { ACCESS_REQUIRED: 'true', CRM_DB: d1(db) } as unknown as Env;
  for (const [id, name] of [[workspaceId, 'Primary'], [otherWorkspaceId, 'Other']]) db.prepare('INSERT INTO workspaces VALUES (?,?,?)').run(id, name, now);
  for (const [id, email] of [[ownerId, 'owner@example.invalid'], [memberId, 'member@example.invalid']]) {
    db.prepare('INSERT INTO native_users (id,email,password_hash,password_salt,created_at,updated_at) VALUES (?,?,?,?,?,?)').run(id, email, 'x', 'x', now, now);
  }
  db.prepare("INSERT INTO workspace_members VALUES (?,?,'owner','active',?)").run(workspaceId, `user:${ownerId}`, now);
  db.prepare("INSERT INTO workspace_members VALUES (?,?,'member','active',?)").run(workspaceId, `user:${memberId}`, now);
  db.prepare("INSERT INTO workspace_members VALUES (?,?,'owner','active',?)").run(otherWorkspaceId, `user:${ownerId}`, now);
  db.prepare('INSERT INTO native_sessions VALUES (?,?,?,?,?,?,NULL)').run(ownerSession, workspaceId, `user:${ownerId}`, now, now, '2099-01-01T00:00:00.000Z');
  db.prepare('INSERT INTO native_sessions VALUES (?,?,?,?,?,?,NULL)').run(memberSession, workspaceId, `user:${memberId}`, now, now, '2099-01-01T00:00:00.000Z');
});

afterEach(() => db.close());

async function graphql(operationName: string, variables: Record<string, unknown>, session = ownerSession) {
  const query = operationName.startsWith('Find') ? `query ${operationName} { workspaceMember { id } }` : `mutation ${operationName} { updateWorkspaceMember { id } }`;
  const response = (await handleGraphql(new Request('https://crm.test/graphql', {
    method: 'POST', headers: { 'content-type': 'application/json', cookie: `twenty_session=${session}`, 'x-workspace-id': workspaceId },
    body: JSON.stringify({ operationName, query, variables }),
  }), env))!;
  return { response, body: await response.json() as Record<string, any> };
}

describe('workspace member detail contract', () => {
  it('opens the current owner member by its workspace-scoped compatibility ID', async () => {
    const id = await compatibilityId(`member:${workspaceId}:user:${ownerId}`);
    const { response, body } = await graphql('FindOneWorkspaceMember', { objectRecordId: id });
    expect(response.status).toBe(200);
    expect(body.data.workspaceMember).toMatchObject({ id, userEmail: 'owner@example.invalid' });
  });

  it('persists an administrative name edit and returns it on a fresh read', async () => {
    const id = await compatibilityId(`member:${workspaceId}:user:${memberId}`);
    const updated = await graphql('UpdateOneWorkspaceMember', { idToUpdate: id, input: { name: { firstName: 'Marta', lastName: 'Rivera' } } });
    expect(updated.response.status).toBe(200);
    expect(updated.body.data.updateWorkspaceMember.name).toMatchObject({ firstName: 'Marta', lastName: 'Rivera' });
    const reread = await graphql('FindOneWorkspaceMember', { objectRecordId: id });
    expect(reread.body.data.workspaceMember.name).toMatchObject({ firstName: 'Marta', lastName: 'Rivera' });
    expect(db.prepare('SELECT display_name FROM voter_profiles WHERE workspace_id=? AND identity_subject=?').get(workspaceId, `user:${memberId}`)).toEqual({ display_name: 'Marta Rivera' });
    expect(db.prepare("SELECT COUNT(*) AS count FROM crm_audit_events WHERE workspace_id=? AND action='update' AND object_type='workspace_member'").get(workspaceId)).toEqual({ count: 1 });
  });

  it('denies a standard member editing another member', async () => {
    const id = await compatibilityId(`member:${workspaceId}:user:${ownerId}`);
    const result = await graphql('UpdateOneWorkspaceMember', { idToUpdate: id, input: { name: { firstName: 'Wrong', lastName: 'Tenant' } } }, memberSession);
    expect(result.response.status).toBe(403);
    expect(result.body.errors[0].extensions.code).toBe('FORBIDDEN');
  });

  it('does not resolve a member identifier from another workspace', async () => {
    const otherId = await compatibilityId(`member:${otherWorkspaceId}:user:${ownerId}`);
    const result = await graphql('FindOneWorkspaceMember', { objectRecordId: otherId });
    expect(result.response.status).toBe(200);
    expect(result.body.data.workspaceMember).toBeNull();
  });
});
