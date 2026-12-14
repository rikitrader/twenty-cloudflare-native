import { validateWebhookDestination } from './outbound-webhooks';
import { publicationLease, publishWorkflowRun } from './queue-publication';
import type { Env } from './types';

type Vars = Record<string, unknown>;
type Actor = { subject: string; role: string };
type Run = {
  id: string;
  generation: number;
  workflowId: string;
  workflowVersionId?: string | null;
  status: string;
  definition: string | null;
  input: string;
  output?: string | null;
  error: string | null;
  createdBy?: string;
  createdAt?: string;
  updatedAt?: string;
  startedAt?: string | null;
  endedAt?: string | null;
};
type RunStep = { stepId: string; status: string; output: string | null; error: string | null; startedAt: string; completedAt: string | null; attempt: number };
const supported = new Set(['GetWorkflowRun', 'GetWorkflowRuns', 'FindManyWorkflowRuns', 'FindOneWorkflowRun', 'RunWorkflowVersion', 'RetryWorkflowRun', 'StopWorkflowRun', 'SubmitFormStep', 'TestHttpRequest', 'UpdateWorkflowRunStep', 'ExecuteOneLogicFunction']);
const obj = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const input = (vars: Vars) => obj(vars.input);
const admin = (role: string) => role === 'owner' || role === 'admin';
const error = (message: string, status = 400, code = status === 403 ? 'FORBIDDEN' : 'BAD_USER_INPUT') => Response.json({ errors: [{ message, extensions: { code } }] }, { status });
const publicStatus = (status: string) => ({ queued: 'ENQUEUED', running: 'RUNNING', waiting: 'RUNNING', completed: 'COMPLETED', failed: 'FAILED', stopping: 'STOPPING', stopped: 'STOPPED', cancelled: 'STOPPED' } as Record<string, string>)[status] ?? status.toUpperCase();
const publicStepStatus = (status: string) => ({ queued: 'PENDING', running: 'RUNNING', waiting: 'RUNNING', completed: 'SUCCESS', failed: 'FAILED', skipped: 'SKIPPED', stopped: 'STOPPED' } as Record<string, string>)[status] ?? status.toUpperCase();

async function getRun(env: Env, workspaceId: string, id: string): Promise<Run | null> {
  return env.CRM_DB!.prepare('SELECT id,publication_generation as generation,workflow_id as workflowId,workflow_version_id as workflowVersionId,status,definition_json as definition,input_json as input,output_json as output,error,created_by as createdBy,created_at as createdAt,updated_at as updatedAt,started_at as startedAt,ended_at as endedAt FROM native_workflow_runs WHERE workspace_id=? AND id=?').bind(workspaceId, id).first<Run>();
}

const parseJson = (value: string | null | undefined): unknown => {
  if (!value) return null;
  try { return JSON.parse(value); } catch { return null; }
};

// The run widget parses state strictly: { flow: { trigger, steps }, stepInfos: { [stepId]: { status } } },
// with every step present; a run without a trigger has no state.
function runState(run: Run, rows: RunStep[]): Record<string, unknown> | null {
  const definition = obj(parseJson(run.definition));
  const trigger = obj(definition.trigger);
  if (!trigger.type) return null;
  const flowSteps = Array.isArray(definition.steps) ? definition.steps.filter(step => typeof obj(step).id === 'string') : [];
  const byId = new Map(rows.map(row => [row.stepId, row]));
  const stepInfos: Record<string, unknown> = { trigger: { status: 'SUCCESS', result: parseJson(run.input) ?? {} } };
  for (const step of flowSteps) {
    const row = byId.get(String(obj(step).id));
    stepInfos[String(obj(step).id)] = row ? { status: publicStepStatus(row.status), result: parseJson(row.output) ?? undefined, ...(row.error ? { error: row.error } : {}) } : { status: 'NOT_STARTED' };
  }
  return { flow: { trigger, steps: flowSteps }, stepInfos };
}

