import { chromium, request as playwrightRequest, type FullConfig } from '@playwright/test';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { E2E_BASE_URL, OWNER, REPORT_PATH, SHOTS_DIR, STATE_DIR } from './env';
import { gql } from './gql';

/**
 * Seeds a fresh local workspace:
 * 1. owner sign-up through the native `SignUp` GraphQL operation (the same op the SPA sends),
 * 2. owner sign-in through the real UI (welcome -> email -> password), saved as storage state,
 * 3. fixture records (company, person, opportunity, task, note, duplicate people) via GraphQL.
 */
export default async function globalSetup(_config: FullConfig) {
  rmSync(SHOTS_DIR, { recursive: true, force: true });
  rmSync(REPORT_PATH, { force: true });
  mkdirSync(SHOTS_DIR, { recursive: true });
  mkdirSync(STATE_DIR, { recursive: true });

  const api = await playwrightRequest.newContext({ baseURL: E2E_BASE_URL, ignoreHTTPSErrors: true });
  const signUp = await gql(api, 'SignUp',
    'mutation SignUp($email: String!, $password: String!) { signUp(email: $email, password: $password) { tokens { accessOrWorkspaceAgnosticToken { token } } } }',
    { email: OWNER.email, password: OWNER.password }, '/metadata');
  if (signUp.status !== 200 && !JSON.stringify(signUp.errors).match(/exist|already/i)) {
    throw new Error(`owner SignUp failed: ${signUp.status} ${JSON.stringify(signUp.errors)}`);
  }
  await api.dispose();

  const browser = await chromium.launch();
  const context = await browser.newContext({ ignoreHTTPSErrors: true, baseURL: E2E_BASE_URL, viewport: { width: 1440, height: 900 }, locale: 'en-US' });
  const page = await context.newPage();
  await page.goto('/');
  await page.getByText('Continue', { exact: true }).click();
  await page.locator('input[type=email], input[name=email], input[placeholder*="mail" i]').first().fill(OWNER.email);
  await page.keyboard.press('Enter');
  const password = page.locator('input[type=password]').first();
  await password.waitFor({ timeout: 15_000 });
  await password.fill(OWNER.password);
  await page.keyboard.press('Enter');
  await page.waitForURL(/\/objects\//, { timeout: 30_000 });
  await page.screenshot({ path: join(SHOTS_DIR, '00-setup-signed-in.png') });
  await context.storageState({ path: join(STATE_DIR, 'owner.json') });

  const r = context.request;
  // Each record is tried in the Twenty client shape first, then in the narrower shape the native
  // runtime accepts. Every rejected Twenty-shape input is recorded as a seed warning in report.json.
  const seedWarnings: string[] = [];
  async function create(type: string, variants: Record<string, unknown>[]): Promise<string> {
    const op = `CreateOne${type}`;
    const field = `create${type}`;
    for (const input of variants) {
      const res = await gql(r, op, `mutation ${op}($input: ${type}CreateInput!) { ${field}(data: $input) { id } }`, { input });
      if (res.status === 200 && !res.errors?.length && res.data?.[field]?.id) return res.data[field].id;
      seedWarnings.push(`${op} ${JSON.stringify(input)} -> ${res.status} ${res.errors?.map(e => e.message).join(' | ')}`);
    }
    throw new Error(`seed ${op} failed for every input shape: ${seedWarnings.slice(-variants.length).join(' || ')}`);
  }

  const companyId = await create('Company', [{ name: 'Acme Roofing E2E' }]);
  const personId = await create('Person', [
    { name: { firstName: 'Pat', lastName: 'Contact' }, emails: { primaryEmail: 'pat.contact@example.invalid' }, companyId },
    { name: { firstName: 'Pat', lastName: 'Contact' }, email: 'pat.contact@example.invalid', companyId },
    { name: { firstName: 'Pat', lastName: 'Contact' }, email: 'pat.contact@example.invalid' },
  ]);
  const opportunityId = await create('Opportunity', [
    // Stage values come from this CRM's Stage options (prospecting → lost), not upstream Twenty's.
    { name: 'E2E Reroof Deal', stage: 'prospecting', companyId, pointOfContactId: personId, amount: { amountMicros: 12500000000, currencyCode: 'USD' } },
    { name: 'E2E Reroof Deal', stage: 'prospecting', companyId, pointOfContactId: personId, amount: 12500 },
    { name: 'E2E Reroof Deal', stage: 'prospecting', companyId, pointOfContactId: personId },
  ]);
  const taskId = await create('Task', [{ title: 'E2E Seed Task Alpha', status: 'TODO' }]);
  const noteId = await create('Note', [{ title: 'E2E Seed Note Beta' }]);
  const duplicatePersonIds: string[] = [];
  for (let i = 0; i < 2; i++) {
    duplicatePersonIds.push(await create('Person', [
      { name: { firstName: 'Dana', lastName: 'Duplicate' }, emails: { primaryEmail: 'dana.duplicate@example.invalid' } },
      { name: { firstName: 'Dana', lastName: 'Duplicate' }, email: 'dana.duplicate@example.invalid' },
    ]));
  }
  // Link the task and note to the opportunity so its Tasks/Notes tabs have content (best effort).
  const links: Record<string, string> = {};
  for (const [type, inputs] of [
    ['TaskTarget', [{ taskId, targetOpportunityId: opportunityId }, { taskId, opportunityId }]],
    ['NoteTarget', [{ noteId, targetOpportunityId: opportunityId }, { noteId, opportunityId }]],
  ] as const) {
    try { links[type] = await create(type, [...inputs]); } catch (error) { links[type] = `FAILED: ${(error as Error).message}`; }
  }

  writeFileSync(join(STATE_DIR, 'seed.json'), JSON.stringify({
    companyId, personId, opportunityId, taskId, noteId, duplicatePersonIds, links, seedWarnings,
  }, null, 2));
  await browser.close();
}
