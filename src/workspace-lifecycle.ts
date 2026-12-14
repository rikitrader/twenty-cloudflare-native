import { compatibilityId } from './compatibility-id';
import { commitKeepingOwner, FINAL_OWNER, finalOwnerGuard, ownerChangeError } from './crm-roles';
import type { CloudflareTwentyJob, Env } from './types';

type Vars = Record<string, unknown>;
type Actor = { subject: string; role: string };
type MemberRow = { identitySubject: string; role: string };

const operations = new Set([
  'ActivateWorkspace',
  'DeleteCurrentWorkspace',
  'DeleteUserAccount',
  'DeleteUserWorkspace',
  'UploadNewWorkspaceLogo',
  'UploadWorkspaceLogo',
  'UploadWorkspaceMemberProfilePicture',
]);
const error = (message: string, status = 400, code = status === 403 ? 'FORBIDDEN' : 'BAD_USER_INPUT') =>
  Response.json({ errors: [{ message, extensions: { code } }] }, { status });
const owner = (role: string) => role === 'owner';
const admin = (role: string) => role === 'owner' || role === 'admin';

function upload(vars: Vars): File | null {
  const value = vars.file ?? (vars.input && typeof vars.input === 'object' ? (vars.input as Vars).file : null);
  return typeof File !== 'undefined' && value instanceof File ? value : null;
}

