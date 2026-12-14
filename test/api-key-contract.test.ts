import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { handleGraphql } from '../src/graphql-compat';
import { accessIdentityForRequest } from '../src/access';
import { crmHarness } from './helpers/crm-harness';

// Codex P1 #6: Settings › API keys, in the frontend's two-step flow:
// CreateApiKey({ input: { name, expiresAt } }) then GenerateApiKeyToken({ apiKeyId, expiresAt }).
type Harness = ReturnType<typeof crmHarness>;
let h: Harness;
beforeEach(() => { h = crmHarness(); });
afterEach(() => h.db.close());
const gql = async (operationName: string, root: string, variables: Record<string, unknown>, role = 'owner') => {
  const response = (await handleGraphql(new Request('https://crm.example.test/graphql', { method: 'POST', headers: h.headers(role), body: JSON.stringify({ operationName, variables, query: `${operationName.startsWith('Get') ? 'query' : 'mutation'} ${operationName} { ${root} { id } }` }) }), h.env))!;
  const body = await response.json() as Record<string, any>;
  return { status: response.status, body, data: body.data?.[root] };
};
const authenticate = (token: string) => accessIdentityForRequest(new Request('https://crm.example.test/graphql', { headers: { authorization: `Bearer ${token}` } }), h.env);
const future = new Date(Date.now() + 90 * 86_400_000).toISOString();

describe('Settings › API keys', () => {
  it('creates a key, then mints a working token for that same key under generateApiKeyToken', async () => {
    const created = await gql('CreateApiKey', 'createApiKey', { input: { name: 'n8n', expiresAt: future } });
    expect(created.status, JSON.stringify(created.body)).toBe(200);
    expect(created.data).toMatchObject({ name: 'n8n', revokedAt: null, role: { id: 'member' } });
    expect(created.data.token).toBeUndefined();
    const generated = await gql('GenerateApiKeyToken', 'generateApiKeyToken', { apiKeyId: created.data.id, expiresAt: future });
    expect(generated.status, JSON.stringify(generated.body)).toBe(200);
    expect(generated.data.token).toMatch(/^twenty_[a-f0-9]{64}$/);
    expect(h.db.prepare('SELECT COUNT(*) AS n FROM native_api_keys').get()).toEqual({ n: 1 });
    expect(await authenticate(generated.data.token)).toMatchObject({ authenticationType: 'api-key', workspaceId: h.workspace });
    const listed = await gql('GetApiKeys', 'apiKeys', {});
    expect(listed.data).toHaveLength(1);
    expect(listed.data[0]).toMatchObject({ id: created.data.id, name: 'n8n' });
  });

  it('replaces the old token on regenerate, and stops authenticating once revoked or expired', async () => {
    const { data: key } = await gql('CreateApiKey', 'createApiKey', { input: { name: 'agent', expiresAt: future } });
    const first = (await gql('GenerateApiKeyToken', 'generateApiKeyToken', { apiKeyId: key.id, expiresAt: future })).data.token;
    const second = (await gql('GenerateApiKeyToken', 'generateApiKeyToken', { apiKeyId: key.id, expiresAt: future })).data.token;
    expect(await authenticate(first)).toBeNull();
    expect(await authenticate(second)).not.toBeNull();
    h.db.prepare("UPDATE native_api_keys SET expires_at = '2000-01-01T00:00:00.000Z'").run();
    expect(await authenticate(second)).toBeNull();
    h.db.prepare('UPDATE native_api_keys SET expires_at = NULL').run();
    expect((await gql('RevokeApiKey', 'revokeApiKey', { input: { id: key.id } })).data.revokedAt).toBeTruthy();
    expect(await authenticate(second)).toBeNull();
  });

  it('renames and re-roles keys, and keeps API key admin to owners and admins', async () => {
    const { data: key } = await gql('CreateApiKey', 'createApiKey', { input: { name: 'old', expiresAt: future } });
    expect((await gql('UpdateApiKey', 'updateApiKey', { input: { id: key.id, name: 'new' } })).data.name).toBe('new');
    const assigned = await gql('AssignRoleToApiKey', 'assignRoleToApiKey', { apiKeyId: key.id, roleId: 'admin' });
    expect(assigned.data).toMatchObject({ id: key.id, role: { id: 'admin' } });
    expect((await gql('GetApiKey', 'apiKey', { input: { id: key.id } })).data.role.id).toBe('admin');
    expect((await gql('GetApiKeyRoles', 'getApiKeyRoles', {})).data.map((role: any) => role.id)).toEqual(['admin', 'member']);
    expect((await gql('AssignRoleToApiKey', 'assignRoleToApiKey', { apiKeyId: key.id, roleId: 'admin' }, 'admin')).status).toBe(403);
    expect((await gql('AssignRoleToApiKey', 'assignRoleToApiKey', { apiKeyId: key.id, roleId: 'owner' })).status).toBe(400);
    expect((await gql('GetApiKeys', 'apiKeys', {}, 'member')).status).toBe(403);
  });
});
