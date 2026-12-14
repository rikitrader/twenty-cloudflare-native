import type { Env } from './types';
import { crmDefinitions } from './crm-metadata';
import { compatibilityId } from './compatibility-id';
import { dispatchMutationLedgers, mutationLedger, type MutationLedger } from './crm-mutation-ledger';
import { compileRowPolicy, type PolicyActor, type PolicyField } from './row-policy';

type Row = Record<string, unknown>;
type Scalar = string | number | null;
type Right = 'read' | 'create' | 'update' | 'delete';
export type CrmPermissions = Record<Right, boolean>;
type Entity = { singular: string; plural: string; table: string; fields: Record<string, string>; relations: Record<string, [string, string]> };
const base = { id: 'id', createdAt: 'created_at', updatedAt: 'updated_at', deletedAt: 'deleted_at' };
const entities: Entity[] = [
  { singular: 'person', plural: 'people', table: 'contacts', fields: { ...base, firstName: 'first_name', lastName: 'last_name', email: 'email' }, relations: {} },
  { singular: 'company', plural: 'companies', table: 'companies', fields: { ...base, name: 'name', domain: 'domain', domainName: 'domain' }, relations: {} },
  { singular: 'opportunity', plural: 'opportunities', table: 'opportunities', fields: { ...base, name: 'name', amount: 'amount_cents', amountCents: 'amount_cents', stage: 'stage' }, relations: { company: ['company_id', 'companies'], pointOfContact: ['point_of_contact_id', 'contacts'], pipeline: ['pipeline_id', 'pipelines'] } },
  { singular: 'activity', plural: 'activities', table: 'activities', fields: { ...base, title: 'title', body: 'body', type: 'type', dueAt: 'due_at', completedAt: 'completed_at' }, relations: { contact: ['contact_id', 'contacts'], company: ['company_id', 'companies'], opportunity: ['opportunity_id', 'opportunities'] } },
  { singular: 'blocklist', plural: 'blocklists', table: 'blocklist', fields: { ...base, handle: 'handle', scope: 'scope' }, relations: {} },
];
const cap = (value: string) => value[0].toUpperCase() + value.slice(1);
const sortDirections = new Map<string, string>([
  ['AscNullsFirst', 'ASC NULLS FIRST'], ['AscNullsLast', 'ASC NULLS LAST'],
  ['DescNullsFirst', 'DESC NULLS FIRST'], ['DescNullsLast', 'DESC NULLS LAST'],
  ['ASC', 'ASC'], ['DESC', 'DESC'],
  ['ASC_NULLS_FIRST', 'ASC NULLS FIRST'], ['ASC_NULLS_LAST', 'ASC NULLS LAST'],
  ['DESC_NULLS_FIRST', 'DESC NULLS FIRST'], ['DESC_NULLS_LAST', 'DESC NULLS LAST'],
]);
/** Exact Twenty OrderByDirection enum plus the existing uppercase API aliases. */
export const crmSortDirection = (direction: unknown): string | null => typeof direction === 'string' ? sortDirections.get(direction) ?? null : null;
const object = (value: unknown): value is Row => !!value && typeof value === 'object' && !Array.isArray(value);
class ContractError extends Error { constructor(message: string, readonly status = 400) { super(message); } }
const bad = (message: string, status = 400): never => { throw new ContractError(message, status); };
const scalar = (value: unknown): Scalar => value === null || typeof value === 'string' || typeof value === 'number' && Number.isFinite(value) ? value : typeof value === 'boolean' ? Number(value) : bad('Expected a scalar field value');
const parseJson = (value: unknown): Row => {
  if (typeof value !== 'string') return {};
  try { const parsed: unknown = JSON.parse(value); return object(parsed) ? parsed : {}; } catch { return {}; }
};

/** The role comes only from the authenticated membership, never request variables. */
/** The object id a custom role's permission rows use. The metadata API exposes
 * custom_objects.id, so rows saved from Settings carry it; rows seeded by the provisioner carry
 * the compatibility id. One id is used per role and object so policies never mix. */
export async function permissionObjectId(env: Env, workspaceId: string, roleId: string, objectType: string): Promise<string> {
  const compat = await compatibilityId(`object:${workspaceId}:${objectType}`);
  const custom = await env.CRM_DB!.prepare('SELECT id FROM custom_objects WHERE workspace_id=? AND object_key=?').bind(workspaceId, objectType).first<{ id: string }>();
  if (!custom || custom.id === compat) return compat;
  const used = await env.CRM_DB!.prepare('SELECT 1 FROM object_permissions WHERE workspace_id=?1 AND role_id=?2 AND object_metadata_id=?3 UNION ALL SELECT 1 FROM field_permissions WHERE workspace_id=?1 AND role_id=?2 AND object_metadata_id=?3 UNION ALL SELECT 1 FROM row_permission_predicates WHERE workspace_id=?1 AND role_id=?2 AND object_metadata_id=?3 UNION ALL SELECT 1 FROM row_permission_groups WHERE workspace_id=?1 AND role_id=?2 AND object_metadata_id=?3 LIMIT 1').bind(workspaceId, roleId, custom.id).first();
  return used ? custom.id : compat;
}

const PERMISSION_TABLES = ['object_permissions', 'field_permissions', 'row_permission_predicates', 'row_permission_groups'];
/** The id permissions on this object are saved under, whichever of its two ids a caller sent. */
export async function savedObjectId(env: Env, workspaceId: string, objectMetadataId: string): Promise<string> {
  for (const { id, key } of (await env.CRM_DB!.prepare('SELECT id,object_key AS key FROM custom_objects WHERE workspace_id=?').bind(workspaceId).all<{ id: string; key: string }>()).results)
    if (objectMetadataId === id || objectMetadataId === await compatibilityId(`object:${workspaceId}:${key}`)) return id;
  return objectMetadataId;
}
/** Moves a role's permissions on one custom object to the id they are saved under. Without this, the first
 * permission saved under the new id would leave every rule under the old one stored but no longer in force. */
export async function gatherObjectPermissions(env: Env, workspaceId: string, roleId: string, savedId: string): Promise<void> {
  const custom = await env.CRM_DB!.prepare('SELECT object_key AS key FROM custom_objects WHERE workspace_id=? AND id=?').bind(workspaceId, savedId).first<{ key: string }>();
  if (!custom) return;
  const old = await compatibilityId(`object:${workspaceId}:${custom.key}`);
  if (old === savedId) return;
  // Rows left under the old id while the new one is in use are not in force. They must not come back later.
  const inForce = await permissionObjectId(env, workspaceId, roleId, custom.key) === old;
  await env.CRM_DB!.batch(PERMISSION_TABLES.map(table => inForce
    ? env.CRM_DB!.prepare(`UPDATE ${table} SET object_metadata_id=? WHERE workspace_id=? AND role_id=? AND object_metadata_id=?`).bind(savedId, workspaceId, roleId, old)
    : env.CRM_DB!.prepare(`DELETE FROM ${table} WHERE workspace_id=? AND role_id=? AND object_metadata_id=?`).bind(workspaceId, roleId, old)));
}

export async function crmPermissions(env: Env, workspaceId: string, role: string, objectType?: string): Promise<CrmPermissions> {
  const denied = { read: false, create: false, update: false, delete: false };
  if (role.startsWith('custom:')) {
    const roleId = role.slice(7);
    const custom = await env.CRM_DB!.prepare('SELECT can_read_all_object_records,can_update_all_object_records,can_soft_delete_all_object_records,can_destroy_all_object_records FROM custom_roles WHERE workspace_id=? AND id=?').bind(workspaceId,roleId).first<Record<string,number>>();
    if (!custom) return denied;
    const result = { read: Boolean(custom.can_read_all_object_records), create: Boolean(custom.can_update_all_object_records), update: Boolean(custom.can_update_all_object_records), delete: Boolean(custom.can_soft_delete_all_object_records && custom.can_destroy_all_object_records) };
    if (!objectType) return result;
    const objectMetadataId = await permissionObjectId(env, workspaceId, roleId, objectType);
    const permission = await env.CRM_DB!.prepare('SELECT can_read_object_records,can_update_object_records,can_soft_delete_object_records,can_destroy_object_records FROM object_permissions WHERE workspace_id=? AND role_id=? AND object_metadata_id=?').bind(workspaceId,roleId,objectMetadataId).first<Record<string,number|null>>();
    if (!permission) return result;
    return {
      read: permission.can_read_object_records == null ? result.read : Boolean(permission.can_read_object_records),
      create: permission.can_update_object_records == null ? result.create : Boolean(permission.can_update_object_records),
      update: permission.can_update_object_records == null ? result.update : Boolean(permission.can_update_object_records),
      delete: permission.can_soft_delete_object_records == null || permission.can_destroy_object_records == null ? result.delete : Boolean(permission.can_soft_delete_object_records && permission.can_destroy_object_records),
    };
  }
  if (!['owner', 'admin', 'member'].includes(role)) return denied;
  const row = await env.CRM_DB!.prepare("SELECT value_json FROM workspace_settings WHERE workspace_id = ? AND setting_key = 'permissions'").bind(workspaceId).first<{value_json: string}>();
  if (!row) return { read: true, create: true, update: true, delete: role !== 'member' };
  const config = parseJson(row.value_json)[role];
  if (!object(config)) return denied;
  return { read: config.read === true, create: config.create === true, update: config.update === true, delete: config.delete === true };
}

