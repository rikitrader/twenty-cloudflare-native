import type { Env } from './types';
import { crmCustomRecordAuthorization, crmPermissions, crmRecordAccess } from './crm-records';
import { keepExplicitLinks } from './crm-file-access';
import { dispatchMutationLedgers, mutationLedger, type MutationLedger } from './crm-mutation-ledger';

type Row = Record<string, any>;
/** Renders records through the normal GraphQL read path, so auth and field policies apply. */
export type RenderRecords = (operationName: string, root: string, variables: Row) => Promise<{ status: number; data: any; body: Row }>;
type NativeObject = { singular: string; plural: string; table: string; columns: string[]; refs: [string, string][]; types: string[]; /** [column, SQL expression, value] */ duplicateKeys: (row: Row) => [string, string, string][] };

const norm = (value: unknown) => typeof value === 'string' ? value.trim().toLowerCase() : '';
const NATIVE: NativeObject[] = [
  { singular: 'person', plural: 'people', table: 'contacts', columns: ['first_name', 'last_name', 'email'], types: ['person', 'contact'],
    refs: [['opportunities', 'point_of_contact_id'], ['activities', 'contact_id']],
    duplicateKeys: row => [['email', 'lower(email)', norm(row.email)], ['first_name', "lower(trim(first_name || ' ' || last_name))", norm(`${row.first_name ?? ''} ${row.last_name ?? ''}`)]] },
  { singular: 'company', plural: 'companies', table: 'companies', columns: ['name', 'domain'], types: ['company'],
    refs: [['opportunities', 'company_id'], ['activities', 'company_id']],
    duplicateKeys: row => [['domain', 'lower(domain)', norm(row.domain)], ['name', 'lower(trim(name))', norm(row.name)]] },
  { singular: 'opportunity', plural: 'opportunities', table: 'opportunities', columns: ['name', 'amount_cents', 'stage', 'company_id', 'point_of_contact_id', 'pipeline_id'], types: ['opportunity'],
    refs: [['activities', 'opportunity_id']], duplicateKeys: row => [['name', 'lower(trim(name))', norm(row.name)]] },
];
const cap = (value: string) => value[0].toUpperCase() + value.slice(1);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const fail = (message: string, status = 400) => Response.json({ errors: [{ message, extensions: { code: status === 403 ? 'FORBIDDEN' : status === 404 ? 'NOT_FOUND' : 'BAD_USER_INPUT' } }] }, { status });
const parse = (value: unknown): Row => { try { const parsed = JSON.parse(String(value ?? '{}')); return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}; } catch { return {}; } };
const blank = (value: unknown) => value === null || value === undefined || value === '';
/** Priority values win; the other records (in the order given) fill the priority's blanks. */
const mergeValues = (priority: Row, others: Row[], keys: string[]) => Object.fromEntries(keys.map(key => [key, blank(priority[key]) ? others.map(row => row[key]).find(value => !blank(value)) ?? priority[key] : priority[key]]));

/** Merge${Plural} and FindDuplicate${Singular} for people, companies, opportunities and custom
 * objects. Caller has authorized workspace membership. */
