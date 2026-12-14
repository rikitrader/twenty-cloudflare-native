import { afterEach, beforeEach, expect, it } from 'vitest';
import { handleGraphql } from '../src/graphql-compat';
import { crmHarness } from './helpers/crm-harness';

// The bundle reads these under its own root keys (see the operation's selection set).
let h: ReturnType<typeof crmHarness>;
beforeEach(() => { h = crmHarness(); });
afterEach(() => h.db.close());
const gql = async (operationName: string, root: string, variables: Record<string, unknown> = {}, role = 'owner') => {
  const response = (await handleGraphql(new Request('https://crm.example.test/graphql', { method: 'POST', headers: h.headers(role), body: JSON.stringify({ operationName, variables, query: `query ${operationName} { ${root} }` }) }), h.env))!;
  return { status: response.status, body: await response.json() as Record<string, any> };
};

it('lists pending invitations under findWorkspaceInvitations', async () => {
  h.db.prepare("INSERT INTO workspace_invitations (id,workspace_id,email,role,token_hash,status,expires_at,created_at) VALUES ('i1',?,'a@example.test','member','h1','pending','2099-01-01T00:00:00.000Z',?),('i2',?,'b@example.test','member','h2','revoked','2099-01-01T00:00:00.000Z',?)").run(h.workspace, h.now, h.workspace, h.now);
  expect((await gql('GetWorkspaceInvitations', 'findWorkspaceInvitations')).body.data.findWorkspaceInvitations).toEqual([{ __typename: 'WorkspaceInvitation', id: 'i1', email: 'a@example.test', roleId: 'member', expiresAt: '2099-01-01T00:00:00.000Z' }]);
});

it('edits and resets a command menu item, and the menu reflects it', async () => {
  const list = async () => (await gql('FindManyCommandMenuItems', 'commandMenuItems')).body.data.commandMenuItems;
  const item = (await list())[0];
  const updated = await gql('UpdateCommandMenuItem', 'updateCommandMenuItem', { input: { id: item.id, label: 'Add one', isPinned: true } });
  expect(updated.body.data.updateCommandMenuItem).toMatchObject({ id: item.id, label: 'Add one', isPinned: true });
  expect((await list())[0]).toMatchObject({ label: 'Add one' });
  expect((await gql('ResetCommandMenuItem', 'resetCommandMenuItem', { id: item.id })).body.data.resetCommandMenuItem.label).toBe(item.label);
  expect((await gql('UpdateCommandMenuItem', 'updateCommandMenuItem', { input: { id: item.id, label: 'x' } }, 'member')).status).toBe(403);
});

it('answers timelines, admin chat, setup chat and agents in the bundle shapes', async () => {
  expect((await gql('GetTimelineThreadsFromObjectRecord', 'getTimelineThreadsFromObjectRecord', { objectNameSingular: 'person', recordId: 'x', page: 1, pageSize: 10 })).body.data.getTimelineThreadsFromObjectRecord).toMatchObject({ totalNumberOfThreads: 0, timelineThreads: [] });
  expect((await gql('GetAdminChatThreads', 'getAdminChatThreads', { limit: 10 })).body.data.getAdminChatThreads).toMatchObject({ totalCount: 0, hasMore: false, threads: [] });
  expect((await gql('StartWorkspaceSetupChat', 'startWorkspaceSetupChat')).body.data.startWorkspaceSetupChat.outcome).toBe('UNAVAILABLE');
  expect((await gql('FindManyAgents', 'findManyAgents')).body.data.findManyAgents).toEqual([]);
});

it('withholds the Layout settings permission (edit mode is not served)', async () => {
  const user = (await gql('GetCurrentUser', 'currentUser')).body.data.currentUser;
  expect(user.currentUserWorkspace.permissionFlags).not.toContain('LAYOUTS');
});