type CustomField = { id: string; object_type: string; field_key: string; field_type: string; options_json: string | null; settings_json: string | null };
type Context = { env: Env; workspaceId: string; entity: Entity; custom: CustomField[]; allCustom: CustomField[]; readDenied: Set<string>; writeDenied: Set<string>; rowSql: string; rowParams: Scalar[]; role?: string; actorSubject?: string };
const customFor = (fields: CustomField[], entity: Entity) => fields.filter(field => field.object_type === (entity.singular === 'person' ? 'contact' : entity.singular));
/** Metadata ids of the workspace member fields whose value is the member's own id. */
export const memberIdFields = async (workspaceId: string): Promise<Set<string>> => {
  const members = await compatibilityId(`object:${workspaceId}:workspaceMember`);
  return new Set(await Promise.all(['id', 'userWorkspaceId'].map(name => compatibilityId(`field:${members}:${name}`))));
};
const policyActor = async (workspaceId: string, subject: string): Promise<PolicyActor> => ({ subject, memberId: await compatibilityId(`member:${workspaceId}:${subject}`), idFields: await memberIdFields(workspaceId) });
// Field keys can arrive through import; only a plain identifier may enter a JSON path.
const jsonPolicyField = (base: string, { field_key: name, field_type: type, settings_json, options_json }: Omit<CustomField, 'id' | 'object_type'>): PolicyField | null => /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(name) ? { name, type: type.toLowerCase(), column: `json_extract(${base}, '$.${name}')`, json: { base, path: `$.${name}` }, member: parseJson(settings_json).targetObjectKey === 'workspaceMember', ...(['select', 'multi_select'].includes(type.toLowerCase()) ? { options: optionValues({ options_json }).filter((option): option is string => typeof option === 'string' && option !== '') } : {}) } : null;
/** Every field of a native object that a row rule may use, by metadata id. */
async function nativePolicyFields(workspaceId: string, entity: Entity, custom: CustomField[]): Promise<Map<string, PolicyField | null>> {
  const objectId = await compatibilityId(`object:${workspaceId}:${entity.singular}`), fields = new Map<string, PolicyField | null>();
  const types: Record<string, string> = { amount: 'number', amountCents: 'number', stage: 'select', type: 'select', id: 'uuid', createdAt: 'date_time', updatedAt: 'date_time', deletedAt: 'date_time', dueAt: 'date_time', completedAt: 'date_time' };
  const builtIn = crmDefinitions.find(definition => definition.name === entity.singular)?.fields;
  // Rules name an amount in currency units, as record filters and the API do.
  for (const [name, column] of Object.entries(entity.fields)) fields.set(await compatibilityId(`field:${objectId}:${name}`), { name, type: types[name] ?? 'text', column: name === 'amount' ? '(amount_cents / 100.0)' : column, options: builtIn?.find(field => field.name === name)?.options });
  for (const [name, [column]] of Object.entries(entity.relations)) fields.set(await compatibilityId(`field:${objectId}:${name}`), { name, type: 'relation', column });
  if (entity.singular === 'person') fields.set(await compatibilityId(`field:${objectId}:name`), { name: 'name', type: 'full_name', column: "trim(first_name || ' ' || last_name)" });
  for (const field of custom) fields.set(field.id, jsonPolicyField('custom_fields_json', field));
  return fields;
}
/** The fields a row rule on this object may use, or null when the object has no row policies. */
export async function crmPolicyFields(env: Env, workspaceId: string, objectMetadataId: string): Promise<Map<string, PolicyField | null> | null> {
  const fields = (await env.CRM_DB!.prepare('SELECT id, object_type, field_key, field_type, options_json, settings_json FROM custom_fields WHERE workspace_id = ?').bind(workspaceId).all<CustomField>()).results;
  for (const entity of entities) if (objectMetadataId === await compatibilityId(`object:${workspaceId}:${entity.singular}`)) return nativePolicyFields(workspaceId, entity, customFor(fields, entity));
  for (const { id, key } of (await env.CRM_DB!.prepare('SELECT id,object_key AS key FROM custom_objects WHERE workspace_id=?').bind(workspaceId).all<{ id: string; key: string }>()).results)
    if (objectMetadataId === id || objectMetadataId === await compatibilityId(`object:${workspaceId}:${key}`)) return new Map(fields.filter(field => field.object_type === key).map(field => [field.id, jsonPolicyField('data_json', field)]));
  return null;
}
/** A denied field is denied under every name the API gives the same stored value. */
function expandDenied(entity: Entity, denied: Set<string>): void {
  const same: string[][] = [...new Set(Object.values(entity.fields))].map(column => Object.keys(entity.fields).filter(name => entity.fields[name] === column));
  for (const name of Object.keys(entity.relations)) same.push([name, `${name}Id`]);
  if (entity.singular === 'person') same.push(['phones', 'phone', 'phonesPrimaryNumber'], ['emails', 'email']);
  for (const names of same) if (names.some(name => denied.has(name))) names.forEach(name => denied.add(name));
  if (entity.singular !== 'person') return;
  if (denied.has('name')) denied.add('firstName').add('lastName');
  // The composite name carries both parts, so hiding one part hides it too.
  if (denied.has('firstName') || denied.has('lastName')) denied.add('name');
}
async function roleControls(env: Env, workspaceId: string, role: string, entity: Entity, custom: CustomField[], actorSubject: string): Promise<Pick<Context,'readDenied'|'writeDenied'|'rowSql'|'rowParams'>> {
  const empty = { readDenied: new Set<string>(), writeDenied: new Set<string>(), rowSql: '1 = 1', rowParams: [] as Scalar[] };
  if (!role.startsWith('custom:')) return empty;
  const roleId = role.slice(7); const objectId = await compatibilityId(`object:${workspaceId}:${entity.singular}`);
  const names = new Map<string,string>();
  for (const name of new Set([...Object.keys(entity.fields), ...Object.keys(entity.relations), ...custom.map(field => field.field_key), ...(entity.singular === 'person' ? ['name'] : [])])) {
    const customField = custom.find(field => field.field_key === name);
    names.set(customField ? (customField as Row).id as string : await compatibilityId(`field:${objectId}:${name}`), name);
  }
  // Fields Settings can deny that no row rule can use: phone numbers and reverse relations.
  const denyOnly = new Map<string,string>();
  for (const name of { person: ['phones', 'emails', 'opportunities', 'activities'], company: ['opportunities', 'activities'], opportunity: ['activities'] }[entity.singular] ?? []) denyOnly.set(await compatibilityId(`field:${objectId}:${name}`), name);
  const permissions = await env.CRM_DB!.prepare('SELECT field_metadata_id,can_read_field_value,can_update_field_value FROM field_permissions WHERE workspace_id=? AND role_id=? AND object_metadata_id=?').bind(workspaceId,roleId,objectId).all<{field_metadata_id:string;can_read_field_value:number|null;can_update_field_value:number|null}>();
  for (const permission of permissions.results) { const name=names.get(permission.field_metadata_id) ?? denyOnly.get(permission.field_metadata_id); if(!name) continue; if(permission.can_read_field_value===0) empty.readDenied.add(name); if(permission.can_update_field_value===0) empty.writeDenied.add(name); }
  expandDenied(entity, empty.readDenied); expandDenied(entity, empty.writeDenied);
  const [predicates,groups] = await Promise.all([
    env.CRM_DB!.prepare('SELECT * FROM row_permission_predicates WHERE workspace_id=? AND role_id=? AND object_metadata_id=? ORDER BY position,id').bind(workspaceId,roleId,objectId).all<Row>(),
    env.CRM_DB!.prepare('SELECT * FROM row_permission_groups WHERE workspace_id=? AND role_id=? AND object_metadata_id=? ORDER BY position,id').bind(workspaceId,roleId,objectId).all<Row>(),
  ]);
  if (!predicates.results.length && !groups.results.length) return empty;
  const fields = await nativePolicyFields(workspaceId, entity, custom);
  return { ...empty, ...compileRowPolicy(groups.results, predicates.results, id => { const field = fields.get(id); return field && !empty.readDenied.has(field.name) ? field : null; }, await policyActor(workspaceId, actorSubject)) };
}

export type CrmSearchAuthorization = {
  allowed: boolean;
  readDenied: ReadonlySet<string>;
  rowSql: string;
  rowParams: Scalar[];
};

export type CustomRecordAuthorization = {
  readDenied: ReadonlySet<string>;
  writeDenied: ReadonlySet<string>;
  rowSql: string;
  rowParams: Scalar[];
};

