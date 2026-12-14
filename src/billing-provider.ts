import type { Env } from './types';

type Vars = Record<string, unknown>;
type Actor = { subject: string; role: string };
type StripeObject = Record<string, unknown>;

const operations = new Set(['CheckoutSession', 'BillingPortalSession']);
const admin = (role: string) => role === 'owner' || role === 'admin';
const error = (message: string, status = 400, code = status === 403 ? 'FORBIDDEN' : 'BAD_USER_INPUT') =>
  Response.json({ errors: [{ message, extensions: { code } }] }, { status });
const object = (value: unknown): StripeObject => value && typeof value === 'object' && !Array.isArray(value) ? value as StripeObject : {};

function configured(env: Env): boolean {
  return env.BILLING_PROVIDER_ENABLED === 'true' && Boolean(env.STRIPE_SECRET_KEY && env.STRIPE_WEBHOOK_SECRET);
}

function safePath(value: unknown, fallback: string): string {
  const path = typeof value === 'string' ? value : '';
  return path.startsWith('/') && !path.startsWith('//') && !path.includes('\\') ? path : fallback;
}

function priceId(env: Env, planValue: unknown, intervalValue: unknown): string | null {
  const plan = String(planValue ?? '').toUpperCase();
  const interval = String(intervalValue ?? '').toUpperCase();
  if (plan === 'PRO' && interval === 'MONTH') return env.STRIPE_PRO_MONTH_PRICE_ID ?? null;
  if (plan === 'PRO' && interval === 'YEAR') return env.STRIPE_PRO_YEAR_PRICE_ID ?? null;
  if (plan === 'ENTERPRISE' && interval === 'MONTH') return env.STRIPE_ENTERPRISE_MONTH_PRICE_ID ?? null;
  if (plan === 'ENTERPRISE' && interval === 'YEAR') return env.STRIPE_ENTERPRISE_YEAR_PRICE_ID ?? null;
  return null;
}

