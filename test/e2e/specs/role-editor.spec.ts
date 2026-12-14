import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Browser, Locator } from '@playwright/test';
import { test, expect, settle, type Page } from '../support/fixtures';
import { E2E_BASE_URL, SHOTS_DIR, STATE_DIR } from '../support/env';
import { gql, must } from '../support/gql';

/**
 * The role editor, clicked through in a real browser against the local worker and its D1.
 *
 * Two things a person cannot do by clicking on this deployment are worked around here:
 * - The record-level rule editor sits behind an "Organization plan" upgrade card, because the
 *   worker returns billingEntitlements: []. unlockRowRules() adds the entitlement to that one
 *   response in the browser. The rules are then built and saved with the real screen.
 * - On an unsaved role, "Add rule" opens "This page isn't available.". putRuleInDraft() places the
 *   rule in the screen's own unsaved draft; Save, the messages and the requests are the real ones.
 */
test.describe.configure({ mode: 'serial' });

const ROLE = 'E2E Pat Only';
const CREATED = 'E2E Corrected Role';
const MEMBER = { email: 'role.member@example.invalid', password: 'E2e-Member-Passw0rd!' };
const REFUSAL = 'People: The rule on "email" is not valid: the value must be plain text, not a list or an object. Nothing was saved.';
const REFUSED_VALUE = '["a"]';
const SLOW = { timeout: 20_000 };