/** Compile the same deny-by-default custom-role controls for JSON-backed custom objects. */
export async function crmCustomRecordAuthorization(
  env: Env,
  workspaceId: string,
  role: string,
  objectType: string,
  actorSubject: string,
): Promise<CustomRecordAuthorization> {
  const empty={readDenied:new Set<string>(),writeDenied:new Set<string>(),rowSql:'1 = 1',rowParams:[] as Scalar[]};
  if(!role.startsWith('custom:'))return empty;
  const roleId=role.slice(7),objectId=await permissionObjectId(env,workspaceId,roleId,objectType);
  const fields=await env.CRM_DB!.prepare('SELECT id,object_type,field_key,field_type,options_json,settings_json FROM custom_fields WHERE workspace_id=? AND object_type=?').bind(workspaceId,objectType).all<CustomField>();
  const names=new Map(fields.results.map(field=>[field.id,field.field_key]));
  const permissions=await env.CRM_DB!.prepare('SELECT field_metadata_id as fieldId,can_read_field_value as canRead,can_update_field_value as canUpdate FROM field_permissions WHERE workspace_id=? AND role_id=? AND object_metadata_id=?').bind(workspaceId,roleId,objectId).all<{fieldId:string;canRead:number|null;canUpdate:number|null}>();
  for(const permission of permissions.results){const name=names.get(permission.fieldId);if(!name)continue;if(permission.canRead===0)empty.readDenied.add(name);if(permission.canUpdate===0)empty.writeDenied.add(name);}
  const [predicates,groups]=await Promise.all([
    env.CRM_DB!.prepare('SELECT * FROM row_permission_predicates WHERE workspace_id=? AND role_id=? AND object_metadata_id=? ORDER BY position,id').bind(workspaceId,roleId,objectId).all<Row>(),
    env.CRM_DB!.prepare('SELECT * FROM row_permission_groups WHERE workspace_id=? AND role_id=? AND object_metadata_id=? ORDER BY position,id').bind(workspaceId,roleId,objectId).all<Row>(),
  ]);
  if(!predicates.results.length&&!groups.results.length)return empty;
  const byId=new Map(fields.results.map(field=>[field.id,field]));
  return{...empty,...compileRowPolicy(groups.results,predicates.results,id=>{const name=names.get(id);return name&&!empty.readDenied.has(name)?jsonPolicyField('data_json',byId.get(id)!):null;},await policyActor(workspaceId,actorSubject))};
}

/**
 * Reuses the exact record authorization compiler for non-record-query surfaces
 * such as command-menu search. This prevents those surfaces from implementing
 * a weaker approximation of object, field, or row-level permissions.
 */
export async function crmSearchAuthorization(
  env: Env,
  workspaceId: string,
  role: string,
  objectType: string,
  actorSubject: string,
): Promise<CrmSearchAuthorization> {
  const entity = entities.find(item => item.singular === objectType);
  if (!entity) return { allowed: false, readDenied: new Set(), rowSql: '0 = 1', rowParams: [] };
  const permissions = await crmPermissions(env, workspaceId, role, entity.singular);
  if (!permissions.read) return { allowed: false, readDenied: new Set(), rowSql: '0 = 1', rowParams: [] };
  const fields = await env.CRM_DB!.prepare(
    'SELECT id, object_type, field_key, field_type, options_json, settings_json FROM custom_fields WHERE workspace_id = ?',
  ).bind(workspaceId).all<CustomField>();
  const controls = await roleControls(env, workspaceId, role, entity, customFor(fields.results, entity), actorSubject);
  return { allowed: true, readDenied: controls.readDenied, rowSql: controls.rowSql, rowParams: controls.rowParams };
}

/** Authorize access to one record through the same object and row policy used by GraphQL CRUD. */
export async function crmCanAccessRecord(
  env: Env,
  workspaceId: string,
  role: string,
  objectType: string,
  actorSubject: string,
  recordId: string,
  right: Right = 'read',
): Promise<boolean> {
  const entity = entities.find(item => item.singular === objectType);
  if (!entity || !recordId || recordId.length > 100) return false;
  const permissions = await crmPermissions(env, workspaceId, role, entity.singular);
  if (!permissions[right]) return false;
  const fields = await env.CRM_DB!.prepare(
    'SELECT id, object_type, field_key, field_type, options_json, settings_json FROM custom_fields WHERE workspace_id = ?',
  ).bind(workspaceId).all<CustomField>();
  const controls = await roleControls(env, workspaceId, role, entity, customFor(fields.results, entity), actorSubject);
  return Boolean(await env.CRM_DB!.prepare(
    `SELECT 1 FROM ${entity.table} WHERE workspace_id = ? AND id = ? AND deleted_at IS NULL AND (${controls.rowSql}) LIMIT 1`,
  ).bind(workspaceId, recordId, ...controls.rowParams).first());
}
const fieldExpression = (ctx: Context, key: string): string => {
  if (ctx.readDenied.has(key)) return bad(`Field access denied: ${key}`, 403);
  if (key === 'name' && ctx.entity.singular === 'person') return "(first_name || ' ' || last_name)";
  if (key === 'phonesPrimaryNumber' && ctx.entity.singular === 'person') return "COALESCE(json_extract(custom_fields_json, '$.phones.primaryPhoneNumber'), json_extract(custom_fields_json, '$.phone'))";
  if (ctx.entity.fields[key]) return ctx.entity.fields[key];
  const relation = Object.entries(ctx.entity.relations).find(([name]) => key === name || key === `${name}Id`);
  if (relation) return relation[1][0];
  if (ctx.custom.some(field => field.field_key === key) && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(key)) return `json_extract(custom_fields_json, '$.${key}')`;
  return bad(`Unsupported field: ${key}`);
};
const fieldScalar = (key: string, value: unknown): Scalar => {
  if (key === 'amount' && value !== null) {
    if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isSafeInteger(Math.round(value * 100))) return bad('amount must be a finite number');
    return Math.round(value * 100);
  }
  return scalar(value);
};

