import { afterEach, beforeEach, expect, it } from 'vitest';
import { executeNativeJob } from '../src/native-job-executor';
import { crmHarness } from './helpers/crm-harness';
import type { CloudflareTwentyJob } from '../src/types';

// Both audits: the executor read step.config.values, but the shipped editor saves Twenty's step
// schema (settings.input = { objectName, objectRecord, objectRecordId, fieldsToUpdate }) linked by
// trigger/step nextStepIds, with {{trigger.…}} and {{<stepId>.…}} references.
let h: ReturnType<typeof crmHarness>;
beforeEach(() => { h = crmHarness(); });
afterEach(() => h.db.close());
const runId = 'run-twenty-1';
const job = (): CloudflareTwentyJob => ({ schemaVersion: 1, id: runId, queueName: 'twenty-jobs', jobName: 'workflow.run', data: { runId, workflowId: 'wf-1', workspaceId: h.workspace, actorSubject: 'user:owner' }, createdAt: h.now, retryLimit: 3, priority: 0 });
const run = async (definition: unknown, input: unknown = {}) => {
  h.db.prepare("INSERT INTO native_workflows (id,workspace_id,name,status,definition_json,created_by,created_at,updated_at) VALUES ('wf-1',?,'W','active',?,'user:owner',?,?)").run(h.workspace, JSON.stringify(definition), h.now, h.now);
  h.db.prepare("INSERT INTO native_workflow_runs (id,workflow_id,workspace_id,status,input_json,created_by,created_at,updated_at,definition_json) VALUES (?,'wf-1',?,'queued',?,'user:owner',?,?,?)").run(runId, h.workspace, JSON.stringify(input), h.now, h.now, JSON.stringify(definition));
  return (await executeNativeJob(job(), h.env)).status;
};
const step = (id: string, type: string, input: Record<string, unknown>, nextStepIds: string[] = []) => ({ id, name: id, type, valid: true, nextStepIds, settings: { input, outputSchema: {}, errorHandlingOptions: { continueOnFailure: { value: false }, retryOnFailure: { value: false } } } });

it('creates, updates and finds records from settings.input, following nextStepIds', async () => {
  const definition = { trigger: { type: 'MANUAL', settings: { outputSchema: {} }, nextStepIds: ['create'] }, steps: [
    step('create', 'CREATE_RECORD', { objectName: 'person', objectRecord: { name: { firstName: '{{trigger.firstName}}', lastName: 'Vega' }, emails: { primaryEmail: 'ana@example.test' } } }, ['update']),
    step('update', 'UPDATE_RECORD', { objectName: 'person', objectRecordId: '{{create.id}}', objectRecord: { name: { firstName: 'Ana María', lastName: 'Vega' }, emails: { primaryEmail: 'ignored@example.test' } }, fieldsToUpdate: ['name'] }, ['find']),
    step('find', 'FIND_RECORDS', { objectName: 'person', limit: 5 }),
  ] };
  expect(await run(definition, { firstName: 'Ana' })).toBe(204);
  expect(h.db.prepare('SELECT status, error FROM native_workflow_runs WHERE id=?').get(runId)).toEqual({ status: 'completed', error: null });
  const person = h.db.prepare('SELECT id, first_name, last_name, email FROM contacts').get() as Record<string, string>;
  expect(person).toMatchObject({ first_name: 'Ana María', last_name: 'Vega', email: 'ana@example.test' });
  expect(person.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  const found = JSON.parse((h.db.prepare("SELECT output_json FROM native_workflow_run_steps WHERE step_id='find'").get() as { output_json: string }).output_json);
  expect(found.all.map((record: { id: string }) => record.id)).toEqual([person.id]);
});

it('soft-deletes with DELETE_RECORD', async () => {
  h.db.prepare("INSERT INTO companies (id,workspace_id,name,created_at,updated_at) VALUES ('11111111-1111-4111-8111-111111111111',?,'Acme',?,?)").run(h.workspace, h.now, h.now);
  const definition = { trigger: { type: 'MANUAL', nextStepIds: ['remove'] }, steps: [step('remove', 'DELETE_RECORD', { objectName: 'company', objectRecordId: '11111111-1111-4111-8111-111111111111' })] };
  expect(await run(definition)).toBe(204);
  expect((h.db.prepare('SELECT deleted_at FROM companies').get() as { deleted_at: string | null }).deleted_at).not.toBeNull();
});

it('marks the failing step failed, not left running, when a run fails', async () => {
  const definition = { trigger: { type: 'MANUAL', nextStepIds: ['bad'] }, steps: [step('bad', 'UPDATE_RECORD', { objectName: 'person', objectRecordId: '22222222-2222-4222-8222-222222222222', objectRecord: { name: { firstName: 'X', lastName: 'Y' } } })] };
  expect(await run(definition)).toBe(409);
  expect(h.db.prepare('SELECT status FROM native_workflow_runs WHERE id=?').get(runId)).toEqual({ status: 'failed' });
  expect(h.db.prepare("SELECT status, error IS NOT NULL AS hasError FROM native_workflow_run_steps WHERE step_id='bad'").get()).toEqual({ status: 'failed', hasError: 1 });
});
