import type { Env } from './types';
import { decryptProviderValue, encryptProviderValue } from './provider-crypto';
import { validateWebhookDestination } from './outbound-webhooks';

type Row = Record<string, any>;
const json = (data: unknown, status = 200) => Response.json(data, { status, headers: { 'cache-control': 'no-store' } });
const error = (message: string, status = 400, code = 'BAD_USER_INPUT') => json({ errors: [{ message, extensions: { code } }] }, status);
const OPERATION = /^(?:\*|[a-z][A-Za-z0-9]{0,63})\.(?:\*|[a-z][A-Za-z0-9]{0,31})$/;

async function secretOf(env: Env, row: Row): Promise<string> {
  if (!row.secret_ciphertext || !row.secret_iv) return '';
  try { return (await decryptProviderValue<{ secret: string }>(env, row.secret_ciphertext, row.secret_iv, `webhook:${row.id}`)).secret; } catch { return ''; }
}
async function webhookValue(env: Env, row: Row) {
  let operations: unknown = [];
  try { operations = JSON.parse(row.events_json ?? '[]'); } catch { operations = []; }
  return { __typename: 'Webhook', id: row.id, targetUrl: row.url, operations: Array.isArray(operations) ? operations : [], description: row.description ?? row.name ?? '', secret: await secretOf(env, row), createdAt: row.created_at, updatedAt: row.updated_at };
}

/** Validates the frontend's webhook fields: an allowlisted HTTPS targetUrl and object.action operations. */
function parse(env: Env, input: Row, partial: boolean): { url?: string; operations?: string[]; description?: string; secret?: string } | Response {
  const out: { url?: string; operations?: string[]; description?: string; secret?: string } = {};
  if (input.targetUrl !== undefined || !partial) {
    const url = typeof input.targetUrl === 'string' ? input.targetUrl.trim() : '';
    if (!url || url.length > 2000 || !validateWebhookDestination(url, env)) return error('webhook URL must use HTTPS and an allowlisted host');
    out.url = url;
  }
  if (input.operations !== undefined || !partial) {
    const operations = Array.isArray(input.operations) ? [...new Set(input.operations)] : [];
    if (!operations.length || operations.length > 100 || operations.some(item => typeof item !== 'string' || !OPERATION.test(item))) return error('operations must be object.action values such as person.created or *.*');
    out.operations = operations as string[];
  }
  if (input.description !== undefined) { if (input.description !== null && typeof input.description !== 'string') return error('Invalid description'); out.description = String(input.description ?? '').slice(0, 500); }
  if (input.secret !== undefined) { if (input.secret !== null && typeof input.secret !== 'string') return error('Invalid secret'); out.secret = String(input.secret ?? '').slice(0, 500); }
  return out;
}

/** Settings › Webhooks: GetWebhooks, GetWebhook, CreateWebhook($input), UpdateWebhook($input:{id,update}), DeleteWebhook($id). */
export async function handleWebhookGraphql(op: string, vars: Row, env: Env, workspaceId: string, role: string): Promise<Response | null> {
  if (!/^(?:GetWebhooks|GetWebhook|CreateWebhook|UpdateWebhook|DeleteWebhook)$/.test(op)) return null;
  const db = env.CRM_DB!;
  if (op === 'GetWebhooks') {
    const rows = await db.prepare('SELECT * FROM native_webhooks WHERE workspace_id = ? ORDER BY updated_at DESC LIMIT 200').bind(workspaceId).all<Row>();
    return json({ data: { webhooks: await Promise.all(rows.results.map(row => webhookValue(env, row))) } });
  }
  if (op === 'GetWebhook') {
    const row = await db.prepare('SELECT * FROM native_webhooks WHERE workspace_id = ? AND id = ?').bind(workspaceId, String(vars.id ?? '')).first<Row>();
    return json({ data: { webhook: row ? await webhookValue(env, row) : null } });
  }
  if (!['owner', 'admin'].includes(role)) return error('admin access required', 403, 'FORBIDDEN');
  if (op === 'DeleteWebhook') {
    const row = await db.prepare('SELECT * FROM native_webhooks WHERE workspace_id = ? AND id = ?').bind(workspaceId, String(vars.id ?? '')).first<Row>();
    if (!row) return error('webhook not found', 404, 'NOT_FOUND');
    await db.prepare('DELETE FROM native_webhooks WHERE workspace_id = ? AND id = ?').bind(workspaceId, row.id).run();
    return json({ data: { deleteWebhook: await webhookValue(env, row) } });
  }
  const input: Row = vars.input && typeof vars.input === 'object' ? vars.input : {};
  const isUpdate = op === 'UpdateWebhook';
  const id = isUpdate ? String(input.id ?? '') : crypto.randomUUID();
  const existing = isUpdate ? await db.prepare('SELECT * FROM native_webhooks WHERE workspace_id = ? AND id = ?').bind(workspaceId, id).first<Row>() : null;
  if (isUpdate && !existing) return error('webhook not found', 404, 'NOT_FOUND');
  const parsed = parse(env, isUpdate ? (input.update && typeof input.update === 'object' ? input.update : {}) : input, isUpdate);
  if (parsed instanceof Response) return parsed;
  if (!env.OUTBOUND_WEBHOOK_SECRET && !parsed.secret && !existing?.secret_ciphertext) return error('Outbound webhook signing secret is not configured', 503, 'PROVIDER_NOT_CONFIGURED');
  const now = new Date().toISOString();
  const sealed = parsed.secret === undefined ? null : parsed.secret ? await encryptProviderValue(env, { secret: parsed.secret }, `webhook:${id}`) : { ciphertext: null, iv: null };
  if (isUpdate) {
    await db.prepare(`UPDATE native_webhooks SET url = COALESCE(?, url), events_json = COALESCE(?, events_json), description = COALESCE(?, description), name = COALESCE(?, name)${sealed ? ', secret_ciphertext = ?, secret_iv = ?' : ''}, updated_at = ? WHERE workspace_id = ? AND id = ?`)
      .bind(parsed.url ?? null, parsed.operations ? JSON.stringify(parsed.operations) : null, parsed.description ?? null, parsed.description || null, ...(sealed ? [sealed.ciphertext, sealed.iv] : []), now, workspaceId, id).run();
  } else {
    // Webhooks created in Settings are active: the UI has no separate activation step.
    await db.prepare('INSERT INTO native_webhooks (id, workspace_id, name, url, events_json, active, description, secret_ciphertext, secret_iv, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)')
      .bind(id, workspaceId, parsed.description || 'Webhook', parsed.url, JSON.stringify(parsed.operations), parsed.description ?? '', sealed?.ciphertext ?? null, sealed?.iv ?? null, now, now).run();
  }
  const row = await db.prepare('SELECT * FROM native_webhooks WHERE workspace_id = ? AND id = ?').bind(workspaceId, id).first<Row>();
  return json({ data: { [isUpdate ? 'updateWebhook' : 'createWebhook']: await webhookValue(env, row!) } });
}
