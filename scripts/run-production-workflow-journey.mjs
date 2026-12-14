import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

const BASE_URL = (process.env.TWENTY_BASE_URL ?? 'https://crm.initech.example').replace(/\/$/, '');
const TIMEOUT_MS = Number(process.env.TWENTY_WORKFLOW_JOURNEY_TIMEOUT_MS ?? 180_000);
const POLL_MS = Number(process.env.TWENTY_WORKFLOW_JOURNEY_POLL_MS ?? 2_000);
const EVIDENCE_PATH = resolve(process.env.TWENTY_WORKFLOW_JOURNEY_EVIDENCE ?? 'docs/evidence/production-workflow-journey.json');
const nonce = `${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 8)}`;
const email = `workflow-journey-${nonce}@example.invalid`;
const password = `Journey-${crypto.randomUUID()}-Aa1!`;
const workflowName = `Disposable workflow journey ${nonce}`;
const companyName = `Disposable Workflow Company ${nonce}`;
const stepId = crypto.randomUUID();
const startedAt = new Date().toISOString();

let cookie = '';
let workspaceId = '';
let workflowId = '';
let versionId = '';
let runId = '';
let createdCompanyId = '';
let cleanupRequested = false;
let cleanupVerified = false;

const sleep = milliseconds => new Promise(resolvePromise => setTimeout(resolvePromise, milliseconds));

async function requestGraphql(operationName, query, variables = {}, authenticated = true, acceptedStatuses = [200]) {
  const headers = { 'content-type': 'application/json' };
  if (authenticated) {
    assert.ok(cookie && workspaceId, `Authenticated ${operationName} called before signup`);
    headers.cookie = cookie;
    headers['x-workspace-id'] = workspaceId;
  }
  const response = await fetch(`${BASE_URL}/graphql`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ operationName, query, variables }),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await response.text();
  let payload;
  try { payload = text ? JSON.parse(text) : null; } catch { payload = { raw: text.slice(0, 500) }; }
  if (!acceptedStatuses.includes(response.status)) {
    throw new Error(`${operationName} returned ${response.status}: ${JSON.stringify(payload)}`);
  }
  if (response.status === 200 && payload?.errors?.length) {
    throw new Error(`${operationName} failed: ${JSON.stringify(payload.errors)}`);
  }
  return { response, payload };
}

async function waitForRun() {
  const deadline = Date.now() + TIMEOUT_MS;
  let last;
  while (Date.now() < deadline) {
    const { payload } = await requestGraphql(
      'GetWorkflowRun',
      'query GetWorkflowRun($workflowRunId: UUID!) { getWorkflowRun(workflowRunId: $workflowRunId) { id workflowId status output error state } }',
      { workflowRunId: runId },
    );
    last = payload.data.getWorkflowRun;
    if (['COMPLETED', 'FAILED', 'STOPPED'].includes(last.status)) return last;
    await sleep(POLL_MS);
  }
  throw new Error(`Workflow run ${runId} did not finish; last state: ${JSON.stringify(last)}`);
}

async function verifyCompany() {
  const response = await fetch(`${BASE_URL}/api/crm/companies?q=${encodeURIComponent(companyName)}`, {
    headers: { cookie, 'x-workspace-id': workspaceId },
    signal: AbortSignal.timeout(30_000),
  });
  const payload = await response.json();
  assert.equal(response.status, 200, `Company verification returned ${response.status}: ${JSON.stringify(payload)}`);
  const company = payload.data?.find(entry => entry.id === createdCompanyId);
  assert.ok(company, 'Workflow-created company was not visible through the authorized CRM API');
  assert.equal(company.name, companyName);
}

async function cleanup() {
  if (!cookie || !workspaceId) return;
  const { response } = await requestGraphql(
    'DeleteCurrentWorkspace',
    'mutation DeleteCurrentWorkspace($input: DeleteCurrentWorkspaceInput) { deleteCurrentWorkspace(input: $input) { id } }',
    { input: { deleteOrphanedAccount: true } },
  );
  assert.equal(response.status, 200);
  cleanupRequested = true;

  const deadline = Date.now() + TIMEOUT_MS;
  let accountRemoved = false;
  let workspaceRemoved = false;
  while (Date.now() < deadline) {
    const [{ payload }, workspace] = await Promise.all([requestGraphql(
      'CheckUserExists',
      'query CheckUserExists($email: String!) { checkUserExists(email: $email) { exists } }',
      { email },
      false,
    ), requestGraphql(
      'GetPublicWorkspaceDataById',
      'query GetPublicWorkspaceDataById($workspaceId: UUID!) { getPublicWorkspaceDataById(workspaceId: $workspaceId) { id displayName } }',
      { workspaceId },
      false,
    )]);
    accountRemoved = payload.data.checkUserExists.exists === false;
    workspaceRemoved = !workspace.payload.data.getPublicWorkspaceDataById.id;
    if (accountRemoved && workspaceRemoved) { cleanupVerified = true; return; }
    await sleep(POLL_MS);
  }
  throw new Error(`Disposable cleanup did not finish before the deadline (accountRemoved=${accountRemoved}, workspaceRemoved=${workspaceRemoved})`);
}

