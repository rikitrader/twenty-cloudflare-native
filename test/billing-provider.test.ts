import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { billingProvider, handleStripeWebhook } from '../src/billing-provider';
import type { Env } from '../src/types';

const workspaceId = 'f76f5343-4bc2-47aa-924a-86dc5c9a76ed';
let db: DatabaseSync;
let env: Env;

beforeEach(() => {
  db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys=ON');
  for (const name of readdirSync(new URL('../migrations/', import.meta.url)).filter(name => name.endsWith('.sql')).sort()) db.exec(readFileSync(new URL(`../migrations/${name}`, import.meta.url), 'utf8'));
  const prepare = (sql: string) => ({ bind(...values: unknown[]) { const statement = db.prepare(sql); return { first: async <T>() => statement.get(...values as never[]) as T ?? null, all: async <T>() => ({ results: statement.all(...values as never[]) as T[] }), run: async () => ({ success: true, meta: statement.run(...values as never[]) }) }; } });
  env = {
    CRM_DB: {
      prepare,
      batch: async (statements: { run: () => Promise<unknown> }[]) => { db.exec('BEGIN'); try { const output = []; for (const statement of statements) output.push(await statement.run()); db.exec('COMMIT'); return output; } catch (cause) { db.exec('ROLLBACK'); throw cause; } },
    },
    SERVER_URL: 'https://crm.example.com',
    BILLING_PROVIDER_ENABLED: 'true',
    STRIPE_SECRET_KEY: 'sk_test_real_adapter_test',
    STRIPE_WEBHOOK_SECRET: 'whsec_test',
    STRIPE_PRO_MONTH_PRICE_ID: 'price_pro_month',
  } as unknown as Env;
  db.prepare('INSERT INTO workspaces (id,name,created_at) VALUES (?,?,?)').run(workspaceId, 'Billing', new Date().toISOString());
});

afterEach(() => { vi.unstubAllGlobals(); db.close(); });

it('creates a real Stripe checkout request and stores the provider session', async () => {
  const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
    expect(String(init.body)).toContain('line_items%5B0%5D%5Bprice%5D=price_pro_month');
    expect(new Headers(init.headers).get('authorization')).toBe('Bearer sk_test_real_adapter_test');
    return Response.json({ id: 'cs_test_123', url: 'https://checkout.stripe.com/c/pay/cs_test_123', customer: 'cus_123' });
  });
  vi.stubGlobal('fetch', fetchMock);
  const response = (await billingProvider('CheckoutSession', { plan: 'PRO', recurringInterval: 'MONTH', requirePaymentMethod: true, successUrlPath: '/settings/billing' }, new Request('https://crm.example.com/graphql'), env, workspaceId, { subject: 'user:owner', role: 'owner' }))!;
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ data: { checkoutSession: { url: 'https://checkout.stripe.com/c/pay/cs_test_123' } } });
  expect(db.prepare('SELECT customer_id,checkout_session_id FROM billing_provider_customers WHERE workspace_id=?').get(workspaceId)).toEqual({ customer_id: 'cus_123', checkout_session_id: 'cs_test_123' });
});

it('fails closed instead of returning a mocked checkout when Stripe is not configured', async () => {
  env.STRIPE_SECRET_KEY = undefined;
  const response = (await billingProvider('CheckoutSession', { plan: 'PRO', recurringInterval: 'MONTH' }, new Request('https://crm.example.com/graphql'), env, workspaceId, { subject: 'user:owner', role: 'owner' }))!;
  expect(response.status).toBe(503);
  expect((await response.json() as any).errors[0].extensions.code).toBe('PROVIDER_NOT_CONFIGURED');
});

async function signature(raw: string, timestamp: number): Promise<string> {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode('whsec_test'), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const digest = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${timestamp}.${raw}`));
  return [...new Uint8Array(digest)].map(value => value.toString(16).padStart(2, '0')).join('');
}

it('verifies and idempotently reconciles signed Stripe webhooks', async () => {
  const timestamp = Math.floor(Date.now() / 1000);
  const raw = JSON.stringify({ id: 'evt_123', type: 'checkout.session.completed', created: timestamp, data: { object: { id: 'cs_123', customer: 'cus_123', subscription: 'sub_123', status: 'complete', metadata: { workspaceId } } } });
  const header = `t=${timestamp},v1=${await signature(raw, timestamp)}`;
  const request = () => new Request('https://crm.example.com/webhooks/stripe', { method: 'POST', headers: { 'stripe-signature': header }, body: raw });
  expect((await handleStripeWebhook(request(), env)).status).toBe(204);
  expect((await handleStripeWebhook(request(), env)).status).toBe(204);
  expect(db.prepare('SELECT COUNT(*) as count FROM billing_provider_events').get()).toEqual({ count: 1 });
  expect(db.prepare('SELECT customer_id,subscription_id FROM billing_provider_customers WHERE workspace_id=?').get(workspaceId)).toEqual({ customer_id: 'cus_123', subscription_id: 'sub_123' });
});
