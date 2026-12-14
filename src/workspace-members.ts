import { compatibilityId } from './compatibility-id';
import type { Env } from './types';
import { brandFor, memberLocale } from './branding';

type Row = Record<string, any>;
type Actor = { subject: string; role: string };

const operations = new Set([
  'FindOneWorkspaceMember',
  'FindManyWorkspaceMembers',
  'GetWorkspaceMembers',
  'UpdateOneWorkspaceMember',
]);

const error = (message: string, status = 400, code = status === 403 ? 'FORBIDDEN' : 'BAD_USER_INPUT') =>
  Response.json({ errors: [{ message, extensions: { code } }] }, { status });

const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};

function settings(value: unknown): Record<string, unknown> {
  try {
    return typeof value === 'string' ? object(JSON.parse(value)) : {};
  } catch {
    return {};
  }
}

function fallbackName(row: Row): { firstName: string; lastName: string } {
  const displayName = String(row.display_name ?? '').trim();
  if (displayName) {
    const [firstName, ...rest] = displayName.split(/\s+/);
    return { firstName, lastName: rest.join(' ') };
  }
  return { firstName: String(row.email ?? 'Workspace member').split('@')[0], lastName: '' };
}

async function node(row: Row, workspaceId: string, env: Env) {
  const saved = settings(row.settings_json);
  const savedName = object(saved.name);
  const name = typeof savedName.firstName === 'string'
    ? { firstName: savedName.firstName, lastName: typeof savedName.lastName === 'string' ? savedName.lastName : '' }
    : fallbackName(row);
  const id = await compatibilityId(`member:${workspaceId}:${row.identity_subject}`);
  return {
    __typename: 'WorkspaceMember', id, userWorkspaceId: id,
    userId: row.user_id ?? await compatibilityId(`user:${row.identity_subject}`), userEmail: row.email ?? '',
    name: { __typename: 'FullName', ...name }, avatarUrl: row.avatar_url ?? saved.avatarUrl ?? null,
    jobTitle: saved.jobTitle ?? null, colorScheme: saved.colorScheme ?? 'System', uiScale: saved.uiScale ?? 'STANDARD',
    locale: memberLocale(env, saved.locale, row.locale), timeZone: saved.timeZone ?? 'system', dateFormat: saved.dateFormat ?? 'SYSTEM',
    timeFormat: saved.timeFormat ?? 'SYSTEM', numberFormat: saved.numberFormat ?? 'SYSTEM',
    calendarStartDay: saved.calendarStartDay ?? 1, openRecordIn: saved.openRecordIn ?? 'SIDE_PANEL',
    createdAt: row.created_at, updatedAt: row.settings_updated_at ?? row.picture_updated_at ?? row.created_at, deletedAt: null,
  };
}

async function rows(env: Env, workspaceId: string): Promise<Row[]> {
  const result = await env.CRM_DB!.prepare(`
    SELECT m.identity_subject,m.role,m.created_at,u.id AS user_id,u.email,
           p.display_name,p.locale,s.value_json AS settings_json,
           s.updated_at AS settings_updated_at,picture.avatar_url,
           picture.updated_at AS picture_updated_at
      FROM workspace_members m
      LEFT JOIN native_users u ON m.identity_subject='user:' || u.id
      LEFT JOIN voter_profiles p ON p.workspace_id=m.workspace_id AND p.identity_subject=m.identity_subject
      LEFT JOIN workspace_settings s ON s.workspace_id=m.workspace_id AND s.setting_key='memberSettings:' || m.identity_subject
      LEFT JOIN workspace_member_pictures picture ON picture.workspace_id=m.workspace_id AND picture.identity_subject=m.identity_subject
     WHERE m.workspace_id=? AND m.status='active'
     ORDER BY m.created_at,m.identity_subject
     LIMIT 1001
  `).bind(workspaceId).all<Row>();
  return result.results;
}

async function targetByCompatibilityId(env: Env, workspaceId: string, id: string): Promise<Row | null> {
  for (const row of await rows(env, workspaceId)) {
    if (row.identity_subject === id || await compatibilityId(`member:${workspaceId}:${row.identity_subject}`) === id) return row;
  }
  return null;
}

/** Every active member as the app lists them: oldest first, at most 1000. */
export async function activeWorkspaceMembers(env: Env, workspaceId: string) {
  return Promise.all((await rows(env, workspaceId)).slice(0, 1000).map(row => node(row, workspaceId, env)));
}

