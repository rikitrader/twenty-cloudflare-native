import { mutationLedger } from './crm-mutation-ledger';
import type { CloudflareTwentyJob, Env, ExternalEffects } from './types';
import { RUN_VERSION_DEFINITION, RUN_VERSION_ID } from './queue-publication';
import { purgeWorkspaceEventFailures } from './job-failures';
import { compatibilityId } from './compatibility-id';
import { aiChatModel, assistantMessageId } from './ai-chat';
import { executeWebhookDelivery } from './outbound-webhooks';
import { executeEmailDelivery } from './crm-email';
import { executeProviderSync } from './provider-sync';
import { executeWorkspaceDeletion } from './workspace-lifecycle';
import { validateWebhookDestination } from './outbound-webhooks';
import { executeCorporateAgentJob } from './corporate-os';
import { executeCalendarSync } from './calendar-service';

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Step = { id: string; type: string; config?: Record<string, unknown>; settings?: Record<string, unknown> };
type JobData = { runId?: string; workflowId?: string; workspaceId?: string; actorSubject?: string; generation?: number };
type AiJobData = { workspaceId?: string; threadId?: string; messageId?: string; actorSubject?: string; generation?: number };

const TABLES: Record<string, { table: string; fields: Record<string, string>; required: string[] }> = {
  person: { table: 'contacts', fields: { firstName: 'first_name', lastName: 'last_name', email: 'email' }, required: ['firstName', 'lastName'] },
  people: { table: 'contacts', fields: { firstName: 'first_name', lastName: 'last_name', email: 'email' }, required: ['firstName', 'lastName'] },
  company: { table: 'companies', fields: { name: 'name', domain: 'domain' }, required: ['name'] },
  companies: { table: 'companies', fields: { name: 'name', domain: 'domain' }, required: ['name'] },
  opportunity: { table: 'opportunities', fields: { name: 'name', stage: 'stage', amountCents: 'amount_cents', companyId: 'company_id', pointOfContactId: 'point_of_contact_id', pipelineId: 'pipeline_id' }, required: ['name'] },
  activity: { table: 'activities', fields: { type: 'type', title: 'title', body: 'body', contactId: 'contact_id', companyId: 'company_id', opportunityId: 'opportunity_id', dueAt: 'due_at' }, required: ['title'] },
};

function object(value: unknown): Record<string, unknown> { return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}; }
function resolvePath(source: Record<string, unknown>, path: string): unknown {
  return path.split('.').reduce<unknown>((value, key) => object(value)[key], source);
}
function resolveValue(value: unknown, context: Record<string, unknown>): unknown {
  if (typeof value === 'string') {
    const exact = value.match(/^\{\{\s*([^}]+)\s*\}\}$/);
    if (exact) return resolvePath(context, exact[1].trim());
    return value.replace(/\{\{\s*([^}]+)\s*\}\}/g, (_all, path: string) => String(resolvePath(context, path.trim()) ?? ''));
  }
  if (Array.isArray(value)) return value.map((entry) => resolveValue(entry, context));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, entry]) => [key, resolveValue(entry, context)]));
  return value;
}

/** Field values from either the legacy step config (values) or Twenty's settings.input
 * (objectRecord, optionally narrowed by fieldsToUpdate), with Twenty composites flattened onto
 * the native columns. objectType null = custom object (values pass through). */
function recordValues(config: Record<string, unknown>, objectType: string | null): Record<string, unknown> {
  if (config.values !== undefined) return { ...object(config.values) };
  let record = { ...object(config.objectRecord) };
  if (Array.isArray(config.fieldsToUpdate) && config.fieldsToUpdate.length) record = Object.fromEntries(Object.entries(record).filter(([key]) => (config.fieldsToUpdate as unknown[]).includes(key)));
  if (objectType === null) return record;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    const composite = object(value);
    if (key === 'name' && (objectType === 'person' || objectType === 'people') && (composite.firstName !== undefined || composite.lastName !== undefined)) { out.firstName = composite.firstName; out.lastName = composite.lastName; }
    else if (key === 'emails') out.email = composite.primaryEmail;
    else if (key === 'domainName') out.domain = composite.primaryLinkUrl;
    else if (key === 'amount' && composite.amountMicros != null) out.amountCents = Math.round(Number(composite.amountMicros) / 10_000);
    else out[key] = value;
  }
  return out;
}

/** FIND_RECORDS: newest live records, as Twenty's { first, all, totalCount }. Filters are refused
 * rather than ignored, so a workflow never acts on records it didn't mean to select. */