let journeyError;
let run;
try {
  const signup = await requestGraphql(
    'SignUp',
    'mutation SignUp($email: String!, $password: String!) { signUp(email: $email, password: $password) { availableWorkspaces { availableWorkspacesForSignUp { id displayName loginToken } } } }',
    { email, password },
    false,
  );
  const setCookie = signup.response.headers.get('set-cookie');
  assert.ok(setCookie, 'Signup did not return a session cookie');
  cookie = setCookie.split(';', 1)[0];
  workspaceId = signup.payload.data.signUp.availableWorkspaces.availableWorkspacesForSignUp[0].id;
  assert.match(workspaceId, /^[0-9a-f-]{36}$/i);

  const created = await requestGraphql(
    'CreateCoreWorkflow',
    'mutation CreateCoreWorkflow($input: CreateCoreWorkflowInput!) { createCoreWorkflow(input: $input) { id name status versions { id status } } }',
    { input: { name: workflowName, description: 'Disposable production editor and execution journey' } },
  );
  workflowId = created.payload.data.createCoreWorkflow.id;

  const versions = await requestGraphql(
    'GetCoreWorkflowVersions',
    'query GetCoreWorkflowVersions($workspaceWorkflowId: UUID!) { coreWorkflowVersions(workspaceWorkflowId: $workspaceWorkflowId) { id status } }',
    { workspaceWorkflowId: workflowId },
  );
  versionId = versions.payload.data.coreWorkflowVersions.find(version => version.status === 'DRAFT')?.id;
  assert.ok(versionId, 'Created workflow has no editable draft');

  await requestGraphql(
    'UpdateWorkflowVersionTrigger',
    'mutation UpdateWorkflowVersionTrigger($input: UpdateWorkflowVersionTriggerInput!) { updateWorkflowVersionTrigger(input: $input) { triggerDiff } }',
    { input: { workflowVersionId: versionId, trigger: { type: 'MANUAL', settings: {} } } },
  );
  await requestGraphql(
    'CreateWorkflowVersionStep',
    'mutation CreateWorkflowVersionStep($input: CreateWorkflowVersionStepInput!) { createWorkflowVersionStep(input: $input) { stepsDiff } }',
    { input: { workflowVersionId: versionId, id: stepId, stepType: 'CREATE_RECORD', position: { x: 320, y: 180 }, defaultSettings: { name: 'Create disposable company' } } },
  );
  await requestGraphql(
    'UpdateWorkflowVersionStep',
    'mutation UpdateWorkflowVersionStep($input: UpdateWorkflowVersionStepInput!) { updateWorkflowVersionStep(input: $input) { id type name } }',
    { input: { workflowVersionId: versionId, step: { id: stepId, type: 'CREATE_RECORD', name: 'Create disposable company', config: { objectType: 'company', values: { name: companyName, domain: `journey-${nonce}.example.invalid` } } } } },
  );
  await requestGraphql(
    'CreateWorkflowVersionEdge',
    'mutation CreateWorkflowVersionEdge($input: CreateWorkflowVersionEdgeInput!) { createWorkflowVersionEdge(input: $input) { stepsDiff } }',
    { input: { workflowVersionId: versionId, source: 'trigger', target: stepId } },
  );
  await requestGraphql(
    'UpdateWorkflowVersionPositions',
    'mutation UpdateWorkflowVersionPositions($input: UpdateWorkflowVersionPositionsInput!) { updateWorkflowVersionPositions(input: $input) }',
    { input: { workflowVersionId: versionId, positions: [{ id: stepId, position: { x: 400, y: 220 } }] } },
  );

  const content = await requestGraphql(
    'GetWorkflowVersionContent',
    'query GetWorkflowVersionContent($workflowVersionId: UUID!) { workflowVersionContent(workflowVersionId: $workflowVersionId) { workflowVersionId trigger steps } }',
    { workflowVersionId: versionId },
  );
  assert.equal(content.payload.data.workflowVersionContent.trigger.type, 'MANUAL');
  assert.equal(content.payload.data.workflowVersionContent.steps[0].config.values.name, companyName);
  assert.deepEqual(content.payload.data.workflowVersionContent.steps[0].position, { x: 400, y: 220 });

  const activated = await requestGraphql(
    'ActivateWorkflowVersion',
    'mutation ActivateWorkflowVersion($workflowVersionId: UUID!) { activateWorkflowVersion(workflowVersionId: $workflowVersionId) }',
    { workflowVersionId: versionId },
  );
  assert.equal(activated.payload.data.activateWorkflowVersion, true);

  const immutable = await requestGraphql(
    'UpdateWorkflowVersionStep',
    'mutation UpdateWorkflowVersionStep($input: UpdateWorkflowVersionStepInput!) { updateWorkflowVersionStep(input: $input) { id } }',
    { input: { workflowVersionId: versionId, step: { id: stepId, name: 'Must not mutate active snapshot' } } },
    true,
    [409],
  );
  assert.equal(immutable.payload.errors[0].message, 'Published workflow versions are immutable');

  const started = await requestGraphql(
    'RunWorkflowVersion',
    'mutation RunWorkflowVersion($workflowId: UUID!, $input: RunWorkflowInput) { runWorkflowVersion(workflowId: $workflowId, input: $input) { id status } }',
    { workflowId, input: { workflowId, journeyId: nonce } },
  );
  runId = started.payload.data.runWorkflowVersion.id;
  assert.equal(started.payload.data.runWorkflowVersion.status, 'ENQUEUED');

  run = await waitForRun();
  assert.equal(run.status, 'COMPLETED', `Workflow run failed: ${run.error ?? 'unknown error'}`);
  assert.equal(run.state.stepInfos[stepId].status, 'SUCCESS');
  createdCompanyId = run.state.stepInfos[stepId].result.id;
  assert.ok(createdCompanyId);
  await verifyCompany();

  const history = await requestGraphql(
    'GetWorkflowRuns',
    'query GetWorkflowRuns($workflowId: UUID!, $limit: Int) { getWorkflowRuns(workflowId: $workflowId, limit: $limit) { totalCount nodes { id status } } }',
    { workflowId, limit: 10 },
  );
  assert.equal(history.payload.data.getWorkflowRuns.totalCount, 1);
  assert.equal(history.payload.data.getWorkflowRuns.nodes[0].id, runId);

  const draft = await requestGraphql(
    'CreateDraftFromWorkflowVersion',
    'mutation CreateDraftFromWorkflowVersion($input: CreateDraftFromWorkflowVersionInput!) { createDraftFromWorkflowVersion(input: $input) { id status } }',
    { input: { workflowId, workflowVersionIdToCopy: versionId } },
  );
  assert.equal(draft.payload.data.createDraftFromWorkflowVersion.status, 'DRAFT');
} catch (error) {
  journeyError = error;
} finally {
  try { await cleanup(); }
  catch (cleanupError) {
    if (journeyError) cleanupError.cause = journeyError;
    journeyError = cleanupError;
  }
}

const evidence = {
  schemaVersion: 1,
  journey: 'production-workflow-editor-execution',
  baseUrl: BASE_URL,
  startedAt,
  completedAt: new Date().toISOString(),
  result: journeyError ? 'failed' : 'passed',
  disposable: true,
  cleanup: { requested: cleanupRequested, verifiedAccountRemoved: cleanupVerified },
  editor: { workflowId, publishedVersionId: versionId, trigger: 'MANUAL', stepId, immutablePublishedVersionVerified: Boolean(runId) },
  execution: { runId, finalStatus: run?.status ?? null, createdCompanyId, stepStatus: run?.state?.stepInfos?.[stepId]?.status ?? null },
  failure: journeyError ? { name: journeyError.name, message: journeyError.message } : null,
};

await mkdir(dirname(EVIDENCE_PATH), { recursive: true });
await writeFile(EVIDENCE_PATH, `${JSON.stringify(evidence, null, 2)}\n`, { mode: 0o600 });
console.log(JSON.stringify(evidence, null, 2));
if (journeyError) throw journeyError;