async function publicRun(env: Env, workspaceId: string, run: Run): Promise<Record<string, unknown>> {
  const steps = await env.CRM_DB!.prepare('SELECT step_id as stepId,status,output_json as output,error,started_at as startedAt,completed_at as completedAt,attempt FROM native_workflow_run_steps WHERE workspace_id=? AND run_id=? ORDER BY started_at,step_id').bind(workspaceId, run.id).all<RunStep>();
  return {
    __typename: 'WorkflowRun',
    id: run.id,
    name: `Run ${String(run.createdAt ?? '').slice(0, 16).replace('T', ' ')}`.trim(),
    workflowId: run.workflowId,
    workflowVersionId: run.workflowVersionId ?? null,
    status: publicStatus(run.status),
    input: parseJson(run.input),
    output: parseJson(run.output),
    state: runState(run, steps.results),
    error: run.error,
    deletedAt: null,
    createdBy: run.createdBy,
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
    enqueuedAt: run.createdAt ?? null,
    startedAt: run.startedAt ?? null,
    endedAt: run.endedAt ?? null,
  };
}

async function readRuns(op: string, vars: Vars, env: Env, workspaceId: string): Promise<Response> {
  const raw = input(vars);
  const runId = String(vars.workflowRunId ?? vars.objectRecordId ?? vars.id ?? raw.workflowRunId ?? raw.id ?? '');
  if (op === 'GetWorkflowRun' || op === 'FindOneWorkflowRun') {
    const run = runId ? await getRun(env, workspaceId, runId) : null;
    if (!run) return error('Workflow run not found', 404, 'NOT_FOUND');
    const value = await publicRun(env, workspaceId, run);
    return Response.json({ data: { getWorkflowRun: value, workflowRun: value } });
  }
  // The client watches a just-started run with filter { id: { eq } }; answer exactly that run.
  const idFilter = obj(obj(vars.filter).id);
  const ids = typeof idFilter.eq === 'string' ? [idFilter.eq] : Array.isArray(idFilter.in) ? idFilter.in.filter((id): id is string => typeof id === 'string').slice(0, 200) : null;
  if (ids) {
    const found = (await Promise.all(ids.map(id => getRun(env, workspaceId, id)))).filter((run): run is Run => !!run);
    const values = await Promise.all(found.map(run => publicRun(env, workspaceId, run)));
    const connection = { __typename: 'WorkflowRunConnection', edges: values.map(node => ({ __typename: 'WorkflowRunEdge', node })), nodes: values, totalCount: values.length, pageInfo: { __typename: 'PageInfo', hasNextPage: false, hasPreviousPage: false, startCursor: null, endCursor: null } };
    return Response.json({ data: { getWorkflowRuns: connection, findManyWorkflowRuns: connection, workflowRuns: connection } });
  }
  const workflowId = String(vars.workflowId ?? raw.workflowId ?? '');
  const requestedLimit = Number(vars.limit ?? raw.limit ?? 50);
  const limit = Number.isFinite(requestedLimit) ? Math.max(1, Math.min(200, Math.trunc(requestedLimit))) : 50;
  const rows = workflowId
    ? await env.CRM_DB!.prepare('SELECT id,workflow_id as workflowId,workflow_version_id as workflowVersionId,status,definition_json as definition,input_json as input,output_json as output,error,created_by as createdBy,created_at as createdAt,updated_at as updatedAt,started_at as startedAt,ended_at as endedAt FROM native_workflow_runs WHERE workspace_id=? AND workflow_id=? ORDER BY created_at DESC LIMIT ?').bind(workspaceId, workflowId, limit).all<Run>()
    : await env.CRM_DB!.prepare('SELECT id,workflow_id as workflowId,workflow_version_id as workflowVersionId,status,definition_json as definition,input_json as input,output_json as output,error,created_by as createdBy,created_at as createdAt,updated_at as updatedAt,started_at as startedAt,ended_at as endedAt FROM native_workflow_runs WHERE workspace_id=? ORDER BY created_at DESC LIMIT ?').bind(workspaceId, limit).all<Run>();
  const count = workflowId
    ? await env.CRM_DB!.prepare('SELECT COUNT(*) as value FROM native_workflow_runs WHERE workspace_id=? AND workflow_id=?').bind(workspaceId, workflowId).first<{ value: number }>()
    : await env.CRM_DB!.prepare('SELECT COUNT(*) as value FROM native_workflow_runs WHERE workspace_id=?').bind(workspaceId).first<{ value: number }>();
  const values = await Promise.all(rows.results.map(run => publicRun(env, workspaceId, run)));
  const connection = { __typename: 'WorkflowRunConnection', edges: values.map(node => ({ __typename: 'WorkflowRunEdge', node })), nodes: values, totalCount: Number(count?.value ?? 0) };
  return Response.json({ data: { getWorkflowRuns: connection, findManyWorkflowRuns: connection, workflowRuns: connection } });
}