async function findRecords(env: Env, workspaceId: string, step: Step, config: Record<string, unknown>, objectName: string, entity: (typeof TABLES)[string] | undefined): Promise<Record<string, unknown>> {
  const filter = object(config.filter);
  if (Object.keys(filter).length && Object.values(filter).some(value => Array.isArray(value) ? value.length : value != null && value !== '')) throw new Error(`FIND_RECORDS filters are not supported yet for ${step.id}`);
  const limit = Math.min(100, Math.max(1, Number(config.limit ?? 50) || 50));
  const rows = entity
    ? await env.CRM_DB!.prepare(`SELECT * FROM ${entity.table} WHERE workspace_id = ? AND deleted_at IS NULL ORDER BY created_at DESC, id LIMIT ?`).bind(workspaceId, limit).all<Record<string, unknown>>()
    : await env.CRM_DB!.prepare('SELECT id, data_json, created_at, updated_at FROM custom_records WHERE workspace_id = ? AND object_key = ? AND deleted_at IS NULL ORDER BY created_at DESC, id LIMIT ?').bind(workspaceId, objectName, limit).all<Record<string, unknown>>();
  if (!entity && !rows.results.length && !(await env.CRM_DB!.prepare('SELECT 1 FROM custom_objects WHERE workspace_id=? AND object_key=?').bind(workspaceId, objectName).first())) throw new Error(`Unsupported object type for ${step.id}`);
  const all = rows.results.map(row => entity ? row : { id: row.id, ...object(JSON.parse(String(row.data_json))), createdAt: row.created_at, updatedAt: row.updated_at });
  return { first: all[0] ?? null, all, totalCount: all.length };
}

/** A workflow's record change and its audit row in one transaction. No outbox event is written: an
 * event for a workflow's own change could start that workflow again. Returns the rows changed. */
async function auditedStep(env: Env, workspaceId: string, runId: string, step: Step, action: 'created' | 'updated' | 'deleted', table: string, objectType: string, id: string, write: D1PreparedStatement): Promise<number> {
  const custom = table === 'custom_records' && action !== 'created';
  const present = `EXISTS (SELECT 1 FROM ${table} WHERE workspace_id = ? AND id = ?${action === 'created' ? '' : ' AND deleted_at IS NULL'}${custom ? ' AND object_key = ?' : ''})`;
  const [audit] = mutationLedger(env, workspaceId, `workflow:${runId}`, action, objectType, id, { workflowRunId: runId, stepId: step.id }, { sql: action === 'created' ? `NOT ${present}` : present, params: [workspaceId, id, ...(custom ? [objectType] : [])] }).statements;
  const results = await env.CRM_DB!.batch([audit, write]);
  return Number(results[1].meta?.changes ?? 0);
}