function filterSql(ctx: Context, input: unknown, params: Scalar[], depth = 0): string {
  if (input === undefined || input === null) return '1 = 1';
  if (!object(input) || depth > 8) return bad('Invalid or excessively nested filter');
  const clauses: string[] = [];
  for (const [key, condition] of Object.entries(input)) {
    if (params.length > 75) return bad('Filter exceeds the parameter limit');
    if (key === 'and' || key === 'or') {
      if (!Array.isArray(condition) || condition.length > 50) return bad('Invalid filter group');
      clauses.push(condition.length ? `(${condition.map(item => filterSql(ctx, item, params, depth + 1)).join(key === 'and' ? ' AND ' : ' OR ')})` : key === 'and' ? '1 = 1' : '0 = 1');
      continue;
    }
    if (key === 'not') { clauses.push(`NOT (${filterSql(ctx, condition, params, depth + 1)})`); continue; }
    if (!object(condition)) return bad(`Invalid filter for ${key}`);
    if (key === 'name' && ctx.entity.singular === 'person' && ('firstName' in condition || 'lastName' in condition)) {
      if (Object.keys(condition).some(name => !['firstName', 'lastName'].includes(name))) return bad('Invalid full-name filter');
      clauses.push(filterSql(ctx, condition, params, depth + 1)); continue;
    }
    if (key === 'phones' && ctx.entity.singular === 'person') {
      if (Object.keys(condition).some(name => name !== 'primaryPhoneNumber')) return bad('Only primaryPhoneNumber phone filters are supported');
      clauses.push(filterSql(ctx, { phonesPrimaryNumber: condition.primaryPhoneNumber }, params, depth + 1)); continue;
    }
    if (key === 'emails' && ctx.entity.singular === 'person') {
      if (Object.keys(condition).some(name => name !== 'primaryEmail') || !object(condition.primaryEmail)) return bad('Only primaryEmail email filters are supported');
      const { ilike, ...rest } = condition.primaryEmail;
      // A whole address, as the email composer looks one up, is compared as text: its "_" is escaped with a
      // backslash, which LIKE does not know here, and D1 refuses LIKE patterns over 50 bytes.
      const address = typeof ilike === 'string' && ilike.length <= 1000 && !/(?:^|[^\\])[%_]/.test(ilike) ? ilike.replace(/\\([\\%_])/g, '$1') : null;
      if (address !== null) { clauses.push(`lower(${fieldExpression(ctx, 'email')}) = lower(?)`); params.push(address); }
      const other = address === null ? condition.primaryEmail : rest;
      if (Object.keys(other).length) clauses.push(filterSql(ctx, { email: other }, params, depth + 1));
      continue;
    }
    if (key in ctx.entity.relations && object(condition.id)) {
      if (Object.keys(condition).length !== 1) return bad('Only relation ID filters are supported');
      clauses.push(filterSql(ctx, { [`${key}Id`]: condition.id }, params, depth + 1)); continue;
    }
    const column = fieldExpression(ctx, key);
    for (const [operator, value] of Object.entries(condition)) {
      const comparison = ({ eq: '=', neq: '<>', gt: '>', gte: '>=', lt: '<', lte: '<=' } as Record<string, string>)[operator];
      if (comparison) {
        if (value === null && (operator === 'eq' || operator === 'neq')) clauses.push(`${column} IS ${operator === 'neq' ? 'NOT ' : ''}NULL`);
        else { clauses.push(`${column} ${comparison} ?`); params.push(fieldScalar(key, value)); }
      } else if (operator === 'in' || operator === 'notIn') {
        if (!Array.isArray(value) || value.length > 60) return bad('Invalid set filter');
        clauses.push(value.length ? `${column} ${operator === 'notIn' ? 'NOT ' : ''}IN (${value.map(() => '?').join(',')})` : operator === 'in' ? '0 = 1' : '1 = 1');
        params.push(...value.map(item => fieldScalar(key, item)));
      } else if (operator === 'ilike' || operator === 'like' || operator === 'notIlike') {
        if (typeof value !== 'string' || value.length > 1000) return bad('Invalid text filter');
        // Twenty already supplies SQL wildcard patterns; do not add another %.
        clauses.push(`${column} ${operator === 'notIlike' ? 'NOT ' : ''}LIKE ?`); params.push(value);
      } else if (operator === 'is') {
        if (![null, 'NULL', 'NOT_NULL'].includes(value as never)) return bad('Invalid null filter');
        clauses.push(`${column} IS ${value === 'NOT_NULL' ? 'NOT ' : ''}NULL`);
      } else return bad(`Unsupported filter operator: ${operator}`);
    }
  }
  if (params.length > 80) return bad('Filter exceeds the parameter limit');
  return clauses.length ? clauses.map(c => `(${c})`).join(' AND ') : '1 = 1';
}
const mentionsDeleted = (filter: unknown): boolean => object(filter) && ('deletedAt' in filter || Object.values(filter).some(value => Array.isArray(value) ? value.some(mentionsDeleted) : mentionsDeleted(value)));
function where(ctx: Context, filter: unknown, lifecycle: 'active' | 'deleted' | 'any' = 'active'): { sql: string; params: Scalar[] } {
  const params: Scalar[] = [ctx.workspaceId];
  const predicate = filterSql(ctx, filter, params);
  const lifecycleSql = lifecycle === 'any' || mentionsDeleted(filter) ? '' : lifecycle === 'deleted' ? ' AND deleted_at IS NOT NULL' : ' AND deleted_at IS NULL';
  params.push(...ctx.rowParams);
  return { sql: `workspace_id = ?${lifecycleSql} AND (${predicate}) AND (${ctx.rowSql})`, params };
}
function orderSql(ctx: Context, input: unknown): string {
  if (input === undefined || input === null) return 'created_at DESC, id ASC';
  if (!Array.isArray(input) || input.length > 8) return bad('orderBy must be an array');
  const out: string[] = [];
  const append = (key: string, direction: unknown) => {
    if (key === 'name' && ctx.entity.singular === 'person' && object(direction)) {
      for (const [subkey, value] of Object.entries(direction)) { if (!['firstName', 'lastName'].includes(subkey)) return bad('Invalid full-name sort'); append(subkey, value); }
      return;
    }
    const sqlDirection = crmSortDirection(direction);
    if (!sqlDirection) return bad('Invalid sort direction');
    out.push(`${fieldExpression(ctx, key)} ${sqlDirection}`);
  };
  for (const item of input) { if (!object(item)) return bad('Invalid sort field'); for (const [key, direction] of Object.entries(item)) append(key, direction); }
  out.push('id ASC'); return out.join(', ');
}

const cursor = (offset: number) => btoa(JSON.stringify({ v: 1, offset }));
const cursorOffset = (value: unknown): number => {
  if (typeof value !== 'string' || value.length > 150) return bad('Invalid cursor');
  try { const data = JSON.parse(atob(value)); if (data.v !== 1 || !Number.isInteger(data.offset) || data.offset < 0 || data.offset > 1_000_000) return bad('Invalid cursor'); return data.offset; } catch { return bad('Invalid cursor'); }
};
const connection = (entity: Entity, nodes: Row[], totalCount: number, offset = 0) => ({
  __typename: `${cap(entity.singular)}Connection`, nodes,
  edges: nodes.map((node, index) => ({ __typename: `${cap(entity.singular)}Edge`, node, cursor: cursor(offset + index) })),
  totalCount, pageInfo: { __typename: 'PageInfo', hasNextPage: offset + nodes.length < totalCount, hasPreviousPage: offset > 0, startCursor: nodes.length ? cursor(offset) : null, endCursor: nodes.length ? cursor(offset + nodes.length - 1) : null },
});
/** Built-in Person phone field (Twenty PHONES), stored in custom_fields_json.phones. */
const PERSON_PHONES: CustomField = { id: 'builtin:person:phones', object_type: 'contact', field_key: 'phones', field_type: 'phones', options_json: null, settings_json: null };
/** Phones value for a person; falls back to the legacy text `phone` custom field (website leads store E.164). */
export function personPhones(customJson: Row): Row {
  const stored = object(customJson.phones) ? customJson.phones : null;
  if (stored) return { __typename: 'Phones', additionalPhones: [], ...stored };
  const legacy = typeof customJson.phone === 'string' ? customJson.phone : '';
  const us = /^\+1(\d{10})$/.exec(legacy);
  return { __typename: 'Phones', primaryPhoneNumber: us ? us[1] : legacy, primaryPhoneCountryCode: us ? 'US' : '', primaryPhoneCallingCode: us ? '+1' : '', additionalPhones: [] };
}
function baseRecord(entity: Entity, row: Row, custom: CustomField[] = []): Row {
  const out: Row = { ...Object.fromEntries(custom.map(field => [field.field_key, null])), ...parseJson(row.custom_fields_json), __typename: cap(entity.singular), id: row.id, createdAt: row.created_at, updatedAt: row.updated_at, deletedAt: row.deleted_at ?? null };
  for (const [name, column] of Object.entries(entity.fields)) out[name] = row[column] ?? null;
  if (entity.singular === 'person') { out.name = { __typename: 'FullName', firstName: row.first_name, lastName: row.last_name }; out.phones = personPhones(parseJson(row.custom_fields_json)); }
  if (entity.singular === 'opportunity') out.amount = row.amount_cents === null ? null : Number(row.amount_cents) / 100;
  for (const [name, [column]] of Object.entries(entity.relations)) out[`${name}Id`] = row[column] ?? null;
  return out;
}
function restrictRecord(ctx: Context, value: Row): Row {
  for (const field of ctx.readDenied) delete value[field];
  return value;
}
/** What a custom role may see of a related object: its read permission, row policy and
 * field denials. Built-in roles are not scoped per object. null = no read access. */
async function relatedAccess(ctx: Context, entity: Entity): Promise<{ sql: string; params: Scalar[]; denied: Set<string> } | null> {
  if (!ctx.role?.startsWith('custom:')) return { sql: '1 = 1', params: [], denied: new Set() };
  if (!(await crmPermissions(ctx.env, ctx.workspaceId, ctx.role, entity.singular)).read) return null;
  const controls = await roleControls(ctx.env, ctx.workspaceId, ctx.role, entity, customFor(ctx.allCustom, entity), ctx.actorSubject ?? '');
  return { sql: controls.rowSql, params: controls.rowParams, denied: controls.readDenied };
}
const withoutDenied = (value: Row, denied: Set<string>) => { for (const field of denied) delete value[field]; return value; };
/** Render rows with their relations. Related rows are loaded once per relation for the whole
 * page: per-row lookups cost five queries each and overloaded D1 on ordinary list scrolling. */
