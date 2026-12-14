// Project-hub single sign-on. The hub (project-hub repo) owns identity and app authorization;
// this Worker only asks it, over a service binding, who the browser is and whether `crm` is
// allowed. No signing secret is shared. A CRM native session created here is linked to the
// hub session, so hub logout or revocation ends it (see hubLinkAllows).
import type { Env } from './types';
import { commitKeepingOwner } from './crm-roles';
import { createNativeSession, hashPassword, nativeSessionCookie } from './native-auth';
import { providerDigest } from './provider-crypto';

export type HubIdentity =
  | { ok: true; project: string; sessionId: string; userId: string; email: string; name: string; level: number; levelName: string; departments: string[]; allowed: boolean; reason?: string }
  | { ok: false; project: string; reason: string };

export interface HubBinding {
  verify(cookieOrToken: string, appKey: string): Promise<HubIdentity>;
  sessionActive(sessionId: string): Promise<boolean>;
}

export const HUB_APP_KEY = 'crm';
const LOGIN_CODE_TTL_MS = 2 * 60_000;
/** Liveness answers are cached per isolate briefly so every GraphQL call is not an RPC. */
const LIVENESS_CACHE_MS = 15_000;
const liveness = new Map<string, { live: boolean; at: number }>();

export const hubRequired = (env: Env) => env.HUB_REQUIRED === 'true';

/** Hub level → CRM workspace role. 1 Owner → owner, 2 Manager → admin, 3 Staff / 4 Limited → member. */
export function roleForLevel(level: number): 'owner' | 'admin' | 'member' {
  return level === 1 ? 'owner' : level === 2 ? 'admin' : 'member';
}