/** Publishes a run whose new generation is already saved. A refused send is finished by the reconciler,
 * so it is not reported as a failure: that would invite the person to start the work twice. */
async function publishRun(env: Env, run: Pick<Run, 'id' | 'workflowId'>, workspaceId: string, actorSubject: string, generation: number, now: Date): Promise<void> {
  try { await publishWorkflowRun(env, { id: run.id, workflowId: run.workflowId, workspaceId, actorSubject, createdAt: now.toISOString(), generation }, now); }
  catch (cause) { console.error('workflow run publication failed', run.id, cause instanceof Error ? cause.message : String(cause)); }
}

/** Test/Run from the editor: runs the given version (a draft only for workflow admins) under the
 * run id the client already put in its cache. */
async function runVersion(vars: Vars, env: Env, workspaceId: string, actor: Actor): Promise<Response> {
  const raw = input(vars);
  const versionId = typeof raw.workflowVersionId === 'string' ? raw.workflowVersionId : '';
  if (!versionId) return error('workflowVersionId is required');
  const version = await env.CRM_DB!.prepare("SELECT v.id,v.workflow_id as workflowId,v.status,json_object('trigger',json(v.trigger_json),'steps',json(v.steps_json),'edges',json(v.edges_json)) as definition FROM native_workflow_versions v JOIN native_workflows w ON w.id=v.workflow_id AND w.workspace_id=v.workspace_id WHERE v.workspace_id=? AND v.id=?").bind(workspaceId, versionId).first<{ id: string; workflowId: string; status: string; definition: string }>();
  if (!version || version.status === 'ARCHIVED') return error('Workflow version not found', 404, 'NOT_FOUND');
  if (version.status !== 'ACTIVE' && !admin(actor.role)) return error('Workflow administrator required', 403);
  const requested = typeof raw.workflowRunId === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(raw.workflowRunId) ? raw.workflowRunId : null;
  if (requested && await getRun(env, workspaceId, requested)) return error('Workflow run already exists', 409);
  const runId = requested ?? crypto.randomUUID(); const started = new Date(); const now = started.toISOString();
  await env.CRM_DB!.prepare("INSERT INTO native_workflow_runs (id,workflow_id,workspace_id,status,input_json,created_by,created_at,updated_at,workflow_version_id,definition_json,publication_state,publication_lease_until) VALUES (?,?,?,'queued',?,?,?,?,?,?,'pending',?)")
    .bind(runId, version.workflowId, workspaceId, JSON.stringify(obj(raw.payload)), actor.subject, now, now, version.id, version.definition, publicationLease(started)).run();
  await publishRun(env, { id: runId, workflowId: version.workflowId }, workspaceId, actor.subject, 0, started);
  return Response.json({ data: { runWorkflowVersion: { __typename: 'RunWorkflowVersionOutput', workflowRunId: runId } } });
}

