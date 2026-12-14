import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { handleHubSso } from '../src/hub-sso';
import type { Env } from '../src/types';
// @ts-expect-error plain ESM build script
import { APPROVED_DOMAINS, HUB_BUTTON, HUB_HEADER, INVITE_FORM_START, INVITE_HEADER, RESEND_BUTTON, hubInvite } from '../scripts/patch-twenty-hub-invite.mjs';

// Invite = Option A: people are added in the hub. Members › Invite opens the hub user admin in a new
// tab; the pending-invitation list (legacy revoke) stays.
it('replaces the email invite form with "Add people in Hub", idempotently, keeping revoke', () => {
  const chunk = readFileSync(new URL('../frontend/assets/SettingsWorkspaceMembers-QsW--6Cp.js', import.meta.url), 'utf8');
  const patched = hubInvite(chunk);
  expect(patched).toContain(HUB_BUTTON);
  expect(patched).toContain(HUB_HEADER);
  expect(patched).not.toContain(INVITE_FORM_START);
  expect(patched).not.toContain(INVITE_HEADER);
  expect(patched).not.toContain(RESEND_BUTTON);
  expect(patched).not.toContain(APPROVED_DOMAINS);
  expect(patched).toContain('onClick:()=>{_(c.id)}'); // revoke button stays
  expect(patched).toContain('"_blank","noopener,noreferrer"');
  expect(hubInvite(patched)).toBe(patched);
});

it('redirects /_hub/people to the hub user admin on the configured hub origin', async () => {
  const response = (await handleHubSso(new Request('https://crm.acme.example/_hub/people'), { HUB_LOGIN_URL: 'https://hub.acme.example/login' } as Env))!;
  expect(response.status).toBe(302);
  expect(response.headers.get('location')).toBe('https://hub.acme.example/admin/users');
  expect((await handleHubSso(new Request('https://crm.acme.example/_hub/people'), {} as Env))!.status).toBe(404);
});
