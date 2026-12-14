import { randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { handleGraphql } from '../src/graphql-compat';
import { twentyOperation, webhookMatches } from '../src/outbound-webhooks';
import { crmHarness } from './helpers/crm-harness';

// Codex P1 #5: Settings › Webhooks, driven with SettingsDevelopersWebhookForm's exact payloads:
// create { input: { targetUrl, operations, description, secret } }, update { input: { id, update: {...} } }.
type Harness = ReturnType<typeof crmHarness>;
let h: Harness;
beforeEach(() => { h = crmHarness({ WEBHOOK_ALLOWED_HOSTS: 'crm.acme.example,n8n.acme.example', OUTBOUND_WEBHOOK_SECRET: 'deployment-secret', INTEGRATION_ENCRYPTION_KEY: randomBytes(32).toString('base64') } as never); });
afterEach(() => h.db.close());
const gql = async (operationName: string, root: string, variables: Record<string, unknown>, role = 'owner') => {
  const response = (await handleGraphql(new Request('https://crm.example.test/graphql', { method: 'POST', headers: h.headers(role), body: JSON.stringify({ operationName, variables, query: `${operationName.startsWith('Get') ? 'query' : 'mutation'} ${operationName} { ${root} { id } }` }) }), h.env))!;
  const body = await response.json() as Record<string, any>;
  return { status: response.status, body, data: body.data?.[root] };
};

describe('Settings › Webhooks', () => {
  it('creates an active n8n webhook from the form payload and returns the fields the form reads', async () => {
    const created = await gql('CreateWebhook', 'createWebhook', { input: { targetUrl: 'https://n8n.acme.example/webhook/crm', operations: ['person.created', 'opportunity.*'], description: 'n8n lead flow', secret: 's3cret-value' } });
    expect(created.status, JSON.stringify(created.body)).toBe(200);
    expect(created.data).toMatchObject({ targetUrl: 'https://n8n.acme.example/webhook/crm', operations: ['person.created', 'opportunity.*'], description: 'n8n lead flow', secret: 's3cret-value' });
    const row = h.db.prepare('SELECT active, secret_ciphertext FROM native_webhooks').get() as { active: number; secret_ciphertext: string };
    expect(row.active).toBe(1);
    expect(row.secret_ciphertext).not.toContain('s3cret');
    const listed = await gql('GetWebhooks', 'webhooks', {});
    expect(listed.data).toHaveLength(1);
    expect(listed.data[0]).toMatchObject({ id: created.data.id, targetUrl: 'https://n8n.acme.example/webhook/crm', secret: 's3cret-value' });
  });

  it('updates through { id, update } and deletes by id', async () => {
    const { data } = await gql('CreateWebhook', 'createWebhook', { input: { targetUrl: 'https://crm.acme.example/hook', operations: ['*.*'], description: '', secret: '' } });
    const updated = await gql('UpdateWebhook', 'updateWebhook', { input: { id: data.id, update: { targetUrl: 'https://n8n.acme.example/webhook/two', operations: ['task.updated'], description: 'Tasks', secret: 'new' } } });
    expect(updated.status, JSON.stringify(updated.body)).toBe(200);
    expect(updated.data).toMatchObject({ id: data.id, targetUrl: 'https://n8n.acme.example/webhook/two', operations: ['task.updated'], description: 'Tasks', secret: 'new' });
    expect((await gql('DeleteWebhook', 'deleteWebhook', { id: data.id })).status).toBe(200);
    expect((await gql('GetWebhooks', 'webhooks', {})).data).toEqual([]);
  });

  it('refuses hosts outside the allowlist, malformed operations and non-admins', async () => {
    expect((await gql('CreateWebhook', 'createWebhook', { input: { targetUrl: 'https://evil.example/hook', operations: ['*.*'] } })).status).toBe(400);
    expect((await gql('CreateWebhook', 'createWebhook', { input: { targetUrl: 'http://n8n.acme.example/hook', operations: ['*.*'] } })).status).toBe(400);
    expect((await gql('CreateWebhook', 'createWebhook', { input: { targetUrl: 'https://n8n.acme.example/hook', operations: ['drop table'] } })).status).toBe(400);
    expect((await gql('CreateWebhook', 'createWebhook', { input: { targetUrl: 'https://n8n.acme.example/hook', operations: ['*.*'] } }, 'member')).status).toBe(403);
  });
});

describe('webhook operation matching', () => {
  it('maps CRM events to Twenty operations and honours wildcards and legacy subscriptions', () => {
    const contactCreated = { objectType: 'contact', action: 'created' };
    expect(twentyOperation(contactCreated)).toBe('person.created');
    expect(twentyOperation({ objectType: 'task', action: 'update' })).toBe('task.updated');
    expect(webhookMatches(['person.created'], 'crm.created', contactCreated)).toBe(true);
    expect(webhookMatches(['person.*'], 'crm.created', contactCreated)).toBe(true);
    expect(webhookMatches(['*.created'], 'crm.created', contactCreated)).toBe(true);
    expect(webhookMatches(['*.*'], 'crm.created', contactCreated)).toBe(true);
    expect(webhookMatches(['company.created'], 'crm.created', contactCreated)).toBe(false);
    expect(webhookMatches(['person.deleted'], 'crm.created', contactCreated)).toBe(false);
    expect(webhookMatches(['crm.created'], 'crm.created', contactCreated)).toBe(true);
    expect(webhookMatches([], 'webhook.self-test', {})).toBe(true);
  });
});
