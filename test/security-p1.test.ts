import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { handleGraphql } from '../src/graphql-compat';
import { handleD1Crm } from '../src/d1-crm';
import { compatibilityId } from '../src/compatibility-id';
import { isEventsQueue, isJobsDlq } from '../src/queue';
import type { Env } from '../src/types';

// Codex CRM audit, security P1s. Every request below uses the operation and variable names the
// shipped frontend bundle sends, not the backend's own aliases.
const workspace = '4b8a1f0e-7c55-4d3b-9f0a-2a6b1c9d8e70';
const now = '2026-10-26T12:00:00.000Z';
const people = { owner: 'user:owner', admin: 'user:admin', member: 'user:member' } as const;
type Who = keyof typeof people;
let db: DatabaseSync;
let env: Env;

beforeEach(() => {
  db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  for (const name of readdirSync(new URL('../migrations/', import.meta.url)).filter(name => name.endsWith('.sql')).sort()) db.exec(readFileSync(new URL(`../migrations/${name}`, import.meta.url), 'utf8'));
  const prepare = (sql: string) => ({ bind(...values: unknown[]) {
    const statement = db.prepare(sql);
    return { first: async () => statement.get(...values as never[]) ?? null, all: async () => ({ results: statement.all(...values as never[]) }), run: async () => { if (!/\bRETURNING\b/i.test(sql)) return { success: true, meta: statement.run(...values as never[]) }; const results = statement.all(...values as never[]); return { success: true, results, meta: { changes: results.length } }; } };
  } });
  env = { ACCESS_REQUIRED: 'true', CRM_DB: { prepare, batch: async (statements: { run: () => Promise<unknown> }[]) => {
    db.exec('BEGIN');
    try { const out = []; for (const statement of statements) out.push(await statement.run()); db.exec('COMMIT'); return out; } catch (error) { db.exec('ROLLBACK'); throw error; }
  } } } as unknown as Env;
  db.prepare('INSERT INTO workspaces VALUES (?,?,?)').run(workspace, 'Security P1', now);
  for (const [who, subject] of Object.entries(people)) {
    const id = subject.slice(5);
    db.prepare('INSERT INTO native_users (id,email,password_hash,password_salt,created_at,updated_at) VALUES (?,?,?,?,?,?)').run(id, `${id}@example.invalid`, 'x', 'x', now, now);
    db.prepare("INSERT INTO workspace_members VALUES (?,?,?,'active',?)").run(workspace, subject, who, now);
    db.prepare('INSERT INTO native_sessions VALUES (?,?,?,?,?,?,NULL)').run(`security-p1-session-${who}`, workspace, subject, now, now, '2099-01-01T00:00:00.000Z');
  }
});
afterEach(() => db.close());

const graphql = async (who: Who, operationName: string, query: string, variables: Record<string, unknown> = {}) => {
  const response = (await handleGraphql(new Request('https://crm.example.test/graphql', {
    method: 'POST', headers: { 'content-type': 'application/json', cookie: `twenty_session=security-p1-session-${who}`, 'x-workspace-id': workspace },
    body: JSON.stringify({ operationName, query, variables }),
  }), env))!;
  return { status: response.status, body: await response.json() as Record<string, any> };
};
const rest = (who: Who, method: string, path: string) => handleD1Crm(new Request(`https://crm.example.test${path}`, {
  method, headers: { cookie: `twenty_session=security-p1-session-${who}`, 'x-workspace-id': workspace },
}), env);

describe('REST routing', () => {
  it('never treats an unmatched /api/crm path as a contact delete, and keeps the permission check on real deletes', async () => {
    const contact = '9f1c2b3a-4d5e-4f60-8a7b-1c2d3e4f5a6b';
    db.prepare('INSERT INTO contacts (id,workspace_id,first_name,last_name,email,created_at,updated_at) VALUES (?,?,?,?,?,?,?)').run(contact, workspace, 'Kept', 'Contact', 'kept@example.invalid', now, now);
    db.prepare('INSERT INTO workspace_settings VALUES (?,?,?,?,?)').run(workspace, 'permissions', JSON.stringify({ owner: { read: true, create: true, update: true, delete: true }, member: { read: true, create: true, update: true, delete: false } }), now, people.owner);
    for (const path of [`/api/crm/anything/${contact}`, `/api/crm/${contact}`]) expect((await rest('member', 'DELETE', path))!.status).toBe(404);
    // Even an owner, who may delete contacts, cannot reach the contact handler through an unmatched path.
    for (const path of [`/api/crm/anything/${contact}`, `/api/crm/contacts/extra/${contact}`, `/api/crm/${contact}`]) expect((await rest('owner', 'DELETE', path))!.status).toBe(404);
    expect((await rest('member', 'DELETE', `/api/crm/contacts/${contact}`))!.status).toBe(403);
    expect(db.prepare('SELECT COUNT(*) AS n FROM contacts').get()).toEqual({ n: 1 });
  });
});