async function records(ctx: Context, rows: Row[]): Promise<Row[]> {
  const db = ctx.env.CRM_DB!;
  const out = rows.map(row => restrictRecord(ctx, baseRecord(ctx.entity, row, ctx.custom)));
  if (!rows.length) return out;
  await Promise.all(Object.entries(ctx.entity.relations).map(async ([name, [column, table]]) => {
    const entity = entities.find(item => item.table === table);
    const access = entity ? await relatedAccess(ctx, entity) : { sql: '1 = 1', params: [], denied: new Set<string>() };
    const ids = [...new Set(rows.map(row => row[column]).filter(Boolean))];
    const related = access && ids.length ? (await db.prepare(`SELECT * FROM ${table} WHERE workspace_id = ? AND id IN (SELECT value FROM json_each(?))${entity ? ' AND deleted_at IS NULL' : ''} AND (${access.sql})`).bind(ctx.workspaceId, JSON.stringify(ids), ...access.params).all<Row>()).results : [];
    const byId = new Map(related.map(item => [item.id, entity ? withoutDenied(baseRecord(entity, item, customFor(ctx.allCustom, entity)), access!.denied) : { __typename: 'Pipeline', id: item.id, name: item.name }]));
    if (!ctx.readDenied.has(name)) rows.forEach((row, index) => { out[index][name] = byId.get(row[column]) ?? null; });
  }));
  const inverse: [string, string, string][] = ctx.entity.singular === 'person' ? [['opportunities', 'opportunities', 'point_of_contact_id'], ['activities', 'activities', 'contact_id']] : ctx.entity.singular === 'company' ? [['opportunities', 'opportunities', 'company_id'], ['activities', 'activities', 'company_id']] : ctx.entity.singular === 'opportunity' ? [['activities', 'activities', 'opportunity_id']] : [];
  await Promise.all(inverse.map(async ([name, table, column]) => {
    const entity = entities.find(item => item.table === table)!;
    const access = await relatedAccess(ctx, entity);
    const related = access ? (await db.prepare(`SELECT * FROM (SELECT *, ROW_NUMBER() OVER (PARTITION BY ${column} ORDER BY created_at DESC, id ASC) AS related_rank, COUNT(*) OVER (PARTITION BY ${column}) AS related_total FROM ${table} WHERE workspace_id = ? AND ${column} IN (SELECT value FROM json_each(?)) AND deleted_at IS NULL AND (${access.sql})) WHERE related_rank <= 100 ORDER BY related_rank`).bind(ctx.workspaceId, JSON.stringify(rows.map(row => row.id)), ...access.params).all<Row>()).results : [];
    const byParent = new Map<unknown, Row[]>();
    for (const item of related) byParent.set(item[column], [...(byParent.get(item[column]) ?? []), item]);
    rows.forEach((row, index) => {
      if (ctx.readDenied.has(name)) return;
      const items = byParent.get(row.id) ?? [];
      out[index][name] = connection(entity, items.map(item => withoutDenied(baseRecord(entity, item, customFor(ctx.allCustom, entity)), access!.denied)), Number(items[0]?.related_total ?? 0));
    });
  }));
  return out;
}
const record = async (ctx: Context, row: Row): Promise<Row> => (await records(ctx, [row]))[0];

/** The same field, row and rendering policy GraphQL CRUD applies, for operations such as merge
 * that work on raw rows. null = not a native record type. */
export async function crmRecordAccess(env: Env, workspaceId: string, role: string, objectType: string, actorSubject: string) {
  const entity = entities.find(item => item.singular === objectType);
  if (!entity) return null;
  const fields = await env.CRM_DB!.prepare('SELECT id, object_type, field_key, field_type, options_json, settings_json FROM custom_fields WHERE workspace_id = ?').bind(workspaceId).all<CustomField>();
  const custom = customFor(fields.results, entity);
  const ctx: Context = { env, workspaceId, entity, custom, allCustom: fields.results, ...await roleControls(env, workspaceId, role, entity, custom, actorSubject), role, actorSubject };
  const denied = (names: Set<string>, column: string) => [...Object.entries(entity.fields).filter(([, name]) => name === column).map(([name]) => name), ...Object.entries(entity.relations).filter(([, [name]]) => name === column).map(([name]) => name), ...(entity.singular === 'person' && ['first_name', 'last_name'].includes(column) ? ['name'] : [])].some(name => names.has(name));
  return {
    rowSql: ctx.rowSql, rowParams: ctx.rowParams,
    readDeniedColumn: (column: string) => denied(ctx.readDenied, column),
    writeDeniedColumn: (column: string) => denied(ctx.writeDenied, column),
    writeDeniedField: (key: string) => ctx.writeDenied.has(key),
    render: (row: Row) => record(ctx, row),
  };
}