async function runRecordStep(env: Env, workspaceId: string, runId: string, step: Step, context: Record<string, unknown>): Promise<Record<string, unknown>> {
  const settings = object(step.settings); const config = resolveValue(step.config ?? object(settings.input), context) as Record<string, unknown>;
  const normalizedType = step.type.toLowerCase();
  const objectName = String(config.objectType ?? config.objectName ?? config.objectNameSingular ?? '');
  const entity = TABLES[objectName.toLowerCase()];
  const recordId = String(config.recordId ?? config.objectRecordId ?? '');
  if (normalizedType === 'find_records') return findRecords(env, workspaceId, step, config, objectName, entity);
  if (normalizedType === 'delete_record') {
    if (!recordId) throw new Error(`objectRecordId is required for ${step.id}`);
    const table = entity ? entity.table : 'custom_records'; const now = new Date().toISOString();
    const changed = await auditedStep(env, workspaceId, runId, step, 'deleted', table, entity ? objectName.toLowerCase() : objectName, recordId, env.CRM_DB!.prepare(`UPDATE ${table} SET deleted_at = ?, updated_at = ? WHERE workspace_id = ? AND id = ? AND deleted_at IS NULL${entity ? '' : ' AND object_key = ?'}`).bind(now, now, workspaceId, recordId, ...(entity ? [] : [objectName])));
    if (changed !== 1) throw new Error(`Record not found for ${step.id}`);
    return { id: recordId, objectType: objectName, deleted: true };
  }
  if (!entity) {
    const customObject = await env.CRM_DB!.prepare('SELECT object_key as objectKey FROM custom_objects WHERE workspace_id=? AND object_key=?').bind(workspaceId, objectName).first<{objectKey:string}>();
    if (!customObject) throw new Error(`Unsupported object type for ${step.id}`);
    const objectType = customObject.objectKey;
    const values = recordValues(config, null);
    const fields = await env.CRM_DB!.prepare('SELECT field_key as fieldKey,field_type as fieldType,options_json as optionsJson,is_nullable as isNullable,is_unique as isUnique FROM custom_fields WHERE workspace_id=? AND object_type=?').bind(workspaceId,objectType).all<{fieldKey:string;fieldType:string;optionsJson:string|null;isNullable:number;isUnique:number}>();
    const allowed=new Map(fields.results.map(field=>[field.fieldKey,field]));
    const createId=await compatibilityId(`workflow-custom-record:${workspaceId}:${runId}:${step.id}`);
    if(normalizedType==='create_record'){
      if(allowed.has('stableId')&&values.stableId==null)values.stableId=createId;
      if(allowed.has('priority')&&values.priority==null)values.priority='normal';
      if(allowed.has('confidentiality')&&values.confidentiality==null)values.confidentiality='internal';
      if(allowed.has('syncStatus')&&values.syncStatus==null)values.syncStatus='not_applicable';
      const statusField=allowed.get('status');if(statusField&&values.status==null&&statusField.optionsJson){const options=JSON.parse(statusField.optionsJson) as Array<string|{value:string}>;const first=options[0];if(first)values.status=typeof first==='string'?first:first.value;}
    }
    for(const key of Object.keys(values))if(!allowed.has(key))throw new Error(`Unknown custom field ${key} for ${step.id}`);
    // update_record carries a partial payload: validate it merged over the stored record.
    let existingData:Record<string,unknown>|null=null;
    const updateId=recordId;
    if(normalizedType==='update_record'){
      if(!updateId)throw new Error(`recordId is required for ${step.id}`);
      const existing=await env.CRM_DB!.prepare('SELECT data_json as dataJson FROM custom_records WHERE id=? AND workspace_id=? AND object_key=? AND deleted_at IS NULL').bind(updateId,workspaceId,objectType).first<{dataJson:string}>();
      if(!existing)throw new Error(`Record not found for ${step.id}`);
      existingData=JSON.parse(existing.dataJson) as Record<string,unknown>;
    }
    const candidate=existingData?{...existingData,...values}:values;
    for(const field of fields.results){const value=candidate[field.fieldKey];if(!field.isNullable&&(value===undefined||value===null||value===''))throw new Error(`${field.fieldKey} is required for ${step.id}`);if(value==null)continue;const valid=['text','rich_text','uuid','date','date_time','select'].includes(field.fieldType)?typeof value==='string':field.fieldType==='number'?typeof value==='number'&&Number.isFinite(value):field.fieldType==='currency'?typeof value==='string'&&/^-?\d{1,38}(?:\.\d{1,6})?$/.test(value)||Boolean(value&&typeof value==='object'&&Number.isSafeInteger((value as Record<string,unknown>).amountMicros)&&/^[A-Z]{3}$/.test(String((value as Record<string,unknown>).currencyCode??''))):field.fieldType==='boolean'?typeof value==='boolean':['multi_select','array'].includes(field.fieldType)?Array.isArray(value):typeof value==='object';if(!valid)throw new Error(`Invalid ${field.fieldKey} for ${step.id}`);if(['select','multi_select'].includes(field.fieldType)&&field.optionsJson){const options=(JSON.parse(field.optionsJson) as Array<string|{value:string}>).map(option=>typeof option==='string'?option:option.value);const selected=Array.isArray(value)?value:[value];if(selected.some(item=>typeof item!=='string'||!options.includes(item)))throw new Error(`Invalid option for ${field.fieldKey} in ${step.id}`);}}
    if(normalizedType==='create_record'){
      const id=createId,now=new Date().toISOString();
      for(const field of fields.results.filter(field=>field.isUnique&&values[field.fieldKey]!=null)){const value=values[field.fieldKey];const duplicate=await env.CRM_DB!.prepare('SELECT 1 FROM custom_records WHERE workspace_id=? AND object_key=? AND deleted_at IS NULL AND json_extract(data_json,?)=? LIMIT 1').bind(workspaceId,objectType,`$.${field.fieldKey}`,typeof value==='object'?JSON.stringify(value):value).first();if(duplicate)throw new Error(`${field.fieldKey} must be unique for ${step.id}`);}
      await auditedStep(env, workspaceId, runId, step, 'created', 'custom_records', objectType, id, env.CRM_DB!.prepare('INSERT OR IGNORE INTO custom_records (id,workspace_id,object_key,data_json,created_at,updated_at,deleted_at) VALUES (?,?,?,?,?,?,NULL)').bind(id,workspaceId,objectType,JSON.stringify(values),now,now));return{id,objectType,created:true};
    }
    if(normalizedType==='update_record'){
      const id=updateId;const payload=candidate;await auditedStep(env, workspaceId, runId, step, 'updated', 'custom_records', objectType, id, env.CRM_DB!.prepare('UPDATE custom_records SET data_json=?,updated_at=? WHERE id=? AND workspace_id=? AND object_key=? AND deleted_at IS NULL').bind(JSON.stringify(payload),new Date().toISOString(),id,workspaceId,objectType));return{id,objectType,updated:true};
    }
    throw new Error(`Unsupported custom-object workflow step type ${step.type}`);
  }
  const values = recordValues(config, objectName.toLowerCase());
  if (normalizedType === 'create_record' || normalizedType === 'create_task' || normalizedType === 'create_note') {
    if (normalizedType === 'create_task') { values.type = 'task'; values.title ??= config.title; values.body ??= config.body; }
    if (normalizedType === 'create_note') { values.type = 'note'; values.title ??= config.title ?? 'Workflow note'; values.body ??= config.body; }
    for (const required of entity.required) if (typeof values[required] !== 'string' || !String(values[required]).trim()) throw new Error(`${required} is required for ${step.id}`);
    // A UUID the UI can open, stable per run and step so a redelivered job doesn't duplicate it.
    const id = await compatibilityId(`workflow-record:${workspaceId}:${runId}:${step.id}`); const now = new Date().toISOString();
    const entries = Object.entries(values).filter(([key, value]) => entity.fields[key] && value !== undefined);
    const columns = ['id', 'workspace_id', ...entries.map(([key]) => entity.fields[key]), 'created_at', 'updated_at'];
    const params = [id, workspaceId, ...entries.map(([, value]) => value), now, now];
    await auditedStep(env, workspaceId, runId, step, 'created', entity.table, objectName.toLowerCase(), id, env.CRM_DB!.prepare(`INSERT OR IGNORE INTO ${entity.table} (${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})`).bind(...params));
    return { id, objectType: objectName, created: true };
  }
  if (normalizedType === 'update_record') {
    const id = recordId; if (!id) throw new Error(`objectRecordId is required for ${step.id}`);
    const entries = Object.entries(values).filter(([key, value]) => entity.fields[key] && value !== undefined);
    if (!entries.length) return { id, updated: false };
    const changed = await auditedStep(env, workspaceId, runId, step, 'updated', entity.table, objectName.toLowerCase(), id, env.CRM_DB!.prepare(`UPDATE ${entity.table} SET ${entries.map(([key]) => `${entity.fields[key]} = ?`).join(',')},updated_at = ? WHERE workspace_id = ? AND id = ? AND deleted_at IS NULL`).bind(...entries.map(([, value]) => value), new Date().toISOString(), workspaceId, id));
    if (changed !== 1) throw new Error(`Record not found for ${step.id}`);
    return { id, objectType: objectName, updated: true };
  }
  throw new Error(`Unsupported workflow step type ${step.type}`);
}

