import { crmMetadata } from './crm-metadata';
import { crmPolicyFields, permissionObjectId } from './crm-records';
import { crmRoles } from './crm-roles';
import { membership } from './provider-integrations';
import { recordRulesPage } from './record-rules-page';
import { needsValue, ruleInputs, type PolicyField } from './row-policy';
import type { Env } from './types';

/** Settings › Record rules: which records of a type a custom role may see. A page of our own over our own rule
 * engine. The rule editor inside the compiled Twenty frontend is licensed for paid Twenty plans only
 * (`@license Enterprise`), so it stays locked and this page neither uses nor unlocks it. */

type Row = Record<string, any>;
type Rule = { fieldId: string; operand: string; value: unknown };
const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { 'cache-control': 'no-store' } });
const object = (value: unknown): value is Row => !!value && typeof value === 'object' && !Array.isArray(value);
const ME = { isCurrentWorkspaceMemberSelected: true, selectedRecordIds: [] };

type RuleObject = { id: string; key: string; label: string; policy: Map<string, PolicyField | null>; fields: Row[] };
async function ruleObjects(env: Env, workspaceId: string): Promise<RuleObject[]> {
  const found = await Promise.all((await crmMetadata(env, workspaceId)).filter(item => !item.isSystem).map(async item => {
    const policy = await crmPolicyFields(env, workspaceId, item.id);
    if (!policy) return null;
    const fields = (item.fieldsList as Row[]).flatMap(field => {
      const known = policy.get(field.id);
      if (!known || field.isActive === false || known.name === 'deletedAt') return [];
      const labels = new Map((Array.isArray(field.options) ? field.options as Row[] : []).map(option => [option.value, option.label]));
      return [{ id: field.id, label: field.label, ...ruleInputs(known), options: (known.options ?? []).map(value => ({ value, label: labels.get(value) ?? value })) }];
    });
    return fields.length ? { id: item.id, key: item.nameSingular, label: item.labelPlural, policy, fields } : null;
  }));
  return found.filter(item => item !== null);
}

/** A stored rule as the page shows it, or null when the page could not save it back exactly as it is. */
function shownRule(row: Row, fields: Row[]): Rule | null {
  const field = fields.find(item => item.id === row.field_metadata_id);
  if (!field?.operands.includes(row.operand) || row.sub_field_name || row.workspace_member_field_metadata_id || row.workspace_member_sub_field_name) return null;
  if (!needsValue(row.operand)) return { fieldId: field.id, operand: row.operand, value: null };
  let value: unknown;
  try { value = JSON.parse(row.value_json ?? 'null'); } catch { return null; }
  if (field.input === 'me') return object(value) && value.isCurrentWorkspaceMemberSelected === true && !value.selectedRecordIds?.length ? { fieldId: field.id, operand: row.operand, value: 'me' } : null;
  if (field.input === 'options') return Array.isArray(value) && value.length > 0 && value.every(item => field.options.some((option: Row) => option.value === item)) ? { fieldId: field.id, operand: row.operand, value } : null;
  const exact = field.input === 'date' ? /^\d{4}-\d{2}-\d{2}$/ : field.input === 'boolean' ? /^(true|false)$/ : /^[^\r\n]+$/;
  return typeof value === 'string' && exact.test(value) ? { fieldId: field.id, operand: row.operand, value } : null;
}

async function storedPolicy(env: Env, workspaceId: string, roleId: string, target: RuleObject) {
  const objectId = await permissionObjectId(env, workspaceId, roleId, target.key);
  const [rules, groups] = await Promise.all(['row_permission_predicates', 'row_permission_groups'].map(async table =>
    (await env.CRM_DB!.prepare(`SELECT * FROM ${table} WHERE workspace_id=? AND role_id=? AND object_metadata_id=? ORDER BY position,id`).bind(workspaceId, roleId, objectId).all<Row>()).results));
  const shown = rules.map(rule => shownRule(rule, target.fields));
  const flat = groups.length === 0 ? rules.every(rule => !rule.group_id) : groups.length === 1 && !groups[0].parent_group_id && rules.every(rule => rule.group_id === groups[0].id);
  const editable = flat && shown.every(rule => rule !== null);
  const hidden = (await env.CRM_DB!.prepare('SELECT field_metadata_id AS id FROM field_permissions WHERE workspace_id=? AND role_id=? AND object_metadata_id=? AND can_read_field_value=0').bind(workspaceId, roleId, objectId).all<{ id: string }>()).results.map(row => row.id);
  // What a save must have been based on, so it cannot undo another admin's change unseen.
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify([rules, groups])));
  const revision = [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
  return { revision, blocked: rules.some(rule => hidden.includes(String(rule.field_metadata_id))), editable, match: groups.length && groups[0].logical_operator === 'OR' ? 'any' : 'all', rules: editable ? shown : [], count: rules.length };
}