describe('AI chat privacy', () => {
  const thread = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d';
  beforeEach(() => {
    db.prepare('INSERT INTO ai_chat_threads (id,workspace_id,title,created_by,created_at,updated_at) VALUES (?,?,?,?,?,?)').run(thread, workspace, 'Owner strategy', people.owner, now, now);
    db.prepare('INSERT INTO ai_chat_messages (id,thread_id,workspace_id,role,content,created_at) VALUES (?,?,?,?,?,?)').run('m1', thread, workspace, 'user', 'private prompt', now);
  });

  it('lets a member see, read and change only their own threads', async () => {
    const list = await graphql('member', 'GetChatThreads', 'query GetChatThreads { chatThreads { id title } }');
    expect(list.body.data.chatThreads).toEqual([]);
    const read = await graphql('member', 'GetChatMessages', 'query GetChatMessages($threadId: UUID!) { chatMessages(threadId: $threadId) { id } }', { threadId: thread });
    expect(read.status).toBe(404);
    expect(JSON.stringify(read.body)).not.toContain('private prompt');
    expect((await graphql('member', 'DeleteChatThread', 'mutation DeleteChatThread($id: UUID!) { deleteChatThread(id: $id) }', { id: thread })).status).toBe(404);
    expect(db.prepare('SELECT COUNT(*) AS n FROM ai_chat_threads').get()).toEqual({ n: 1 });
    const own = await graphql('owner', 'GetChatMessages', 'query GetChatMessages($threadId: UUID!) { chatMessages(threadId: $threadId) { id } }', { threadId: thread });
    expect(own.body.data.chatMessages).toHaveLength(1);
  });

  it('reserves the admin chat views for owners and admins', async () => {
    const query = 'query GetAdminChatThreadMessages($threadId: UUID!) { getAdminChatThreadMessages(threadId: $threadId) { messages { id } } }';
    expect((await graphql('member', 'GetAdminChatThreadMessages', query, { threadId: thread })).status).toBe(403);
    expect((await graphql('member', 'GetAdminChatThreads', 'query GetAdminChatThreads($limit: Int) { getAdminChatThreads(limit: $limit) { threads { id } } }', { limit: 20 })).status).toBe(403);
    expect((await graphql('admin', 'GetAdminChatThreadMessages', query, { threadId: thread })).body.data.getAdminChatThreadMessages.messages).toHaveLength(1);
  });
});

describe('workspace ownership', () => {
  const role = (who: Who, target: Who, roleId: string) => compatibilityId(`member:${workspace}:${people[target]}`).then(workspaceMemberId =>
    graphql(who, 'UpdateWorkspaceMemberRole', 'mutation UpdateWorkspaceMemberRole($workspaceMemberId: UUID!, $roleId: UUID!) { updateWorkspaceMemberRole(workspaceMemberId: $workspaceMemberId, roleId: $roleId) { id } }', { workspaceMemberId, roleId }));
  const roleOf = (who: Who) => (db.prepare('SELECT role FROM workspace_members WHERE identity_subject = ?').get(people[who]) as { role: string }).role;

  it('forbids an admin from demoting an owner', async () => {
    expect((await role('admin', 'owner', 'member')).status).toBe(403);
    expect(roleOf('owner')).toBe('owner');
  });

  it('keeps at least one owner, while allowing a demotion once another owner exists', async () => {
    const last = await role('owner', 'owner', 'admin');
    expect(last.status).toBe(409);
    expect(last.body.errors[0].extensions.code).toBe('FINAL_OWNER');
    expect(roleOf('owner')).toBe('owner');
    expect((await role('owner', 'admin', 'owner')).status).toBe(200);
    expect((await role('owner', 'owner', 'admin')).status).toBe(200);
    expect(roleOf('owner')).toBe('admin');
  });

  it('applies the same rules to the REST member endpoint', async () => {
    const put = (who: Who, target: Who, body: Record<string, unknown>) => handleD1Crm(new Request(`https://crm.example.test/api/crm/members/${encodeURIComponent(people[target])}`, {
      method: 'PUT', headers: { 'content-type': 'application/json', cookie: `twenty_session=security-p1-session-${who}`, 'x-workspace-id': workspace }, body: JSON.stringify(body),
    }), env);
    expect((await put('admin', 'owner', { status: 'suspended' }))!.status).toBe(403);
    expect((await put('admin', 'member', { role: 'owner' }))!.status).toBe(403);
    expect(roleOf('owner')).toBe('owner');
  });
});

describe('job dead-letter routing', () => {
  it('routes each deployment\'s jobs DLQ to the failure ledger, not back into the job consumer', () => {
    for (const name of ['twenty-jobs-dlq', 'acme-crm-jobs-dlq', 'globex-crm-jobs-dlq']) {
      expect(isJobsDlq(name)).toBe(true);
      expect(isEventsQueue(name)).toBe(false);
    }
    for (const name of ['acme-crm-jobs', 'acme-crm-events', 'acme-crm-events-dlq']) expect(isJobsDlq(name)).toBe(false);
  });
});
