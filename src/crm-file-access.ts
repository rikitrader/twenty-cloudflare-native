import type { Env } from './types';
import { targetAllowed } from './crm-attachments';
import { crmCustomRecordAuthorization, crmPermissions } from './crm-records';

/** Attaching a file also links it to the record, at the attachment's own created_at; that is how
 * such a link is told from one made through the file-links API, which must outlive the attachment. */
const attachedHere = (link: string) => `a.workspace_id=${link}.workspace_id AND a.file_id=${link}.file_id AND a.target_id=${link}.record_id AND ${link}.record_type=CASE a.target_type WHEN 'person' THEN 'contact' WHEN 'task' THEN 'activity' WHEN 'note' THEN 'activity' ELSE a.target_type END`;
const madeByAttaching = (link: string) => `EXISTS (SELECT 1 FROM crm_attachments a WHERE ${attachedHere(link)} AND a.created_at=${link}.created_at)`;
const fromAttachment = madeByAttaching('crm_file_links');
/** False for a link that only a trashed attachment explains. Older versions left those behind. */
export const fileLinkLive = `(NOT ${fromAttachment} OR EXISTS (SELECT 1 FROM crm_attachments a WHERE ${attachedHere('crm_file_links')} AND a.deleted_at IS NULL))`;
// Every link a file has ever kept. A trashed attachment grants nothing.
const links = `SELECT target_type AS type, target_id AS id, deleted_at IS NULL AS live FROM crm_attachments WHERE workspace_id=?1 AND file_id=?2 UNION SELECT record_type, record_id, ${fileLinkLive} FROM crm_file_links WHERE workspace_id=?1 AND file_id=?2`;

/** Batch statements that make a file's attachment links match its attachments: none but the live
 * one's (a file has at most one live attachment). Links made on their own are left alone. Run them
 * after adding, trashing or restoring an attachment, and before destroying one. */
export const syncAttachmentLinks = (env: Env, workspaceId: string, fileId: string): D1PreparedStatement[] => [
  env.CRM_DB!.prepare(`DELETE FROM crm_file_links WHERE workspace_id=? AND file_id=? AND ${fromAttachment}`).bind(workspaceId, fileId),
  env.CRM_DB!.prepare("INSERT OR IGNORE INTO crm_file_links (file_id,workspace_id,record_type,record_id,created_at) SELECT file_id,workspace_id,CASE target_type WHEN 'person' THEN 'contact' WHEN 'task' THEN 'activity' WHEN 'note' THEN 'activity' ELSE target_type END,target_id,created_at FROM crm_attachments WHERE workspace_id=? AND file_id=? AND deleted_at IS NULL").bind(workspaceId, fileId),
];
type Link = { type: string; id: string; live: number };
const fileLinks = async (env: Env, workspaceId: string, fileId: string): Promise<Link[]> =>
  (await env.CRM_DB!.prepare(links).bind(workspaceId, fileId).all<Link>()).results;

/** Decides a file download for every URL that serves one. A file is as readable as the records
 * it is attached to; member pictures and the workspace logo are visible to every member. */
export async function crmFileAccess(env: Env, workspaceId: string, role: string, actor: string, fileId: string, objectKey: string): Promise<'allowed' | 'forbidden' | 'missing'> {
  const db = env.CRM_DB!;
  if (await db.prepare('SELECT 1 FROM workspace_member_pictures WHERE workspace_id=?1 AND avatar_object_key=?2 UNION ALL SELECT 1 FROM workspace_lifecycle WHERE workspace_id=?1 AND logo_object_key=?2 LIMIT 1').bind(workspaceId, objectKey).first()) return 'allowed';
  if (!(await crmPermissions(env, workspaceId, role, 'attachment')).read) return 'forbidden';
  const live = (await fileLinks(env, workspaceId, fileId)).filter(link => link.live);
  // A custom role can only be judged through a record; a file without one is open to its uploader only.
  if (!live.length) return !role.startsWith('custom:') || await db.prepare('SELECT 1 FROM crm_files WHERE workspace_id=? AND id=? AND uploaded_by=?').bind(workspaceId, fileId, actor).first() ? 'allowed' : 'missing';
  for (const link of live) {
    const objects = link.type === 'contact' ? ['person'] : link.type === 'activity' ? ['activity', 'task', 'note'] : [link.type.replace(/^custom:/, '')];
    for (const object of objects) {
      // Built-in roles have object permissions only, so a trashed record does not hide its files.
      if (!role.startsWith('custom:')) { if ((await crmPermissions(env, workspaceId, role, object)).read) return 'allowed'; continue; }
      if (!link.type.startsWith('custom:')) { if (await targetAllowed(env, workspaceId, role, actor, object, link.id)) return 'allowed'; continue; }
      if (!(await crmPermissions(env, workspaceId, role, object)).read) continue;
      const controls = await crmCustomRecordAuthorization(env, workspaceId, role, object, actor);
      if (await db.prepare(`SELECT 1 FROM custom_records WHERE workspace_id=? AND object_key=? AND id=? AND deleted_at IS NULL AND (${controls.rowSql})`).bind(workspaceId, object, link.id, ...controls.rowParams).first()) return 'allowed';
    }
  }
  return 'missing';
}

