import type { Env } from './types';
import { crmCustomRecordAuthorization, crmPermissions, crmSearchAuthorization } from './crm-records';
import { policyFailure } from './row-policy';

type Check = (id: string) => boolean;
const native: Record<string, string> = { person: 'contacts', company: 'companies', opportunity: 'opportunities', activity: 'activities', blocklist: 'blocklist' };
// Same objects that crmTasksNotes guards by object permission only.
const objectOnly = new Set(['task', 'note', 'taskTarget', 'noteTarget']);
const everything: Check = () => true, nothing: Check = () => false;

/** Which of these records a custom role may hear about. Records are judged by their stored fields,
 * trashed or not; a destroyed one has none left, so a role with a row policy does not hear of it. */
async function readable(env: Env, workspaceId: string, role: string, actor: string, objectType: string, ids: string[]): Promise<Check> {
  const db = env.CRM_DB!;
  if (objectOnly.has(objectType)) return (await crmPermissions(env, workspaceId, role, objectType)).read ? everything : nothing;
  if (objectType === 'attachment') {
    if (!(await crmPermissions(env, workspaceId, role, objectType)).read) return nothing;
    const rows = (await db.prepare('SELECT id,target_type AS type,target_id AS target FROM crm_attachments WHERE workspace_id=? AND id IN (SELECT value FROM json_each(?))').bind(workspaceId, JSON.stringify(ids)).all<{ id: string; type: string; target: string }>()).results;
    const visible = new Set<string>();
    for (const type of new Set(rows.map(row => row.type))) {
      const own = rows.filter(row => row.type === type); const check = await readable(env, workspaceId, role, actor, type, own.map(row => row.target));
      for (const row of own) if (check(row.target)) visible.add(row.id);
    }
    return id => visible.has(id);
  }
  let source: string, scope: string[], controls: { rowSql: string; rowParams: (string | number | null)[] };
  if (native[objectType]) {
    const authorization = await crmSearchAuthorization(env, workspaceId, role, objectType, actor);
    if (!authorization.allowed) return nothing;
    controls = authorization; source = `${native[objectType]} WHERE workspace_id=?`; scope = [workspaceId];
  } else {
    if (!await db.prepare('SELECT 1 FROM custom_objects WHERE workspace_id=? AND object_key=?').bind(workspaceId, objectType).first()) return nothing;
    if (!(await crmPermissions(env, workspaceId, role, objectType)).read) return nothing;
    controls = await crmCustomRecordAuthorization(env, workspaceId, role, objectType, actor); source = 'custom_records WHERE workspace_id=? AND object_key=?'; scope = [workspaceId, objectType];
  }
  if (controls.rowSql === '1 = 1') return everything;
  let rows: { id: string }[];
  try { rows = (await db.prepare(`SELECT id FROM ${source} AND id IN (SELECT value FROM json_each(?)) AND (${controls.rowSql})`).bind(...scope, JSON.stringify(ids), ...controls.rowParams).all<{ id: string }>()).results; }
  // A policy D1 can never run withholds this object only. Any other error ends the stream before the
  // cursor moves, so the events are judged again after reconnecting.
  catch (error) { if (policyFailure(error, role, objectType)) return nothing; throw error; }
  const visible = new Set(rows.map(row => row.id));
  return id => visible.has(id);
}

/** Decides, for one recipient, which workspace events may be delivered. Policies are read once per
 * object type for the whole list, so a replay page costs a few queries however long it is. Call it
 * again with the current role for the next page: nothing is remembered between calls. */
export async function visibleEvents(env: Env, workspaceId: string, role: string, actor: string, payloads: unknown[]): Promise<boolean[]> {
  const events = payloads.map(payload => {
    const event = (payload ?? {}) as Record<string, unknown>;
    // Upstream webhooks carry the record itself, hidden fields included, so no policy can clear them.
    const embedded = ['record', 'recordId', 'objectMetadata', 'data'].some(key => event[key] != null);
    if (!embedded && event.objectType == null && event.objectId == null) return null;
    const type = typeof event.objectType === 'string' && !embedded ? event.objectType === 'contact' ? 'person' : event.objectType : '';
    return { type, id: String(event.objectId ?? '') };
  });
  if (events.every(event => !event)) return events.map(() => true);
  if (!role.startsWith('custom:')) {
    // Built-in roles have one set of object permissions and no row policies.
    const { read } = await crmPermissions(env, workspaceId, role);
    return events.map(event => !event || read);
  }
  const checks = new Map<string, Check>([['', nothing]]);
  for (const event of events) if (event && !checks.has(event.type)) {
    const ids = events.filter(other => other?.type === event.type).map(other => other!.id);
    checks.set(event.type, await readable(env, workspaceId, role, actor, event.type, [...new Set(ids)]));
  }
  return events.map(event => !event || checks.get(event.type)!(event.id));
}