async function workflowControl(op: string, vars: Vars, env: Env, workspaceId: string, actor: Actor): Promise<Response> {
  if (!admin(actor.role)) return error('Workflow administrator required', 403);
  const runId = String(vars.workflowRunId ?? input(vars).workflowRunId ?? '');
  const run = runId ? await getRun(env, workspaceId, runId) : null;
  if (!run) return error('Workflow run not found', 404, 'NOT_FOUND');
  const started = new Date(); const now = started.toISOString();
  if (op === 'StopWorkflowRun') {
    if (!['queued', 'running', 'waiting', 'stopping'].includes(run.status)) return Response.json({ data: { stopWorkflowRun: { __typename: 'WorkflowRun', id: run.id, status: publicStatus(run.status) } } });
    const changed = await env.CRM_DB!.prepare("UPDATE native_workflow_runs SET status='stopped',stop_requested_at=?,ended_at=?,updated_at=? WHERE workspace_id=? AND id=? AND status IN ('queued','running','waiting','stopping')").bind(now, now, now, workspaceId, run.id).run();
    if (Number(changed.meta?.changes ?? 0) !== 1) return error('Workflow run changed concurrently', 409, 'CONFLICT');
    return Response.json({ data: { stopWorkflowRun: { __typename: 'WorkflowRun', id: run.id, status: 'STOPPED' } } });
  }
  if (run.status !== 'failed') return Response.json({ data: { retryWorkflowRun: { __typename: 'WorkflowRun', id: run.id, status: publicStatus(run.status) } } });
  if (!env.JOBS_QUEUE) return error('Workflow queue is unavailable', 503, 'QUEUE_UNAVAILABLE');
  const generation = run.generation + 1;
  const [changed] = await env.CRM_DB!.batch([
    env.CRM_DB!.prepare("UPDATE native_workflow_runs SET status='queued',error=NULL,ended_at=NULL,stop_requested_at=NULL,updated_at=?,publication_generation=?,publication_state='pending',publication_lease_until=? WHERE workspace_id=? AND id=? AND status='failed' AND publication_generation=?").bind(now, generation, publicationLease(started), workspaceId, run.id, run.generation),
    env.CRM_DB!.prepare("UPDATE native_workflow_run_steps SET attempt=attempt+1,completed_at=NULL WHERE workspace_id=? AND run_id=? AND status='failed' AND EXISTS(SELECT 1 FROM native_workflow_runs r WHERE r.workspace_id=? AND r.id=? AND r.status='queued' AND r.publication_generation=?)").bind(workspaceId, run.id, workspaceId, run.id, generation),
  ]);
  if (Number(changed.meta?.changes ?? 0) !== 1) return error('Workflow run changed concurrently', 409, 'CONFLICT');
  await publishRun(env, run, workspaceId, actor.subject, generation, started);
  return Response.json({ data: { retryWorkflowRun: { __typename: 'WorkflowRun', id: run.id, status: 'ENQUEUED' } } });
}

async function submitForm(vars: Vars, env: Env, workspaceId: string, actor: Actor): Promise<Response> {
  const raw = input(vars); const runId = String(raw.workflowRunId ?? ''); const stepId = String(raw.stepId ?? '');
  if (!runId || !stepId || raw.response === undefined || !obj(raw.response)) return error('workflowRunId, stepId, and an object response are required');
  const run = await getRun(env, workspaceId, runId); if (!run) return error('Workflow run not found', 404, 'NOT_FOUND');
  if (run.status !== 'waiting') return error('Workflow run is not waiting for a form response', 409, 'INVALID_RUN_STATE');
  const step = await env.CRM_DB!.prepare("SELECT status FROM native_workflow_run_steps WHERE workspace_id=? AND run_id=? AND step_id=?").bind(workspaceId, runId, stepId).first<{ status: string }>();
  if (!step || step.status !== 'waiting') return error('Workflow form step is not waiting for a response', 409, 'INVALID_STEP_STATE');
  const started = new Date(); const now = started.toISOString(); const generation = run.generation + 1;
  // The answer and the run's new generation are saved together: neither can exist without the other.
  const [requeued, answered] = await env.CRM_DB!.batch([
    env.CRM_DB!.prepare("UPDATE native_workflow_runs SET status='queued',updated_at=?,publication_generation=?,publication_state='pending',publication_lease_until=? WHERE workspace_id=? AND id=? AND status='waiting' AND publication_generation=? AND EXISTS(SELECT 1 FROM native_workflow_run_steps s WHERE s.workspace_id=? AND s.run_id=? AND s.step_id=? AND s.status='waiting')").bind(now, generation, publicationLease(started), workspaceId, runId, run.generation, workspaceId, runId, stepId),
    env.CRM_DB!.prepare("UPDATE native_workflow_run_steps SET status='completed',output_json=?,completed_at=? WHERE workspace_id=? AND run_id=? AND step_id=? AND status='waiting' AND EXISTS(SELECT 1 FROM native_workflow_runs r WHERE r.workspace_id=? AND r.id=? AND r.status='queued' AND r.publication_generation=?)").bind(JSON.stringify(raw.response), now, workspaceId, runId, stepId, workspaceId, runId, generation),
  ]);
  if (Number(requeued.meta?.changes ?? 0) !== 1 || Number(answered.meta?.changes ?? 0) !== 1) return error('Workflow form response was already submitted', 409, 'REPLAYED_RESPONSE');
  await publishRun(env, run, workspaceId, actor.subject, generation, started);
  return Response.json({ data: { submitFormStep: true } });
}