async function save(request: Request, env: Env, workspaceId: string, role: string): Promise<Response> {
  const body = await request.json().catch(() => null) as unknown;
  if (!object(body) || !Array.isArray(body.rules) || body.rules.length > 100 || !['all', 'any'].includes(body.match)) return json({ error: 'A role, a record type and a list of rules are required.' }, 400);
  const target = (await ruleObjects(env, workspaceId)).find(item => item.id === body.objectId);
  if (!target) return json({ error: 'This record type has no record rules.' }, 400);
  const roleId = String(body.roleId ?? ''), rules: Row[] = [];
  if (body.revision !== (await storedPolicy(env, workspaceId, roleId, target)).revision) return json({ error: 'These rules were changed by someone else since you opened them. Nothing was saved. Reload the page to see them.' }, 409);
  for (const rule of body.rules as unknown[]) {
    const field = object(rule) ? target.fields.find(item => item.id === rule.fieldId) : undefined;
    if (!object(rule) || !field || !field.operands.includes(rule.operand)) return json({ error: 'A rule uses a field or a condition that is not available. Nothing was saved.' }, 400);
    const value = !needsValue(rule.operand) ? undefined : field.input === 'me' ? rule.value === 'me' ? ME : null : rule.value;
    if (value === null) return json({ error: `The rule on "${field.label}" needs a value. Nothing was saved.` }, 400);
    rules.push({ fieldMetadataId: field.id, operand: rule.operand, value });
  }
  const group = body.match === 'any' && rules.length > 1 ? crypto.randomUUID() : null;
  // The same writer as the API's: it refuses any rule the engine could not evaluate and stores all of them or none.
  const response = await crmRoles('UpsertRowLevelPermissionPredicates', { input: {
    roleId, objectMetadataId: target.id,
    predicates: rules.map((rule, index) => ({ ...rule, rowLevelPermissionPredicateGroupId: group, positionInRowLevelPermissionPredicateGroup: index })),
    predicateGroups: group ? [{ id: group, logicalOperator: 'OR' }] : [],
  } }, env, workspaceId, role);
  const result = await response!.json() as Row;
  if (result.errors) return json({ error: `${String(result.errors[0]?.message ?? 'The rules could not be saved').replace(/ Other permission changes from the same save may already be applied\.$/, '')} Nothing was saved.` }, response!.status);
  return json({ data: await storedPolicy(env, workspaceId, roleId, target) });
}

export async function handleRecordRules(request: Request, env: Env): Promise<Response | null> {
  const url = new URL(request.url), page = url.pathname === '/settings/record-rules';
  if (!page && url.pathname !== '/api/record-rules') return null;
  const member = await membership(request, env);
  // Signed out: the app's own sign-in takes over.
  if (member instanceof Response) return page && member.status === 401 ? null : member;
  if (member.role !== 'owner' && member.role !== 'admin') return page ? Response.redirect(new URL('/settings/profile', url).toString(), 303) : json({ error: 'admin access required' }, 403);
  if (page) return request.method === 'GET' ? recordRulesPage() : json({ error: 'method not allowed' }, 405);
  if (request.method === 'PUT') {
    const origin = request.headers.get('origin');
    if (origin && origin !== url.origin) return json({ error: 'origin not allowed' }, 403);
    // A page on another site cannot send this content type without asking first, and is never allowed to.
    if (!/^application\/json\b/i.test(request.headers.get('content-type') ?? '')) return json({ error: 'application/json is required' }, 415);
    return save(request, env, member.workspaceId, member.role);
  }
  if (request.method !== 'GET') return json({ error: 'method not allowed' }, 405);
  const objects = await ruleObjects(env, member.workspaceId), roleId = url.searchParams.get('roleId'), objectId = url.searchParams.get('objectId');
  if (roleId !== null || objectId !== null) {
    const target = objects.find(item => item.id === objectId);
    const role = await env.CRM_DB!.prepare('SELECT 1 FROM custom_roles WHERE workspace_id=? AND id=?').bind(member.workspaceId, roleId ?? '').first();
    return target && role ? json({ data: await storedPolicy(env, member.workspaceId, roleId!, target) }) : json({ error: 'Role or record type not found.' }, 404);
  }
  const roles = await env.CRM_DB!.prepare("SELECT r.id,r.label,(SELECT COUNT(*) FROM role_assignments a JOIN workspace_members m ON m.workspace_id=a.workspace_id AND m.identity_subject=a.identity_subject AND m.status='active' WHERE a.workspace_id=r.workspace_id AND a.role_id=r.id) AS members FROM custom_roles r WHERE r.workspace_id=? ORDER BY r.label,r.id").bind(member.workspaceId).all();
  return json({ data: { roles: roles.results, objects: objects.map(({ id, label, fields }) => ({ id, label, fields })) } });
}
