import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handleGraphql } from '../src/graphql-compat';
import { deleteOrphanedAccountFiles, executeWorkspaceDeletion } from '../src/workspace-lifecycle';
import { compatibilityId } from '../src/compatibility-id';
import type { CloudflareTwentyJob, Env } from '../src/types';

const workspaceId = '2ad113f8-4a04-45ae-9dc8-2686c6c114e8';
const ownerId = 'de3f3a52-c4b9-4adb-92c3-d6ea46491aac';
const memberId = '4115fcd0-bc96-4e9c-abf5-01e76f23f488';
const now = '2026-09-18T12:00:00.000Z';
const sessionId = 'workspace-lifecycle-session';
let db: DatabaseSync;
let env: Env;
let objects: Map<string, Uint8Array>;

function d1(database: DatabaseSync) {
  const prepare = (sql: string) => ({
    bind(...values: unknown[]) {
      const statement = database.prepare(sql);
      return {
        first: async <T>() => statement.get(...values as never[]) as T ?? null,
        all: async <T>() => ({ results: statement.all(...values as never[]) as T[] }),
        run: async () => ({ success: true, meta: statement.run(...values as never[]) }),
      };
    },
  });
  return {
    prepare,
    batch: async (statements: { run: () => Promise<unknown> }[]) => {
      database.exec('BEGIN');
      try {
        const output = [];
        for (const statement of statements) output.push(await statement.run());
        database.exec('COMMIT');
        return output;
      } catch (cause) {
        database.exec('ROLLBACK');
        throw cause;
      }
    },
  };
}

async function bodyBytes(value: ReadableStream | ArrayBuffer | ArrayBufferView | string): Promise<Uint8Array> {
  if (typeof value === 'string') return new TextEncoder().encode(value);
  if (value instanceof ReadableStream) return new Uint8Array(await new Response(value).arrayBuffer());
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
}

beforeEach(() => {
  db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys=ON');
  for (const name of readdirSync(new URL('../migrations/', import.meta.url)).filter(name => name.endsWith('.sql')).sort()) {
    db.exec(readFileSync(new URL(`../migrations/${name}`, import.meta.url), 'utf8'));
  }
  objects = new Map();
  const storage = {
    put: vi.fn(async (key: string, value: ReadableStream | ArrayBuffer | ArrayBufferView | string) => {
      const bytes = await bodyBytes(value);
      objects.set(key, bytes);
      return { key, size: bytes.byteLength };
    }),
    delete: vi.fn(async (key: string | string[]) => {
      for (const item of Array.isArray(key) ? key : [key]) objects.delete(item);
    }),
    list: vi.fn(async ({ prefix }: { prefix?: string }) => ({
      objects: [...objects.keys()].filter(key => !prefix || key.startsWith(prefix)).map(key => ({ key })),
      truncated: false,
    })),
  };
  env = { CRM_DB: d1(db), STORAGE: storage, JOBS_QUEUE: { send: vi.fn() }, ACCESS_REQUIRED: 'true' } as unknown as Env;
  db.prepare('INSERT INTO workspaces (id,name,created_at) VALUES (?,?,?)').run(workspaceId, 'Lifecycle', now);
  db.prepare('INSERT INTO native_users (id,email,password_hash,password_salt,created_at,updated_at) VALUES (?,?,?,?,?,?)').run(ownerId, 'owner@example.invalid', 'x', 'x', now, now);
  db.prepare('INSERT INTO native_users (id,email,password_hash,password_salt,created_at,updated_at) VALUES (?,?,?,?,?,?)').run(memberId, 'member@example.invalid', 'x', 'x', now, now);
  db.prepare("INSERT INTO workspace_members (workspace_id,identity_subject,role,status,created_at) VALUES (?,?,'owner','active',?)").run(workspaceId, `user:${ownerId}`, now);
  db.prepare("INSERT INTO workspace_members (workspace_id,identity_subject,role,status,created_at) VALUES (?,?,'member','active',?)").run(workspaceId, `user:${memberId}`, now);
  db.prepare('INSERT INTO native_sessions (id,workspace_id,identity_subject,created_at,last_seen_at,expires_at,revoked_at) VALUES (?,?,?,?,?,?,NULL)').run(sessionId, workspaceId, `user:${ownerId}`, now, now, '2099-01-01T00:00:00.000Z');
});