export async function workspaceMemberRecords(
  op: string, vars: Row, env: Env, workspaceId: string, actor: Actor,
): Promise<Response | null> {
  if (!operations.has(op)) return null;

  if (op === 'UpdateOneWorkspaceMember') {
    if (actor.role !== 'owner' && actor.role !== 'admin') return error('Workspace administrator required', 403);
    const id = String(vars.idToUpdate ?? vars.id ?? '');
    if (!id) return error('Workspace member ID is required');
    const target = await targetByCompatibilityId(env, workspaceId, id);
    if (!target) return error('Workspace member not found', 404, 'NOT_FOUND');
    if (actor.role === 'admin' && target.role === 'owner') return error('Only an owner can edit an owner', 403);

    const input = object(vars.input ?? vars.updateOneRecordInput ?? vars.data);
    const unknown = Object.keys(input).filter(key => key !== 'name');
    if (unknown.length) return error(`Unsupported workspace member fields: ${unknown.join(', ')}`);
    const rawName = object(input.name);
    const firstName = typeof rawName.firstName === 'string' ? rawName.firstName.trim().slice(0, 120) : '';
    const lastName = typeof rawName.lastName === 'string' ? rawName.lastName.trim().slice(0, 120) : '';
    if (!firstName || !lastName) return error('First and last name are required');

    const key = `memberSettings:${target.identity_subject}`;
    const existing = await env.CRM_DB!.prepare('SELECT value_json AS value FROM workspace_settings WHERE workspace_id=? AND setting_key=?')
      .bind(workspaceId, key).first<{ value: string }>();
    const merged = { ...settings(existing?.value), name: { firstName, lastName } };
    const now = new Date().toISOString();
    await env.CRM_DB!.batch([
      env.CRM_DB!.prepare(`INSERT INTO workspace_settings (workspace_id,setting_key,value_json,updated_at,updated_by)
        VALUES (?,?,?,?,?) ON CONFLICT(workspace_id,setting_key) DO UPDATE SET
        value_json=excluded.value_json,updated_at=excluded.updated_at,updated_by=excluded.updated_by`)
        .bind(workspaceId, key, JSON.stringify(merged), now, actor.subject),
      env.CRM_DB!.prepare(`INSERT INTO voter_profiles (workspace_id,identity_subject,display_name,locale,created_at,updated_at)
        VALUES (?,?,?,?,?,?) ON CONFLICT(workspace_id,identity_subject) DO UPDATE SET
        display_name=excluded.display_name,updated_at=excluded.updated_at`)
        .bind(workspaceId, target.identity_subject, `${firstName} ${lastName}`, brandFor(env).locale, now, now),
      env.CRM_DB!.prepare(`INSERT INTO crm_audit_events
        (id,workspace_id,actor_subject,action,object_type,object_id,request_id,metadata_json,created_at)
        VALUES (?,?,?,?,?,?,?,?,?)`)
        .bind(crypto.randomUUID(), workspaceId, actor.subject, 'update', 'workspace_member', id, crypto.randomUUID(), JSON.stringify({ fields: ['name'] }), now),
    ]);
    const updated = await targetByCompatibilityId(env, workspaceId, id);
    return Response.json({ data: { updateWorkspaceMember: await node(updated!, workspaceId, env) } });
  }

  const allRows = await rows(env, workspaceId);
  const nodes = await Promise.all(allRows.slice(0, 1000).map(row => node(row, workspaceId, env)));
  const id = String(vars.objectRecordId ?? vars.id ?? vars.idToFind ?? vars.filter?.id?.eq ?? '');
  if (op === 'FindOneWorkspaceMember') {
    return Response.json({ data: { workspaceMember: nodes.find(member => member.id === id) ?? null } });
  }
  const filtered = id ? nodes.filter(member => member.id === id) : nodes;
  return Response.json({ data: { workspaceMembers: {
    __typename: 'WorkspaceMemberConnection',
    edges: filtered.map(member => ({ __typename: 'WorkspaceMemberEdge', node: member, cursor: member.id })),
    pageInfo: { __typename: 'PageInfo', hasNextPage: allRows.length > 1000, hasPreviousPage: false,
      startCursor: filtered[0]?.id ?? null, endCursor: filtered.at(-1)?.id ?? null },
    totalCount: filtered.length,
  } } });
}
