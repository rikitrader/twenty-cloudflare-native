import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { handleGraphql } from '../src/graphql-compat';
import { memberLocale } from '../src/branding';
import { crmHarness } from './helpers/crm-harness';

// Claude audit D-4, D-13, D-14, D-16.
let h: ReturnType<typeof crmHarness>;
beforeEach(() => { h = crmHarness(); });
afterEach(() => h.db.close());
const post = async (operationName: string, variables: Record<string, unknown>, env = h.env, headers: Record<string, string> = { 'content-type': 'application/json' }) => {
  const response = (await handleGraphql(new Request('https://crm.example.test/graphql', { method: 'POST', headers, body: JSON.stringify({ operationName, variables, query: `query ${operationName} { x }` }) }), env))!;
  return { status: response.status, body: await response.json() as Record<string, any> };
};

it('maps English locales onto the locale Twenty ships (not Afrikaans)', () => {
  expect(memberLocale({ BRAND_LOCALE: 'en-US' } as never, undefined, undefined)).toBe('en');
  expect(memberLocale({} as never, 'en-GB', undefined)).toBe('en');
  expect(memberLocale({} as never, 'es-VE', undefined)).toBe('es-ES');
});

describe('behind the hub', () => {
  const hubEnv = () => ({ ...h.env, HUB_REQUIRED: 'true', HUB_LOGIN_URL: 'https://hub.example.test' }) as never;
  it.each(['CheckUserExists', 'EmailPasswordResetLink', 'ValidatePasswordResetToken', 'UpdatePasswordViaResetToken'])('refuses %s (no enumeration, no unusable reset mails)', async op => {
    const result = await post(op, { email: 'owner@example.invalid', passwordResetToken: 'x', newPassword: 'x' }, hubEnv());
    expect(result.status).toBe(403);
    expect(result.body.errors[0].extensions.code).toBe('HUB_REQUIRED');
  });
  it('does not advertise password sign-in', async () => {
    const result = await post('GetPublicWorkspaceDataById', { id: h.workspace }, hubEnv());
    expect(result.body.data.getPublicWorkspaceDataById.authProviders.password).toBe(false);
  });
});

it('pages up to 200 records, as Export View requests', async () => {
  for (const op of [['FindManyPeople', 'people'], ['FindManyTasks', 'tasks']]) {
    const response = (await handleGraphql(new Request('https://crm.example.test/graphql', { method: 'POST', headers: h.headers(), body: JSON.stringify({ operationName: op[0], variables: { filter: {}, limit: 200 }, query: `query ${op[0]} { ${op[1]} { edges { node { id } } } }` }) }), h.env))!;
    expect(response.status, op[0]).toBe(200);
  }
});

it('defaults the member time zone to the browser (system), not UTC', async () => {
  const response = (await handleGraphql(new Request('https://crm.example.test/graphql', { method: 'POST', headers: h.headers(), body: JSON.stringify({ operationName: 'GetCurrentUser', variables: {}, query: 'query GetCurrentUser { currentUser { id } }' }) }), h.env))!;
  const body = await response.json() as Record<string, any>;
  expect(JSON.stringify(body)).toContain('"timeZone":"system"');
  expect(JSON.stringify(body)).not.toContain('"timeZone":"UTC"');
});

describe('status endpoints', () => {
  const get = async (path: string, extra: Record<string, unknown> = {}, headers: Record<string, string> = {}) => {
    const { handleStatusRoutes } = await import('../src/status-routes');
    const response = (await handleStatusRoutes(new Request(`https://crm.example.test${path}`, { headers }), { ...h.env, ...extra } as never))!;
    return { status: response.status, text: await response.text() };
  };
  it('keeps only the readiness summary public', async () => {
    const result = await get('/_status');
    expect(result.status).toBe(200);
    expect(JSON.parse(result.text)).toEqual({ status: 'ok', productionReady: false, productionReadiness: expect.any(Object) });
  });
  it('requires the ops bearer for operational detail', async () => {
    expect((await get('/_status/g3')).status).toBe(401);
    expect((await get('/_status/continuity')).status).toBe(401);
    const detailed = await get('/_status', { OPS_TOKEN: 'ops-secret-for-tests' }, { authorization: 'Bearer ops-secret-for-tests' });
    expect(JSON.parse(detailed.text)).toHaveProperty('providers');
  });
  it('shows the last backup error to operators only', async () => {
    const extra = { OPS_TOKEN: 'ops-secret-for-tests', STATUS_KV: { get: async (key: string) => ({ 'last-backup': 'A', 'last-backup-error': 'artifact verify failed' } as Record<string, string>)[key] ?? null } };
    expect(JSON.parse((await get('/_status', extra, { authorization: 'Bearer ops-secret-for-tests' })).text).backup).toEqual({ lastCompletedAt: 'A', lastAttemptAt: null, lastError: 'artifact verify failed' });
    expect((await get('/_status', extra)).text).not.toContain('verify failed');
  });
});
