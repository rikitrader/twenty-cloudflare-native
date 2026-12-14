import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { handleGraphql } from '../src/graphql-compat';
import { executionOrder } from '../src/native-job-executor';
import { crmHarness } from './helpers/crm-harness';

// Codex P1 #7: the workflow editor could not open a workflow. Driven with the bundle's shapes:
// CreateCoreWorkflow({ input: {} }) → createCoreWorkflow.workspaceWorkflowId, GetCoreWorkflow($workspaceWorkflowId),
// DeleteCoreWorkflows({ input: { coreWorkflowIds } }), DuplicateWorkflow({ input: { workflowIdToDuplicate, workflowVersionIdToCopy } }).
type Harness = ReturnType<typeof crmHarness>;
let h: Harness;
beforeEach(() => { h = crmHarness(); });
afterEach(() => h.db.close());
const gql = async (operationName: string, root: string, variables: Record<string, unknown>, role = 'owner') => {
  const response = (await handleGraphql(new Request('https://crm.example.test/graphql', { method: 'POST', headers: h.headers(role), body: JSON.stringify({ operationName, variables, query: `${/^(Get|Find)/.test(operationName) ? 'query' : 'mutation'} ${operationName} { ${root} { id } }` }) }), h.env))!;
  const body = await response.json() as Record<string, any>;
  return { status: response.status, body, data: body.data?.[root] };
};

describe('workflows', () => {
  it('creates a workflow the editor can open, list and load versions for', async () => {
    const created = await gql('CreateCoreWorkflow', 'createCoreWorkflow', { input: {} });
    expect(created.status, JSON.stringify(created.body)).toBe(200);
    const workflowId = created.data.workspaceWorkflowId as string;
    expect(created.data).toMatchObject({ id: workflowId, name: 'Untitled workflow', statuses: ['DRAFT'] });
    const opened = await gql('GetCoreWorkflow', 'coreWorkflow', { workspaceWorkflowId: workflowId });
    expect(opened.status, JSON.stringify(opened.body)).toBe(200);
    expect(opened.data).toMatchObject({ id: workflowId, statuses: ['DRAFT'], lastPublishedVersionId: null });
    const record = await gql('FindOneWorkflow', 'workflow', { objectRecordId: workflowId });
    expect(record.data.versions.edges).toHaveLength(1);
    const versions = await gql('FindManyWorkflowVersions', 'workflowVersions', { filter: { workflowId: { eq: workflowId } }, limit: 10 });
    expect(versions.data.edges.map((edge: any) => edge.node.status)).toEqual(['DRAFT']);
    const listed = await gql('GetCoreWorkflows', 'coreWorkflows', { first: 20 });
    expect(listed.data.edges.map((edge: any) => edge.node.id)).toEqual([workflowId]);
    expect((await gql('FindManyWorkflows', 'workflows', { limit: 20 })).data.totalCount).toBe(1);
  });

  it('duplicates a version with re-keyed steps and edges, then deletes by coreWorkflowIds', async () => {
    const workflowId = (await gql('CreateCoreWorkflow', 'createCoreWorkflow', { input: {} })).data.workspaceWorkflowId;
    const versionId = (await gql('FindManyWorkflowVersions', 'workflowVersions', { filter: { workflowId: { eq: workflowId } } })).data.edges[0].node.id;
    const stepA = await gql('CreateWorkflowVersionStep', 'createWorkflowVersionStep', { input: { workflowVersionId: versionId, stepType: 'HTTP_REQUEST', parentStepId: 'trigger', id: 'step-a' } }); expect(stepA.status, JSON.stringify(stepA.body)).toBe(200);
    expect((await gql('CreateWorkflowVersionStep', 'createWorkflowVersionStep', { input: { workflowVersionId: versionId, stepType: 'CODE', parentStepId: 'step-a', id: 'step-b' } })).status).toBe(200);
    const duplicated = await gql('DuplicateWorkflow', 'duplicateWorkflow', { input: { workflowIdToDuplicate: workflowId, workflowVersionIdToCopy: versionId } });
    expect(duplicated.status, JSON.stringify(duplicated.body)).toBe(200);
    expect(duplicated.data.workflowId).not.toBe(workflowId);
    expect(duplicated.data.steps.map((step: any) => step.type)).toEqual(['HTTP_REQUEST', 'CODE']);
    const [a, b] = duplicated.data.steps.map((step: any) => step.id);
    expect([a, b]).not.toContain('step-a');
    const copy = await gql('FindOneWorkflowVersion', 'workflowVersion', { objectRecordId: duplicated.data.id });
    expect(copy.data.edges).toEqual(expect.arrayContaining([expect.objectContaining({ source: 'trigger', target: a }), expect.objectContaining({ source: a, target: b })]));
    const deleted = await gql('DeleteCoreWorkflows', 'deleteCoreWorkflows', { input: { coreWorkflowIds: [workflowId, duplicated.data.workflowId] } });
    expect(deleted.status, JSON.stringify(deleted.body)).toBe(200);
    expect(deleted.data.map((item: any) => item.workspaceWorkflowId).sort()).toEqual([workflowId, duplicated.data.workflowId].sort());
    expect((await gql('GetCoreWorkflows', 'coreWorkflows', {})).data.totalCount).toBe(0);
  });

  it('keeps workflow changes to owners and admins', async () => {
    expect((await gql('CreateCoreWorkflow', 'createCoreWorkflow', { input: {} }, 'member')).status).toBe(403);
  });
});