async function testHttp(vars: Vars, env: Env, actor: Actor): Promise<Response> {
  if (!admin(actor.role)) return error('Workflow administrator required', 403);
  const raw = input(vars); const url = String(raw.url ?? ''); const method = String(raw.method ?? 'GET').toUpperCase();
  if (!validateWebhookDestination(url, env) || !['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) return error('HTTP request destination or method is not allowed', 400, 'INVALID_DESTINATION');
  const suppliedHeaders = obj(raw.headers); const headers = new Headers();
  for (const [name, value] of Object.entries(suppliedHeaders)) {
    if (!/^[A-Za-z0-9-]{1,80}$/.test(name) || /^(host|authorization|cookie|proxy-|cf-|x-forwarded-)/i.test(name) || typeof value !== 'string' || value.length > 4000) continue;
    headers.set(name, value);
  }
  let body: string | undefined;
  if (!['GET', 'DELETE'].includes(method) && raw.body !== undefined) { body = typeof raw.body === 'string' ? raw.body : JSON.stringify(raw.body); if (body.length > 100_000) return error('HTTP request body is too large', 413, 'PAYLOAD_TOO_LARGE'); }
  const started = Date.now();
  try {
    const response = await fetch(url, { method, headers, body, redirect: 'manual', signal: AbortSignal.timeout(10_000) });
    const responseText = (await response.text()).slice(0, 1_000_000); let result: unknown = responseText;
    try { result = JSON.parse(responseText); } catch { /* keep text */ }
    return Response.json({ data: { testHttpRequest: { success: response.ok, message: response.ok ? 'Request completed' : `HTTP ${response.status}`, result, error: response.ok ? null : { code: 'HTTP_ERROR' }, status: response.status, statusText: response.statusText, headers: Object.fromEntries(response.headers), duration: Date.now() - started } } });
  } catch (cause) {
    return Response.json({ data: { testHttpRequest: { success: false, message: 'Request failed', result: null, error: { code: 'REQUEST_FAILED', message: String(cause).slice(0, 300) }, status: null, statusText: null, headers: null, duration: Date.now() - started } } });
  }
}

async function updateRunStep(vars: Vars, env: Env, workspaceId: string, actor: Actor): Promise<Response> {
  if (!admin(actor.role)) return error('Workflow administrator required', 403);
  const raw = input(vars); const runId = String(raw.workflowRunId ?? ''); const replacement = obj(raw.step); const stepId = String(replacement.id ?? '');
  if (!runId || !stepId) return error('workflowRunId and a valid step are required');
  const run = await getRun(env, workspaceId, runId); if (!run) return error('Workflow run not found', 404, 'NOT_FOUND');
  if (['completed', 'stopped', 'cancelled'].includes(run.status)) return error('Completed or stopped workflow runs are immutable', 409, 'INVALID_RUN_STATE');
  const definition = obj(JSON.parse(run.definition ?? '{}')); const steps = Array.isArray(definition.steps) ? definition.steps.map(obj) : [];
  const index = steps.findIndex(step => step.id === stepId); if (index < 0) return error('Workflow step not found', 404, 'NOT_FOUND');
  steps[index] = { ...steps[index], ...replacement, id: stepId }; definition.steps = steps;
  await env.CRM_DB!.prepare('UPDATE native_workflow_runs SET definition_json=?,updated_at=? WHERE workspace_id=? AND id=?').bind(JSON.stringify(definition), new Date().toISOString(), workspaceId, runId).run();
  return Response.json({ data: { updateWorkflowRunStep: steps[index] } });
}

async function executeLogic(vars: Vars, env: Env, workspaceId: string, actor: Actor): Promise<Response> {
  if (!admin(actor.role)) return error('Workflow administrator required', 403);
  if (!env.LOGIC_DISPATCH) return error('Workers for Platforms logic dispatch is not configured', 503, 'PROVIDER_NOT_CONFIGURED');
  const raw = input(vars); const id = String(raw.id ?? '');
  const resource = id ? await env.CRM_DB!.prepare("SELECT config_json as config FROM native_automation_resources WHERE workspace_id=? AND id=? AND kind='logic_function' AND status='active'").bind(workspaceId, id).first<{ config: string }>() : null;
  if (!resource) return error('Logic function not found', 404, 'NOT_FOUND');
  let config: Record<string, unknown>; try { config = obj(JSON.parse(resource.config)); } catch { return error('Logic function configuration is invalid', 409, 'INVALID_CONFIGURATION'); }
  const dispatchName = String(config.dispatchName ?? ''); if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(dispatchName)) return error('Logic function has not been deployed to the dispatch namespace', 503, 'PROVIDER_NOT_CONFIGURED');
  const started = Date.now();
  try {
    const worker = env.LOGIC_DISPATCH.get(dispatchName, {}, { limits: { cpuMs: 50, subRequests: 10 } });
    const response = await worker.fetch(new Request('https://logic.internal/execute', { method: 'POST', headers: { 'content-type': 'application/json', 'x-workspace-id': workspaceId, 'x-actor-subject': actor.subject }, body: JSON.stringify({ payload: raw.payload ?? {} }), signal: AbortSignal.timeout(30_000) }));
    const text = (await response.text()).slice(0, 1_000_000); let data: unknown = text; try { data = JSON.parse(text); } catch { /* keep text */ }
    return Response.json({ data: { executeOneLogicFunction: { data: response.ok ? data : null, logs: [], duration: Date.now() - started, status: response.ok ? 'SUCCESS' : 'ERROR', error: response.ok ? null : { status: response.status, body: data } } } });
  } catch (cause) {
    return Response.json({ data: { executeOneLogicFunction: { data: null, logs: [], duration: Date.now() - started, status: 'ERROR', error: { message: String(cause).slice(0, 300) } } } });
  }
}

export async function workflowRuntime(op: string, vars: Vars, env: Env, workspaceId: string, actor: Actor): Promise<Response | null> {
  if (!supported.has(op)) return null;
  if (op === 'RunWorkflowVersion') return runVersion(vars, env, workspaceId, actor);
  if (op === 'GetWorkflowRun' || op === 'GetWorkflowRuns' || op === 'FindManyWorkflowRuns' || op === 'FindOneWorkflowRun') {
    if (!admin(actor.role)) return error('Workflow administrator required', 403);
    return readRuns(op, vars, env, workspaceId);
  }
  if (op === 'RetryWorkflowRun' || op === 'StopWorkflowRun') return workflowControl(op, vars, env, workspaceId, actor);
  if (op === 'SubmitFormStep') return submitForm(vars, env, workspaceId, actor);
  if (op === 'TestHttpRequest') return testHttp(vars, env, actor);
  if (op === 'UpdateWorkflowRunStep') return updateRunStep(vars, env, workspaceId, actor);
  return executeLogic(vars, env, workspaceId, actor);
}