export async function crmMergeAndDuplicates(op: string, vars: Row, env: Env, workspaceId: string, role: string, actor: string, render: RenderRecords): Promise<Response | null> {
  const merge = /^Merge([A-Z]\w*)$/.exec(op); const duplicates = /^FindDuplicate([A-Z]\w*)$/.exec(op);
  if (!merge && !duplicates) return null;
  const name = (merge ?? duplicates)![1];
  const native = NATIVE.find(object => (merge ? cap(object.plural) : cap(object.singular)) === name);
  let custom: { key: string; singular: string; plural: string } | null = null;
  if (!native) {
    const rows = await env.CRM_DB!.prepare('SELECT object_key FROM custom_objects WHERE workspace_id = ?').bind(workspaceId).all<{ object_key: string }>();
    const key = rows.results.map(row => row.object_key).find(objectKey => cap(merge ? (objectKey.endsWith('s') ? objectKey : `${objectKey}s`) : objectKey) === name);
    if (!key) return null;
    custom = { key, singular: key, plural: key.endsWith('s') ? key : `${key}s` };
  }
  const singular = native?.singular ?? custom!.singular; const plural = native?.plural ?? custom!.plural;
  const ids = Array.isArray(vars.ids) ? [...new Set(vars.ids)] : [];
  if (!ids.length || ids.length > 10 || !ids.every(id => typeof id === 'string' && UUID.test(id))) return fail('Between 1 and 10 record ids are required');
  // Merge reads raw rows, so it applies the caller's row and field policy itself.
  const access = native ? (await crmRecordAccess(env, workspaceId, role, singular, actor))! : null;
  const controls = access ?? await crmCustomRecordAuthorization(env, workspaceId, role, custom!.key, actor);
  const load = async (id: string): Promise<Row | null> => native
    ? env.CRM_DB!.prepare(`SELECT * FROM ${native.table} WHERE workspace_id = ? AND id = ? AND deleted_at IS NULL AND (${controls.rowSql})`).bind(workspaceId, id, ...controls.rowParams).first<Row>()
    : env.CRM_DB!.prepare(`SELECT * FROM custom_records WHERE workspace_id = ? AND object_key = ? AND id = ? AND deleted_at IS NULL AND (${controls.rowSql})`).bind(workspaceId, custom!.key, id, ...controls.rowParams).first<Row>();
  const listById = async (recordIds: string[]) => {
    const list = await render(`FindMany${cap(plural)}`, plural, { filter: { id: { in: recordIds.length ? recordIds : ['00000000-0000-4000-8000-000000000000'] } }, limit: 60 });
    if (list.status !== 200) throw Object.assign(new Error('render'), { response: list });
    return list.data;
  };

  if (duplicates) {
    const permissions = await crmPermissions(env, workspaceId, role, custom ? custom.key : singular);
    if (!permissions.read) return fail('Read access denied', 403);
    const connections = [];
    for (const id of ids) {
      const row = await load(id);
      let matches: string[] = [];
      if (row && native) {
        const keys = native.duplicateKeys(row).filter(([column, , value]) => value && !access!.readDeniedColumn(column));
        if (keys.length) matches = (await env.CRM_DB!.prepare(`SELECT id FROM ${native.table} WHERE workspace_id = ? AND deleted_at IS NULL AND id != ? AND (${keys.map(([, expression]) => `${expression} = ?`).join(' OR ')}) ORDER BY created_at, id LIMIT 50`)
          .bind(workspaceId, id, ...keys.map(([, , value]) => value)).all<{ id: string }>()).results.map(match => match.id);
      } else if (row) {
        const label = (controls as Awaited<ReturnType<typeof crmCustomRecordAuthorization>>).readDenied.has('name') ? '' : norm(parse(row.data_json).name);
        if (label) matches = (await env.CRM_DB!.prepare("SELECT id FROM custom_records WHERE workspace_id = ? AND object_key = ? AND deleted_at IS NULL AND id != ? AND lower(trim(json_extract(data_json, '$.name'))) = ? ORDER BY created_at, id LIMIT 50")
          .bind(workspaceId, custom!.key, id, label).all<{ id: string }>()).results.map(match => match.id);
      }
      try { connections.push(await listById(matches)); } catch (error) { const response = (error as { response?: { status: number; body: Row } }).response; if (response) return Response.json(response.body, { status: response.status }); throw error; }
    }
    return Response.json({ data: { [`${singular}Duplicates`]: connections } });
  }

  const priorityIndex = Number(vars.conflictPriorityIndex ?? 0);
  if (ids.length < 2 || !Number.isInteger(priorityIndex) || priorityIndex < 0 || priorityIndex >= ids.length) return fail('Merge needs 2 to 10 records and a valid conflictPriorityIndex');
  const permissions = await crmPermissions(env, workspaceId, role, custom ? custom.key : singular);
  if (!permissions.update || !permissions.delete) return fail('Merging needs update and delete access', 403);
  const rows = await Promise.all(ids.map(id => load(id as string)));
  if (rows.some(row => !row)) return fail('Every merged record must exist in this workspace', 404);
  const priority = rows[priorityIndex]!; const others = rows.filter((_, index) => index !== priorityIndex) as Row[];
  const priorityId = String(priority.id); const otherIds = others.map(row => String(row.id));
  const findOne = () => render(`FindOne${cap(singular)}`, singular, { objectRecordId: priorityId });
  const changedKeys = (before: Row, after: Row) => Object.keys(after).filter(key => JSON.stringify(before[key] ?? null) !== JSON.stringify(after[key] ?? null));
  const fieldDenied = (names: string[]) => fail(`Field update denied: ${names.join(', ')}`, 403);

  const db = env.CRM_DB!; const now = new Date().toISOString(); const marks = otherIds.map(() => '?').join(',');
  const table = native ? native.table : 'custom_records';
  const scope = native ? { sql: 'workspace_id = ?', params: [workspaceId] } : { sql: 'workspace_id = ? AND object_key = ?', params: [workspaceId, custom!.key] };
  // First statement of the merge: every record must still be visible to this person, live, and
  // exactly as read above. Otherwise the batch aborts with no change and no event.
  const guard = db.prepare(`SELECT CASE WHEN (SELECT COUNT(*) FROM ${table} WHERE ${scope.sql} AND deleted_at IS NULL AND id || ' ' || updated_at IN (SELECT value FROM json_each(?)) AND (${controls.rowSql})) = ? THEN 1 ELSE json('merge-changed') END`)
    .bind(...scope.params, JSON.stringify(rows.map(row => `${row!.id} ${row!.updated_at}`)), ...controls.rowParams, rows.length);
  // Link tables whose rows may already exist for the survivor: move what can move, drop the duplicates.
  const remap = (linkTable: string, typeColumn: string, idColumn: string, type: string) => [
    db.prepare(`UPDATE OR IGNORE ${linkTable} SET ${idColumn} = ? WHERE workspace_id = ? AND ${typeColumn} = ? AND ${idColumn} IN (${marks})`).bind(priorityId, workspaceId, type, ...otherIds),
    db.prepare(`DELETE FROM ${linkTable} WHERE workspace_id = ? AND ${typeColumn} = ? AND ${idColumn} IN (${marks})`).bind(workspaceId, type, ...otherIds),
  ];
  const links = (types: string[]) => types.flatMap(type => [
    ...remap('record_relationships', 'source_type', 'source_id', type), ...remap('record_relationships', 'target_type', 'target_id', type),
    // Two merged records that were related to each other must not leave the survivor related to itself.
    db.prepare('DELETE FROM record_relationships WHERE workspace_id = ? AND source_type = ? AND target_type = ? AND source_id = ? AND target_id = ?').bind(workspaceId, type, type, priorityId, priorityId),
    ...remap('crm_file_links', 'record_type', 'record_id', type), ...remap('crm_message_list_members', 'record_type', 'record_id', type),
  ]);
  // A task/note may already target the survivor: keep that link and trash the duplicate one.
  const targets = [['crm_task_targets', 'task_id'], ['crm_note_targets', 'note_id']].flatMap(([linkTable, owner]) => [
    // A link the survivor had and lost is replaced by a live one from a merged record.
    db.prepare(`DELETE FROM ${linkTable} WHERE workspace_id = ? AND target_type = ? AND target_id = ? AND deleted_at IS NOT NULL AND ${owner} IN (SELECT ${owner} FROM ${linkTable} WHERE workspace_id = ? AND target_type = ? AND target_id IN (${marks}) AND deleted_at IS NULL)`).bind(workspaceId, singular, priorityId, workspaceId, singular, ...otherIds),
    // Live links move first, so a trashed copy cannot take the survivor's place.
    db.prepare(`UPDATE OR IGNORE ${linkTable} SET target_id = ?, updated_at = ? WHERE workspace_id = ? AND target_type = ? AND target_id IN (${marks}) AND deleted_at IS NULL`).bind(priorityId, now, workspaceId, singular, ...otherIds),
    db.prepare(`UPDATE OR IGNORE ${linkTable} SET target_id = ?, updated_at = ? WHERE workspace_id = ? AND target_type = ? AND target_id IN (${marks})`).bind(priorityId, now, workspaceId, singular, ...otherIds),
    db.prepare(`UPDATE ${linkTable} SET deleted_at = ?, updated_at = ? WHERE workspace_id = ? AND target_type = ? AND target_id IN (${marks}) AND deleted_at IS NULL`).bind(now, now, workspaceId, singular, ...otherIds),
  ]);
  const ledgers: MutationLedger[] = [mutationLedger(env, workspaceId, actor, 'updated', singular, priorityId, { mergedFrom: otherIds }), ...otherIds.map(id => mutationLedger(env, workspaceId, actor, 'deleted', singular, id, { mergedInto: priorityId }))];
  const trash = db.prepare(`UPDATE ${table} SET deleted_at = ?, updated_at = ? WHERE ${scope.sql} AND id IN (${marks}) AND deleted_at IS NULL`).bind(now, now, ...scope.params, ...otherIds);

  let statements: D1PreparedStatement[];
  if (native) {
    const values = mergeValues(priority, others, native.columns);
    const currentCustom = parse(priority.custom_fields_json);
    const customValues = { ...Object.assign({}, ...[...others].reverse().map(row => parse(row.custom_fields_json))), ...Object.fromEntries(Object.entries(currentCustom).filter(([, value]) => !blank(value))) };
    const refused = [...changedKeys(priority, values).filter(access!.writeDeniedColumn), ...changedKeys(currentCustom, customValues).filter(access!.writeDeniedField)];
    if (refused.length) return fieldDenied(refused);
    // A preview is the merged row put through the normal renderer, so field policy applies last.
    if (vars.dryRun === true) return Response.json({ data: { [`merge${cap(plural)}`]: await access!.render({ ...priority, ...values, custom_fields_json: JSON.stringify(customValues) }) } });
    statements = [
      // Trash the others first, so the survivor can take over their values.
      trash,
      db.prepare(`UPDATE ${table} SET ${native.columns.map(column => `${column} = ?`).join(', ')}, custom_fields_json = ?, updated_at = ? WHERE workspace_id = ? AND id = ?`).bind(...native.columns.map(column => values[column] ?? null), JSON.stringify(customValues), now, workspaceId, priorityId),
      ...native.refs.map(([refTable, column]) => db.prepare(`UPDATE ${refTable} SET ${column} = ?, updated_at = ? WHERE workspace_id = ? AND ${column} IN (${marks})`).bind(priorityId, now, workspaceId, ...otherIds)),
      ...targets,
      ...native.types.map(type => keepExplicitLinks(env, workspaceId, type, [priorityId, ...otherIds])),
      db.prepare(`UPDATE crm_attachments SET target_id = ?, updated_at = ? WHERE workspace_id = ? AND target_type = ? AND target_id IN (${marks})`).bind(priorityId, now, workspaceId, singular, ...otherIds),
      ...links(native.types),
    ];
  } else {
    const { readDenied, writeDenied } = controls as Awaited<ReturnType<typeof crmCustomRecordAuthorization>>;
    const current = parse(priority.data_json);
    const data = { ...Object.assign({}, ...[...others].reverse().map(row => parse(row.data_json))), ...Object.fromEntries(Object.entries(current).filter(([, value]) => !blank(value))) };
    const refused = changedKeys(current, data).filter(key => writeDenied.has(key));
    if (refused.length) return fieldDenied(refused);
    if (vars.dryRun === true) return Response.json({ data: { [`merge${cap(plural)}`]: { id: priorityId, ...Object.fromEntries(Object.entries(data).filter(([key]) => !readDenied.has(key))), createdAt: priority.created_at, updatedAt: priority.updated_at, deletedAt: null } } });
    statements = [
      trash,
      db.prepare('UPDATE custom_records SET data_json = ?, updated_at = ? WHERE workspace_id = ? AND object_key = ? AND id = ?').bind(JSON.stringify(data), now, workspaceId, custom!.key, priorityId),
      ...targets,
      ...links([`custom:${custom!.key}`]),
    ];
  }
  try { await db.batch([guard, ...statements, ...ledgers.flatMap(ledger => ledger.statements)]); }
  catch (error) {
    if (!/malformed JSON/i.test(String(error))) throw error;
    return Response.json({ errors: [{ message: 'A record changed while merging. Refresh and retry.', extensions: { code: 'RECORD_CONFLICT' } }] }, { status: 409 });
  }
  await dispatchMutationLedgers(env, ledgers);
  const merged = await findOne();
  if (merged.status !== 200) return Response.json(merged.body, { status: merged.status });
  return Response.json({ data: { [`merge${cap(plural)}`]: merged.data } });
}