const html = (status: number, title: string, body: string) =>
  new Response(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><body style="font-family:system-ui,sans-serif;max-width:440px;margin:15vh auto;padding:0 16px;line-height:1.5"><h1 style="font-size:20px">${title}</h1>${body}</body>`, {
    status, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
  });

export function hubLoginRedirect(env: Env): Response {
  return new Response(null, { status: 302, headers: { location: env.HUB_LOGIN_URL!, 'cache-control': 'no-store' } });
}

/** The hub's user admin, where people are added; it enforces its own admin sign-in. */
export const HUB_PEOPLE_PATH = '/admin/users';

/** GET /api/auth/hub — the CRM tile target. GET /_hub/people — Settings › Members "Add people in Hub".
 * Returns null for any other path. */
export async function handleHubSso(request: Request, env: Env): Promise<Response | null> {
  const url = new URL(request.url);
  if (url.pathname === '/_hub/people' && request.method === 'GET') {
    if (!env.HUB_LOGIN_URL) return Response.json({ error: 'hub is not configured' }, { status: 404 });
    return new Response(null, { status: 302, headers: { location: new URL(HUB_PEOPLE_PATH, env.HUB_LOGIN_URL).toString(), 'cache-control': 'no-store' } });
  }
  if (url.pathname !== '/api/auth/hub' || request.method !== 'GET') return null;
  if (!env.HUB || !env.HUB_PROJECT || !env.HUB_WORKSPACE_ID || !env.HUB_LOGIN_URL || !env.CRM_DB) return Response.json({ error: 'hub sign-in is not configured' }, { status: 503 });
  const who = await env.HUB.verify(request.headers.get('cookie') ?? '', HUB_APP_KEY);
  if (!who.ok) return hubLoginRedirect(env);
  const hubHome = new URL('/', env.HUB_LOGIN_URL).toString();
  if (who.project !== env.HUB_PROJECT) return html(403, 'Wrong sign-in', `<p>This session belongs to a different organization.</p><p><a href="${hubHome}">Go to the hub</a></p>`);
  // Fixable at the hub (enroll 2FA / set a new password): send the person there instead of a dead end.
  if (!who.allowed && who.reason === 'two_factor_required') return new Response(null, { status: 302, headers: { location: new URL('/security', env.HUB_LOGIN_URL).toString(), 'cache-control': 'no-store' } });
  if (!who.allowed && who.reason === 'password_change_required') return new Response(null, { status: 302, headers: { location: new URL('/password', env.HUB_LOGIN_URL).toString(), 'cache-control': 'no-store' } });
  if (!who.allowed) return html(403, 'Access denied', `<p>Your access level does not include the CRM.</p><p><a href="${hubHome}">Back to apps</a></p>`);
  const issued = await establishHubSession(env, who);
  if ('error' in issued && issued.error === 'member_deactivated') return html(403, 'Access removed', `<p>Your CRM access has been deactivated. Ask a CRM administrator to restore it.</p><p><a href="${hubHome}">Back to apps</a></p>`);
  if ('error' in issued && issued.error === 'final_owner') return html(403, 'Access level conflict', `<p>You are the only owner of this CRM, but your hub access level is below owner. Ask a hub administrator to restore your level or make someone else an owner first.</p>`);
  if ('error' in issued && issued.error === 'identity_conflict') return html(403, 'Account conflict', `<p>Your CRM account could not be linked to this sign-in. Ask a CRM administrator for help.</p><p><a href="${hubHome}">Back to apps</a></p>`);
  if ('error' in issued) return Response.json({ error: issued.error }, { status: issued.status ?? 503 });
  return new Response(null, {
    status: 302,
    headers: {
      // The Twenty client finishes sign-in through its own /verify route (GetAuthTokensFromLoginToken).
      location: `/verify?loginToken=${encodeURIComponent(issued.code)}`,
      'cache-control': 'no-store',
      'set-cookie': nativeSessionCookie(issued.sessionId, env.SESSION_COOKIE_DOMAIN),
    },
  });
}

const ROLE_RANK = { member: 0, admin: 1, owner: 2 } as const;
type WorkspaceRole = keyof typeof ROLE_RANK;
const isWorkspaceRole = (role: string): role is WorkspaceRole => role in ROLE_RANK;

/**
 * Resolves the CRM user for a hub identity by its immutable (project, hub user id) binding.
 * Owners and Managers (levels 1-2) are never matched by email: a CRM email set before email
 * self-change was disabled could otherwise capture a privileged first sign-in. They are bound
 * only through hub_identities, or get a fresh CRM user when their email is unused. Staff and
 * Limited may adopt an existing CRM account with the same email on first contact, but never
 * one already bound to another hub identity.
 */
async function resolveHubUser(db: D1Database, project: string, who: Extract<HubIdentity, { ok: true }>, now: string): Promise<{ id: string } | { error: string }> {
  const bound = await db.prepare('SELECT native_user_id AS id FROM hub_identities WHERE project = ? AND hub_user_id = ?').bind(project, who.userId).first<{ id: string }>();
  if (bound) return bound;
  const email = who.email.trim().toLowerCase();
  const existing = await db.prepare('SELECT u.id, (SELECT 1 FROM hub_identities h WHERE h.native_user_id = u.id) AS taken FROM native_users u WHERE u.email = ? COLLATE NOCASE LIMIT 1').bind(email).first<{ id: string; taken: number | null }>();
  if (existing?.taken) return { error: 'identity_conflict' };
  if (existing && who.level <= 2) return { error: 'identity_conflict' };
  let id = existing?.id;
  if (!id) {
    // Hub-provisioned accounts get an unusable local password; they sign in through the hub only.
    const unusable = await hashPassword(crypto.randomUUID() + crypto.randomUUID());
    id = crypto.randomUUID();
    await db.prepare('INSERT INTO native_users (id, email, password_hash, password_salt, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)').bind(id, email, unusable.hash, unusable.salt, now, now).run();
  }
  // A concurrent first sign-in loses the primary/unique constraint; re-read the winner.
  await db.prepare('INSERT OR IGNORE INTO hub_identities (project, hub_user_id, native_user_id, created_at) VALUES (?, ?, ?, ?)').bind(project, who.userId, id, now).run();
  const winner = await db.prepare('SELECT native_user_id AS id FROM hub_identities WHERE project = ? AND hub_user_id = ?').bind(project, who.userId).first<{ id: string }>();
  return winner ?? { error: 'identity_conflict' };
}

/**
 * Opens a hub-linked native session for the hub identity's CRM user. A new member gets the
 * role their hub level maps to. An existing member's role is never raised (only lowered to the
 * level's cap), and a deactivated member is refused rather than reactivated.
 */
export async function establishHubSession(env: Env, who: Extract<HubIdentity, { ok: true }>): Promise<{ sessionId: string; code: string; userId: string; role: string } | { error: string; status?: number }> {
  const db = env.CRM_DB!;
  const workspaceId = env.HUB_WORKSPACE_ID!;
  const workspace = await db.prepare('SELECT id FROM workspaces WHERE id = ?').bind(workspaceId).first<{ id: string }>();
  if (!workspace) return { error: 'hub workspace not found' };
  if (!who.userId) return { error: 'hub identity has no user id', status: 403 };
  const now = new Date().toISOString();
  const user = await resolveHubUser(db, env.HUB_PROJECT!, who, now);
  if ('error' in user) return { error: user.error, status: 403 };
  const cap = roleForLevel(who.level);
  const subject = `user:${user.id}`;
  const member = await db.prepare('SELECT role, status FROM workspace_members WHERE workspace_id = ? AND identity_subject = ?').bind(workspaceId, subject).first<{ role: string; status: string }>();
  let role: string = cap;
  if (!member) {
    await db.prepare("INSERT INTO workspace_members (workspace_id, identity_subject, role, status, created_at) VALUES (?, ?, ?, 'active', ?)").bind(workspaceId, subject, cap, now).run();
  } else {
    if (member.status !== 'active') return { error: 'member_deactivated', status: 403 };
    role = isWorkspaceRole(member.role) && ROLE_RANK[member.role] <= ROLE_RANK[cap] ? member.role : cap;
    // A hub level below owner must not strand the workspace, nor may it be ignored: refuse the
    // sign-in until the hub level is corrected or another owner exists.
    if (role !== member.role && !await commitKeepingOwner(db, workspaceId, subject, [db.prepare("UPDATE workspace_members SET role = ? WHERE workspace_id = ? AND identity_subject = ? AND status = 'active'").bind(role, workspaceId, subject)])) return { error: 'final_owner', status: 403 };
  }
  const session = await createNativeSession(env, user.id, workspaceId);
  const code = `hub_${crypto.randomUUID().replaceAll('-', '')}${crypto.randomUUID().replaceAll('-', '')}`;
  await db.batch([
    db.prepare('INSERT INTO hub_session_links (native_session_id, hub_session_id, created_at) VALUES (?, ?, ?)').bind(session.id, who.sessionId, now),
    db.prepare('INSERT INTO hub_login_codes (code_hash, native_session_id, expires_at, created_at) VALUES (?, ?, ?, ?)').bind(await providerDigest(code), session.id, new Date(Date.now() + LOGIN_CODE_TTL_MS).toISOString(), now),
  ]);
  return { sessionId: session.id, code, userId: user.id, role };
}

/** Exchanges a /verify login code for its native session id exactly once; null when unknown, used or expired. */
export async function resolveHubLoginCode(env: Env, token: string): Promise<string | null> {
  if (!env.CRM_DB || !/^hub_[a-f0-9]{64}$/.test(token)) return null;
  const row = await env.CRM_DB.prepare('DELETE FROM hub_login_codes WHERE code_hash = ? AND expires_at > ? RETURNING native_session_id AS sessionId').bind(await providerDigest(token), new Date().toISOString()).first<{ sessionId: string }>();
  return row?.sessionId ?? null;
}

/**
 * Called for every native-session request. Hub-linked sessions live only as long as their hub
 * session; unlinked (password) sessions are refused once HUB_REQUIRED=true.
 */
export async function hubLinkAllows(env: Env, nativeSessionId: string): Promise<boolean> {
  if (!env.CRM_DB) return true;
  const link = await env.CRM_DB.prepare('SELECT hub_session_id as hubSessionId FROM hub_session_links WHERE native_session_id = ?').bind(nativeSessionId).first<{ hubSessionId: string }>();
  if (!link) return !hubRequired(env);
  if (!env.HUB) return false;
  const cached = liveness.get(link.hubSessionId);
  let live: boolean;
  if (cached && Date.now() - cached.at < LIVENESS_CACHE_MS) live = cached.live;
  else {
    // A hub blip must not log everyone out: retry once, and if the hub still can't answer,
    // fail this request without revoking or caching. Only a definitive false revokes.
    const ask = () => env.HUB!.sessionActive(link.hubSessionId).then(Boolean, () => null);
    const answer = (await ask()) ?? (await ask());
    if (answer === null) return false;
    live = answer;
    liveness.set(link.hubSessionId, { live, at: Date.now() });
  }
  if (!live) await env.CRM_DB.prepare('UPDATE native_sessions SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ?').bind(new Date().toISOString(), nativeSessionId).run();
  return live;
}

/** Workspace-switch sessions inherit the hub link of the session that minted them. */
export async function inheritHubLink(env: Env, fromSessionId: string | null, toSessionId: string): Promise<void> {
  if (!env.CRM_DB || !fromSessionId) return;
  await env.CRM_DB.prepare('INSERT OR IGNORE INTO hub_session_links (native_session_id, hub_session_id, created_at) SELECT ?, hub_session_id, ? FROM hub_session_links WHERE native_session_id = ?')
    .bind(toSessionId, new Date().toISOString(), fromSessionId).run();
}

export const __resetHubLivenessCache = () => liveness.clear();