async function runHttpStep(env: Env, step: Step, context: Record<string, unknown>): Promise<Record<string, unknown>> {
  const config = resolveValue(step.config ?? object(object(step.settings).input), context) as Record<string, unknown>;
  const url = String(config.url ?? ''); const method = String(config.method ?? 'GET').toUpperCase();
  if (!validateWebhookDestination(url, env) || !['GET','POST','PUT','PATCH','DELETE'].includes(method)) throw new Error(`HTTP destination is not allowed for ${step.id}`);
  const headers = new Headers(); for (const [name,value] of Object.entries(object(config.headers))) if (/^[A-Za-z0-9-]{1,80}$/.test(name) && !/^(host|authorization|cookie|proxy-|cf-|x-forwarded-)/i.test(name) && typeof value === 'string') headers.set(name,value.slice(0,4000));
  const encoded = config.body === undefined ? undefined : typeof config.body === 'string' ? config.body : JSON.stringify(config.body); if (encoded && encoded.length > 100_000) throw new Error(`HTTP body is too large for ${step.id}`);
  const response = await fetch(url,{method,headers,body:['GET','DELETE'].includes(method)?undefined:encoded,redirect:'manual',signal:AbortSignal.timeout(10_000)}); const text=(await response.text()).slice(0,1_000_000);let body:unknown=text;try{body=JSON.parse(text);}catch{}
  if (!response.ok) throw new Error(`HTTP ${response.status} for ${step.id}`); return {status:response.status,statusText:response.statusText,headers:Object.fromEntries(response.headers),body};
}

async function runLogicStep(env: Env, workspaceId: string, step: Step, context: Record<string, unknown>): Promise<Record<string, unknown>> {
  if (!env.LOGIC_DISPATCH) throw new Error('Workers for Platforms logic dispatch is not configured');
  const config = resolveValue(step.config ?? object(object(step.settings).input), context) as Record<string, unknown>; const dispatchName=String(config.dispatchName??config.functionName??'');
  if(!/^[a-z0-9][a-z0-9-]{0,62}$/.test(dispatchName))throw new Error(`Logic function is not deployed for ${step.id}`);
  const response=await env.LOGIC_DISPATCH.get(dispatchName, {}, { limits: { cpuMs: 50, subRequests: 10 } }).fetch(new Request('https://logic.internal/execute',{method:'POST',headers:{'content-type':'application/json','x-workspace-id':workspaceId},body:JSON.stringify({payload:config.payload??context}),signal:AbortSignal.timeout(30_000)}));const text=(await response.text()).slice(0,1_000_000);let data:unknown=text;try{data=JSON.parse(text);}catch{}if(!response.ok)throw new Error(`Logic function failed for ${step.id}`);return{data,status:'SUCCESS'};
}

/**
 * Execution order for a workflow version: start at the trigger's successors and follow
 * nextStepIds and version edges ({ source, target }, source "trigger" for the start), each step
 * after all of its reachable predecessors. Unreachable steps are skipped and a cycle is an
 * error. A definition with no graph at all (legacy) runs in array order.
 */
