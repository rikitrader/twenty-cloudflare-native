import type { Browser, Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { E2E_BASE_URL } from '../support/env';
import { gql, must } from '../support/gql';

/** Settings › Record rules, clicked through against the local worker and its D1. Nothing is faked. */
const MEMBER = { email: 'rules.member@example.invalid', password: 'E2e-Member-Passw0rd!' };

async function signIn(browser: Browser): Promise<Page> {
  const context = await browser.newContext({ ignoreHTTPSErrors: true, baseURL: E2E_BASE_URL, viewport: { width: 1440, height: 900 }, locale: 'en-US', storageState: { cookies: [], origins: [] } });
  const page = await context.newPage();
  await page.goto('/');
  await page.getByText('Continue', { exact: true }).click();
  await page.locator('input[type=email], input[name=email], input[placeholder*="mail" i]').first().fill(MEMBER.email);
  await page.keyboard.press('Enter');
  await page.locator('input[type=password]').first().fill(MEMBER.password);
  await page.keyboard.press('Enter');
  await page.waitForURL(/\/objects\//, { timeout: 30_000 });
  return page;
}

test('record rules: an admin limits a role, the person sees only those records, and it can be undone', async ({ page, shot, browser }) => {
  await page.goto('/settings/profile');
  await page.getByText('Record rules', { exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Record rules' })).toBeVisible();

  const role = must(await gql(page.request, 'CreateOneRole', 'mutation CreateOneRole { createOneRole { id } }', { createRoleInput: { label: 'E2E Limited Sales', canReadAllObjectRecords: true } }, '/metadata'), 'role');
  const roleId = role.createOneRole.id as string;
  const invitation = await page.request.post('/api/crm/invitations', { data: { email: MEMBER.email, role: 'member' } });
  expect(invitation.ok()).toBe(true);
  const anonymous = await browser.newContext({ ignoreHTTPSErrors: true, baseURL: E2E_BASE_URL, storageState: { cookies: [], origins: [] } });
  must(await gql(anonymous.request, 'SignUpInWorkspace', 'mutation SignUpInWorkspace { signUpInWorkspace { loginToken { token } } }',
    { ...MEMBER, workspacePersonalInviteToken: (await invitation.json()).data.token }, '/metadata'), 'member sign-up');
  await anonymous.close();
  const roles = must(await gql(page.request, 'GetRoles', 'query GetRoles { getRoles { id workspaceMembers { id userEmail } } }', {}, '/metadata'), 'roles').getRoles as any[];
  const memberId = roles.flatMap(item => item.workspaceMembers).find((item: any) => JSON.stringify(item).includes(MEMBER.email)).id;
  must(await gql(page.request, 'UpdateWorkspaceMemberRole', 'mutation UpdateWorkspaceMemberRole { updateWorkspaceMemberRole { id } }', { workspaceMemberId: memberId, roleId }, '/metadata'), 'assign role');
  for (const name of ['visible', 'hidden']) must(await gql(page.request, 'CreateOnePerson', 'mutation CreateOnePerson($input: PersonCreateInput!) { createPerson(data: $input) { id } }',
    { input: { firstName: name, lastName: "Rules", email: `rules.${name}@example.invalid` } }), `person ${name}`);

  await page.goto(`/settings/record-rules?role=${roleId}`);
  await expect(page.getByText('1 person has this role.')).toBeVisible();
  await page.getByLabel('Record type').selectOption({ label: 'People' });
  await expect(page.getByText('No rules yet')).toBeVisible();
  await page.getByRole('button', { name: 'Add rule' }).click();
  await page.getByLabel('Field', { exact: true }).selectOption({ label: 'Email' });
  await page.getByLabel('Condition').selectOption({ label: 'contains' });

  // Refused: nothing typed. The message says so and what was chosen stays on screen.
  await page.getByRole('button', { name: 'Save rules' }).click();
  await expect(page.getByRole('status')).toContainText('Nothing was saved.');
  await expect(page.getByLabel('Condition')).toHaveValue('CONTAINS');

  await page.getByLabel('Value').fill('rules.visible');
  await shot('rule-built');
  await page.getByRole('button', { name: 'Save rules' }).click();
  await expect(page.getByRole('status')).toHaveText('Saved. The rules are in force now.');

  const member = await signIn(browser);
  await member.goto('/objects/people');
  await expect(member.getByText('rules.visible@example.invalid').first()).toBeVisible({ timeout: 20_000 });
  await expect(member.getByText('rules.hidden@example.invalid')).toHaveCount(0);
  await member.screenshot({ path: 'test/e2e/shots/record-rules-member-limited.png' });

  await page.reload();
  await page.getByLabel('Record type').selectOption({ label: 'People' });
  await expect(page.getByLabel('Value')).toHaveValue('rules.visible');
  await shot('rule-after-reload');
  page.once('dialog', dialog => dialog.accept());
  await page.getByRole('button', { name: 'Remove all rules' }).click();
  await expect(page.getByRole('status')).toHaveText('All rules removed.');
  await member.reload();
  await expect(member.getByText('rules.hidden@example.invalid').first()).toBeVisible({ timeout: 20_000 });
  await member.context().close();
});