const optionValues = (field: Pick<CustomField, 'options_json'>): unknown[] => { try { const options = JSON.parse(field.options_json ?? '[]'); return Array.isArray(options) ? options.map(option => object(option) ? option.value : option) : []; } catch { return []; } };
const shortText = (value: unknown, max = 1000) => value === null || value === undefined || (typeof value === 'string' && value.length <= max);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Twenty composite field values, validated and stored as JSON in custom_fields_json. */
function compositeValue(field: CustomField, value: unknown): Row | unknown[] | null {
  const invalid = (): never => bad(`Invalid ${field.field_key}`);
  if (field.field_type === 'multi_select' || field.field_type === 'array') {
    if (!Array.isArray(value) || value.length > 200 || value.some(item => typeof item !== 'string' || item.length > 500)) return invalid();
    if (field.field_type === 'multi_select' && field.options_json && value.some(item => !optionValues(field).includes(item))) return bad(`Invalid ${field.field_key} option`);
    return value;
  }
  if (!object(value)) return invalid();
  const allowed = (keys: string[]) => { if (Object.keys(value).some(key => key !== '__typename' && !keys.includes(key))) invalid(); };
  if (field.field_type === 'currency') {
    allowed(['amountMicros', 'currencyCode']);
    const micros = value.amountMicros; const code = value.currencyCode;
    if (micros !== null && micros !== undefined && !(typeof micros === 'number' && Number.isSafeInteger(micros)) && !(typeof micros === 'string' && /^-?\d{1,18}$/.test(micros))) return invalid();
    if (code !== null && code !== undefined && !(typeof code === 'string' && /^[A-Z]{3}$/.test(code))) return invalid();
    return { amountMicros: micros === undefined || micros === null ? null : Number(micros), currencyCode: code ?? null };
  }
  if (field.field_type === 'address') {
    const keys = ['addressStreet1', 'addressStreet2', 'addressCity', 'addressState', 'addressCountry', 'addressPostcode', 'addressLat', 'addressLng'];
    allowed(keys);
    for (const key of keys.slice(0, 6)) if (!shortText(value[key], 500)) return invalid();
    for (const key of ['addressLat', 'addressLng']) if (value[key] !== null && value[key] !== undefined && !(typeof value[key] === 'number' && Number.isFinite(value[key]))) return invalid();
    return Object.fromEntries(keys.map(key => [key, value[key] ?? null]));
  }
  if (field.field_type === 'rich_text') {
    allowed(['blocknote', 'markdown']);
    if (!shortText(value.blocknote, 200_000) || !shortText(value.markdown, 100_000)) return invalid();
    return { blocknote: value.blocknote ?? null, markdown: value.markdown ?? null };
  }
  if (field.field_type === 'phones') {
    allowed(['primaryPhoneNumber', 'primaryPhoneCountryCode', 'primaryPhoneCallingCode', 'additionalPhones']);
    for (const key of ['primaryPhoneNumber', 'primaryPhoneCountryCode', 'primaryPhoneCallingCode']) if (!shortText(value[key], 40)) return invalid();
    const extra = value.additionalPhones ?? [];
    if (!Array.isArray(extra) || extra.length > 20 || extra.some(item => !object(item) || !shortText(item.number, 40) || !shortText(item.countryCode, 10) || !shortText(item.callingCode, 10))) return invalid();
    return { primaryPhoneNumber: value.primaryPhoneNumber ?? '', primaryPhoneCountryCode: value.primaryPhoneCountryCode ?? '', primaryPhoneCallingCode: value.primaryPhoneCallingCode ?? '', additionalPhones: extra };
  }
  return invalid();
}
function customValue(field: CustomField, value: unknown): Scalar | boolean | Row | unknown[] {
  if (value === null) return null;
  if (['multi_select', 'array', 'currency', 'address', 'rich_text', 'phones'].includes(field.field_type)) return compositeValue(field, value) ?? null;
  if (field.field_type === 'date_time' && (typeof value !== 'string' || !Number.isFinite(Date.parse(value)))) return bad(`Invalid ${field.field_key}`);
  if (field.field_type === 'uuid' && (typeof value !== 'string' || !UUID.test(value))) return bad(`Invalid ${field.field_key}`);
  if (field.field_type === 'relation' && (typeof value !== 'string' || value.length > 100)) return bad(`Invalid ${field.field_key}`);
  if (field.field_type === 'number' && (typeof value !== 'number' || !Number.isFinite(value))) return bad(`Invalid ${field.field_key}`);
  if (field.field_type === 'boolean' && typeof value !== 'boolean') return bad(`Invalid ${field.field_key}`);
  if (['text', 'date', 'select'].includes(field.field_type) && typeof value !== 'string') return bad(`Invalid ${field.field_key}`);
  if (field.field_type === 'date' && !Number.isFinite(Date.parse(String(value)))) return bad(`Invalid ${field.field_key}`);
  if (field.field_type === 'select' && field.options_json) {
    const options = JSON.parse(field.options_json) as unknown[];
    if (!Array.isArray(options) || !options.some(option => option === value || object(option) && option.value === value)) return bad(`Invalid ${field.field_key} option`);
  }
  if (typeof value === 'string' && value.length > 10000) return bad(`Field ${field.field_key} is too long`);
  return typeof value === 'boolean' ? value : scalar(value);
}
function valuesFor(ctx: Context, input: unknown, create: boolean): { values: Row; custom: Row } {
  if (!object(input)) return bad('A record input is required');
  const values: Row = create ? ctx.entity.singular === 'person' ? { first_name: '', last_name: '' } : ctx.entity.singular === 'activity' ? { title: '', type: 'task' } : ctx.entity.singular === 'opportunity' ? { name: '', stage: 'prospecting' } : ctx.entity.singular === 'blocklist' ? { handle: '', scope: 'WORKSPACE' } : { name: '' } : {};
  const custom: Row = {};
  for (const [key, value] of Object.entries(input)) {
    if (key === 'id') { if (!create) return bad('Record ID cannot be updated'); continue; }
    if (key === '__typename') continue;
    if (ctx.writeDenied.has(key)) return bad(`Field update denied: ${key}`, 403);
    if (['createdAt', 'updatedAt', 'deletedAt', 'ownerSubject', 'workspaceId', 'workspace_id'].includes(key)) return bad(`Field ${key} is server-managed`);
    if (key === 'name' && ctx.entity.singular === 'person') {
      if (!object(value) || Object.keys(value).some(key => !['firstName', 'lastName', '__typename'].includes(key))) return bad('name must contain firstName and lastName');
      for (const [part, column] of [['firstName', 'first_name'], ['lastName', 'last_name']]) if (value[part] !== undefined) {
        if (typeof value[part] !== 'string' || (value[part] as string).length > 500) return bad('Invalid full name'); values[column] = value[part];
      }
      continue;
    }
    const relation = Object.entries(ctx.entity.relations).find(([name]) => key === name || key === `${name}Id`);
    if (relation) {
      let relationId = value;
      if (object(value)) {
        if (object(value.connect)) relationId = value.connect.id;
        else if (value.disconnect === true) relationId = null;
        else return bad('A relationship must connect an ID or disconnect');
      }
      if (relationId !== null && (typeof relationId !== 'string' || relationId.length > 100 || !relationId)) return bad('Invalid relationship ID');
      values[relation[1][0]] = relationId; continue;
    }
    if (key === 'phones' && ctx.entity.singular === 'person') { custom.phones = customValue(PERSON_PHONES, value); continue; }
    const customField = ctx.custom.find(field => field.field_key === key);
    if (customField) { custom[key] = customValue(customField, value); continue; }
    const column = ctx.entity.fields[key];
    if (!column) return bad(`Unsupported writable field: ${key}`);
    if (value !== null && typeof value !== 'string' && !['amount', 'amountCents'].includes(key)) return bad(`Invalid value for ${key}`);
    if (typeof value === 'string' && value.length > (key === 'body' ? 50000 : 10000)) return bad(`Field ${key} is too long`);
    if (['firstName', 'lastName', 'name', 'title', 'type', 'stage', 'handle', 'scope'].includes(key) && value === null) return bad(`${key} cannot be null`);
    if (['dueAt', 'completedAt'].includes(key) && value !== null && !Number.isFinite(Date.parse(String(value)))) return bad(`Invalid ${key}`);
    if (key === 'type' && !['note', 'task', 'call', 'email'].includes(String(value))) return bad('Invalid activity type');
    if (key === 'scope' && value !== 'WORKSPACE') return bad('Invalid blocklist scope');
    if (key === 'handle' && (typeof value !== 'string' || !value.trim() || value.length > 320)) return bad('Invalid blocklist handle');
    if (key === 'amountCents' && value !== null && (typeof value !== 'number' || !Number.isSafeInteger(value))) return bad('amountCents must be an integer');
    values[column] = fieldScalar(key, value);
  }
  return { values, custom };
}
async function validateRelations(ctx: Context, values: Row): Promise<void> {
  for (const [column, table] of Object.values(ctx.entity.relations)) if (values[column] !== undefined && values[column] !== null) {
    const target = await ctx.env.CRM_DB!.prepare(`SELECT id FROM ${table} WHERE workspace_id = ? AND id = ?${table !== 'pipelines' ? ' AND deleted_at IS NULL' : ''}`).bind(ctx.workspaceId, values[column]).first();
    if (!target) throw new ContractError('Related record is not available in this workspace', 400);
  }
}
function valueSql(ctx: Context, column: string, value: unknown, params: Scalar[]): string {
  const relation = Object.values(ctx.entity.relations).find(([key]) => key === column);
  if (relation && value !== null) {
    params.push(ctx.workspaceId, scalar(value), scalar(value));
    // Recheck ownership inside the write; invalid JSON aborts the entire D1 batch
    // if a relationship was deleted between validation and the atomic commit.
    return `CASE WHEN EXISTS (SELECT 1 FROM ${relation[1]} WHERE workspace_id = ? AND id = ?${relation[1] !== 'pipelines' ? ' AND deleted_at IS NULL' : ''}) THEN ? ELSE json('invalid-reference') END`;
  }
  params.push(scalar(value)); return '?';
}
async function writeStatement(ctx: Context, input: unknown, id: string | string[], create: boolean, actor: string): Promise<D1PreparedStatement> {
  const { values, custom } = valuesFor(ctx, input, create);
  await validateRelations(ctx, values);
  const now = new Date().toISOString();
  const params: Scalar[] = [];
  if (create) {
    if (Array.isArray(id)) return bad('Create requires a single record ID');
    const all = { id, workspace_id: ctx.workspaceId, ...values, custom_fields_json: JSON.stringify(custom), owner_subject: actor, created_at: now, updated_at: now };
    return ctx.env.CRM_DB!.prepare(`INSERT INTO ${ctx.entity.table} (${Object.keys(all).join(',')}) VALUES (${Object.entries(all).map(([key, value]) => valueSql(ctx, key, value, params)).join(',')})`).bind(...params);
  }
  const assignments = Object.entries(values).map(([column, value]) => `${column} = ${valueSql(ctx, column, value, params)}`);
  if (Object.keys(custom).length) { assignments.push('custom_fields_json = json_patch(custom_fields_json, ?)'); params.push(JSON.stringify(custom)); }
  const ids = Array.isArray(id) ? id : [id];
  assignments.push('updated_at = ?'); params.push(now, ctx.workspaceId, ...ids);
  return ctx.env.CRM_DB!.prepare(`UPDATE ${ctx.entity.table} SET ${assignments.join(',')} WHERE workspace_id = ? AND id IN (${ids.map(() => '?').join(',')}) AND deleted_at IS NULL AND (${ctx.rowSql}) RETURNING *`).bind(...params, ...ctx.rowParams);
}

async function aggregate(ctx: Context, query: string, predicate: {sql: string; params: Scalar[]}, totalCount: number): Promise<Row> {
  // Generated aggregate selections are flat scalar fields. Explicitly reject
  // fields outside this contract instead of reporting a successful empty value.
  const selection = new RegExp(`\\b${ctx.entity.plural}\\s*(?:\\([^{}]*\\))?\\s*\\{([^{}]*)\\}`).exec(query)?.[1] ?? 'totalCount';
  const fields = selection.match(/[A-Za-z_][A-Za-z0-9_]*(?:\s*:\s*[A-Za-z_][A-Za-z0-9_]*)?/g) ?? [];
  const data: Row = { __typename: `${cap(ctx.entity.singular)}Connection`, totalCount };
  const selects: string[] = [];
  for (const item of fields) {
    const [aliasOrField, aliasField] = item.split(/\s*:\s*/);
    const field = aliasField ?? aliasOrField;
    if (field === 'totalCount' || field === '__typename') { data[aliasOrField] = data[field]; continue; }
    const match = /^(countUniqueValues|countEmpty|countNotEmpty|percentageEmpty|percentageNotEmpty|countTrue|countFalse|sum|avg|min|max)([A-Z].*)$/.exec(field);
    if (!match) return bad(`Unsupported aggregate field: ${field}`);
    const operation = match[1], key = match[2][0].toLowerCase() + match[2].slice(1);
    let column = fieldExpression(ctx, key);
    if (key === 'name' && ctx.entity.singular === 'person') column = "(COALESCE(first_name, '') || COALESCE(last_name, ''))";
    const emptyColumn = `NULLIF(CAST(${column} AS TEXT), '')`;
    let expression: string;
    if (operation === 'countEmpty') expression = `COUNT(*) - COUNT(${emptyColumn})`;
    else if (operation === 'countNotEmpty') expression = `COUNT(${emptyColumn})`;
    else if (operation === 'countUniqueValues') expression = `COUNT(DISTINCT ${emptyColumn})`;
    else if (operation === 'percentageEmpty') expression = `(COUNT(*) - COUNT(${emptyColumn})) * 1.0 / COUNT(*)`;
    else if (operation === 'percentageNotEmpty') expression = `COUNT(${emptyColumn}) * 1.0 / COUNT(*)`;
    else if (operation === 'countTrue' || operation === 'countFalse') {
      if (!ctx.custom.some(f => f.field_key === key && f.field_type === 'boolean')) return bad('Boolean aggregate requires a boolean field');
      expression = `SUM(CASE WHEN ${column} = ${operation === 'countTrue' ? 1 : 0} THEN 1 ELSE 0 END)`;
    } else {
      const numeric = key === 'amount' || key === 'amountCents' || ctx.custom.some(f => f.field_key === key && f.field_type === 'number');
      const date = ['createdAt', 'updatedAt', 'deletedAt', 'dueAt', 'completedAt'].includes(key) || ctx.custom.some(f => f.field_key === key && f.field_type === 'date');
      if (!numeric && !(date && ['min', 'max'].includes(operation))) return bad('Unsupported aggregate for this field type');
      expression = `${operation.toUpperCase()}(${column})${key === 'amount' ? ' / 100.0' : ''}`;
    }
    selects.push(`CASE WHEN COUNT(*) = 0 THEN NULL ELSE ${expression} END AS "${aliasOrField}"`);
  }
  if (selects.length > 50) return bad('Too many aggregate fields');
  if (selects.length) Object.assign(data, await ctx.env.CRM_DB!.prepare(`SELECT ${selects.join(',')} FROM ${ctx.entity.table} WHERE ${predicate.sql}`).bind(...predicate.params).first<Row>());
  return data;
}