export function executionOrder(definition: Record<string, unknown>, steps: Step[]): Step[] {
  const byId = new Map(steps.map(step => [step.id, step]));
  const next = new Map<string, Set<string>>();
  const link = (from: string, to: unknown) => { if (typeof to !== 'string' || !byId.has(to)) return; if (!next.has(from)) next.set(from, new Set()); next.get(from)!.add(to); };
  const trigger = object(definition.trigger);
  for (const id of Array.isArray(trigger.nextStepIds) ? trigger.nextStepIds : []) link('trigger', id);
  for (const step of steps) for (const id of Array.isArray((step as Record<string, unknown>).nextStepIds) ? (step as Record<string, unknown>).nextStepIds as unknown[] : []) link(step.id, id);
  for (const edge of Array.isArray(definition.edges) ? definition.edges : []) { const e = object(edge); link(String(e.source ?? e.sourceId ?? ''), e.target ?? e.targetId); }
  if (!next.size) return steps;
  // Definitions that chain steps only with edges (corporate templates) leave the trigger unlinked:
  // their roots are the steps nothing points at.
  const targeted = new Set([...next.values()].flatMap(targets => [...targets]));
  const roots = next.get('trigger')?.size ? [...next.get('trigger')!] : steps.map(step => step.id).filter(id => !targeted.has(id));
  const reachable = new Set<string>(); const queue = [...roots];
  while (queue.length) { const id = queue.shift()!; if (reachable.has(id)) continue; reachable.add(id); queue.push(...(next.get(id) ?? [])); }
  const indegree = new Map([...reachable].map(id => [id, 0]));
  for (const [from, targets] of next) if (from === 'trigger' || reachable.has(from)) for (const to of targets) if (reachable.has(to) && from !== 'trigger') indegree.set(to, (indegree.get(to) ?? 0) + 1);
  const ready = steps.filter(step => reachable.has(step.id) && indegree.get(step.id) === 0).map(step => step.id);
  const order: Step[] = [];
  while (ready.length) { const id = ready.shift()!; order.push(byId.get(id)!); for (const to of next.get(id) ?? []) { if (!reachable.has(to)) continue; indegree.set(to, indegree.get(to)! - 1); if (indegree.get(to) === 0) ready.push(to); } }
  if (order.length !== reachable.size) throw new Error('workflow graph contains a cycle');
  return order;
}

