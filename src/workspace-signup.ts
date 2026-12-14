import type { Env } from './types';
import { createNativeSession, hashPassword, nativeSessionCookie, nativeSessionExpiresAt, nativeSessionIdentity } from './native-auth';

type Invitation = { id:string; workspaceId:string; workspaceName:string; role:'member'|'admin' };

export async function workspaceSignup(request: Request, env: Env, vars: Record<string, unknown>, input: Record<string, unknown>, op:string): Promise<Response> {
  const db = env.CRM_DB!;
  const reject = (message:string, status:number) => Response.json({errors:[{message}]}, {status});
  const authenticated = await nativeSessionIdentity(request, env);
  if (/SignUpInNewWorkspace/i.test(op) && authenticated?.subject.startsWith('user:')) {
    const displayName = String(input.displayName ?? input.workspaceName ?? '').trim().replace(/\s+/g, ' ').slice(0, 120);
    const requestedSubdomain = String(input.subdomain ?? '').trim().toLowerCase();
    const subdomain = requestedSubdomain || displayName.toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 63);
    if (displayName.length < 2) return reject('workspace name is required', 400);
    if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(subdomain)) return reject('workspace subdomain is invalid', 400);
    if (env.OPS_RATE_LIMITER && !(await env.OPS_RATE_LIMITER.limit({key:`workspace-create:${authenticated.subject}`,failClosed:true})).success) return reject('too many workspace creation attempts',429);
    const membershipCount = Number((await db.prepare("SELECT COUNT(*) AS count FROM workspace_members WHERE identity_subject = ? AND status = 'active'").bind(authenticated.subject).first<{count:number}>())?.count ?? 0);
    if (membershipCount >= 20) return reject('workspace limit reached', 409);
    const workspaceId = crypto.randomUUID();
    const sessionId = crypto.randomUUID().replace(/-/g, '');
    const now = new Date().toISOString();
    const expiresAt = nativeSessionExpiresAt(new Date(now));
    try {
      await db.batch([
        db.prepare('INSERT INTO workspaces (id,name,created_at) VALUES (?, ?, ?)').bind(workspaceId,displayName,now),
        db.prepare('INSERT INTO workspace_subdomains (subdomain,workspace_id,created_at) VALUES (?, ?, ?)').bind(subdomain,workspaceId,now),
        db.prepare("INSERT INTO workspace_members (workspace_id,identity_subject,role,status,created_at) VALUES (?, ?, 'owner', 'active', ?)").bind(workspaceId,authenticated.subject,now),
        db.prepare('INSERT INTO native_sessions (id,workspace_id,identity_subject,created_at,last_seen_at,expires_at) VALUES (?, ?, ?, ?, ?, ?)').bind(sessionId,workspaceId,authenticated.subject,now,now,expiresAt),
      ]);
    } catch {
      return reject('workspace name or subdomain is already in use', 409);
    }
    return Response.json({data:{signUpInNewWorkspace:{
      loginToken:{__typename:'AuthToken',token:sessionId,expiresAt},
      workspace:{__typename:'Workspace',id:workspaceId,name:displayName,displayName,workspaceUrls:{__typename:'WorkspaceUrls',subdomainUrl:new URL(request.url).origin,customUrl:null}},
    }}},{headers:{'cache-control':'no-store','set-cookie':nativeSessionCookie(sessionId,env.SESSION_COOKIE_DOMAIN)}});
  }
  const email = String(vars.email ?? input.email ?? '').trim().toLowerCase();
  const password = String(vars.password ?? input.password ?? '');
  if (!/^\S+@\S+\.\S+$/.test(email) || password.length < 10 || password.length > 256) return reject('email or password does not meet requirements', 400);
  if (env.OPS_RATE_LIMITER && !(await env.OPS_RATE_LIMITER.limit({key:`signup:${email}`,failClosed:true})).success) return reject('too many signup attempts',429);
  const requestedWorkspace = String(vars.workspaceId ?? input.workspaceId ?? '');
  const rawInvite = String(vars.workspacePersonalInviteToken ?? input.workspacePersonalInviteToken ?? vars.workspaceInviteHash ?? input.workspaceInviteHash ?? '');
  let invitation:Invitation|null = null;
  if (requestedWorkspace || rawInvite) {
    if (/SignUpInNewWorkspace/i.test(op) || !rawInvite || rawInvite.length > 512) return reject('a valid workspace invitation is required',403);
    const digest = await crypto.subtle.digest('SHA-256',new TextEncoder().encode(rawInvite));
    const hash = [...new Uint8Array(digest)].map(b=>b.toString(16).padStart(2,'0')).join('');
    invitation = await db.prepare("SELECT i.id, i.workspace_id as workspaceId, w.name as workspaceName, i.role FROM workspace_invitations i JOIN workspaces w ON w.id = i.workspace_id WHERE i.token_hash = ? AND i.email = ? COLLATE NOCASE AND i.status = 'pending' AND i.expires_at > ? LIMIT 1")
      .bind(hash,email,new Date().toISOString()).first<Invitation>();
    if (!invitation || (requestedWorkspace && invitation.workspaceId !== requestedWorkspace)) return reject('a valid workspace invitation is required',403);
  }
  if (!invitation && env.ALLOW_PUBLIC_SIGNUP !== 'true') return reject('public sign-up is disabled; ask an administrator for an invitation',403);
  if (await db.prepare('SELECT 1 FROM native_users WHERE email = ? COLLATE NOCASE LIMIT 1').bind(email).first()) return reject('account already exists',409);
  const userId = crypto.randomUUID();
  const workspaceId = invitation?.workspaceId ?? crypto.randomUUID();
  const workspaceName = invitation?.workspaceName ?? String(input.displayName ?? input.workspaceName ?? `${email.split('@')[0]}'s workspace`).trim().slice(0,120);
  const generatedSubdomain = workspaceName.toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 54);
  const subdomain = `${generatedSubdomain || 'workspace'}-${workspaceId.slice(0, 8)}`;
  const now = new Date().toISOString();
  const encoded = await hashPassword(password);
  // Recheck the invitation inside the atomic D1 batch. NULL violates the
  // email NOT NULL constraint if it was revoked/consumed/expired after lookup,
  // rolling back the ENTIRE batch before any membership can be granted.
  const userInsert = invitation
    ? db.prepare("INSERT INTO native_users (id,email,password_hash,password_salt,created_at,updated_at) VALUES (?, CASE WHEN EXISTS (SELECT 1 FROM workspace_invitations WHERE id = ? AND email = ? COLLATE NOCASE AND status = 'pending' AND expires_at > strftime('%Y-%m-%dT%H:%M:%fZ','now')) THEN ? ELSE NULL END, ?, ?, ?, ?)")
      .bind(userId,invitation.id,email,email,encoded.hash,encoded.salt,now,now)
    : db.prepare('INSERT INTO native_users (id,email,password_hash,password_salt,created_at,updated_at) VALUES (?, ?, ?, ?, ?, ?)')
      .bind(userId,email,encoded.hash,encoded.salt,now,now);
  const statements = [userInsert];
  if (!invitation) {
    statements.push(db.prepare('INSERT INTO workspaces (id,name,created_at) VALUES (?, ?, ?)').bind(workspaceId,workspaceName,now));
    statements.push(db.prepare('INSERT INTO workspace_subdomains (subdomain,workspace_id,created_at) VALUES (?, ?, ?)').bind(subdomain,workspaceId,now));
  }
  statements.push(db.prepare("INSERT INTO workspace_members (workspace_id,identity_subject,role,status,created_at) VALUES (?, ?, ?, 'active', ?)")
    .bind(workspaceId,`user:${userId}`,invitation?.role ?? 'owner',now));
  if (invitation) statements.push(db.prepare("UPDATE workspace_invitations SET status = 'accepted', accepted_at = ? WHERE id = ? AND status = 'pending'").bind(now,invitation.id));
  try { await db.batch(statements); } catch { return reject('signup could not be completed; check the account or invitation',409); }
  const session = await createNativeSession(env,userId,workspaceId);
  const field = /SignUpInNewWorkspace/i.test(op) ? 'signUpInNewWorkspace' : 'signUpInWorkspace';
  return Response.json({data:{[field]:{
    loginToken:{token:session.id,expiresAt:session.expiresAt},
    workspace:{id:workspaceId,name:workspaceName,workspaceUrls:{subdomainUrl:new URL(request.url).origin,customUrl:null}},
  }}},{headers:{'cache-control':'no-store','set-cookie':nativeSessionCookie(session.id,env.SESSION_COOKIE_DOMAIN)}});
}
