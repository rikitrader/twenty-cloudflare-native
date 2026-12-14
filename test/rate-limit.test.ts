import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { handleD1Crm } from '../src/d1-crm';
import { d1RateLimiter, pruneRateCounters, withD1RateLimiter } from '../src/rate-limit';
import type { Env } from '../src/types';
import { crmHarness } from './helpers/crm-harness';

// The Workers ratelimit binding never refused a burst in production (forms: 90 calls, 0 × 429), so
// OPS_RATE_LIMITER is a D1 fixed-window counter: one atomic UPSERT ... RETURNING per check.
let h: ReturnType<typeof crmHarness>;
beforeEach(() => { h = crmHarness(); vi.useFakeTimers(); vi.setSystemTime(new Date('2026-10-27T12:00:05.000Z')); });
afterEach(() => { vi.useRealTimers(); h.db.close(); });

it('allows 60 calls per key per minute, refuses the 61st, and keeps keys separate', async () => {
  const limiter = d1RateLimiter(h.env);
  for (let i = 1; i <= 60; i++) expect((await limiter.limit({ key: 'crm:w:agent' })).success, `call ${i}`).toBe(true);
  expect((await limiter.limit({ key: 'crm:w:agent' })).success).toBe(false);
  expect((await limiter.limit({ key: 'crm:w:someone-else' })).success).toBe(true);
  vi.setSystemTime(new Date('2026-10-27T12:01:00.000Z'));
  expect((await limiter.limit({ key: 'crm:w:agent' })).success, 'next window starts fresh').toBe(true);
});

it('returns 429 on the 61st REST call in a window for the same actor', async () => {
  const env = withD1RateLimiter({ ...h.env, OPS_RATE_LIMITER: { limit: async () => ({ success: true }) } } as unknown as Env);
  const get = () => handleD1Crm(new Request('https://crm.example.test/api/crm/companies', { headers: h.headers('member') }), env);
  for (let i = 1; i <= 60; i++) expect((await get())!.status, `call ${i}`).toBe(200);
  const refused = (await get())!;
  expect(refused.status).toBe(429);
  expect(await refused.json()).toEqual({ error: 'rate limit exceeded' });
});

it('honours OPS_RATE_LIMIT_PER_MINUTE, fails open when D1 errors, and prunes old windows', async () => {
  const strict = d1RateLimiter({ ...h.env, OPS_RATE_LIMIT_PER_MINUTE: '2' } as unknown as Env);
  expect([(await strict.limit({ key: 'k' })).success, (await strict.limit({ key: 'k' })).success, (await strict.limit({ key: 'k' })).success]).toEqual([true, true, false]);
  const broken = d1RateLimiter({ CRM_DB: { prepare: () => { throw new Error('d1 down'); } } } as unknown as Env);
  expect((await broken.limit({ key: 'k' })).success).toBe(true);
  expect((await broken.limit({ key: 'signin:a@b.c', failClosed: true })).success, 'credential keys fail closed').toBe(false);
  vi.setSystemTime(new Date('2026-10-29T12:00:00.000Z'));
  await pruneRateCounters(h.env);
  expect(h.db.prepare('SELECT COUNT(*) AS n FROM rate_counters').get()).toEqual({ n: 0 });
});

it('fails closed on D1 errors at the sign-in, signup and password-reset call sites', () => {
  const read = (path: string) => readFileSync(new URL(`../src/${path}`, import.meta.url), 'utf8');
  expect(read('graphql-compat.ts')).toMatch(/OPS_RATE_LIMITER\.limit\(\{ key, failClosed: true \}\)/);
  expect(read('password-reset.ts')).toMatch(/limit\(\{ key: `password-reset:\$\{normalizedEmail\}`, failClosed: true \}\)/);
  const signup = read('workspace-signup.ts');
  expect(signup).toMatch(/key:`workspace-create:\$\{authenticated\.subject\}`,failClosed:true/);
  expect(signup).toMatch(/key:`signup:\$\{email\}`,failClosed:true/);
});

it('no wrangler config re-wires the permissive ratelimit binding', () => {
  for (const config of ['wrangler.jsonc', 'wrangler.acme.jsonc', 'wrangler.globex.jsonc', 'wrangler.canary.jsonc', 'wrangler.staging.jsonc', 'wrangler.example.jsonc', 'test/e2e/wrangler.e2e.jsonc'])
    expect(readFileSync(new URL(`../${config}`, import.meta.url), 'utf8'), config).not.toContain('"ratelimits"');
});
