import { afterEach, beforeEach, expect, it } from 'vitest';
import { handleGraphql } from '../src/graphql-compat';
import { crmHarness } from './helpers/crm-harness';

// The frontend revokes an invitation with
//   mutation DeleteWorkspaceInvitation($appTokenId: String!) { deleteWorkspaceInvitation(appTokenId: $appTokenId) }
// and reads the scalar back.
let h: ReturnType<typeof crmHarness>;
beforeEach(() => {
  h = crmHarness();
  h.db.prepare('INSERT INTO workspace_invitations (id,workspace_id,email,role,token_hash,status,expires_at,created_at) VALUES (?,?,?,?,?,?,?,?)').run('inv-1', h.workspace, 'new@example.invalid', 'member', 'hash-1', 'pending', '2099-01-01T00:00:00.000Z', h.now);
});
afterEach(() => h.db.close());

const revoke = async (role: string, appTokenId: string) => {
  const response = (await handleGraphql(new Request('https://crm.example.test/graphql', { method: 'POST', headers: h.headers(role), body: JSON.stringify({ operationName: 'DeleteWorkspaceInvitation', variables: { appTokenId }, query: 'mutation DeleteWorkspaceInvitation($appTokenId: String!) { deleteWorkspaceInvitation(appTokenId: $appTokenId) }' }) }), h.env))!;
  return { status: response.status, body: await response.json() as Record<string, any> };
};
const status = () => (h.db.prepare('SELECT status FROM workspace_invitations WHERE id = ?').get('inv-1') as { status: string }).status;

it('lets an admin revoke a pending invitation by appTokenId', async () => {
  const revoked = await revoke('admin', 'inv-1');
  expect(revoked.status, JSON.stringify(revoked.body)).toBe(200);
  expect(revoked.body.data.deleteWorkspaceInvitation).toBe('inv-1');
  expect(status()).toBe('revoked');
  expect((await revoke('admin', 'inv-1')).status).toBe(404);
});

it('refuses members', async () => {
  expect((await revoke('member', 'inv-1')).status).toBe(403);
  expect(status()).toBe('pending');
});