async function executeWorkflow(job: CloudflareTwentyJob, env: Env, effects?: ExternalEffects): Promise<Response> {
  const data = object(job.data) as JobData; const runId = String(data.runId ?? job.id); const workspaceId = String(data.workspaceId ?? '');
  if (!workspaceId || !runId) return new Response('invalid workflow job', { status: 409 });
  const run = await env.CRM_DB!.prepare(`SELECT r.status,r.publication_generation as generation,r.input_json as inputJson,COALESCE(r.definition_json,${RUN_VERSION_DEFINITION}) as definition,${RUN_VERSION_ID} as versionId,w.definition_json as workflowDefinition FROM native_workflow_runs r JOIN native_workflows w ON w.id=r.workflow_id AND w.workspace_id=r.workspace_id WHERE r.id=? AND r.workspace_id=?`).bind(runId, workspaceId).first<{status:string;generation:number;inputJson:string;definition:string|null;versionId:string|null;workflowDefinition:string}>();
  if (!run) return new Response('workflow run not found', { status: 409 });
  // A job belongs to one generation: after a retry or form resume, an older job must not run. Older
  // Workers neither raise nor carry the number, so all of their jobs belong to generation 0.
  const generation = typeof data.generation === 'number' ? data.generation : 0;
  if (generation !== run.generation || ['completed','cancelled','stopped','stopping'].includes(run.status)) return new Response(null, { status: 204 });
  // A run without a snapshot still names the version its event selected; never run another one instead.
  const source = run.definition ?? (run.versionId ? null : run.workflowDefinition);
  if (source === null) {
    const at = new Date().toISOString();
    await env.CRM_DB!.prepare("UPDATE native_workflow_runs SET status='failed',error=?,ended_at=?,updated_at=? WHERE id=? AND workspace_id=? AND publication_generation=? AND status IN ('queued','failed','running')").bind(`workflow version ${run.versionId} no longer exists`, at, at, runId, workspaceId, generation).run();
    return new Response('workflow version not found', { status: 409 });
  }
  let definition: Record<string, unknown>; let input: Record<string, unknown>;
  try { definition = object(JSON.parse(source)); input = object(JSON.parse(run.inputJson)); } catch { return new Response('invalid workflow definition', { status: 409 }); }
  const declared = Array.isArray(definition.steps) ? definition.steps.filter((value): value is Step => Boolean(value && typeof value === 'object' && typeof (value as Step).id === 'string' && typeof (value as Step).type === 'string')) : [];
  let steps: Step[];
  try { steps = executionOrder(definition, declared); } catch (error) { return new Response(String(error), { status: 409 }); }
  const now = new Date().toISOString(); const claimed = await env.CRM_DB!.prepare("UPDATE native_workflow_runs SET status='running',error=NULL,definition_json=COALESCE(definition_json,?),started_at=COALESCE(started_at,?),updated_at=? WHERE id=? AND workspace_id=? AND publication_generation=? AND status IN ('queued','failed','running')").bind(JSON.stringify(definition),now,now, runId, workspaceId, generation).run();
  if (Number(claimed.meta?.changes ?? 0) !== 1) return new Response(null, { status: 204 });
  const outputs: Record<string, unknown> = {};
  let currentStepId: string | null = null; let beginning = false;
  try {
    for (const step of steps) {
      currentStepId = step.id;
      const current=await env.CRM_DB!.prepare('SELECT status FROM native_workflow_runs WHERE id=? AND workspace_id=? AND publication_generation=?').bind(runId,workspaceId,generation).first<{status:string}>();if(!current||['stopped','cancelled','stopping'].includes(current.status))return new Response(null,{status:204});
      const previous = await env.CRM_DB!.prepare("SELECT status,output_json as output FROM native_workflow_run_steps WHERE run_id=? AND step_id=? AND workspace_id=?").bind(runId, step.id, workspaceId).first<{status:string;output:string|null}>();
      if (previous?.status === 'completed') { outputs[step.id] = previous.output ? JSON.parse(previous.output) : {}; continue; }
      const startedAt = new Date().toISOString();
      const normalizedType=step.type.toLowerCase();
      if(normalizedType==='form'||normalizedType==='form_step') { await env.CRM_DB!.batch([env.CRM_DB!.prepare("INSERT INTO native_workflow_run_steps (run_id,step_id,workspace_id,status,started_at) VALUES (?,?,?,'waiting',?) ON CONFLICT(run_id,step_id) DO UPDATE SET status='waiting',error=NULL,started_at=excluded.started_at").bind(runId,step.id,workspaceId,startedAt),env.CRM_DB!.prepare("UPDATE native_workflow_runs SET status='waiting',updated_at=? WHERE id=? AND workspace_id=? AND status='running'").bind(startedAt,runId,workspaceId)]);return new Response(null,{status:204}); }
      await env.CRM_DB!.prepare("INSERT INTO native_workflow_run_steps (run_id,step_id,workspace_id,status,started_at) VALUES (?,?,?,'running',?) ON CONFLICT(run_id,step_id) DO UPDATE SET status='running',error=NULL,started_at=excluded.started_at").bind(runId, step.id, workspaceId, startedAt).run();
      const context={...outputs,input,steps:outputs,trigger:{...input,object:input.record??null}};
      const external=['http_request','http','code','logic_function'].includes(normalizedType);if(external){beginning=true;await effects?.begin();beginning=false;}
      const output = normalizedType==='http_request'||normalizedType==='http'?await runHttpStep(env,step,context):normalizedType==='code'||normalizedType==='logic_function'?await runLogicStep(env,workspaceId,step,context):await runRecordStep(env, workspaceId, runId, step, context); outputs[step.id] = output;
      await env.CRM_DB!.prepare("UPDATE native_workflow_run_steps SET status='completed',output_json=?,completed_at=? WHERE run_id=? AND step_id=? AND workspace_id=?").bind(JSON.stringify(output), new Date().toISOString(), runId, step.id, workspaceId).run();
      if(external)await effects?.settled();
    }
    const endedAt=new Date().toISOString();await env.CRM_DB!.prepare("UPDATE native_workflow_runs SET status='completed',output_json=?,error=NULL,ended_at=?,updated_at=? WHERE id=? AND workspace_id=? AND status='running'").bind(JSON.stringify({ steps: outputs }),endedAt,endedAt, runId, workspaceId).run();
    return new Response(null, { status: 204 });
  } catch (error) {
    if(beginning)throw error; // Nothing was sent: let the job be retried instead of failing the run.
    const endedAt=new Date().toISOString();
    if(currentStepId)await env.CRM_DB!.prepare("UPDATE native_workflow_run_steps SET status='failed',error=?,completed_at=? WHERE run_id=? AND step_id=? AND workspace_id=? AND status='running'").bind(String(error).slice(0,500),endedAt,runId,currentStepId,workspaceId).run();
    await env.CRM_DB!.prepare("UPDATE native_workflow_runs SET status='failed',error=?,ended_at=?,updated_at=? WHERE id=? AND workspace_id=? AND status NOT IN ('stopped','cancelled')").bind(String(error).slice(0, 500),endedAt,endedAt, runId, workspaceId).run();
    return new Response('workflow execution failed', { status: 409 });
  }
}

