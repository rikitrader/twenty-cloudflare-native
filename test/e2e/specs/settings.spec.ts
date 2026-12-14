import { expect, settle, test } from '../support/fixtures';

test('settings > webhooks: create webhook targeting n8n.acme.example', async ({ page, shot }) => {
  await page.goto('/settings/mcp-apis/webhooks/new');
  await settle(page, 1500);
  await shot('new-webhook');
  const url = 'https://n8n.acme.example/webhook/e2e-clickthrough';
  await page.getByPlaceholder('https://example.com/webhook').fill(url);
  await page.getByRole('button', { name: /^Save/ }).click();
  await settle(page, 2000);
  await shot('webhook-saved');
  await expect(page, 'navigated off /new after save').not.toHaveURL(/webhooks\/new$/);
  await page.goto('/settings/mcp-apis#webhooks');
  await settle(page, 2000);
  await shot('webhooks-list');
  await expect(page.getByText('n8n.acme.example').first(), 'webhook listed').toBeVisible();
});

test('settings > API keys: create key and show token', async ({ page, shot }) => {
  await page.goto('/settings/mcp-apis/apis/new');
  await settle(page, 1500);
  await page.getByPlaceholder('E.g. backoffice integration').fill('E2E Key');
  await shot('new-key');
  await page.getByRole('button', { name: /^Save/ }).click();
  await settle(page, 2500);
  await shot('key-created');
  await expect(page, 'navigated to the key detail page').toHaveURL(/mcp-apis\/apis\/[0-9a-f-]{36}/);
  const tokenVisible = page.getByText(/twenty_[A-Za-z0-9]{20,}/).first()
    .or(page.locator('input[value^="twenty_"], textarea').first());
  await expect(tokenVisible, 'generated API key token is shown once').toBeVisible();
});

test('members: "Add people in Hub" opens the hub user admin; legacy invitation revoke still works', async ({ page, shot }) => {
  // Seed one legacy pending invitation (people are now added in the hub, so the UI no longer creates them).
  const seeded = await page.request.post('/api/crm/invitations', { data: { email: 'invitee.e2e@example.invalid', role: 'member' } });
  expect(seeded.status(), `seed invitation: ${await seeded.text()}`).toBe(201);
  await page.goto('/settings/members#invite');
  await settle(page, 1500);
  await shot('invite-tab');
  await expect(page.getByPlaceholder('tim@apple.com, jony.ive@apple.dev'), 'email invite form is gone').toHaveCount(0);
  const addPeople = page.getByRole('button', { name: 'Add people in Hub' });
  await expect(addPeople, 'Add people in Hub button').toBeVisible();
  // Record the popup's navigation: CRM redirect, then the hub's user admin.
  const seen: string[] = [];
  page.context().on('request', request => { if (/_hub|hub\.example/.test(request.url())) seen.push(request.url()); });
  const [popup] = await Promise.all([page.waitForEvent('popup'), addPeople.click()]);
  await expect.poll(() => seen, 'popup goes /_hub/people → hub user admin (the fake hub host does not resolve)').toEqual([`${new URL(page.url()).origin}/_hub/people`, 'https://hub.example.invalid/admin/users']);
  await popup.close();
  // Legacy pending invitations stay listed under the button with a revoke (trash) action only.
  await expect(page.getByText('invitee.e2e@example.invalid').first(), 'pending invitation listed').toBeVisible();
  await expect(page.getByText('Approved Domains'), 'approved domains hidden').toHaveCount(0);
  await expect(page.getByRole('button', { name: /refresh|resend/i }), 'no resend button (no mail provider)').toHaveCount(0);
  await page.getByRole('button', { name: 'trash action' }).click();
  await settle(page, 2000);
  await shot('revoked');
  await expect(page.getByText('invitee.e2e@example.invalid'), 'invitation removed after revoke').toHaveCount(0);
});

test('profile name edit persists', async ({ page, shot }) => {
  await page.goto('/settings/profile');
  await settle(page, 1500);
  const first = page.getByPlaceholder(/first name|tim/i).first();
  const last = page.getByPlaceholder(/last name|cook/i).first();
  await first.fill('Riley');
  await last.fill('Owner-E2E');
  await last.press('Tab');
  await settle(page, 2000);
  await shot('profile-edited');
  await page.reload();
  await settle(page, 2000);
  await shot('profile-reloaded');
  await expect(page.getByPlaceholder(/first name|tim/i).first(), 'first name persisted').toHaveValue('Riley');
  await expect(page.getByPlaceholder(/last name|cook/i).first(), 'last name persisted').toHaveValue('Owner-E2E');
});

test('locale shows English, not Afrikaans', async ({ page, shot }) => {
  await page.goto('/settings/experience');
  await settle(page, 1500);
  await shot('experience');
  await expect.soft(page.getByText('Afrikaans', { exact: true }), 'language selector must not show Afrikaans').toHaveCount(0);
  await expect(page.getByText(/^English/).first(), 'language selector shows English').toBeVisible();
});

const CLOUD_ONLY = [/Billing/i, /Admin Panel/i, /Applications/i, /Marketplace/i, /Impersonat/i, /\bSSO\b/, /Security/i, /\bLab\b/i, /Releases/i];

test('settings menu hides Cloud-only entries', async ({ page, shot }) => {
  await page.goto('/settings/profile');
  await settle(page, 1500);
  const advanced = page.getByRole('switch', { name: 'Advanced' });
  if (await advanced.isVisible().catch(() => false)) {
    await advanced.check({ force: true }).catch(() => advanced.click({ force: true }));
    await settle(page, 1000);
  }
  await shot('settings-menu-advanced');
  const navText = (await page.locator('a[href^="/settings/"], button').allInnerTexts()).join('\n');
  const visibleCloud = CLOUD_ONLY.filter(re => re.test(navText)).map(String);
  expect.soft(visibleCloud, `Cloud-only entries visible in settings menu. Menu: ${navText.replace(/\n+/g, ' | ')}`).toEqual([]);

  const leaks: string[] = [];
  for (const path of ['/settings/billing', '/settings/applications', '/settings/admin-panel', '/settings/general#security', '/settings/security/sso/new']) {
    await page.goto(path);
    await settle(page, 1500);
    const body = await page.locator('body').innerText();
    const notFound = /Off the beaten path|not found|404/i.test(body);
    const redirectedAway = !page.url().includes(path.split('#')[0]);
    // /settings/general is a legitimate page; for it only the SSO content below counts as a leak.
    if (!notFound && !redirectedAway && !path.includes('#security')) leaks.push(`${path} renders (${page.url()})`);
    if (path.includes('#security') && /Configure an SSO connection|Add SSO Identity Provider/.test(body)) leaks.push('General > Security tab shows SSO admin');
    if (path.includes('applications') && /Marketplace/.test(body)) leaks.push('Applications page shows Marketplace tab');
    await shot(`route-${path.replace(/[^a-z]+/gi, '-')}`);
  }
  expect(leaks, 'Cloud-only routes reachable').toEqual([]);
});