describe('workflow execution order', () => {
  const step = (id: string, extra: Record<string, unknown> = {}) => ({ id, type: 'CODE', ...extra });
  it('follows edges from the trigger, after every predecessor, and skips unreachable steps', () => {
    const steps = [step('c'), step('a'), step('b'), step('orphan')];
    const edges = [{ source: 'trigger', target: 'a' }, { source: 'a', target: 'b' }, { source: 'a', target: 'c' }, { source: 'b', target: 'c' }];
    expect(executionOrder({ edges }, steps).map(item => item.id)).toEqual(['a', 'b', 'c']);
  });
  it('honours nextStepIds on the trigger and steps', () => {
    const steps = [step('second'), step('first', { nextStepIds: ['second'] })];
    expect(executionOrder({ trigger: { nextStepIds: ['first'] } }, steps).map(item => item.id)).toEqual(['first', 'second']);
  });
  it('runs a legacy definition without a graph in array order, and rejects cycles', () => {
    expect(executionOrder({}, [step('x'), step('y')]).map(item => item.id)).toEqual(['x', 'y']);
    expect(() => executionOrder({ edges: [{ source: 'trigger', target: 'x' }, { source: 'x', target: 'y' }, { source: 'y', target: 'x' }] }, [step('x'), step('y')])).toThrow(/cycle/);
  });
});

it('serves GetWorkflowVersionContent for a real version id', async () => {
  const created = (await handleGraphql(new Request('https://crm.example.test/graphql', { method: 'POST', headers: h.headers(), body: JSON.stringify({ operationName: 'CreateCoreWorkflow', variables: { input: {} }, query: 'mutation CreateCoreWorkflow($input: CreateCoreWorkflowInput!) { createCoreWorkflow(input: $input) { id } }' }) }), h.env))!;
  const versionId = ((await created.json()) as any).data.createCoreWorkflow.versions.edges[0].node.id;
  const response = (await handleGraphql(new Request('https://crm.example.test/graphql', { method: 'POST', headers: h.headers(), body: JSON.stringify({ operationName: 'GetWorkflowVersionContent', variables: { workflowVersionId: versionId }, query: 'query GetWorkflowVersionContent($workflowVersionId: UUID!) { workflowVersionContent(workflowVersionId: $workflowVersionId) { workflowVersionId trigger steps } }' }) }), h.env))!;
  const body = await response.json() as Record<string, any>;
  expect(response.status, JSON.stringify(body)).toBe(200);
  expect(body.data.workflowVersionContent).toMatchObject({ workflowVersionId: versionId, steps: [] });
});

it('renames and deletes a workflow through the generic record mutations the index page sends', async () => {
  const call = async (operationName: string, root: string, variables: Record<string, unknown>) => {
    const response = (await handleGraphql(new Request('https://crm.example.test/graphql', { method: 'POST', headers: h.headers(), body: JSON.stringify({ operationName, variables, query: `mutation ${operationName} { ${root} { id } }` }) }), h.env))!;
    const body = await response.json() as Record<string, any>; expect(response.status, JSON.stringify(body)).toBe(200); return body.data[root];
  };
  const id = (await call('CreateCoreWorkflow', 'createCoreWorkflow', { input: {} })).id;
  expect((await call('UpdateOneWorkflow', 'updateWorkflow', { idToUpdate: id, input: { name: 'Lead follow-up' } })).name).toBe('Lead follow-up');
  expect((await call('DeleteOneWorkflow', 'deleteWorkflow', { idToDelete: id })).id).toBe(id);
  expect(h.db.prepare('SELECT status FROM native_workflows WHERE id=?').get(id)).toEqual({ status: 'archived' });
});
