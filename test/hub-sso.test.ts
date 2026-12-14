import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { accessIdentityForRequest } from '../src/access';
import { handleGraphql } from '../src/graphql-compat';
import { __resetHubLivenessCache, handleHubSso, resolveHubLoginCode, roleForLevel, type HubIdentity } from '../src/hub-sso';
import { createNativeSession, nativeSessionIdentity } from '../src/native-auth';
import type { Env } from '../src/types';

const workspace = '22222222-2222-4222-8222-222222222222';
const hubSid = '33333333-3333-4333-8333-333333333333';
let db: DatabaseSync; let env: Env; let identity: HubIdentity; let liveSessions: Set<string>;

const prepare = (sql: string) => ({ bind: (...values: unknown[]) => { const s = () => db.prepare(sql); return { first: async () => s().get(...values as never[]) ?? null, all: async () => ({ results: s().all(...values as never[]) }), run: async () => ({ success: true, meta: s().run(...values as never[]) }) }; } });
const batch = async (stmts: { run: () => Promise<unknown> }[]) => { db.exec('BEGIN'); try { const out = []; for (const st of stmts) out.push(await st.run()); db.exec('COMMIT'); return out; } catch (e) { db.exec('ROLLBACK'); throw e; } };
const who = (over: Partial<Extract<HubIdentity, { ok: true }>> = {}): HubIdentity => ({ ok: true, project: 'acme', sessionId: hubSid, userId: 'hub-user', email: 'Crew@ACME.test', name: 'Crew', level: 3, levelName: 'Staff', departments: ['operations'], allowed: true, ...over });
const sso = (cookie = 'hub_session=abc') => handleHubSso(new Request('https://crm.acme.test/api/auth/hub', { headers: { cookie } }), env);
const sessionCookie = (res: Response) => res.headers.get('set-cookie')!.match(/twenty_session=([^;]+)/)![1];
const asBrowser = (sid: string) => new Request('https://crm.acme.test/graphql', { headers: { cookie: `twenty_session=${sid}` } });

beforeEach(() => {
  db = new DatabaseSync(':memory:'); db.exec('PRAGMA foreign_keys=ON');
  for (const name of readdirSync(new URL('../migrations/', import.meta.url)).filter((n) => n.endsWith('.sql')).sort()) db.exec(readFileSync(new URL(`../migrations/${name}`, import.meta.url), 'utf8'));
  db.prepare('INSERT INTO workspaces VALUES (?,?,?)').run(workspace, 'Acme Inc.', new Date().toISOString());
  identity = who(); liveSessions = new Set([hubSid]); __resetHubLivenessCache();
  env = {
    ACCESS_REQUIRED: 'true', CRM_DB: { prepare, batch }, HUB_PROJECT: 'acme', HUB_WORKSPACE_ID: workspace, HUB_LOGIN_URL: 'https://hub.acme.test/login?next=/go/crm',
    HUB: { verify: async (cookie: string, app: string) => (cookie.includes('hub_session=') && app === 'crm' ? identity : { ok: false, project: 'acme', reason: 'no_session' }), sessionActive: async (sid: string) => liveSessions.has(sid) },
  } as unknown as Env;
});
afterEach(() => db.close());

