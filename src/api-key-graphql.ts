import type { Env } from './types';

type Row = Record<string, any>;
const json = (data: unknown, status = 200) => Response.json(data, { status, headers: { 'cache-control': 'no-store' } });
const error = (message: string, status = 400, code = 'BAD_USER_INPUT') => json({ errors: [{ message, extensions: { code } }] }, status);
// Keys never carry the owner role; an administrative key may only be granted by an owner.
const ROLES = ['admin', 'member'] as const;
const roleValue = (role: string) => ({ __typename: 'Role', id: role, label: role[0].toUpperCase() + role.slice(1), icon: role === 'owner' ? 'IconKey' : role === 'admin' ? 'IconSettings' : 'IconUser', canBeAssignedToApiKeys: true });
const keyValue = (row: Row) => ({ __typename: 'ApiKey', id: row.id, name: row.name, expiresAt: row.expires_at ?? null, revokedAt: row.revoked_at ?? null, createdAt: row.created_at, role: roleValue(row.role ?? 'member') });
async function sha256(value: string) { return [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)))].map(byte => byte.toString(16).padStart(2, '0')).join(''); }
const expiry = (value: unknown): string | null | false => {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) return false;
  return new Date(value).toISOString();
};

/**
 * Settings › API keys in Twenty's two-step contract: CreateApiKey registers a key (no token),
 * GenerateApiKeyToken($apiKeyId, $expiresAt) mints the token for that key. A key cannot
 * authenticate until a token is generated; generating again replaces the previous token.
 */
export async function handleApiKeyGraphql(op: string, vars: Row, env: Env, workspaceId: string, role: string): Promise<Response | null> {
  if (!/^(?:GetApiKeys|GetApiKey|GetApiKeyRoles|CreateApiKey|GenerateApiKeyToken|RevokeApiKey|UpdateApiKey|AssignRoleToApiKey)$/.test(op)) return null;
  if (!['owner', 'admin'].includes(role)) return error('admin access required', 403, 'FORBIDDEN');
  const db = env.CRM_DB!;
  const input: Row = vars.input && typeof vars.input === 'object' ? vars.input : {};
  const find = (id: string) => db.prepare('SELECT * FROM native_api_keys WHERE workspace_id = ? AND id = ?').bind(workspaceId, id).first<Row>();
  if (op === 'GetApiKeys') {
    const rows = await db.prepare('SELECT * FROM native_api_keys WHERE workspace_id = ? ORDER BY created_at DESC').bind(workspaceId).all<Row>();
    return json({ data: { apiKeys: rows.results.map(keyValue) } });
  }
  if (op === 'GetApiKey') { const row = await find(String(input.id ?? vars.id ?? '')); return json({ data: { apiKey: row ? keyValue(row) : null } }); }
  if (op === 'GetApiKeyRoles') return json({ data: { getApiKeyRoles: ROLES.map(roleValue) } });
  if (op === 'CreateApiKey') {
    const name = typeof input.name === 'string' ? input.name.trim().slice(0, 120) : '';
    const expiresAt = expiry(input.expiresAt);
    const keyRole = String(input.roleId ?? 'member');
    if (!name || expiresAt === false || !(ROLES as readonly string[]).includes(keyRole)) return error('A name, a valid expiry and an admin or member role are required');
    if (keyRole === 'admin' && role !== 'owner') return error('Only an owner can create an administrative key', 403, 'FORBIDDEN');
    const id = crypto.randomUUID(); const now = new Date().toISOString();
    // Placeholder hash of a value nobody holds: the key is unusable until GenerateApiKeyToken.
    await db.prepare('INSERT INTO native_api_keys (id, workspace_id, name, token_hash, role, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)').bind(id, workspaceId, name, await sha256(`unissued:${crypto.randomUUID()}:${crypto.randomUUID()}`), keyRole, now, expiresAt).run();
    return json({ data: { createApiKey: keyValue((await find(id))!) } });
  }
  if (op === 'GenerateApiKeyToken') {
    const row = await find(String(vars.apiKeyId ?? ''));
    if (!row || row.revoked_at) return error('active API key not found', 404, 'NOT_FOUND');
    const expiresAt = expiry(vars.expiresAt);
    if (expiresAt === false || (expiresAt && Date.parse(expiresAt) <= Date.now())) return error('expiresAt must be a future date');
    const token = `twenty_${crypto.randomUUID().replace(/-/g, '')}${crypto.randomUUID().replace(/-/g, '')}`;
    await db.prepare('UPDATE native_api_keys SET token_hash = ?, expires_at = COALESCE(?, expires_at) WHERE workspace_id = ? AND id = ? AND revoked_at IS NULL').bind(await sha256(token), expiresAt, workspaceId, row.id).run();
    return json({ data: { generateApiKeyToken: { __typename: 'ApiKeyToken', token } } });
  }
  if (op === 'RevokeApiKey') {
    const id = String(input.id ?? vars.id ?? '');
    const changed = await db.prepare('UPDATE native_api_keys SET revoked_at = ? WHERE workspace_id = ? AND id = ? AND revoked_at IS NULL').bind(new Date().toISOString(), workspaceId, id).run();
    if (Number(changed.meta?.changes ?? 0) !== 1) return error('active API key not found', 404, 'NOT_FOUND');
    return json({ data: { revokeApiKey: keyValue((await find(id))!) } });
  }
  if (op === 'UpdateApiKey') {
    const id = String(input.id ?? ''); const row = await find(id);
    if (!row) return error('API key not found', 404, 'NOT_FOUND');
    const name = input.name === undefined ? row.name : typeof input.name === 'string' && input.name.trim() ? input.name.trim().slice(0, 120) : null;
    const expiresAt = input.expiresAt === undefined ? row.expires_at : expiry(input.expiresAt);
    if (!name || expiresAt === false) return error('Invalid name or expiry');
    await db.prepare('UPDATE native_api_keys SET name = ?, expires_at = ? WHERE workspace_id = ? AND id = ?').bind(name, expiresAt, workspaceId, id).run();
    return json({ data: { updateApiKey: keyValue((await find(id))!) } });
  }
  // AssignRoleToApiKey
  const row = await find(String(vars.apiKeyId ?? '')); const keyRole = String(vars.roleId ?? '');
  if (!row || row.revoked_at) return error('active API key not found', 404, 'NOT_FOUND');
  if (!(ROLES as readonly string[]).includes(keyRole)) return error('API keys take the admin or member role');
  if (keyRole === 'admin' && role !== 'owner') return error('Only an owner can grant an administrative key', 403, 'FORBIDDEN');
  await db.prepare('UPDATE native_api_keys SET role = ? WHERE workspace_id = ? AND id = ?').bind(keyRole, workspaceId, row.id).run();
  return json({ data: { assignRoleToApiKey: keyValue((await find(row.id))!) } });
}