async function executeAiChat(job: CloudflareTwentyJob, env: Env): Promise<Response> {
  const data = object(job.data) as AiJobData;
  const workspaceId = String(data.workspaceId ?? '');
  const threadId = String(data.threadId ?? '');
  const messageId = String(data.messageId ?? job.id);
  if (!workspaceId || !threadId || !messageId) return new Response('invalid AI chat job', { status: 409 });
  // A job belongs to one generation: after a retry, the job it replaced must not run. Older Workers
  // neither raise nor carry the number, so all of their jobs belong to generation 0.
  const generation = typeof data.generation === 'number' ? data.generation : 0;
  if (!env.AI) {
    await env.CRM_DB!.prepare("UPDATE ai_chat_executions SET failure_code='PROVIDER_NOT_CONFIGURED',failure_message='Workers AI binding unavailable',updated_at=? WHERE workspace_id=? AND message_id=? AND publication_generation=? AND status='queued'").bind(new Date().toISOString(), workspaceId, messageId, generation).run();
    return new Response('Workers AI binding unavailable', { status: 503, headers: { 'x-twenty-execution-outcome': 'not-started' } });
  }
  const readExecution = () => env.CRM_DB!.prepare('SELECT attempts FROM ai_chat_executions WHERE workspace_id=? AND message_id=?').bind(workspaceId, messageId).first<{ attempts: number }>();
  let execution = await readExecution();
  if (!execution) {
    const now = new Date().toISOString();
    await env.CRM_DB!.prepare("INSERT OR IGNORE INTO ai_chat_executions (id,workspace_id,thread_id,message_id,actor_subject,status,model,input_characters,provenance_json,created_at,updated_at) SELECT ?,?,?,?,?, 'queued',?,LENGTH(content),?,?,? FROM ai_chat_messages WHERE id=? AND workspace_id=? AND thread_id=? AND role='user'").bind(crypto.randomUUID(), workspaceId, threadId, messageId, String(data.actorSubject ?? 'legacy-queue'), aiChatModel(env), JSON.stringify({ source: 'legacy-queue', runtime: 'cloudflare-workers-ai' }), now, now, messageId, workspaceId, threadId).run();
    execution = await readExecution();
  }
  if (!execution) return new Response('AI execution provenance not found', { status: 409 });
  // One statement decides who runs it, so a cancellation, a retry or a second delivery cannot slip in
  // between. A row left 'running' by a Worker that died is taken over: its receipt lease has expired.
  const claimed = await env.CRM_DB!.prepare("UPDATE ai_chat_executions SET status='running',attempts=attempts+1,failure_code=NULL,failure_message=NULL,updated_at=? WHERE workspace_id=? AND message_id=? AND publication_generation=? AND attempts=? AND status IN ('queued','failed','running')").bind(new Date().toISOString(), workspaceId, messageId, generation, execution.attempts).run();
  if (Number(claimed.meta?.changes ?? 0) !== 1) return new Response(null, { status: 204 });
  const own = "workspace_id=? AND message_id=? AND publication_generation=? AND attempts=? AND status='running'"; const owner = [workspaceId, messageId, generation, execution.attempts + 1];
  const fail = (code: string, message: string, status: 'failed' | 'queued' = 'failed') => env.CRM_DB!.prepare(`UPDATE ai_chat_executions SET status='${status}',failure_code=?,failure_message=?,updated_at=? WHERE ${own}`).bind(code, message.slice(0, 500), new Date().toISOString(), ...owner).run();
  const assistantId = await assistantMessageId(workspaceId, threadId, messageId);
  const complete = (characters: number, now: string) => env.CRM_DB!.prepare(`UPDATE ai_chat_executions SET status='completed',output_characters=?,failure_code=NULL,failure_message=NULL,completed_at=?,updated_at=? WHERE ${own}`).bind(characters, now, now, ...owner);
  const existing = await env.CRM_DB!.prepare('SELECT LENGTH(content) as characters FROM ai_chat_messages WHERE id=? AND workspace_id=? AND thread_id=?').bind(assistantId, workspaceId, threadId).first<{ characters: number }>();
  if (existing) { await complete(existing.characters, new Date().toISOString()).run(); return new Response(null, { status: 204 }); }
  const thread = await env.CRM_DB!.prepare("SELECT id FROM ai_chat_threads WHERE id=? AND workspace_id=? AND status='active'").bind(threadId, workspaceId).first();
  if (!thread) { await fail('THREAD_UNAVAILABLE', 'AI chat thread not found'); return new Response('AI chat thread not found', { status: 409 }); }
  const history = await env.CRM_DB!.prepare("SELECT role,content FROM ai_chat_messages WHERE workspace_id=? AND thread_id=? AND role IN ('user','assistant') ORDER BY created_at DESC LIMIT 30").bind(workspaceId, threadId).all<{role:string;content:string}>();
  if (!history.results.some((entry) => entry.role === 'user')) { await fail('PROMPT_NOT_FOUND', 'AI chat prompt not found'); return new Response('AI chat prompt not found', { status: 409 }); }
  const messages = [...history.results].reverse().map((entry) => ({ role: entry.role, content: entry.content }));
  let output: unknown;
  try { output = await env.AI.run(aiChatModel(env) as Parameters<Ai['run']>[0], { messages, max_tokens: 1024 } as never) as unknown; }
  // This job is retried automatically: until then the reply is queued, and can be stopped or deleted.
  catch (error) { await fail('PROVIDER_ERROR', error instanceof Error ? error.message : 'AI provider failure', 'queued'); throw error; }
  const content = typeof output === 'string' ? output : String(object(output).response ?? object(output).result ?? '').trim();
  if (!content) { await fail('PROVIDER_ERROR', 'AI provider returned an empty response'); return new Response('AI provider returned an empty response', { status: 502 }); }
  const now = new Date().toISOString();
  // A reply that was stopped while the model worked is not shown.
  const [stored] = await env.CRM_DB!.batch([
    env.CRM_DB!.prepare(`INSERT OR IGNORE INTO ai_chat_messages (id,thread_id,workspace_id,role,content,created_at) SELECT ?,thread_id,workspace_id,'assistant',?,? FROM ai_chat_executions WHERE ${own}`).bind(assistantId, content.slice(0, 100_000), now, ...owner),
    env.CRM_DB!.prepare('UPDATE ai_chat_threads SET updated_at=? WHERE id=? AND workspace_id=?').bind(now, threadId, workspaceId),
    complete(content.length, now),
  ]);
  if (Number(stored.meta?.changes ?? 0) !== 1) return new Response(null, { status: 204 });
  if (env.PUBSUB_DO) {
    const stub = env.PUBSUB_DO.get(env.PUBSUB_DO.idFromName(workspaceId)) as unknown as { publish(channel:string,payload:unknown):Promise<number> };
    await stub.publish(`workspace:${workspaceId}`, { eventId: assistantId, type: 'ai.chat.message', threadId, messageId: assistantId, role: 'assistant', content, createdAt: now });
  }
  return new Response(null, { status: 204 });
}