describe('hub SSO entry', () => {
  it('creates the user, adds them to the one workspace with the mapped role, and hands off through /verify', async () => {
    const res = (await sso())!;
    expect(res.status).toBe(302);
    const location = res.headers.get('location')!;
    expect(location).toMatch(/^\/verify\?loginToken=hub_[a-f0-9]{64}$/);
    const sid = sessionCookie(res);
    expect(location).not.toContain(sid);
    expect(db.prepare("SELECT email FROM native_users").get()).toEqual({ email: 'crew@acme.test' });
    expect(db.prepare('SELECT role, status FROM workspace_members WHERE workspace_id = ?').get(workspace)).toEqual({ role: 'member', status: 'active' });
    expect(await resolveHubLoginCode(env, decodeURIComponent(location.split('=')[1]))).toBe(sid);
    expect(await nativeSessionIdentity(asBrowser(sid), env)).toMatchObject({ email: 'crew@acme.test', workspaceId: workspace });
  });

  it('adopts an existing CRM account by email only on first contact, then follows the immutable hub user id', async () => {
    db.prepare('INSERT INTO native_users VALUES (?,?,?,?,?,?)').run('u1', 'crew@acme.test', 'h', 's', 'now', 'now');
    await sso();
    expect(db.prepare('SELECT project, hub_user_id, native_user_id FROM hub_identities').get()).toEqual({ project: 'acme', hub_user_id: 'hub-user', native_user_id: 'u1' });
    identity = who({ email: 'renamed-at-hub@acme.test' });
    await sso();
    expect(db.prepare('SELECT COUNT(*) AS n FROM native_users').get()).toEqual({ n: 1 });
    expect(db.prepare("SELECT COUNT(*) AS n FROM workspace_members WHERE identity_subject = 'user:u1'").get()).toEqual({ n: 1 });
  });

  it('blocks the Staff-to-Owner takeover: no email self-change, and a self-assigned email never captures an Owner sign-in', async () => {
    const staff = sessionCookie((await sso())!);
    // Exactly what the shipped frontend sends from Settings → Profile.
    const change = await handleGraphql(new Request('https://crm.acme.test/graphql', { method: 'POST', headers: { 'content-type': 'application/json', cookie: `twenty_session=${staff}`, 'x-workspace-id': workspace }, body: JSON.stringify({ operationName: 'UpdateUserEmail', variables: { newEmail: 'boss@acme.test', verifyEmailRedirectPath: '/verify-email' }, query: 'mutation UpdateUserEmail($newEmail: String!, $verifyEmailRedirectPath: String) { updateUserEmail(newEmail: $newEmail, verifyEmailRedirectPath: $verifyEmailRedirectPath) }' }) }), { ...env, HUB_REQUIRED: 'true' } as Env);
    expect(change!.status).toBe(403);
    expect(db.prepare("SELECT email FROM native_users").get()).toEqual({ email: 'crew@acme.test' });
    // Even if the Staff account already held the Owner's email (e.g. set before this fix), the Owner's sign-in is refused, not merged.
    db.prepare("UPDATE native_users SET email = 'boss@acme.test'").run();
    identity = who({ userId: 'hub-owner', email: 'Boss@ACME.test', level: 1, levelName: 'Owner', sessionId: '44444444-4444-4444-8444-444444444444' });
    liveSessions.add('44444444-4444-4444-8444-444444444444');
    const owner = (await sso())!;
    expect(owner.status).toBe(403);
    expect(await owner.text()).toContain('Account conflict');
    expect(db.prepare('SELECT role, status FROM workspace_members').all()).toEqual([{ role: 'member', status: 'active' }]);
    expect(db.prepare("SELECT COUNT(*) AS n FROM workspace_members WHERE role = 'owner'").get()).toEqual({ n: 0 });
  });

  it('never matches an Owner or Manager by email, so an email planted before the fix cannot capture them', async () => {
    // An unlinked account that set its email to the Owner's before email self-change was disabled.
    db.prepare('INSERT INTO native_users VALUES (?,?,?,?,?,?)').run('planted', 'boss@acme.test', 'h', 's', 'now', 'now');
    db.prepare("INSERT INTO workspace_members VALUES (?, 'user:planted', 'member', 'active', 'now')").run(workspace);
    for (const level of [1, 2]) {
      identity = who({ userId: `hub-l${level}`, email: 'Boss@ACME.test', level });
      const res = (await sso())!;
      expect(res.status).toBe(403);
      expect(await res.text()).toContain('Account conflict');
    }
    expect(db.prepare('SELECT COUNT(*) AS n FROM hub_identities').get()).toEqual({ n: 0 });
    expect(db.prepare("SELECT role FROM workspace_members WHERE identity_subject = 'user:planted'").get()).toEqual({ role: 'member' });
  });

  it('gives a new Owner or Manager a fresh CRM user, and signs a bound one in by hub user id alone', async () => {
    identity = who({ userId: 'hub-manager', email: 'manager@acme.test', level: 2 });
    expect((await sso())!.status).toBe(302);
    const bound = db.prepare("SELECT native_user_id AS id FROM hub_identities WHERE hub_user_id = 'hub-manager'").get() as { id: string };
    expect(db.prepare('SELECT role FROM workspace_members WHERE identity_subject = ?').get(`user:${bound.id}`)).toEqual({ role: 'admin' });
    db.prepare('INSERT INTO native_users VALUES (?,?,?,?,?,?)').run('owner-crm', 'owner@acme.test', 'h', 's', 'now', 'now');
    db.prepare("INSERT INTO hub_identities VALUES ('acme', 'hub-owner', 'owner-crm', 'now')").run();
    identity = who({ userId: 'hub-owner', email: 'owner@acme.test', level: 1 });
    expect((await sso())!.status).toBe(302);
    expect(db.prepare("SELECT role FROM workspace_members WHERE identity_subject = 'user:owner-crm'").get()).toEqual({ role: 'owner' });
  });

  it('never raises an existing member above their CRM role, and lowers one above the hub level cap', async () => {
    db.prepare('INSERT INTO native_users VALUES (?,?,?,?,?,?)').run('u1', 'crew@acme.test', 'h', 's', 'now', 'now');
    db.prepare("INSERT INTO workspace_members VALUES (?, 'user:u1', 'member', 'active', 'now')").run(workspace);
    db.prepare("INSERT INTO hub_identities VALUES ('acme', 'hub-user', 'u1', 'now')").run();
    identity = who({ level: 1, levelName: 'Owner' });
    expect((await sso())!.status).toBe(302);
    expect(db.prepare("SELECT role FROM workspace_members WHERE identity_subject = 'user:u1'").get()).toEqual({ role: 'member' });
    db.prepare("UPDATE workspace_members SET role = 'owner' WHERE identity_subject = 'user:u1'").run();
    identity = who({ level: 3 });
    // The only owner keeps ownership and is refused, rather than stranding the workspace.
    const refused = (await sso())!;
    expect(refused.status).toBe(403);
    expect(refused.headers.get('set-cookie')).toBeNull();
    expect(db.prepare("SELECT role FROM workspace_members WHERE identity_subject = 'user:u1'").get()).toEqual({ role: 'owner' });
    db.prepare("INSERT INTO workspace_members VALUES (?, 'user:other-owner', 'owner', 'active', 'now')").run(workspace);
    identity = who({ level: 3 });
    expect((await sso())!.status).toBe(302);
    expect(db.prepare("SELECT role FROM workspace_members WHERE identity_subject = 'user:u1'").get()).toEqual({ role: 'member' });
  });

  it('refuses a deactivated member instead of reactivating them, and opens no session', async () => {
    db.prepare('INSERT INTO native_users VALUES (?,?,?,?,?,?)').run('u1', 'crew@acme.test', 'h', 's', 'now', 'now');
    db.prepare("INSERT INTO workspace_members VALUES (?, 'user:u1', 'admin', 'suspended', 'now')").run(workspace);
    db.prepare("INSERT INTO hub_identities VALUES ('acme', 'hub-user', 'u1', 'now')").run();
    identity = who({ level: 1, levelName: 'Owner' });
    const res = (await sso())!;
    expect(res.status).toBe(403);
    expect(res.headers.get('set-cookie')).toBeNull();
    expect(db.prepare("SELECT role, status FROM workspace_members WHERE identity_subject = 'user:u1'").get()).toEqual({ role: 'admin', status: 'suspended' });
    expect(db.prepare('SELECT COUNT(*) AS n FROM native_sessions').get()).toEqual({ n: 0 });
  });

  it('accepts a hub login code exactly once through the frontend /verify exchange', async () => {
    const res = (await sso())!;
    const loginToken = decodeURIComponent(res.headers.get('location')!.split('=')[1]);
    const exchange = () => handleGraphql(new Request('https://crm.acme.test/graphql', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ operationName: 'GetAuthTokensFromLoginToken', variables: { loginToken, origin: 'https://crm.acme.test' }, query: 'mutation GetAuthTokensFromLoginToken($loginToken: String!, $origin: String!) { getAuthTokensFromLoginToken(loginToken: $loginToken, origin: $origin) { tokens { accessOrWorkspaceAgnosticToken { token } } } }' }) }), env);
    expect((await exchange())!.status).toBe(200);
    expect((await exchange())!.status).toBe(401);
    expect(await resolveHubLoginCode(env, loginToken)).toBeNull();
  });

  it('maps hub levels to CRM roles', () => {
    expect([1, 2, 3, 4].map(roleForLevel)).toEqual(['owner', 'admin', 'member', 'member']);
  });

  it('refuses users whose level does not include the CRM', async () => {
    identity = who({ level: 4, allowed: false, reason: 'app_denied' });
    const res = (await sso())!;
    expect(res.status).toBe(403);
    expect(res.headers.get('set-cookie')).toBeNull();
    expect(db.prepare('SELECT COUNT(*) AS n FROM native_sessions').get()).toEqual({ n: 0 });
  });

  it('sends people who must enroll 2FA or change their password to the hub instead of a dead end', async () => {
    identity = who({ level: 1, allowed: false, reason: 'two_factor_required' });
    const tf = (await sso())!;
    expect(tf.status).toBe(302);
    expect(tf.headers.get('location')).toBe('https://hub.acme.test/security');
    identity = who({ allowed: false, reason: 'password_change_required' });
    expect((await sso())!.headers.get('location')).toBe('https://hub.acme.test/password');
    expect(db.prepare('SELECT COUNT(*) AS n FROM native_sessions').get()).toEqual({ n: 0 });
  });

  it("refuses a session issued by another project's hub", async () => {
    identity = who({ project: 'globex' });
    const res = (await sso())!;
    expect(res.status).toBe(403);
    expect(db.prepare('SELECT COUNT(*) AS n FROM native_users').get()).toEqual({ n: 0 });
  });

  it('sends browsers without a hub session to the hub sign-in', async () => {
    const res = (await sso(''))!;
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('https://hub.acme.test/login?next=/go/crm');
  });

  it('is inert when the binding is not configured', async () => {
    delete (env as Partial<Env>).HUB;
    expect((await sso())!.status).toBe(503);
    expect(await handleHubSso(new Request('https://crm.acme.test/api/auth/me'), env)).toBeNull();
  });
});