async function savePicture(env: Env, workspaceId: string, actor: Actor, file: File, kind: 'workspace' | 'member'): Promise<Response> {
  if (!['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(file.type) || file.size < 1 || file.size >= 10 * 1024 * 1024) {
    return error('The image must be PNG, JPEG, WebP, or GIF and smaller than 10 MiB', 400, 'INVALID_FILE');
  }
  if (kind === 'workspace' && !admin(actor.role)) return error('Workspace administrator required', 403);
  const id = crypto.randomUUID();
  const safeExtension = ({ 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' } as Record<string, string>)[file.type];
  const memberId = await compatibilityId(`member:${workspaceId}:${actor.subject}`);
  const objectKey = kind === 'workspace'
    ? `profiles/${workspaceId}/workspace-logo/${id}.${safeExtension}`
    : `profiles/${workspaceId}/members/${memberId}/${id}.${safeExtension}`;
  // Twenty persists this canonical core-picture URL after the upload mutation.
  // The authenticated file handler also keeps the legacy /api/crm/files alias.
  const url = `/file/core-picture/${id}`;
  const now = new Date().toISOString();
  const previous = kind === 'workspace'
    ? await env.CRM_DB!.prepare('SELECT logo_object_key as objectKey FROM workspace_lifecycle WHERE workspace_id=?').bind(workspaceId).first<{ objectKey: string | null }>()
    : await env.CRM_DB!.prepare('SELECT avatar_object_key as objectKey FROM workspace_member_pictures WHERE workspace_id=? AND identity_subject=?').bind(workspaceId, actor.subject).first<{ objectKey: string | null }>();
  const stored = await env.STORAGE.put(objectKey, file.stream(), {
    httpMetadata: { contentType: file.type },
    customMetadata: { workspaceId, pictureKind: kind, actorSubject: actor.subject },
  });
  if (stored.size !== file.size) {
    await env.STORAGE.delete(objectKey);
    return error('The uploaded image could not be verified', 409, 'UPLOAD_INCOMPLETE');
  }
  try {
    const statements = [
      env.CRM_DB!.prepare('INSERT INTO crm_files (id,workspace_id,object_key,filename,content_type,bytes,created_at,uploaded_by) VALUES (?,?,?,?,?,?,?,?)')
        .bind(id, workspaceId, objectKey, file.name.slice(0, 255) || `${kind}.${safeExtension}`, file.type, file.size, now, actor.subject),
      ...(kind === 'member' ? [env.CRM_DB!.prepare('INSERT INTO r2_object_owners (object_key,workspace_id,identity_subject,resource_type,created_at) VALUES (?,?,?,?,?)')
        .bind(objectKey, workspaceId, actor.subject, 'member_picture', now)] : []),
      kind === 'workspace'
        ? env.CRM_DB!.prepare("INSERT INTO workspace_lifecycle (workspace_id,activation_status,activated_at,logo_url,logo_object_key,updated_at) VALUES (?,'ACTIVE',?,?,?,?) ON CONFLICT(workspace_id) DO UPDATE SET logo_url=excluded.logo_url,logo_object_key=excluded.logo_object_key,updated_at=excluded.updated_at")
          .bind(workspaceId, now, url, objectKey, now)
        : env.CRM_DB!.prepare('INSERT INTO workspace_member_pictures (workspace_id,identity_subject,avatar_url,avatar_object_key,updated_at) VALUES (?,?,?,?,?) ON CONFLICT(workspace_id,identity_subject) DO UPDATE SET avatar_url=excluded.avatar_url,avatar_object_key=excluded.avatar_object_key,updated_at=excluded.updated_at')
          .bind(workspaceId, actor.subject, url, objectKey, now),
      env.CRM_DB!.prepare('INSERT INTO crm_audit_events (id,workspace_id,actor_subject,action,object_type,object_id,request_id,metadata_json,created_at) VALUES (?,?,?,?,?,?,?,?,?)')
        .bind(crypto.randomUUID(), workspaceId, actor.subject, 'upload', `${kind}_picture`, id, crypto.randomUUID(), JSON.stringify({ contentType: file.type, bytes: file.size }), now),
    ];
    await env.CRM_DB!.batch(statements);
  } catch (cause) {
    await env.STORAGE.delete(objectKey);
    throw cause;
  }
  if (previous?.objectKey && previous.objectKey !== objectKey) {
    try {
      await env.STORAGE.delete(previous.objectKey);
      if (kind === 'member') await env.CRM_DB!.prepare('DELETE FROM r2_object_owners WHERE object_key=? AND workspace_id=?').bind(previous.objectKey, workspaceId).run();
    } catch {
      // Retain ownership as a cleanup ledger when replacement cleanup is transiently unavailable.
    }
  }
  return kind === 'workspace'
    ? Response.json({ data: { uploadWorkspaceLogo: { url }, uploadNewWorkspaceLogo: { url } } })
    : Response.json({ data: { uploadWorkspaceMemberProfilePicture: { id, url } } });
}

/** Deletes the private files of accounts that no longer exist. Owner rows are removed only after
 * R2 confirms, so an interrupted pass is simply repeated. */
export async function deleteOrphanedAccountFiles(env: Env): Promise<number> {
  const rows = (await env.CRM_DB!.prepare("SELECT object_key AS objectKey FROM r2_object_owners WHERE identity_subject LIKE 'user:%' AND NOT EXISTS (SELECT 1 FROM native_users WHERE id = substr(identity_subject, 6)) LIMIT ?").bind(1000).all<{ objectKey: string }>()).results;
  if (!rows.length) return 0;
  const keys = rows.map(row => row.objectKey);
  await env.STORAGE.delete(keys);
  await env.CRM_DB!.prepare('DELETE FROM r2_object_owners WHERE object_key IN (SELECT value FROM json_each(?))').bind(JSON.stringify(keys)).run();
  return keys.length;
}

export async function workspaceLifecycle(
  op: string,
  vars: Vars,
  env: Env,
  workspaceId: string,
  actor: Actor,
): Promise<Response | null> {
  if (!operations.has(op)) return null;
  const db = env.CRM_DB!;
  const now = new Date().toISOString();
  if (op === 'ActivateWorkspace') {
    if (!admin(actor.role)) return error('Workspace administrator required', 403);
    const changed = await db.prepare("INSERT INTO workspace_lifecycle (workspace_id,activation_status,activated_at,updated_at) SELECT id,'ACTIVE',?,? FROM workspaces WHERE id=? ON CONFLICT(workspace_id) DO UPDATE SET activation_status='ACTIVE',activated_at=COALESCE(workspace_lifecycle.activated_at,excluded.activated_at),deletion_requested_at=NULL,updated_at=excluded.updated_at WHERE workspace_lifecycle.activation_status!='DELETING'").bind(now, now, workspaceId).run();
    if (Number(changed.meta?.changes ?? 0) !== 1) return error('Workspace cannot be activated', 409, 'WORKSPACE_UNAVAILABLE');
    await db.prepare('INSERT INTO crm_audit_events (id,workspace_id,actor_subject,action,object_type,object_id,request_id,metadata_json,created_at) VALUES (?,?,?,?,?,?,?,?,?)')
      .bind(crypto.randomUUID(), workspaceId, actor.subject, 'activate', 'workspace', workspaceId, crypto.randomUUID(), '{}', now).run();
    return Response.json({ data: { activateWorkspace: { id: workspaceId } } });
  }
  if (op === 'UploadWorkspaceLogo' || op === 'UploadNewWorkspaceLogo' || op === 'UploadWorkspaceMemberProfilePicture') {
    const file = upload(vars);
    if (!file) return error('A GraphQL multipart file is required', 400, 'UPLOAD_REQUIRED');
    if (op === 'UploadNewWorkspaceLogo' && vars.workspaceId !== undefined && String(vars.workspaceId) !== workspaceId) return error('Workspace mismatch', 403);
    return savePicture(env, workspaceId, actor, file, op === 'UploadWorkspaceMemberProfilePicture' ? 'member' : 'workspace');
  }
  if (op === 'DeleteUserWorkspace') {
    if (!admin(actor.role)) return error('Workspace administrator required', 403);
    const requestedId = String(vars.workspaceMemberIdToDelete ?? '');
    const members = await db.prepare('SELECT identity_subject as identitySubject,role FROM workspace_members WHERE workspace_id=? AND status=\'active\'').bind(workspaceId).all<MemberRow>();
    let target: MemberRow | undefined;
    for (const row of members.results) {
      if (row.identitySubject === requestedId || await compatibilityId(`member:${workspaceId}:${row.identitySubject}`) === requestedId) { target = row; break; }
    }
    if (!target) return error('Workspace member not found', 404, 'NOT_FOUND');
    const ownerBlock = await ownerChangeError(db, workspaceId, actor.role, target.identitySubject, false);
    if (ownerBlock) return error(ownerBlock.message, ownerBlock.status, ownerBlock.code);
    const memberId = await compatibilityId(`member:${workspaceId}:${target.identitySubject}`);
    const removed = await commitKeepingOwner(db, workspaceId, target.identitySubject, [
      db.prepare('DELETE FROM role_assignments WHERE workspace_id=? AND identity_subject=?').bind(workspaceId, target.identitySubject),
      db.prepare('DELETE FROM workspace_member_pictures WHERE workspace_id=? AND identity_subject=?').bind(workspaceId, target.identitySubject),
      db.prepare('DELETE FROM voter_profiles WHERE workspace_id=? AND identity_subject=?').bind(workspaceId, target.identitySubject),
      db.prepare('DELETE FROM native_sessions WHERE workspace_id=? AND identity_subject=?').bind(workspaceId, target.identitySubject),
      db.prepare('DELETE FROM workspace_members WHERE workspace_id=? AND identity_subject=?').bind(workspaceId, target.identitySubject),
      db.prepare('INSERT INTO crm_audit_events (id,workspace_id,actor_subject,action,object_type,object_id,request_id,metadata_json,created_at) VALUES (?,?,?,?,?,?,?,?,?)')
        .bind(crypto.randomUUID(), workspaceId, actor.subject, 'remove', 'workspace_member', memberId, crypto.randomUUID(), '{}', now),
    ]);
    if (!removed) return error(FINAL_OWNER.message, FINAL_OWNER.status, FINAL_OWNER.code);
    return Response.json({ data: { deleteUserFromWorkspace: { id: memberId } } });
  }
  if (op === 'DeleteUserAccount') {
    if (!actor.subject.startsWith('user:')) return error('This identity is managed by Cloudflare Access', 409, 'EXTERNAL_IDENTITY');
    const memberships = await db.prepare('SELECT workspace_id as workspaceId FROM workspace_members WHERE identity_subject=?').bind(actor.subject).all<{ workspaceId: string }>();
    const owned = (await Promise.all(memberships.results.map(row => ownerChangeError(db, row.workspaceId, 'owner', actor.subject, false)))).some(Boolean);
    if (owned) return error('Transfer ownership or delete the owned workspace before deleting the account', 409, 'FINAL_OWNER');
    const userId = actor.subject.slice(5);
    const ownedObjects = await db.prepare('SELECT object_key as objectKey FROM r2_object_owners WHERE identity_subject=?').bind(actor.subject).all<{ objectKey: string }>();
    const ownedIntegrations = await db.prepare('SELECT account_id as accountId FROM integration_account_owners WHERE identity_subject=?').bind(actor.subject).all<{ accountId: string }>();
    const accountStatements = ownedIntegrations.results.map(({ accountId }) => db.prepare('DELETE FROM integration_accounts WHERE id=? AND EXISTS (SELECT 1 FROM integration_account_owners WHERE account_id=? AND identity_subject=?)').bind(accountId, accountId, actor.subject));
    const auditStatements = memberships.results.map(({ workspaceId: memberWorkspaceId }) => db.prepare('INSERT INTO crm_audit_events (id,workspace_id,actor_subject,action,object_type,object_id,request_id,metadata_json,created_at) VALUES (?,?,?,?,?,?,?,?,?)')
      .bind(crypto.randomUUID(), memberWorkspaceId, actor.subject, 'delete', 'user_account', userId, crypto.randomUUID(), JSON.stringify({ ownedR2Objects: ownedObjects.results.length, ownedIntegrations: ownedIntegrations.results.length }), now));
    try { await db.batch([
      // Ownership can change after the check above; never strand a workspace.
      ...memberships.results.map(row => finalOwnerGuard(db, row.workspaceId, actor.subject)),
      db.prepare('DELETE FROM provider_oauth_states WHERE actor_subject=?').bind(actor.subject),
      ...accountStatements,
      db.prepare('DELETE FROM role_assignments WHERE identity_subject=?').bind(actor.subject),
      db.prepare('DELETE FROM workspace_member_pictures WHERE identity_subject=?').bind(actor.subject),
      db.prepare('DELETE FROM voter_profiles WHERE identity_subject=?').bind(actor.subject),
      db.prepare('DELETE FROM native_sessions WHERE identity_subject=?').bind(actor.subject),
      db.prepare('DELETE FROM workspace_members WHERE identity_subject=?').bind(actor.subject),
      db.prepare('DELETE FROM native_users WHERE id=?').bind(userId),
      ...auditStatements,
    ]); } catch (cause) {
      if (/malformed JSON/i.test(String(cause))) return error('Transfer ownership or delete the owned workspace before deleting the account', 409, 'FINAL_OWNER');
      throw cause;
    }
    // Files go only once the account is gone, so a refused deletion loses nothing. A cron
    // sweep retries any that could not be removed now.
    await deleteOrphanedAccountFiles(env).catch(failure => console.error('account file cleanup deferred', String(failure)));
    return new Response(JSON.stringify({ data: { deleteUser: { id: userId } } }), {
      headers: { 'content-type': 'application/json', 'cache-control': 'no-store', 'set-cookie': 'twenty_session=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0' },
    });
  }
  if (!owner(actor.role)) return error('Workspace owner required', 403);
  if (!env.JOBS_QUEUE) return error('Workspace deletion queue is unavailable', 503, 'QUEUE_UNAVAILABLE');
  const claim = await db.prepare("INSERT INTO workspace_lifecycle (workspace_id,activation_status,deletion_requested_at,updated_at) SELECT id,'DELETING',?,? FROM workspaces WHERE id=? ON CONFLICT(workspace_id) DO UPDATE SET activation_status='DELETING',deletion_requested_at=excluded.deletion_requested_at,updated_at=excluded.updated_at WHERE workspace_lifecycle.activation_status!='DELETING'").bind(now, now, workspaceId).run();
  if (Number(claim.meta?.changes ?? 0) !== 1) return error('Workspace deletion is already in progress', 409, 'ALREADY_DELETING');
  const requestedInput = vars.input && typeof vars.input === 'object' ? vars.input as Vars : {};
  const deleteOrphanedAccount = requestedInput.deleteOrphanedAccount === true && actor.subject.startsWith('user:');
  const disposableJourneyUser = deleteOrphanedAccount
    ? await db.prepare("SELECT id FROM native_users WHERE id=? AND email LIKE 'workflow-journey-%@example.invalid' LIMIT 1").bind(actor.subject.slice(5)).first<{ id: string }>()
    : null;
  const job: CloudflareTwentyJob = { schemaVersion: 1, id: crypto.randomUUID(), queueName: 'twenty-jobs', jobName: 'workspace.delete', data: { workspaceId, actorSubject: actor.subject, deleteOrphanedAccount }, createdAt: now, retryLimit: 5, priority: 0, dedupeKey: `workspace-delete:${workspaceId}`, retainDedupe: true };
  try { await env.JOBS_QUEUE.send(job); }
  catch {
    await db.prepare("UPDATE workspace_lifecycle SET activation_status='ACTIVE',deletion_requested_at=NULL,updated_at=? WHERE workspace_id=? AND activation_status='DELETING'").bind(new Date().toISOString(), workspaceId).run();
    return error('Workspace deletion could not be durably accepted', 503, 'QUEUE_UNAVAILABLE');
  }
  // Reserved synthetic identities are removed only after Cloudflare Queues
  // has durably accepted deletion of their sole workspace. This makes the
  // production journey truly disposable without changing ordinary account
  // or workspace deletion semantics.
  if (disposableJourneyUser) {
    await db.prepare('DELETE FROM native_users WHERE id=? AND NOT EXISTS (SELECT 1 FROM workspace_members WHERE identity_subject=? AND workspace_id<>?)').bind(disposableJourneyUser.id, actor.subject, workspaceId).run();
  }
  return Response.json({ data: { deleteCurrentWorkspace: { id: workspaceId } } });
}

async function deletePrefix(bucket: R2Bucket, prefix: string): Promise<void> {
  let cursor: string | undefined;
  do {
    const page = await bucket.list({ prefix, cursor, limit: 1000 });
    if (page.objects.length) await bucket.delete(page.objects.map(object => object.key));
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
}

export async function executeWorkspaceDeletion(job: CloudflareTwentyJob, env: Env): Promise<Response> {
  const data = job.data && typeof job.data === 'object' ? job.data as Record<string, unknown> : {};
  const workspaceId = String(data.workspaceId ?? '');
  const actorSubject = String(data.actorSubject ?? '');
  const deleteOrphanedAccount = (data.deleteOrphanedAccount === true || data.deleteOrphanedAccount === 'true') && actorSubject.startsWith('user:');
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(workspaceId)) return new Response('invalid workspace deletion job', { status: 409 });
  const cleanupOrphanedAccount = async (): Promise<void> => {
    if (!actorSubject.startsWith('user:')) return;
    const userId = actorSubject.slice(5);
    const journeyUser = await env.CRM_DB!.prepare("SELECT id FROM native_users WHERE id=? AND email LIKE 'workflow-journey-%@example.invalid' LIMIT 1").bind(userId).first<{ id: string }>();
    if (deleteOrphanedAccount || journeyUser) {
      await env.CRM_DB!.prepare('DELETE FROM native_users WHERE id=? AND NOT EXISTS (SELECT 1 FROM workspace_members WHERE identity_subject=?)').bind(userId, actorSubject).run();
    }
  };
  const workspace = await env.CRM_DB!.prepare("SELECT workspace_id as id FROM workspace_lifecycle WHERE workspace_id=? AND activation_status='DELETING'").bind(workspaceId).first();
  if (!workspace) { await cleanupOrphanedAccount(); return new Response(null, { status: 204 }); }
  for (const prefix of [`crm/${workspaceId}/`, `exports/${workspaceId}/`, `imports/${workspaceId}/`, `migrations/${workspaceId}/`, `reconciliations/${workspaceId}/`, `profiles/${workspaceId}/`]) await deletePrefix(env.STORAGE, prefix);
  const removed = await env.CRM_DB!.prepare("DELETE FROM workspaces WHERE id=? AND EXISTS (SELECT 1 FROM workspace_lifecycle WHERE workspace_id=? AND activation_status='DELETING')").bind(workspaceId, workspaceId).run();
  // D1 also counts the rows deleted by cascade. None at all: the workspace is already gone, and only the
  // cleanup is left, or its deletion was withdrawn.
  if (Number(removed.meta?.changes ?? 0) < 1 && await env.CRM_DB!.prepare('SELECT 1 FROM workspaces WHERE id=?').bind(workspaceId).first()) return new Response('workspace deletion lost its claim', { status: 409 });
  await cleanupOrphanedAccount();
  return new Response(null, { status: 204 });
}