/** Whether this person may link the file to a record, since a link grants access to the file.
 * A linked file must be readable to them. One without live links must be their own upload, unless they
 * are an owner or admin; files older than the uploader column follow the download rule.
 * Returns null to refuse, or the first statement of the batch that writes the link: it aborts the
 * batch (see fileLinkChanged) if the file was linked, unlinked or claimed since this decision. */
export async function crmFileLinkGuard(env: Env, workspaceId: string, role: string, actor: string, fileId: string): Promise<D1PreparedStatement | null> {
  const file = await env.CRM_DB!.prepare('SELECT object_key AS objectKey,uploaded_by AS uploadedBy FROM crm_files WHERE workspace_id=? AND id=?').bind(workspaceId, fileId).first<{ objectKey: string; uploadedBy: string | null }>();
  if (!file) return null;
  const seen = await fileLinks(env, workspaceId, fileId), loose = !seen.some(link => link.live);
  const own = loose && (file.uploadedBy === actor || role === 'owner' || role === 'admin');
  if (!own && (loose && file.uploadedBy !== null || await crmFileAccess(env, workspaceId, role, actor, fileId, file.objectKey) !== 'allowed')) return null;
  return env.CRM_DB!.prepare(`SELECT CASE WHEN EXISTS (SELECT 1 FROM crm_files WHERE workspace_id=?1 AND id=?2 AND uploaded_by IS ?3) AND (SELECT COUNT(*) FROM (${links}))=?4 AND NOT EXISTS (SELECT 1 FROM (${links}) WHERE type || ' ' || id || ' ' || live NOT IN (SELECT value FROM json_each(?5))) THEN 1 ELSE json('file-changed') END`)
    .bind(workspaceId, fileId, file.uploadedBy, seen.length, JSON.stringify(seen.map(link => `${link.type} ${link.id} ${link.live}`)));
}
/** For a merge, before its attachments and links move to the surviving record: when one of these
 * records has a link made on its own and another has the same file through an attachment, drops the
 * attachment's, so the one that must outlive the attachment is the one that moves. */
export const keepExplicitLinks = (env: Env, workspaceId: string, recordType: string, recordIds: string[]): D1PreparedStatement =>
  env.CRM_DB!.prepare(`DELETE FROM crm_file_links WHERE workspace_id=?1 AND record_type=?2 AND record_id IN (SELECT value FROM json_each(?3)) AND ${fromAttachment} AND EXISTS (SELECT 1 FROM crm_file_links l WHERE l.workspace_id=?1 AND l.file_id=crm_file_links.file_id AND l.record_type=?2 AND l.record_id IN (SELECT value FROM json_each(?3)) AND NOT ${madeByAttaching('l')})`)
    .bind(workspaceId, recordType, JSON.stringify(recordIds));

/** Goes in the same batch as any write that links a file to a record: aborts it (see fileLinkChanged)
 * if the record was trashed or destroyed since it was checked. `objectKey` is for custom records. */
export const liveTargetGuard = (env: Env, workspaceId: string, table: string, recordId: string, objectKey: string | null = null): D1PreparedStatement =>
  env.CRM_DB!.prepare(`SELECT CASE WHEN EXISTS (SELECT 1 FROM ${table} WHERE workspace_id=? AND id=? AND deleted_at IS NULL${objectKey === null ? '' : ' AND object_key=?'}) THEN 1 ELSE json('file-changed') END`).bind(workspaceId, recordId, ...(objectKey === null ? [] : [objectKey]));
export const fileLinkChanged = (error: unknown): boolean => /malformed JSON/i.test(String(error));

/** Whether a file is linked to any record yet. A file just uploaded is not. */
export const crmFileLinked = async (env: Env, workspaceId: string, fileId: string): Promise<boolean> => (await fileLinks(env, workspaceId, fileId)).length > 0;