describe('hub session lifetime', () => {
  it('ends the CRM session when the hub session is revoked (logout everywhere)', async () => {
    const sid = sessionCookie((await sso())!);
    expect(await nativeSessionIdentity(asBrowser(sid), env)).not.toBeNull();
    liveSessions.delete(hubSid); __resetHubLivenessCache();
    expect(await nativeSessionIdentity(asBrowser(sid), env)).toBeNull();
    expect(db.prepare('SELECT revoked_at IS NOT NULL AS revoked FROM native_sessions WHERE id = ?').get(sid)).toEqual({ revoked: 1 });
  });

  it('keeps password sessions working until HUB_REQUIRED=true, then refuses them and password sign-in', async () => {
    db.prepare('INSERT INTO native_users VALUES (?,?,?,?,?,?)').run('u2', 'owner@acme.test', 'h', 's', 'now', 'now');
    db.prepare("INSERT INTO workspace_members VALUES (?, 'user:u2', 'owner', 'active', 'now')").run(workspace);
    const password = await createNativeSession(env, 'u2', workspace);
    expect(await nativeSessionIdentity(asBrowser(password.id), env)).not.toBeNull();
    env.HUB_REQUIRED = 'true';
    expect(await nativeSessionIdentity(asBrowser(password.id), env)).toBeNull();
    const signIn = (await handleGraphql(new Request('https://crm.acme.test/graphql', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ operationName: 'SignIn', variables: { email: 'owner@acme.test', password: 'x' }, query: 'mutation SignIn { signIn }' }) }), env))!;
    expect(signIn.status).toBe(403);
    // A hub-linked session is still accepted.
    const hub = sessionCookie((await sso())!);
    expect(await nativeSessionIdentity(asBrowser(hub), env)).not.toBeNull();
  });

  it('leaves agent API keys unaffected by the hub gate', async () => {
    env.HUB_REQUIRED = 'true';
    const token = `twenty_${'a'.repeat(40)}`;
    const hash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token)))].map((b) => b.toString(16).padStart(2, '0')).join('');
    db.prepare("INSERT INTO native_api_keys (id, workspace_id, name, token_hash, created_at, role) VALUES ('k1', ?, 'agent', ?, 'now', 'member')").run(workspace, hash);
    const actor = await accessIdentityForRequest(new Request('https://crm.acme.test/graphql', { headers: { authorization: `Bearer ${token}` } }), env);
    expect(actor).toMatchObject({ authenticationType: 'api-key', workspaceId: workspace });
  });
});
