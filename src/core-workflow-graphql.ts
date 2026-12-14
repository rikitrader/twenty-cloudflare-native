import type { Env } from './types';
import { versionValue } from './crm-workflow-editor';

type Row = Record<string, any>;
const json = (data: unknown, status = 200) => Response.json(data, { status, headers: { 'cache-control': 'no-store' } });
const error = (message: string, status = 400, code = 'BAD_USER_INPUT') => json({ errors: [{ message, extensions: { code } }] }, status);
const parse = (value: unknown, fallback: unknown) => { try { return typeof value === 'string' ? JSON.parse(value) : value ?? fallback; } catch { return fallback; } };
const LIVE = "status NOT IN ('archived','discarded')";

/** Workflow statuses as the UI reads them, derived from the versions: ACTIVE, else DRAFT, else DEACTIVATED. */
function statuses(versions: Row[]): string[] {
  if (versions.some(version => version.status === 'ACTIVE')) return ['ACTIVE', ...(versions.some(version => version.status === 'DRAFT') ? ['DRAFT'] : [])];
  if (versions.some(version => version.status === 'DRAFT')) return ['DRAFT'];
  return versions.length ? ['DEACTIVATED'] : ['DRAFT'];
}
async function versionsOf(env: Env, workspaceId: string, workflowId: string): Promise<Row[]> {
  return (await env.CRM_DB!.prepare("SELECT * FROM native_workflow_versions WHERE workspace_id = ? AND workflow_id = ? AND status != 'ARCHIVED' ORDER BY version DESC").bind(workspaceId, workflowId).all<Row>()).results;
}
async function workflowValue(env: Env, workspaceId: string, row: Row) {
  const versions = await versionsOf(env, workspaceId, row.id);
  const published = versions.find(version => version.status === 'ACTIVE' || version.status === 'DEACTIVATED');
  const nodes = versions.map(versionValue);
  return {
    __typename: 'Workflow', id: row.id, workspaceWorkflowId: row.id, name: row.name, description: row.description ?? null,
    statuses: statuses(versions), lastPublishedVersionId: published?.id ?? null,
    versions: { __typename: 'WorkflowVersionConnection', edges: nodes.map(node => ({ node, cursor: node.id })), totalCount: nodes.length },
    createdAt: row.created_at, updatedAt: row.updated_at, deletedAt: null,
  };
}
const connection = (type: string, nodes: Row[], totalCount: number, offset: number) => ({
  __typename: `${type}Connection`, edges: nodes.map((node, index) => ({ node, cursor: btoa(String(offset + index)) })), totalCount,
  pageInfo: { hasNextPage: offset + nodes.length < totalCount, hasPreviousPage: offset > 0, startCursor: nodes.length ? btoa(String(offset)) : null, endCursor: nodes.length ? btoa(String(offset + nodes.length - 1)) : null },
});
const cursorOffset = (value: unknown) => { if (typeof value !== 'string' || !value) return 0; try { const decoded = Number(atob(value)); return Number.isInteger(decoded) && decoded >= 0 ? decoded + 1 : 0; } catch { return 0; } };
const eqFilter = (filter: unknown, field: string): string | null => { const condition = filter && typeof filter === 'object' ? (filter as Row)[field] : null; return condition && typeof condition === 'object' && typeof condition.eq === 'string' ? condition.eq : null; };

/**
 * Workflows in the frontend's contract: GetCoreWorkflow($workspaceWorkflowId), GetCoreWorkflows,
 * CreateCoreWorkflow($input), DeleteCoreWorkflows({ coreWorkflowIds }), DuplicateWorkflow
 * ({ workflowIdToDuplicate, workflowVersionIdToCopy }), and the record reads the list and editor
 * pages issue (FindMany/FindOne Workflows and WorkflowVersions).
 */
