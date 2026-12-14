import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { handleGraphql } from '../src/graphql-compat';
import { crmHarness } from './helpers/crm-harness';
// @ts-expect-error plain ESM build script
import { COMMUNICATIONS_HIDDEN, COMMUNICATIONS_ITEM, hideCloudUi } from '../scripts/patch-twenty-hide-cloud-ui.mjs';

// the owner: no broken buttons. The settings menu (bundle s6t) shows an item unless its isHidden
// rule fires: Billing needs clientConfig.billing.isBillingEnabled, Admin panel needs
// canImpersonate/canAccessFullAdminPanel, the rest need a currentUserWorkspace.permissionFlags
// entry. Cloud-only surfaces must therefore get none of those.
let h: ReturnType<typeof crmHarness>;
beforeEach(() => { h = crmHarness(); });
afterEach(() => h.db.close());
const currentUser = async (role='owner') => {
  const response = (await handleGraphql(new Request('https://crm.example.test/graphql', { method: 'POST', headers: h.headers(role), body: JSON.stringify({ operationName: 'GetCurrentUser', variables: {}, query: 'query GetCurrentUser { currentUser { id } }' }) }), h.env))!;
  return ((await response.json()) as any).data.currentUser;
};

it('gives even an owner no flag that unhides Cloud-only settings items', async () => {
  const user = await currentUser();
  expect(user.canAccessFullAdminPanel).toBe(false);
  expect(user.canImpersonate).toBe(false);
  const flags: string[] = user.currentUserWorkspace.permissionFlags;
  for (const cloud of ['APPLICATIONS', 'MARKETPLACE_APPS', 'AI_SETTINGS', 'SECURITY']) expect(flags).not.toContain(cloud);
  for (const kept of ['WORKSPACE', 'DATA_MODEL', 'WORKSPACE_MEMBERS', 'API_KEYS_AND_WEBHOOKS', 'AI', 'WORKFLOWS', 'IMPORT_CSV', 'EXPORT_CSV']) expect(flags).toContain(kept);
});

it('keeps billing off in the client config', () => {
  expect(readFileSync(new URL('../src/frontend-config.ts', import.meta.url), 'utf8')).toMatch(/isBillingEnabled: false/);
});

it('hides Settings › Communications in the shipped bundle, idempotently', () => {
  const bundle = readFileSync(new URL('../frontend/assets/index-D6X3OEUa.js', import.meta.url), 'utf8');
  const patched = hideCloudUi(bundle);
  expect(patched).toContain(COMMUNICATIONS_HIDDEN);
  expect(patched).not.toContain(COMMUNICATIONS_ITEM);
  expect(hideCloudUi(patched)).toBe(patched);
});

it('shows native connection setup only to existing owner/admin roles even before providers are configured',async()=>{
  for(const role of ['owner','admin'])expect((await currentUser(role)).currentUserWorkspace.permissionFlags).toContain('CONNECTED_ACCOUNTS');
  expect((await currentUser('member')).currentUserWorkspace.permissionFlags).not.toContain('CONNECTED_ACCOUNTS');
});