async function stripe(env: Env, path: string, body: URLSearchParams, idempotencyKey: string): Promise<StripeObject> {
  const response = await fetch(`https://api.stripe.com/v1/${path}`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${env.STRIPE_SECRET_KEY}`,
      'content-type': 'application/x-www-form-urlencoded',
      'idempotency-key': idempotencyKey,
    },
    body,
    signal: AbortSignal.timeout(15_000),
  });
  const payload = object(await response.json().catch(() => ({})));
  if (!response.ok) {
    const providerError = object(payload.error);
    throw new Error(String(providerError.message ?? `Stripe HTTP ${response.status}`).slice(0, 300));
  }
  return payload;
}

export async function billingProvider(
  op: string,
  vars: Vars,
  request: Request,
  env: Env,
  workspaceId: string,
  actor: Actor,
): Promise<Response | null> {
  if (!operations.has(op)) return null;
  if (!admin(actor.role)) return error('Workspace administrator required', 403);
  if (!configured(env)) return error('Stripe billing is not configured', 503, 'PROVIDER_NOT_CONFIGURED');
  const origin = new URL(request.url).origin;
  const current = await env.CRM_DB!.prepare('SELECT customer_id as customerId FROM billing_provider_customers WHERE workspace_id=? AND provider=\'stripe\'').bind(workspaceId).first<{ customerId: string | null }>();
  if (op === 'BillingPortalSession') {
    if (!current?.customerId) return error('This workspace does not have a Stripe customer yet', 409, 'BILLING_CUSTOMER_REQUIRED');
    const body = new URLSearchParams({ customer: current.customerId, return_url: `${origin}${safePath(vars.returnUrlPath, '/settings/billing')}` });
    try {
      const session = await stripe(env, 'billing_portal/sessions', body, `portal:${workspaceId}:${crypto.randomUUID()}`);
      if (typeof session.url !== 'string') throw new Error('Stripe did not return a portal URL');
      return Response.json({ data: { billingPortalSession: { url: session.url } } });
    } catch (cause) {
      return error(`Stripe portal creation failed: ${String(cause)}`, 502, 'PROVIDER_ERROR');
    }
  }
  const price = priceId(env, vars.plan, vars.recurringInterval);
  if (!price) return error('The requested billing plan and interval are not configured', 400, 'PRICE_NOT_CONFIGURED');
  const checkoutId = crypto.randomUUID();
  const successPath = safePath(vars.successUrlPath, '/settings/billing');
  const body = new URLSearchParams({
    mode: 'subscription',
    'line_items[0][price]': price,
    'line_items[0][quantity]': '1',
    client_reference_id: workspaceId,
    'metadata[workspaceId]': workspaceId,
    'subscription_data[metadata][workspaceId]': workspaceId,
    success_url: `${origin}${successPath}${successPath.includes('?') ? '&' : '?'}session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${origin}/settings/billing`,
    payment_method_collection: vars.requirePaymentMethod === false ? 'if_required' : 'always',
  });
  if (current?.customerId) body.set('customer', current.customerId);
  try {
    const session = await stripe(env, 'checkout/sessions', body, `checkout:${workspaceId}:${checkoutId}`);
    if (typeof session.id !== 'string' || typeof session.url !== 'string') throw new Error('Stripe did not return a checkout session');
    const now = new Date().toISOString();
    await env.CRM_DB!.prepare("INSERT INTO billing_provider_customers (workspace_id,provider,customer_id,checkout_session_id,updated_at) VALUES (?,'stripe',?,?,?) ON CONFLICT(workspace_id) DO UPDATE SET customer_id=COALESCE(excluded.customer_id,billing_provider_customers.customer_id),checkout_session_id=excluded.checkout_session_id,updated_at=excluded.updated_at")
      .bind(workspaceId, typeof session.customer === 'string' ? session.customer : current?.customerId ?? null, session.id, now).run();
    return Response.json({ data: { checkoutSession: { url: session.url } } });
  } catch (cause) {
    return error(`Stripe checkout creation failed: ${String(cause)}`, 502, 'PROVIDER_ERROR');
  }
}

function hex(bytes: ArrayBuffer): string {
  return [...new Uint8Array(bytes)].map(value => value.toString(16).padStart(2, '0')).join('');
}

function equalHex(left: string, right: string): boolean {
  if (left.length !== right.length || !/^[0-9a-f]+$/i.test(left) || !/^[0-9a-f]+$/i.test(right)) return false;
  let mismatch = 0;
  for (let index = 0; index < left.length; index += 1) mismatch |= left.charCodeAt(index) ^ right.charCodeAt(index);
  return mismatch === 0;
}

async function verifyStripeSignature(rawBody: string, signature: string, secret: string): Promise<boolean> {
  const parts = signature.split(',').map(part => part.trim().split('=', 2));
  const timestamp = parts.find(([key]) => key === 't')?.[1];
  const signatures = parts.filter(([key]) => key === 'v1').map(([, value]) => value);
  if (!timestamp || signatures.length === 0 || Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) return false;
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const expected = hex(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${timestamp}.${rawBody}`)));
  return signatures.some(value => equalHex(expected, value));
}

function workspaceFromEvent(event: StripeObject): string | null {
  const data = object(event.data); const providerObject = object(data.object); const metadata = object(providerObject.metadata);
  const subscriptionDetails = object(providerObject.subscription_details); const subscriptionMetadata = object(subscriptionDetails.metadata);
  const workspaceId = metadata.workspaceId ?? subscriptionMetadata.workspaceId ?? providerObject.client_reference_id;
  return typeof workspaceId === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(workspaceId) ? workspaceId : null;
}