export async function handleCoreWorkflowGraphql(op: string, vars: Row, env: Env, workspaceId: string, role: string, actor: string): Promise<Response | null> {
  if (!/^(?:GetCoreWorkflow|GetCoreWorkflows|CreateCoreWorkflow|DeleteCoreWorkflows|DuplicateWorkflow|FindManyWorkflows|FindOneWorkflow|FindManyWorkflowVersions|FindOneWorkflowVersion|UpdateOneWorkflow|DeleteOneWorkflow|CreateOneWorkflow)$/.test(op)) return null;
  const db = env.CRM_DB!;
  const input: Row = vars.input && typeof vars.input === 'object' ? vars.input : {};
  const findWorkflow = (id: string) => db.prepare(`SELECT * FROM native_workflows WHERE workspace_id = ? AND id = ? AND ${LIVE}`).bind(workspaceId, id).first<Row>();
  if (op === 'GetCoreWorkflow' || op === 'FindOneWorkflow') {
    const id = String(vars.workspaceWorkflowId ?? vars.objectRecordId ?? '');
    const row = await findWorkflow(id);
    const value = row ? await workflowValue(env, workspaceId, row) : null;
    return json({ data: { [op === 'GetCoreWorkflow' ? 'coreWorkflow' : 'workflow']: value } });
  }
  if (op === 'GetCoreWorkflows' || op === 'FindManyWorkflows') {
    const limit = Math.min(100, Math.max(1, Number(vars.first ?? vars.limit ?? 60) || 60)); const offset = cursorOffset(vars.after ?? vars.lastCursor);
    const total = Number((await db.prepare(`SELECT COUNT(*) AS n FROM native_workflows WHERE workspace_id = ? AND ${LIVE}`).bind(workspaceId).first<{ n: number }>())?.n ?? 0);
    const rows = await db.prepare(`SELECT * FROM native_workflows WHERE workspace_id = ? AND ${LIVE} ORDER BY updated_at DESC, id LIMIT ? OFFSET ?`).bind(workspaceId, limit, offset).all<Row>();
    const nodes = await Promise.all(rows.results.map(row => workflowValue(env, workspaceId, row)));
    return json({ data: { [op === 'GetCoreWorkflows' ? 'coreWorkflows' : 'workflows']: connection('Workflow', nodes, total, offset) } });
  }
  if (op === 'FindOneWorkflowVersion') {
    const row = await db.prepare("SELECT v.* FROM native_workflow_versions v JOIN native_workflows w ON w.id = v.workflow_id AND w.workspace_id = v.workspace_id WHERE v.workspace_id = ? AND v.id = ?").bind(workspaceId, String(vars.objectRecordId ?? '')).first<Row>();
    return json({ data: { workflowVersion: row ? versionValue(row) : null } });
  }
  if (op === 'FindManyWorkflowVersions') {
    const workflowId = eqFilter(vars.filter, 'workflowId'); const status = eqFilter(vars.filter, 'status');
    const clauses = ['workspace_id = ?', "status != 'ARCHIVED'"]; const params: unknown[] = [workspaceId];
    if (workflowId) { clauses.push('workflow_id = ?'); params.push(workflowId); }
    if (status) { clauses.push('status = ?'); params.push(status); }
    const limit = Math.min(100, Math.max(1, Number(vars.limit ?? vars.first ?? 60) || 60)); const offset = cursorOffset(vars.lastCursor ?? vars.after);
    const total = Number((await db.prepare(`SELECT COUNT(*) AS n FROM native_workflow_versions WHERE ${clauses.join(' AND ')}`).bind(...params).first<{ n: number }>())?.n ?? 0);
    const rows = await db.prepare(`SELECT * FROM native_workflow_versions WHERE ${clauses.join(' AND ')} ORDER BY version DESC LIMIT ? OFFSET ?`).bind(...params, limit, offset).all<Row>();
    return json({ data: { workflowVersions: connection('WorkflowVersion', rows.results.map(versionValue), total, offset) } });
  }
  if (!['owner', 'admin'].includes(role)) return error('admin access required', 403, 'FORBIDDEN');
  const now = new Date().toISOString();
  // The Workflows index "New" button creates through the generic record mutation; it may pick the id.
  if (op === 'CreateCoreWorkflow' || op === 'CreateOneWorkflow') {
    const requestedId = op === 'CreateOneWorkflow' && typeof input.id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(input.id) ? input.id : null;
    if (requestedId && await db.prepare('SELECT 1 FROM native_workflows WHERE id = ?').bind(requestedId).first()) return error('Workflow id already exists', 409, 'CONFLICT');
    const id = requestedId ?? crypto.randomUUID(); const name = typeof input.name === 'string' && input.name.trim() ? input.name.trim().slice(0, 160) : 'Untitled workflow';
    await db.batch([
      db.prepare("INSERT INTO native_workflows (id, workspace_id, name, description, status, definition_json, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, 'draft', '{}', ?, ?, ?)").bind(id, workspaceId, name, typeof input.description === 'string' ? input.description.slice(0, 1000) : null, actor, now, now),
      db.prepare("INSERT INTO native_workflow_versions (id, workflow_id, workspace_id, version, status, trigger_json, steps_json, edges_json, created_by, created_at, updated_at) VALUES (?, ?, ?, 1, 'DRAFT', NULL, '[]', '[]', ?, ?, ?)").bind(crypto.randomUUID(), id, workspaceId, actor, now, now),
    ]);
    return json({ data: { [op === 'CreateOneWorkflow' ? 'createWorkflow' : 'createCoreWorkflow']: await workflowValue(env, workspaceId, (await findWorkflow(id))!) } });
  }
  // The workflow index page renames inline and deletes through the generic record mutations.
  if (op === 'UpdateOneWorkflow' || op === 'DeleteOneWorkflow') {
    const id = String(vars.idToUpdate ?? vars.idToDelete ?? '');
    if (!(await findWorkflow(id))) return error('Workflow not found', 404, 'NOT_FOUND');
    const record: Row = vars.input && typeof vars.input === 'object' ? vars.input : {};
    if (op === 'UpdateOneWorkflow') {
      const name = typeof record.name === 'string' && record.name.trim() ? record.name.trim().slice(0, 160) : null;
      const description = typeof record.description === 'string' ? record.description.slice(0, 1000) : null;
      await db.prepare('UPDATE native_workflows SET name = COALESCE(?, name), description = COALESCE(?, description), updated_at = ? WHERE workspace_id = ? AND id = ?').bind(name, description, now, workspaceId, id).run();
      return json({ data: { updateWorkflow: await workflowValue(env, workspaceId, (await findWorkflow(id))!) } });
    }
    const value = await workflowValue(env, workspaceId, (await findWorkflow(id))!);
    await db.batch([
      db.prepare("UPDATE native_workflows SET status = 'archived', updated_at = ? WHERE workspace_id = ? AND id = ?").bind(now, workspaceId, id),
      db.prepare("UPDATE native_workflow_versions SET status = 'ARCHIVED', updated_at = ? WHERE workspace_id = ? AND workflow_id = ?").bind(now, workspaceId, id),
    ]);
    return json({ data: { deleteWorkflow: { ...value, deletedAt: now } } });
  }
  if (op === 'DeleteCoreWorkflows') {
    // The frontend sends input.coreWorkflowIds; older internal callers pass a single workflowId.
    const requested: unknown[] = Array.isArray(input.coreWorkflowIds) ? input.coreWorkflowIds : [vars.workflowId ?? input.workflowId];
    const ids = [...new Set(requested.filter((id: unknown): id is string => typeof id === 'string' && id.length > 0))].slice(0, 200);
    if (!ids.length) return error('coreWorkflowIds is required');
    const deleted: Row[] = [];
    for (const id of ids) {
      if (!(await findWorkflow(id))) continue;
      await db.batch([
        db.prepare("UPDATE native_workflows SET status = 'archived', updated_at = ? WHERE workspace_id = ? AND id = ?").bind(now, workspaceId, id),
        db.prepare("UPDATE native_workflow_versions SET status = 'ARCHIVED', updated_at = ? WHERE workspace_id = ? AND workflow_id = ?").bind(now, workspaceId, id),
      ]);
      deleted.push({ __typename: 'Workflow', id, workspaceWorkflowId: id });
    }
    return json({ data: { deleteCoreWorkflows: deleted } });
  }
  // DuplicateWorkflow: a new draft workflow whose first version copies the chosen version.
  const original = await findWorkflow(String(input.workflowIdToDuplicate ?? ''));
  const source = original ? await db.prepare('SELECT * FROM native_workflow_versions WHERE workspace_id = ? AND workflow_id = ? AND id = ?').bind(workspaceId, original.id, String(input.workflowVersionIdToCopy ?? '')).first<Row>() : null;
  if (!original || !source) return error('workflow version to copy not found', 404, 'NOT_FOUND');
  const id = crypto.randomUUID(); const versionId = crypto.randomUUID();
  // Step ids are re-keyed so the copy shares no identifiers with the original's run history.
  const steps = parse(source.steps_json, []) as Row[]; const remap = new Map(steps.map(step => [String(step.id), crypto.randomUUID()]));
  const rekey = (value: unknown) => typeof value === 'string' && remap.has(value) ? remap.get(value)! : value;
  const copiedSteps = steps.map(step => ({ ...step, id: rekey(step.id), nextStepIds: Array.isArray(step.nextStepIds) ? step.nextStepIds.map(rekey) : step.nextStepIds }));
  const copiedEdges = (parse(source.edges_json, []) as Row[]).map(edge => ({ ...edge, source: rekey(edge.source), target: rekey(edge.target) }));
  const trigger = parse(source.trigger_json, null) as Row | null;
  const copiedTrigger = trigger && Array.isArray(trigger.nextStepIds) ? { ...trigger, nextStepIds: trigger.nextStepIds.map(rekey) } : trigger;
  await db.batch([
    db.prepare("INSERT INTO native_workflows (id, workspace_id, name, description, status, definition_json, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, 'draft', '{}', ?, ?, ?)").bind(id, workspaceId, `${original.name} (copy)`.slice(0, 160), original.description ?? null, actor, now, now),
    db.prepare("INSERT INTO native_workflow_versions (id, workflow_id, workspace_id, version, status, trigger_json, steps_json, edges_json, created_by, created_at, updated_at) VALUES (?, ?, ?, 1, 'DRAFT', ?, ?, ?, ?, ?, ?)").bind(versionId, id, workspaceId, copiedTrigger == null ? null : JSON.stringify(copiedTrigger), JSON.stringify(copiedSteps), JSON.stringify(copiedEdges), actor, now, now),
  ]);
  const version = await db.prepare('SELECT * FROM native_workflow_versions WHERE workspace_id = ? AND id = ?').bind(workspaceId, versionId).first<Row>();
  return json({ data: { duplicateWorkflow: { ...versionValue(version!), name: `${original.name} (copy)`.slice(0, 160) } } });
}