/** Rows straight from the local D1 file. A copy is read, so the running worker is not disturbed. */
function d1(sql: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'role-editor-d1-'));
  try {
    cpSync(join(STATE_DIR, 'wrangler/v3/d1/miniflare-D1DatabaseObject'), dir, { recursive: true });
    for (const file of readdirSync(dir).filter(name => /^[0-9a-f]{64}\.sqlite$/.test(name))) {
      const run = (query: string) => execFileSync('sqlite3', [join(dir, file), query], { encoding: 'utf8' }).trim();
      if (run("SELECT count(*) FROM sqlite_master WHERE name='custom_roles'") === '1') return run(sql);
    }
    throw new Error('no local D1 file has custom_roles');
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
const PERMISSION_TABLES = ['custom_roles', 'object_permissions', 'field_permissions', 'role_permission_flags', 'row_permission_predicates', 'row_permission_groups'];
const permissionRows = () => PERMISSION_TABLES.map(table => `${table}\n${d1(`SELECT * FROM ${table} ORDER BY 1,2,3`)}`).join('\n');
const roleCount = (label: string) => d1(`SELECT count(*) FROM custom_roles WHERE label='${label}'`);

async function unlockRowRules(page: Page) {
  await page.route(url => ['/graphql', '/metadata'].includes(url.pathname), async route => {
    if (route.request().method() !== 'POST' || !route.request().postData()?.includes('billingEntitlements')) return route.continue();
    const response = await route.fetch();
    await route.fulfill({ response, body: (await response.text()).replace('"billingEntitlements":[]',
      '"billingEntitlements":[{"__typename":"BillingEntitlement","key":"RLS","value":true}]') });
  });
}

const save = (page: Page) => page.getByRole('button', { name: /^Save/ });
const tab = (page: Page, name: string) => page.locator(`a[href$="#${name}"]`);
const message = (page: Page, text: string) => page.getByRole('region', { name: 'Notifications' }).getByText(text, { exact: true });
const ruleValue = (page: Page) => page.locator('[contenteditable=true]').last();

async function openRoles(page: Page) {
  await page.goto('/settings/members#roles');
  await expect(page.getByRole('button', { name: /Create Role/ })).toBeVisible(SLOW);
}
async function type(page: Page, target: Locator, text: string) {
  await target.click();
  await page.keyboard.press('ControlOrMeta+A');
  await page.keyboard.press('Backspace');
  await page.keyboard.type(text);
  await settle(page, 700);
}
async function openPeopleRule(page: Page) {
  await page.getByRole('link', { name: /^People/ }).click();
  await settle(page);
  await page.getByText('Record-level').scrollIntoViewIfNeeded();
  await expect(ruleValue(page)).toBeVisible(SLOW);
}
async function startRole(page: Page) {
  await openRoles(page);
  await page.getByRole('button', { name: /Create Role/ }).click();
  await expect(save(page)).toBeVisible(SLOW);
}
async function nameRole(page: Page, name: string) {
  await tab(page, 'settings').click();
  await page.getByRole('textbox', { name: 'Role name' }).fill(name);
}

/** Puts one People rule in the unsaved role that is open on screen. */
async function putRuleInDraft(page: Page, rule: { objectMetadataId: string; fieldMetadataId: string; operand: string; value: string }) {
  const assets = readdirSync(join(STATE_DIR, '../../../frontend/assets'));
  const asset = (prefix: string) => {
    const found = assets.filter(name => name.startsWith(`${prefix}-`) && name.endsWith('.js'));
    if (found.length !== 1) throw new Error(`expected one ${prefix} asset, found ${found.length}`);
    return `/assets/${found[0]}`;
  };
  await page.evaluate(async ({ rule, draftUrl, scopeUrl }) => {
    const family = (await import(draftUrl)).n;
    const scopeContext = (await import(scopeUrl)).t;
    const isRoot = (key: string) => key.startsWith('__reactContainer$');
    const host = [...document.querySelectorAll('*')].find(element => Object.keys(element).some(isRoot)) as any;
    const container = host[Object.keys(host).find(isRoot)!];
    let store: any, roleId: string | undefined, scope: any;
    const queue: any[] = [container.stateNode?.current ?? container];
    while (queue.length && !store) {
      const fiber = queue.pop();
      if (fiber.memoizedProps?.isCreateMode === true && fiber.memoizedProps.roleId) {
        roleId = fiber.memoizedProps.roleId;
        for (let up = fiber.return; up; up = up.return) {
          const value = up.memoizedProps?.value;
          if (up.tag !== 10) continue;
          if (scope === undefined && (up.type === scopeContext || up.type?._context === scopeContext)) scope = value;
          if (!store && value?.get && value?.set && value?.sub) store = value;
        }
      }
      if (fiber.sibling) queue.push(fiber.sibling);
      if (fiber.child) queue.push(fiber.child);
    }
    if (!store || !roleId) throw new Error('the unsaved role was not found on screen');
    const atom = family.getAtom(roleId, scope);
    store.set(atom, { ...store.get(atom), rowLevelPermissionPredicateGroups: [], rowLevelPermissionPredicates: [{
      __typename: 'RowLevelPermissionPredicate', id: crypto.randomUUID(), roleId, subFieldName: null, workspaceMemberFieldMetadataId: null,
      workspaceMemberSubFieldName: null, rowLevelPermissionPredicateGroupId: null, positionInRowLevelPermissionPredicateGroup: 0, ...rule,
    }] });
  }, { rule, draftUrl: asset('useGetObjectPermissionDerivedStates'), scopeUrl: asset('RoutedFlowStateScopeContext') });
}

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

/** Opens the live event stream from the page, with the page's own session, and keeps its text. */
async function listen(page: Page, workspaceId: string) {
  await page.evaluate(async url => {
    const response = await fetch(url, { headers: { accept: 'text/event-stream' } });
    if (!response.ok) throw new Error(`stream ${response.status}`);
    (window as any).__events = '';
    const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
    void (async () => { for (;;) { const { done, value } = await reader.read(); if (done) return; (window as any).__events += value; } })();
  }, `/metadata?workspaceId=${workspaceId}`);
  await expect.poll(() => events(page)).toContain('event: ready');
}
const events = (page: Page) => page.evaluate(() => (window as any).__events as string);

test('1 a new role keeps its People rule after a reload', async ({ page, shot }) => {
  await unlockRowRules(page);
  await startRole(page);
  await nameRole(page, ROLE);
  await save(page).click();
  await expect(page).not.toHaveURL(/\/create/, SLOW);
  await tab(page, 'permissions').click();
  await page.getByRole('button', { name: /Add rule/ }).click();
  await page.getByText('People', { exact: true }).last().click();
  await page.getByRole('button', { name: 'Add filter' }).click();
  await page.getByRole('button', { name: 'Created at' }).last().click();
  await page.getByRole('listbox').getByText('Email', { exact: true }).click();
  await type(page, ruleValue(page), 'pat.');
  await shot('rule-built');
  await page.getByText('Finish', { exact: true }).click();
  const stored = page.waitForResponse(response => {
    const sent = response.request().postData() ?? '';
    return sent.includes('"UpsertRowLevelPermissionPredicates"') && !sent.includes('validateOnly":true');
  }, SLOW);
  await save(page).click();
  expect((await (await stored).json()).errors).toBeUndefined();
  await settle(page, 2000);
  await shot('rule-saved');
  // Known display fault, recorded and not asserted: on a role created in the same visit, Save and
  // Cancel stay on screen after a successful save, until the page is reloaded.
  test.info().annotations.push({ type: 'Save still shown after a stored save', description: String(await save(page).isVisible()) });

  await page.reload();
  await openPeopleRule(page);
  await expect(ruleValue(page)).toHaveText('pat.');
  await expect(page.getByRole('button', { name: 'Contains', exact: true })).toBeVisible();
  await shot('rule-after-reload');
  expect(d1(`SELECT p.operand, p.value_json FROM row_permission_predicates p JOIN custom_roles r ON r.id=p.role_id WHERE r.label='${ROLE}'`)).toBe('CONTAINS|"pat."');
});

test('2 a refused rule shows why and changes no permission', async ({ page, shot }) => {
  await unlockRowRules(page);
  await openRoles(page);
  await page.getByRole('link', { name: ROLE }).click();
  await openPeopleRule(page);
  const before = permissionRows();
  await page.getByRole('button', { name: 'Contains', exact: true }).click();
  await page.getByText("Doesn't contain", { exact: true }).click();
  await type(page, ruleValue(page), REFUSED_VALUE);
  await page.getByText('Finish', { exact: true }).click();
  // A second, valid change in the same save: it must not be stored either.
  await page.getByRole('switch', { name: 'All Actions Access' }).click();
  await save(page).click();
  await expect(message(page, REFUSAL)).toBeVisible(SLOW);
  await shot('refused');
  await settle(page, 1500);
  expect(permissionRows()).toBe(before);
});

test('3 and 4 a refused or duplicate new role leaves nothing, and saves once corrected', async ({ page, shot }) => {
  const [objectMetadataId, fieldMetadataId] = d1('SELECT object_metadata_id, field_metadata_id FROM row_permission_predicates LIMIT 1').split('|');
  const rule = { objectMetadataId, fieldMetadataId, operand: 'DOES_NOT_CONTAIN' };
  const rolesBefore = d1('SELECT count(*) FROM custom_roles');
  await startRole(page);

  await nameRole(page, CREATED);
  await putRuleInDraft(page, { ...rule, value: REFUSED_VALUE });
  await save(page).click();
  await expect(message(page, REFUSAL)).toBeVisible(SLOW);
  await shot('create-refused');
  expect(d1('SELECT count(*) FROM custom_roles'), 'no role left behind').toBe(rolesBefore);

  await putRuleInDraft(page, { ...rule, value: 'zz' });
  await nameRole(page, ROLE);
  await save(page).click();
  await expect(message(page, `A role named "${ROLE}" already exists. Choose another name, or open that role to change it.`)).toBeVisible(SLOW);
  await shot('duplicate-name');
  expect(roleCount(ROLE)).toBe('1');
  expect(d1('SELECT count(*) FROM custom_roles')).toBe(rolesBefore);

  await nameRole(page, CREATED);
  await save(page).click();
  await expect(page).not.toHaveURL(/\/create/, SLOW);
  await shot('corrected-saved');
  expect(roleCount(CREATED)).toBe('1');
  expect(d1(`SELECT p.operand, p.value_json FROM row_permission_predicates p JOIN custom_roles r ON r.id=p.role_id WHERE r.label='${CREATED}'`)).toBe('DOES_NOT_CONTAIN|"zz"');
});

test('5 a member with the role sees and hears about allowed people only', async ({ page, browser, seed, shot }) => {
  const invitation = await page.request.post('/api/crm/invitations', { data: { email: MEMBER.email, role: 'member' } });
  expect(invitation.status()).toBe(201);
  const anonymous = await browser.newContext({ ignoreHTTPSErrors: true, baseURL: E2E_BASE_URL, storageState: { cookies: [], origins: [] } });
  must(await gql(anonymous.request, 'SignUpInWorkspace', 'mutation SignUpInWorkspace { signUpInWorkspace { loginToken { token } } }',
    { ...MEMBER, workspacePersonalInviteToken: (await invitation.json()).data.token }, '/metadata'), 'member sign-up');
  await anonymous.close();

  // The owner gives the role on the role's own page.
  await openRoles(page);
  await page.getByRole('link', { name: ROLE }).click();
  await tab(page, 'assignment').click();
  await page.getByRole('button', { name: 'Assign to member' }).click();
  await page.getByPlaceholder('Search').last().fill('role.member');
  await page.getByText(MEMBER.email).last().click();
  await shot('role-assign-confirm');
  await page.getByRole('dialog').getByRole('button', { name: /^Confirm/ }).click();
  await expect.poll(() => d1(`SELECT count(*) FROM role_assignments a JOIN custom_roles r ON r.id=a.role_id WHERE r.label='${ROLE}'`), { timeout: 20_000 }).toBe('1');
  // The member's own page shows it too.
  await page.goto('/settings/members');
  await page.getByText(MEMBER.email).click();
  await tab(page, 'permissions').click();
  await expect(page.getByRole('button', { name: ROLE, exact: true })).toBeVisible(SLOW);
  await shot('role-assigned');

  const member = await signIn(browser);
  await member.goto('/objects/people');
  await expect(member.getByText('Pat Contact').first()).toBeVisible(SLOW);
  await settle(member, 2000);
  await expect(member.getByText('Dana Duplicate')).toHaveCount(0);
  await member.screenshot({ path: join(SHOTS_DIR, '5-member-people-list.png') });

  await member.getByRole('button', { name: 'Search', exact: true }).click();
  const search = member.getByRole('textbox', { name: 'Type anything...' });
  await search.fill('Contact');
  await expect(member.getByText(/·\s*Person/).first(), 'search finds the allowed person').toBeVisible(SLOW);
  await search.fill('Dana');
  await settle(member, 3000);
  await expect(member.getByText('Dana Duplicate')).toHaveCount(0);
  await member.screenshot({ path: join(SHOTS_DIR, '5-member-search-hidden.png') });

  // Live events. The owner's stream is the control: it must carry the hidden person's event.
  const workspaceId = d1('SELECT workspace_id FROM custom_roles LIMIT 1');
  await listen(page, workspaceId);
  await listen(member, workspaceId);
  // records.spec.ts merges the two duplicates and either one may survive.
  const hidden = d1(`SELECT id FROM contacts WHERE id IN ('${seed.duplicatePersonIds.join("','")}') AND deleted_at IS NULL LIMIT 1`);
  const ownerSaw = (await events(page)).split(hidden).length;
  for (const id of [hidden, seed.personId]) {
    must(await gql(page.request, 'UpdateOnePerson', 'mutation UpdateOnePerson($idToUpdate: UUID!, $input: PersonUpdateInput!) { updatePerson(id: $idToUpdate, data: $input) { id } }',
      { idToUpdate: id, input: { name: { lastName: 'Edited' } } }), 'owner edit');
  }
  await expect.poll(async () => (await events(page)).split(hidden).length, { timeout: 60_000 }).toBeGreaterThan(ownerSaw);
  await expect.poll(async () => (await events(member)).includes(seed.personId), { timeout: 60_000 }).toBe(true);
  await settle(member, 5000);
  const heard = await events(member);
  for (const id of seed.duplicatePersonIds) expect(heard).not.toContain(id);
  await member.context().close();
});