const GRANULARITY_LENGTH: Record<string, number> = { DAY: 10, MONTH: 7, YEAR: 4 };
/**
 * Kanban / grouped views (GroupBy${P}): one connection per distinct value of the requested
 * dimensions, filtered by the same compiler, row policy and field controls as FindMany.
 */
async function groupBy(ctx: Context, variables: Row): Promise<Row[]> {
  // The board sends groupBy as one object ({ stage: true }); charts send an array of them.
  const dimensions = (Array.isArray(variables.groupBy) ? variables.groupBy : object(variables.groupBy) ? [variables.groupBy] : []).flatMap(item => object(item) ? Object.entries(item) : []);
  if (!dimensions.length || dimensions.length > 2) return bad('groupBy requires one or two fields');
  const expressions = dimensions.map(([key, spec]) => {
    const column = fieldExpression(ctx, key);
    if (spec === true) return column;
    const granularity = object(spec) ? String(spec.granularity ?? '') : '';
    if (GRANULARITY_LENGTH[granularity]) return `substr(${column}, 1, ${GRANULARITY_LENGTH[granularity]})`;
    return bad(`Unsupported groupBy for ${key}`);
  });
  const predicate = where(ctx, variables.filter);
  const groups = await ctx.env.CRM_DB!.prepare(`SELECT ${expressions.map((sql, index) => `${sql} AS g${index}`).join(', ')}, COUNT(*) AS count FROM ${ctx.entity.table} WHERE ${predicate.sql} GROUP BY ${expressions.map((_, index) => `g${index}`).join(', ')} ORDER BY ${expressions.map((_, index) => `g${index}`).join(', ')} LIMIT 100`).bind(...predicate.params).all<Row>();
  const order = orderSql(ctx, variables.orderByForRecords);
  // Per-group paging (the Kanban board loads each column in pages of `limit`).
  const limit = Number.isInteger(variables.limit) && Number(variables.limit) > 0 ? Math.min(Number(variables.limit), 200) : 60;
  const offset = Number.isInteger(variables.offsetForRecords) && Number(variables.offsetForRecords) > 0 ? Math.min(Number(variables.offsetForRecords), 1_000_000) : 0;
  const pages = await Promise.all(groups.results.map(async group => {
    const values = expressions.map((_, index) => (group[`g${index}`] ?? null) as Scalar);
    const params: Scalar[] = [...predicate.params];
    const match = expressions.map((sql, index) => { if (values[index] === null) return `${sql} IS NULL`; params.push(values[index]); return `${sql} = ?`; }).join(' AND ');
    const rows = await ctx.env.CRM_DB!.prepare(`SELECT * FROM ${ctx.entity.table} WHERE ${predicate.sql} AND ${match} ORDER BY ${order} LIMIT ? OFFSET ?`).bind(...params, limit, offset).all<Row>();
    return { values, count: Number(group.count), rows: rows.results };
  }));
  const nodes = await records(ctx, pages.flatMap(page => page.rows));
  return pages.map(page => ({ ...connection(ctx.entity, nodes.splice(0, page.rows.length), page.count, offset), groupByDimensionValues: page.values }));
}

/** Exact upstream-generated operations only. Caller must authorize membership first.
 * Returns null for unrelated operations so metadata/auth dispatch remains separate. */