/** Marks the receipt only when the email actually leaves, so work before it can still be retried. */
async function sendEmail(job: CloudflareTwentyJob, env: Env, effects?: ExternalEffects): Promise<Response> {
  let blocked: unknown = null;
  const send = async (message: never) => { try { await effects?.begin(); } catch (error) { blocked = error; throw error; } return env.CRM_EMAIL!.send(message); };
  const response = await executeEmailDelivery(job, { ...env, CRM_EMAIL: env.CRM_EMAIL && { send } } as unknown as Env);
  if (blocked) throw blocked;
  if (response.ok) await effects?.settled(); // The result is stored, and a rerun reads it.
  return response;
}

async function deleteWorkspace(job: CloudflareTwentyJob, env: Env): Promise<Response> {
  const response = await executeWorkspaceDeletion(job, env);
  if (response.ok) await purgeWorkspaceEventFailures(env, String(object(job.data).workspaceId ?? ''));
  return response;
}

/** Shows an ended, uncertain job on its own row, where a person can check the receiver and retry. */
export async function recordUncertainOutcome(job: CloudflareTwentyJob, env: Env): Promise<void> {
  if (!env.CRM_DB) return;
  const data = object(job.data); const workspaceId = String(data.workspaceId ?? ''); const at = new Date().toISOString();
  const error = 'outcome unknown: the worker stopped during an external request; check the receiver before retrying';
  if (job.jobName === 'webhook.deliver') await env.CRM_DB.prepare("UPDATE webhook_deliveries SET status='failed',last_error=?,updated_at=? WHERE id=? AND workspace_id=? AND status='delivering' AND replay_count=COALESCE(?,replay_count)").bind(error, at, String(data.deliveryId ?? job.id), workspaceId, typeof data.replayCount === 'number' ? data.replayCount : null).run();
  if (job.jobName === 'workflow.run') {
    const runId = String(data.runId ?? job.id); const generation = typeof data.generation === 'number' ? data.generation : 0;
    await env.CRM_DB.batch([
      env.CRM_DB.prepare("UPDATE native_workflow_run_steps SET status='failed',error=?,completed_at=? WHERE run_id=? AND workspace_id=? AND status='running' AND EXISTS(SELECT 1 FROM native_workflow_runs r WHERE r.id=run_id AND r.status='running' AND r.publication_generation=?)").bind(error, at, runId, workspaceId, generation),
      env.CRM_DB.prepare("UPDATE native_workflow_runs SET status='failed',error=?,ended_at=?,updated_at=? WHERE id=? AND workspace_id=? AND status='running' AND publication_generation=?").bind(error, at, at, runId, workspaceId, generation),
    ]);
  }
}

export async function executeNativeJob(job: CloudflareTwentyJob, env: Env, effects?: ExternalEffects): Promise<Response> {
  if (!env.CRM_DB) return new Response('CRM database unavailable', { status: 503, headers: { 'x-twenty-execution-outcome': 'not-started' } });
  if (job.jobName === 'workflow.run') return executeWorkflow(job, env, effects);
  if (job.jobName === 'ai.chat') return executeAiChat(job, env);
  if (job.jobName === 'webhook.deliver') return executeWebhookDelivery(job, env, effects);
  if (job.jobName === 'email.send') return sendEmail(job, env, effects);
  if (job.jobName === 'provider.sync') return executeProviderSync(job, env);
  if (job.jobName === 'calendar.sync') return executeCalendarSync(job, env);
  if (job.jobName === 'workspace.delete') return deleteWorkspace(job, env);
  if (job.jobName === 'corporate.agent.execute') return executeCorporateAgentJob(job, env);
  return new Response(`unsupported native job: ${job.jobName}`, { status: 409 });
}
