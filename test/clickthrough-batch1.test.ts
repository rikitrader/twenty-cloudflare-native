import { afterEach, beforeEach, expect, it } from 'vitest';
import { handleGraphql } from '../src/graphql-compat';
import { workspaceBootstrap } from '../src/workspace-bootstrap';
import { crmLayouts } from '../src/crm-layouts';
import { crmMetadata } from '../src/crm-metadata';
import { crmHarness } from './helpers/crm-harness';

// Fixes driven by the Playwright click-through (test/e2e): each assertion names the symptom.
let h: ReturnType<typeof crmHarness>;
beforeEach(() => { h = crmHarness(); });
afterEach(() => h.db.close());
const currentUser = async (role: string) => {
  const response = (await handleGraphql(new Request('https://crm.example.test/graphql', { method: 'POST', headers: h.headers(role), body: JSON.stringify({ operationName: 'GetCurrentUser', variables: {}, query: 'query GetCurrentUser { currentUser { id } }' }) }), h.env))!;
  return ((await response.json()) as any).data.currentUser;
};
const permissionsFor = async (role: string) => {
  const metadata = await crmMetadata(h.env, h.workspace);
  const byId = new Map(metadata.map((object: any) => [object.id, object.nameSingular]));
  return Object.fromEntries((await currentUser(role)).currentUserWorkspace.objectsPermissions.map((entry: any) => [byId.get(entry.objectMetadataId), entry]));
};

it('declares rich text as RICH_TEXT, the type this bundle knows (RICH_TEXT_V2 crashed task pages)', async () => {
  const task = (await crmMetadata(h.env, h.workspace)).find((object: any) => object.nameSingular === 'task');
  expect(task.fieldsList.find((field: any) => field.name === 'bodyV2').type).toBe('RICH_TEXT');
});

it('lets owners create workflows, tasks and notes ("You are not allowed to create records"), members not workflows', async () => {
  const owner = await permissionsFor('owner');
  for (const name of ['task', 'note', 'workflow', 'person']) expect(owner[name]?.canCreateObjectRecords, name).toBe(true);
  expect(owner.workflowVersion.canCreateObjectRecords).toBe(false);
  const member = await permissionsFor('member');
  expect(member.workflow.canReadObjectRecords).toBe(true);
  expect(member.workflow.canCreateObjectRecords).toBe(false);
});

it('creates Kanban columns for every option of the group-by field (the board was empty)', async () => {
  const metadata = await crmMetadata(h.env, h.workspace);
  const opportunity = metadata.find((object: any) => object.nameSingular === 'opportunity');
  const stage = opportunity.fieldsList.find((field: any) => field.name === 'stage');
  const response = (await workspaceBootstrap('CreateView', h.env, h.workspace, { input: { id: '5b1f2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d', name: 'By stage', objectMetadataId: opportunity.id, type: 'KANBAN', mainGroupByFieldMetadataId: stage.id } }, { subject: 'user:owner', role: 'owner' }))!;
  const view = ((await response.json()) as any).data.createView;
  expect(view.viewGroups.map((group: any) => group.fieldValue)).toEqual([...stage.options.map((option: any) => option.value), '']);
  const listed = (((await (await workspaceBootstrap('FindAllViews', h.env, h.workspace, {}, { subject: 'user:owner', role: 'owner' }))!.json()) as any).data.getViews ?? []).find((candidate: any) => candidate.id === view.id);
  if (listed) expect(listed.viewGroups).toHaveLength(stage.options.length + 1);
});

it('gives task and note pages a Files tab for attachments', async () => {
  const metadata = await crmMetadata(h.env, h.workspace);
  for (const name of ['task', 'note']) {
    const layout = (await crmLayouts(h.env, h.workspace, metadata)).find((candidate: any) => candidate.type === 'RECORD_PAGE' && candidate.objectMetadataId === metadata.find((object: any) => object.nameSingular === name).id);
    expect(layout.tabs.map((tab: any) => tab.title)).toEqual(['Home', 'Files']);
  }
});

it('offers Merge on a multi-selection and the workflow actions on Workflows only', async () => {
  const items = ((await (await workspaceBootstrap('FindManyCommandMenuItems', h.env, h.workspace, {}, { subject: 'user:owner', role: 'owner' }))!.json()) as any).data.commandMenuItems;
  const workflow = (await crmMetadata(h.env, h.workspace)).find((object: any) => object.nameSingular === 'workflow');
  expect(items.find((item: any) => item.engineComponentKey === 'MERGE_MULTIPLE_RECORDS')).toMatchObject({ availabilityType: 'RECORD_SELECTION', availabilityObjectMetadataId: null });
  for (const key of ['ACTIVATE_WORKFLOW', 'DEACTIVATE_WORKFLOW', 'TEST_WORKFLOW']) expect(items.find((item: any) => item.engineComponentKey === key).availabilityObjectMetadataId).toBe(workflow.id);
  const person = (await crmMetadata(h.env, h.workspace)).find((object: any) => object.nameSingular === 'person');
  expect(person.duplicateCriteria.length).toBeGreaterThan(0);
});