export async function crmRecords(op: string, query: string, variables: Row, env: Env, workspaceId: string, role: string, actorSubject: string): Promise<Response | null> {
  // The shipped frontend sends bulk creates (CSV import) as Create${Plural}($data, $upsert);
  // CreateMany${Plural} is kept as an alias.
  const bulkCreate = /^Create(People|Companies|Opportunities|Activities|Blocklists)$/.exec(op);
  // Charts send GroupBy${Plural}; the Kanban board sends ${Plural}GroupByRecords. Same root.
  const grouped = /^GroupBy(People|Companies|Opportunities|Activities)$/.exec(op) ?? /^(People|Companies|Opportunities|Activities)GroupByRecords$/.exec(op);
  const match = bulkCreate ? [op, 'CreateMany', bulkCreate[1]] : grouped ? [op, 'GroupBy', grouped[1]] : /^(FindMany|FindOne|Aggregate|CreateOne|CreateMany|UpdateOne|UpdateMany|DeleteOne|DeleteMany|DestroyOne|DestroyMany|RestoreOne|RestoreMany)(Person|People|Company|Companies|Opportunity|Opportunities|Activity|Activities|Blocklist|Blocklists)$/.exec(op);
  if (!match) return null;
  const action = match[1];
  const entity = entities.find(item => cap(item.singular) === match[2] || cap(item.plural) === match[2])!;
  const root = action === 'GroupBy' ? `${entity.plural}GroupBy` : action === 'FindOne' ? entity.singular : action === 'FindMany' || action === 'Aggregate' ? entity.plural : `${action.replace(/One|Many/, '').toLowerCase()}${cap(action.endsWith('Many') ? entity.plural : entity.singular)}`;
  try {
    // Variable declarations precede the selection set. Reject a known operation
    // carrying a different root rather than silently execute it as a mutation.
    const selected = /\{\s*(\w+)\s*(?::\s*(\w+))?/.exec(query.replace(/#[^\n]*/g, ''));
    if (query && (!selected || (selected[2] ?? selected[1]) !== root)) return bad('GraphQL operation/root mismatch');
    const responseKey = selected?.[2] ? selected[1] : root;
    const right: Right = action.startsWith('Create') ? 'create' : action.startsWith('Update') ? 'update' : /^(Delete|Destroy|Restore)/.test(action) ? 'delete' : 'read';
    const permissions = await crmPermissions(env, workspaceId, role, entity.singular);
    if (!permissions[right]) throw new ContractError(`Not authorized to ${right} records`, 403);
    const custom = await env.CRM_DB!.prepare('SELECT id, object_type, field_key, field_type, options_json, settings_json FROM custom_fields WHERE workspace_id = ?').bind(workspaceId).all<CustomField>();
    const entityCustom = customFor(custom.results, entity);
    const controls = await roleControls(env,workspaceId,role,entity,entityCustom,actorSubject);
    const ctx: Context = { env, workspaceId, entity, custom: entityCustom, allCustom: custom.results, ...controls, role, actorSubject };
    const success = (value: unknown) => Response.json({ data: { [responseKey]: value } });
    // Every record write lands in the audit trail and the event outbox (record-triggered
    // workflows, outbound webhooks) under Twenty's names: person.created, company.updated, ...
    const ledgersFor = (event: string, ids: string[]) => ids.map(id => mutationLedger(env, workspaceId, actorSubject, event, entity.singular, id));
    // Change, audit and outbox commit together or not at all. Each ledger row is written before
    // the change, only if its record is still in the state (and row policy) the change requires.
    const commitChange = async (event: string, ids: string[], lifecycle: 'IS NULL' | 'IS NOT NULL', change: D1PreparedStatement): Promise<Row[]> => {
      const ledgers = ids.map(id => mutationLedger(env, workspaceId, actorSubject, event, entity.singular, id, {}, { sql: `EXISTS (SELECT 1 FROM ${entity.table} WHERE workspace_id = ? AND id = ? AND deleted_at ${lifecycle} AND (${ctx.rowSql}))`, params: [workspaceId, id, ...ctx.rowParams] }));
      const results = await env.CRM_DB!.batch<Row>([...ledgers.flatMap(ledger => ledger.statements), change]);
      const changed = results[results.length - 1].results;
      const changedIds = new Set(changed.map(row => row.id));
      await dispatchMutationLedgers(env, ledgers.filter(ledger => changedIds.has(ledger.payload.objectId)));
      return changed;
    };
    const pastTense = (verb: string) => verb.startsWith('Update') ? 'updated' : verb.startsWith('Delete') ? 'deleted' : verb.startsWith('Restore') ? 'restored' : 'destroyed';
    const oneRow = (id: string, deleted = false) => env.CRM_DB!.prepare(`SELECT * FROM ${entity.table} WHERE workspace_id = ? AND id = ?${deleted ? '' : ' AND deleted_at IS NULL'} AND (${ctx.rowSql})`).bind(workspaceId, id, ...ctx.rowParams).first<Row>();
    if (action === 'GroupBy') return success(await groupBy(ctx, variables));
    if (action === 'FindMany' || action === 'Aggregate') {
      const predicate = where(ctx, variables.filter);
      const count = await env.CRM_DB!.prepare(`SELECT COUNT(*) AS count FROM ${entity.table} WHERE ${predicate.sql}`).bind(...predicate.params).first<{count: number}>();
      const totalCount = Number(count?.count ?? 0);
      if (action === 'Aggregate') return success(await aggregate(ctx, query, predicate, totalCount));
      let limit = Number(variables.first ?? variables.last ?? variables.limit ?? 30);
      // Export View pages at 200.
      if (!Number.isInteger(limit) || limit < 1 || limit > 200) return bad('Page size must be between 1 and 200');
      let offset = Number(variables.offset ?? 0);
      if (!Number.isInteger(offset) || offset < 0 || offset > 1_000_000) return bad('Invalid offset');
      const after = variables.after ?? (/before\s*:/.test(query) ? undefined : variables.lastCursor);
      const before = variables.before ?? (/before\s*:/.test(query) ? variables.lastCursor : undefined);
      if (after && before) return bad('Cannot combine forward and backward cursors');
      if (after) offset += cursorOffset(after) + 1;
      if (before) { const end = cursorOffset(before); offset = Math.max(0, end - limit); limit = Math.min(limit, end); }
      else if (variables.last !== undefined || /last\s*:/.test(query)) offset = Math.max(0, totalCount - limit - offset);
      const rows = await env.CRM_DB!.prepare(`SELECT * FROM ${entity.table} WHERE ${predicate.sql} ORDER BY ${orderSql(ctx, variables.orderBy)} LIMIT ? OFFSET ?`).bind(...predicate.params, limit, offset).all<Row>();
      return success(connection(entity, await records(ctx, rows.results), totalCount, offset));
    }
    const input = variables.input ?? variables.data;
    if (action.startsWith('Create')) {
      const inputs = action === 'CreateMany' ? input : [input];
      if (!Array.isArray(inputs) || !inputs.length || inputs.length > 50) return bad('Create requires 1 to 50 records');
      const ids = inputs.map(item => {
        if (!object(item)) return bad('Invalid record input');
        if (item.id !== undefined && (typeof item.id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(item.id))) return bad('A valid UUID is required');
        return String(item.id ?? crypto.randomUUID());
      });
      // $upsert: an input whose id already names a live record updates it instead of failing the import.
      const existing = variables.upsert === true ? new Set((await Promise.all(ids.map(async id => (await oneRow(id)) ? id : null))).filter((id): id is string => id !== null)) : new Set<string>();
      if (existing.size && !permissions.update) throw new ContractError('Not authorized to update records', 403);
      const statements = await Promise.all(inputs.map((item, index) => existing.has(ids[index]) ? writeStatement(ctx, Object.fromEntries(Object.entries(item as Row).filter(([key]) => key !== 'id')), ids[index], false, actorSubject) : writeStatement(ctx, item, ids[index], true, actorSubject)));
      const ledgers: MutationLedger[] = ids.flatMap(id => ledgersFor(existing.has(id) ? 'updated' : 'created', [id]));
      await env.CRM_DB!.batch([...statements, ...ledgers.flatMap(ledger => ledger.statements)]);
      await dispatchMutationLedgers(env, ledgers);
      // A row rule may hide what was just created. It exists all the same, so it is returned once, never reported as a failure.
      const rows = await records(ctx, await Promise.all(ids.map(async id => (await env.CRM_DB!.prepare(`SELECT * FROM ${entity.table} WHERE workspace_id = ? AND id = ?`).bind(workspaceId, id).first<Row>())!)));
      return success(action === 'CreateOne' ? rows[0] : rows);
    }
    if (action.endsWith('Many')) {
      if (!object(variables.filter) || !Object.keys(variables.filter).length) return bad('Bulk mutations require an explicit filter');
      const predicate = where(ctx, variables.filter, /^(Restore|Destroy)/.test(action) ? 'deleted' : 'active');
      // User filters may request trash, but must never turn Destroy into a
      // permanent deletion of live records or Update into a write to trash.
      if (/^(Restore|Destroy)/.test(action)) predicate.sql += ' AND deleted_at IS NOT NULL';
      else predicate.sql += ' AND deleted_at IS NULL';
      const rows = await env.CRM_DB!.prepare(`SELECT * FROM ${entity.table} WHERE ${predicate.sql} LIMIT 51`).bind(...predicate.params).all<Row>();
      if (rows.results.length > 50) return bad('Bulk mutations are limited to 50 records');
      if (!rows.results.length) return success([]);
      let changed: Row[];
      if (action === 'UpdateMany') {
        // One atomic UPDATE rechecks lifecycle for every selected ID. RETURNING
        // reports only rows actually changed, never records concurrently trashed.
        changed = await commitChange('updated', rows.results.map(row => String(row.id)), 'IS NULL', await writeStatement(ctx, input, rows.results.map(row => String(row.id)), false, actorSubject));
      } else {
        const ids = rows.results.map(row => String(row.id));
        const lifecycle = action === 'DestroyMany' ? `DELETE FROM ${entity.table}` : `UPDATE ${entity.table} SET deleted_at = ?, updated_at = ?`;
        const now = new Date().toISOString();
        const sourceLifecycle = action === 'DeleteMany' ? 'IS NULL' : 'IS NOT NULL';
        changed = await commitChange(pastTense(action), ids, sourceLifecycle, env.CRM_DB!.prepare(`${lifecycle} WHERE workspace_id = ? AND id IN (${ids.map(() => '?').join(',')}) AND deleted_at ${sourceLifecycle} AND (${ctx.rowSql}) RETURNING *`).bind(...(action === 'DestroyMany' ? [] : [action === 'RestoreMany' ? null : now, now]), workspaceId, ...ids, ...ctx.rowParams));
      }
      return success(action === 'DestroyMany' ? changed.map(row => restrictRecord(ctx, baseRecord(entity, row, ctx.custom))) : await records(ctx, changed));
    }
    const id = variables.objectRecordId ?? variables.idToFind ?? variables.idToUpdate ?? variables.idToDelete ?? variables.idToDestroy ?? variables.idToRestore ?? variables.id;
    if (typeof id !== 'string' || !id || id.length > 100) return bad('Record ID is required');
    const includeDeleted = /^(Delete|Destroy|Restore)/.test(action) || action === 'FindOne' && /deletedAt\s*:/.test(query);
    const row = await oneRow(id, includeDeleted);
    if (!row) {
      if (action === 'FindOne') return success(null);
      throw new ContractError('Record not found in this workspace', 404);
    }
    if (action === 'FindOne') return success(await record(ctx, row));
    let changed: Row[];
    if (action === 'UpdateOne') changed = await commitChange('updated', [id], 'IS NULL', await writeStatement(ctx, input, id, false, actorSubject));
    else if (action === 'DestroyOne') {
      if (!row.deleted_at) return bad('Move a record to trash before destroying it');
      changed = await commitChange('destroyed', [id], 'IS NOT NULL', env.CRM_DB!.prepare(`DELETE FROM ${entity.table} WHERE workspace_id = ? AND id = ? AND deleted_at IS NOT NULL AND (${ctx.rowSql}) RETURNING *`).bind(workspaceId, id, ...ctx.rowParams));
      if (!changed.length) throw new ContractError('Record lifecycle changed. Refresh and retry.', 409);
      return success(restrictRecord(ctx, baseRecord(entity, changed[0], ctx.custom)));
    } else {
      const now = new Date().toISOString();
      const lifecycle = action === 'RestoreOne' ? 'IS NOT NULL' : 'IS NULL';
      changed = await commitChange(pastTense(action), [id], lifecycle, env.CRM_DB!.prepare(`UPDATE ${entity.table} SET deleted_at = ?, updated_at = ? WHERE workspace_id = ? AND id = ? AND deleted_at ${lifecycle} AND (${ctx.rowSql}) RETURNING *`).bind(action === 'RestoreOne' ? null : now, now, workspaceId, id, ...ctx.rowParams));
    }
    if (!changed.length) throw new ContractError('Record lifecycle changed. Refresh and retry.', 409);
    return success(await record(ctx, changed[0]));
  } catch (error) {
    if (error instanceof ContractError) return Response.json({ errors: [{ message: error.message, extensions: { code: error.status === 403 ? 'FORBIDDEN' : 'BAD_USER_INPUT' } }] }, { status: error.status });
    // Avoid returning SQL, tenant IDs, record contents or database internals.
    console.error('crm record operation failed', op, String(error));
    // A failed read is an outage, not a conflict with another change.
    if (/^(Find|Aggregate|GroupBy)|GroupByRecords$/.test(op)) return Response.json({ errors: [{ message: 'Records could not be loaded. Try again.', extensions: { code: 'RECORDS_UNAVAILABLE' } }] }, { status: 503 });
    return Response.json({ errors: [{ message: 'The record operation could not be committed. Refresh and retry.', extensions: { code: 'RECORD_CONFLICT' } }] }, { status: 409 });
  }
}