export async function handleStripeWebhook(request: Request, env: Env): Promise<Response> {
  if (request.method !== 'POST') return new Response('method not allowed', { status: 405 });
  if (!configured(env)) return new Response('Stripe billing is not configured', { status: 503 });
  const raw = await request.text();
  if (raw.length > 1_000_000) return new Response('payload too large', { status: 413 });
  const signature = request.headers.get('stripe-signature') ?? '';
  if (!await verifyStripeSignature(raw, signature, env.STRIPE_WEBHOOK_SECRET!)) return new Response('invalid signature', { status: 401 });
  let event: StripeObject;
  try { event = object(JSON.parse(raw)); } catch { return new Response('invalid JSON', { status: 400 }); }
  const eventId = typeof event.id === 'string' ? event.id : '';
  const eventType = typeof event.type === 'string' ? event.type : '';
  const eventCreated = Number(event.created);
  if (!eventId || !eventType || !Number.isSafeInteger(eventCreated)) return new Response('invalid event', { status: 400 });
  const workspaceId = workspaceFromEvent(event);
  const receivedAt = new Date().toISOString();
  const claim = await env.CRM_DB!.prepare("INSERT OR IGNORE INTO billing_provider_events (provider,event_id,event_type,event_created,workspace_id,status,received_at) VALUES ('stripe',?,?,?,?, 'processing',?)").bind(eventId, eventType, eventCreated, workspaceId, receivedAt).run();
  if (Number(claim.meta?.changes ?? 0) !== 1) return new Response(null, { status: 204 });
  try {
    if (!workspaceId) {
      await env.CRM_DB!.prepare("UPDATE billing_provider_events SET status='ignored',processed_at=? WHERE provider='stripe' AND event_id=?").bind(receivedAt, eventId).run();
      return new Response(null, { status: 204 });
    }
    const data = object(event.data); const providerObject = object(data.object);
    const customerId = typeof providerObject.customer === 'string' ? providerObject.customer : null;
    const subscriptionId = eventType.startsWith('customer.subscription.') && typeof providerObject.id === 'string'
      ? providerObject.id
      : typeof providerObject.subscription === 'string' ? providerObject.subscription : null;
    const status = typeof providerObject.status === 'string' ? providerObject.status : eventType === 'checkout.session.completed' ? 'active' : 'unknown';
    const current = await env.CRM_DB!.prepare('SELECT last_event_created as lastEventCreated FROM billing_provider_customers WHERE workspace_id=?').bind(workspaceId).first<{ lastEventCreated: number | null }>();
    if (current?.lastEventCreated && current.lastEventCreated > eventCreated) {
      await env.CRM_DB!.prepare("UPDATE billing_provider_events SET status='ignored',processed_at=? WHERE provider='stripe' AND event_id=?").bind(receivedAt, eventId).run();
      return new Response(null, { status: 204 });
    }
    await env.CRM_DB!.batch([
      env.CRM_DB!.prepare("INSERT INTO billing_provider_customers (workspace_id,provider,customer_id,subscription_id,last_event_created,updated_at) VALUES (?,'stripe',?,?,?,?) ON CONFLICT(workspace_id) DO UPDATE SET customer_id=COALESCE(excluded.customer_id,billing_provider_customers.customer_id),subscription_id=COALESCE(excluded.subscription_id,billing_provider_customers.subscription_id),last_event_created=excluded.last_event_created,updated_at=excluded.updated_at").bind(workspaceId, customerId, subscriptionId, eventCreated, receivedAt),
      env.CRM_DB!.prepare("INSERT INTO workspace_billing (workspace_id,plan,billing_interval,status,updated_at) VALUES (?,'pro','month',?,?) ON CONFLICT(workspace_id) DO UPDATE SET status=excluded.status,updated_at=excluded.updated_at").bind(workspaceId, status, receivedAt),
      env.CRM_DB!.prepare("UPDATE billing_provider_events SET status='processed',processed_at=? WHERE provider='stripe' AND event_id=?").bind(receivedAt, eventId),
    ]);
    return new Response(null, { status: 204 });
  } catch (cause) {
    await env.CRM_DB!.prepare("UPDATE billing_provider_events SET status='failed',error=?,processed_at=? WHERE provider='stripe' AND event_id=?").bind(String(cause).slice(0, 500), new Date().toISOString(), eventId).run();
    return new Response('billing reconciliation failed', { status: 503 });
  }
}