afterEach(() => db.close());

async function mutation(operationName: string, variables: Record<string, unknown> = {}) {
  const response = await handleGraphql(new Request('https://crm.test/graphql', {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: `twenty_session=${sessionId}`, 'x-workspace-id': workspaceId },
    body: JSON.stringify({ operationName, query: `mutation ${operationName} { ${operationName[0].toLowerCase()}${operationName.slice(1)} { id } }`, variables }),
  }), env);
  return { response: response!, json: await response!.json() as Record<string, any> };
}

describe('workspace lifecycle', () => {
  it('activates the authenticated workspace and records lifecycle state', async () => {
    const { response } = await mutation('ActivateWorkspace', { input: { displayName: 'Lifecycle' } });
    expect(response.status).toBe(200);
    expect(db.prepare('SELECT activation_status FROM workspace_lifecycle WHERE workspace_id=?').get(workspaceId)).toEqual({ activation_status: 'ACTIVE' });
  });

  it('prevents deletion of the final owner membership', async () => {
    const { response, json } = await mutation('DeleteUserWorkspace', { workspaceMemberIdToDelete: `user:${ownerId}` });
    expect(response.status).toBe(409);
    expect(json.errors[0].extensions.code).toBe('FINAL_OWNER');
  });

  it('accepts a real GraphQL multipart workspace logo and persists it in R2 metadata', async () => {
    const data = new FormData();
    data.set('operations', JSON.stringify({ operationName: 'UploadWorkspaceLogo', query: 'mutation UploadWorkspaceLogo($file: Upload!) { uploadWorkspaceLogo(file: $file) { url } }', variables: { file: null } }));
    data.set('map', JSON.stringify({ 0: ['variables.file'] }));
    data.set('0', new File([new Uint8Array([137, 80, 78, 71])], 'logo.png', { type: 'image/png' }));
    const response = (await handleGraphql(new Request('https://crm.test/graphql', { method: 'POST', headers: { cookie: `twenty_session=${sessionId}`, 'x-workspace-id': workspaceId }, body: data }), env))!;
    const json = await response.json() as Record<string, any>;
    expect(response.status).toBe(200);
    expect(json.data.uploadWorkspaceLogo.url).toMatch(/^\/file\/core-picture\//);
    expect(db.prepare('SELECT logo_object_key FROM workspace_lifecycle WHERE workspace_id=?').get(workspaceId)).toMatchObject({ logo_object_key: expect.stringContaining(`/workspace-logo/`) });
    expect(db.prepare('SELECT COUNT(*) AS count FROM r2_object_owners').get()).toEqual({ count: 0 });
    expect(objects.size).toBe(1);
    expect(db.prepare('SELECT uploaded_by FROM crm_files').get()).toEqual({ uploaded_by: `user:${ownerId}` });
  });

  it('accepts profile pictures between 5 MiB and the UI 10 MiB limit', async () => {
    const data = new FormData();
    data.set('operations', JSON.stringify({ operationName: 'UploadWorkspaceMemberProfilePicture', query: 'mutation UploadWorkspaceMemberProfilePicture($file: Upload!) { uploadWorkspaceMemberProfilePicture(file: $file) { id url } }', variables: { file: null } }));
    data.set('map', JSON.stringify({ 0: ['variables.file'] }));
    data.set('0', new File([new Uint8Array(6 * 1024 * 1024)], 'avatar.jpg', { type: 'image/jpeg' }));
    const response = (await handleGraphql(new Request('https://crm.test/graphql', { method: 'POST', headers: { cookie: `twenty_session=${sessionId}`, 'x-workspace-id': workspaceId }, body: data }), env))!;
    const json = await response.json() as Record<string, any>;
    expect(response.status).toBe(200);
    expect(json.data.uploadWorkspaceMemberProfilePicture.url).toMatch(/^\/file\/core-picture\//);
    expect(db.prepare('SELECT identity_subject,resource_type FROM r2_object_owners').get()).toEqual({ identity_subject: `user:${ownerId}`, resource_type: 'member_picture' });
    const current = (await handleGraphql(new Request('https://crm.test/metadata', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: `twenty_session=${sessionId}`, 'x-workspace-id': workspaceId },
      body: JSON.stringify({ operationName: 'GetCurrentUser', query: 'query GetCurrentUser { currentUser { workspaceMember { avatarUrl } } }', variables: {} }),
    }), env))!;
    expect(await current.json()).toMatchObject({
      data: { currentUser: { workspaceMember: { avatarUrl: json.data.uploadWorkspaceMemberProfilePicture.url } } },
    });
  });

  it('removes a member profile picture from both D1 and R2', async () => {
    const data = new FormData();
    data.set('operations', JSON.stringify({ operationName: 'UploadWorkspaceMemberProfilePicture', query: 'mutation UploadWorkspaceMemberProfilePicture($file: Upload!) { uploadWorkspaceMemberProfilePicture(file: $file) { id url } }', variables: { file: null } }));
    data.set('map', JSON.stringify({ 0: ['variables.file'] }));
    data.set('0', new File([new Uint8Array([137, 80, 78, 71])], 'avatar.png', { type: 'image/png' }));
    const uploaded = (await handleGraphql(new Request('https://crm.test/graphql', { method: 'POST', headers: { cookie: `twenty_session=${sessionId}`, 'x-workspace-id': workspaceId }, body: data }), env))!;
    expect(uploaded.status).toBe(200);
    const memberCompatibilityId = await compatibilityId(`member:${workspaceId}:user:${ownerId}`);
    const removed = await mutation('UpdateWorkspaceMemberSettings', { input: { workspaceMemberId: memberCompatibilityId, update: { avatarUrl: null } } });
    expect(removed.response.status).toBe(200);
    expect(db.prepare('SELECT 1 FROM workspace_member_pictures WHERE workspace_id=?').get(workspaceId)).toBeUndefined();
    expect(db.prepare('SELECT 1 FROM crm_files WHERE workspace_id=?').get(workspaceId)).toBeUndefined();
    expect(objects.size).toBe(0);
  });

  it('durably queues deletion and the worker removes both R2 data and the workspace', async () => {
    objects.set(`crm/${workspaceId}/attachment`, new Uint8Array([1]));
    objects.set(`profiles/${workspaceId}/logo`, new Uint8Array([2]));
    const { response } = await mutation('DeleteCurrentWorkspace');
    expect(response.status).toBe(200);
    expect(env.JOBS_QUEUE.send).toHaveBeenCalledOnce();
    const job = vi.mocked(env.JOBS_QUEUE.send).mock.calls[0][0] as CloudflareTwentyJob;
    const executed = await executeWorkspaceDeletion(job, env);
    expect(executed.status).toBe(204);
    expect(db.prepare('SELECT id FROM workspaces WHERE id=?').get(workspaceId)).toBeUndefined();
    expect(objects.size).toBe(0);
  });

  it('still refuses when the deletion was withdrawn while files were being removed', async () => {
    await mutation('DeleteCurrentWorkspace');
    const job = vi.mocked(env.JOBS_QUEUE.send).mock.calls[0][0] as CloudflareTwentyJob;
    vi.mocked(env.STORAGE.list).mockImplementationOnce(async () => { db.prepare("UPDATE workspace_lifecycle SET activation_status='ACTIVE'").run(); return { objects: [], truncated: false } as never; });
    expect((await executeWorkspaceDeletion(job, env)).status).toBe(409);
    expect(db.prepare('SELECT id FROM workspaces WHERE id=?').get(workspaceId)).toBeDefined();
  });

  it('finishes the account cleanup when another delivery deleted the workspace meanwhile', async () => {
    db.prepare('DELETE FROM workspace_members WHERE workspace_id=? AND identity_subject=?').run(workspaceId, `user:${memberId}`);
    await mutation('DeleteCurrentWorkspace', { input: { deleteOrphanedAccount: true } });
    const job = vi.mocked(env.JOBS_QUEUE.send).mock.calls[0][0] as CloudflareTwentyJob;
    vi.mocked(env.STORAGE.list).mockImplementationOnce(async () => { db.prepare('DELETE FROM workspaces WHERE id=?').run(workspaceId); return { objects: [], truncated: false } as never; });
    expect((await executeWorkspaceDeletion(job, env)).status).toBe(204);
    expect(db.prepare('SELECT id FROM native_users WHERE id=?').get(ownerId)).toBeUndefined();
  });

  it('optionally removes the native account after its final disposable workspace is deleted', async () => {
    db.prepare('DELETE FROM workspace_members WHERE workspace_id=? AND identity_subject=?').run(workspaceId, `user:${memberId}`);
    const { response } = await mutation('DeleteCurrentWorkspace', { input: { deleteOrphanedAccount: true } });
    expect(response.status).toBe(200);
    const job = vi.mocked(env.JOBS_QUEUE.send).mock.calls[0][0] as CloudflareTwentyJob;
    expect(job.data).toMatchObject({ deleteOrphanedAccount: true, actorSubject: `user:${ownerId}` });
    const executed = await executeWorkspaceDeletion(job, env);
    expect(executed.status).toBe(204);
    expect(db.prepare('SELECT id FROM workspaces WHERE id=?').get(workspaceId)).toBeUndefined();
    expect(db.prepare('SELECT id FROM native_users WHERE id=?').get(ownerId)).toBeUndefined();
    db.prepare('INSERT INTO native_users (id,email,password_hash,password_salt,created_at,updated_at) VALUES (?,?,?,?,?,?)').run(ownerId, 'owner@example.invalid', 'x', 'x', now, now);
    expect((await executeWorkspaceDeletion(job, env)).status).toBe(204);
    expect(db.prepare('SELECT id FROM native_users WHERE id=?').get(ownerId)).toBeUndefined();
  });

  it('deletes the native account, its connected-provider credentials, and all tracked R2 objects', async () => {
    db.prepare("UPDATE workspace_members SET role='owner' WHERE workspace_id=? AND identity_subject=?").run(workspaceId, `user:${memberId}`);
    const accountId = crypto.randomUUID();
    const objectKey = `crm/${workspaceId}/owned/avatar.png`;
    objects.set(objectKey, new Uint8Array([1, 2, 3]));
    db.prepare("INSERT INTO integration_accounts (id,workspace_id,account_type,name,status,config_json,created_at,updated_at) VALUES (?,?,?,'Owned account','connected','{}',?,?)").run(accountId, workspaceId, 'google', now, now);
    db.prepare('INSERT INTO integration_account_owners (account_id,workspace_id,identity_subject,created_at) VALUES (?,?,?,?)').run(accountId, workspaceId, `user:${ownerId}`, now);
    db.prepare("INSERT INTO integration_credentials (account_id,workspace_id,provider,encrypted_tokens,token_iv,scopes_json,created_at,updated_at) VALUES (?,?,?,'ciphertext','iv','[]',?,?)").run(accountId, workspaceId, 'google', now, now);
    db.prepare('INSERT INTO r2_object_owners (object_key,workspace_id,identity_subject,resource_type,created_at) VALUES (?,?,?,?,?)').run(objectKey, workspaceId, `user:${ownerId}`, 'member_picture', now);

    const { response, json } = await mutation('DeleteUserAccount');

    expect(response.status).toBe(200);
    expect(json.data.deleteUser.id).toBe(ownerId);
    expect(response.headers.get('set-cookie')).toContain('Max-Age=0');
    expect(db.prepare('SELECT id FROM native_users WHERE id=?').get(ownerId)).toBeUndefined();
    expect(db.prepare('SELECT id FROM native_sessions WHERE identity_subject=?').get(`user:${ownerId}`)).toBeUndefined();
    expect(db.prepare('SELECT id FROM integration_accounts WHERE id=?').get(accountId)).toBeUndefined();
    expect(db.prepare('SELECT account_id FROM integration_credentials WHERE account_id=?').get(accountId)).toBeUndefined();
    expect(db.prepare('SELECT object_key FROM r2_object_owners WHERE object_key=?').get(objectKey)).toBeUndefined();
    expect(objects.has(objectKey)).toBe(false);
  });

  it('keeps the list of files of a deleted account until R2 confirms, and the sweep finishes the job', async () => {
    db.prepare("UPDATE workspace_members SET role='owner' WHERE workspace_id=? AND identity_subject=?").run(workspaceId, `user:${memberId}`);
    const objectKey = `crm/${workspaceId}/owned/retry.png`;
    objects.set(objectKey, new Uint8Array([1]));
    db.prepare('INSERT INTO r2_object_owners (object_key,workspace_id,identity_subject,resource_type,created_at) VALUES (?,?,?,?,?)').run(objectKey, workspaceId, `user:${ownerId}`, 'member_picture', now);
    vi.mocked(env.STORAGE.delete).mockRejectedValueOnce(new Error('temporary R2 failure'));

    const { response, json } = await mutation('DeleteUserAccount');

    expect(response.status, JSON.stringify(json)).toBe(200);
    expect(db.prepare('SELECT id FROM native_users WHERE id=?').get(ownerId)).toBeUndefined();
    expect(db.prepare('SELECT object_key FROM r2_object_owners WHERE object_key=?').get(objectKey)).toEqual({ object_key: objectKey });
    db.prepare('INSERT INTO r2_object_owners (object_key,workspace_id,identity_subject,resource_type,created_at) VALUES (?,?,?,?,?)').run('crm/kept.png', workspaceId, `user:${memberId}`, 'member_picture', now);
    expect(await deleteOrphanedAccountFiles(env)).toBe(1);
    expect(objects.has(objectKey)).toBe(false);
    expect(db.prepare('SELECT object_key FROM r2_object_owners').all()).toEqual([{ object_key: 'crm/kept.png' }]);
  });

  it('deletes no files when the account deletion is refused at commit', async () => {
    db.prepare("UPDATE workspace_members SET role='owner' WHERE workspace_id=? AND identity_subject=?").run(workspaceId, `user:${memberId}`);
    const objectKey = `crm/${workspaceId}/owned/kept.png`;
    objects.set(objectKey, new Uint8Array([1]));
    db.prepare('INSERT INTO r2_object_owners (object_key,workspace_id,identity_subject,resource_type,created_at) VALUES (?,?,?,?,?)').run(objectKey, workspaceId, `user:${ownerId}`, 'member_picture', now);
    const batch = env.CRM_DB!.batch.bind(env.CRM_DB);
    env.CRM_DB!.batch = (async (statements: D1PreparedStatement[]) => { db.prepare("UPDATE workspace_members SET role='member' WHERE identity_subject=?").run(`user:${memberId}`); return batch(statements); }) as never;

    expect((await mutation('DeleteUserAccount')).response.status).toBe(409);
    expect(db.prepare('SELECT id FROM native_users WHERE id=?').get(ownerId)).toEqual({ id: ownerId });
    expect(objects.has(objectKey)).toBe(true);
  });

  it('always removes reserved disposable journey identities after workspace cleanup', async () => {
    db.prepare("UPDATE native_users SET email='workflow-journey-test@example.invalid' WHERE id=?").run(ownerId);
    db.prepare('DELETE FROM workspace_members WHERE workspace_id=? AND identity_subject=?').run(workspaceId, `user:${memberId}`);
    const { response } = await mutation('DeleteCurrentWorkspace', { input: { deleteOrphanedAccount: true } });
    expect(response.status).toBe(200);
    expect(db.prepare('SELECT id FROM native_users WHERE id=?').get(ownerId)).toBeUndefined();
    const job = vi.mocked(env.JOBS_QUEUE.send).mock.calls[0][0] as CloudflareTwentyJob;
    const executed = await executeWorkspaceDeletion(job, env);
    expect(executed.status).toBe(204);
    expect(db.prepare('SELECT id FROM native_users WHERE id=?').get(ownerId)).toBeUndefined();
  });

  it('enables and persists the native member profile contract', async () => {
    const memberCompatibilityId = await compatibilityId(`member:${workspaceId}:user:${ownerId}`);
    const updated = await mutation('UpdateWorkspaceMemberSettings', { input: { workspaceMemberId: memberCompatibilityId, update: { name: { firstName: 'Riki', lastName: 'Trader' }, timeZone: 'America/New_York' } } });
    expect(updated.response.status).toBe(200);
    expect(updated.json.data.updateWorkspaceMemberSettings).toBe(true);
    const currentResponse = (await handleGraphql(new Request('https://crm.test/graphql', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: `twenty_session=${sessionId}`, 'x-workspace-id': workspaceId },
      body: JSON.stringify({ operationName: 'CurrentUser', query: 'query CurrentUser { currentUser { id } }' }),
    }), env))!;
    const current = await currentResponse.json() as Record<string, any>;
    expect(current.data.currentUser.workspaceMember.name).toEqual({ __typename: 'FullName', firstName: 'Riki', lastName: 'Trader' });
    // Email is not self-editable: an unverified change could hijack another person's hub sign-in.
    expect(current.data.currentUser.currentWorkspace.editableProfileFields).toEqual(['firstName', 'lastName', 'profilePicture']);
    const before = db.prepare('SELECT email FROM native_users WHERE id=?').get(ownerId);
    const email = await mutation('UpdateUserEmail', { newEmail: 'updated@example.invalid', verifyEmailRedirectPath: '/verify-email' });
    expect(email.response.status).toBe(403);
    expect(email.json.errors[0].extensions.code).toBe('EMAIL_VERIFICATION_REQUIRED');
    expect(db.prepare('SELECT email FROM native_users WHERE id=?').get(ownerId)).toEqual(before);
  });

  it('persists the exact workspace displayName contract across current-user reloads', async () => {
    const renamed = await mutation('UpdateWorkspace', { input: { displayName: 'Permanent workspace name', isPublicInviteLinkEnabled: true } });
    expect(renamed.response.status).toBe(200);
    expect(renamed.json.data.updateWorkspace.displayName).toBe('Permanent workspace name');
    const currentResponse = (await handleGraphql(new Request('https://crm.test/graphql', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: `twenty_session=${sessionId}`, 'x-workspace-id': workspaceId },
      body: JSON.stringify({ operationName: 'CurrentUser', query: 'query CurrentUser { currentUser { id } }' }),
    }), env))!;
    const current = await currentResponse.json() as Record<string, any>;
    expect(current.data.currentUser.currentWorkspace.displayName).toBe('Permanent workspace name');
    expect(current.data.currentUser.currentWorkspace.isPublicInviteLinkEnabled).toBe(true);
    expect(current.data.currentUser.availableWorkspaces.availableWorkspacesForSignIn[0].displayName).toBe('Permanent workspace name');
  });
});
