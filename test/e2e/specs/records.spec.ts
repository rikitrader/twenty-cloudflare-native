import { clickCell, expect, settle, test, type Page } from '../support/fixtures';
import { gql } from '../support/gql';

const SOFT = { timeout: 5_000 };

/** Selects the table row containing `name` by ticking its "Select row" checkbox. */
async function selectRows(page: Page, name: string, count: number) {
  const links = page.getByRole('link', { name, exact: true });
  await expect(links, `${count} rows named ${name}`).toHaveCount(count);
  for (let i = 0; i < count; i++) {
    const row = links.nth(i).locator('xpath=ancestor::*[.//input[@type="checkbox"]][1]');
    await row.getByRole('checkbox').first().check({ force: true });
  }
}

test('tasks and notes: sidebar, list, record page, complete task', async ({ page, seed, shot }) => {
  await page.goto('/objects/people');
  await settle(page);
  await shot('sidebar');
  const sidebarLinks = page.locator('a[href^="/objects/"]');
  await expect.soft(sidebarLinks.filter({ hasText: /^Tasks$/ }), 'workspace sidebar has a Tasks item').toHaveCount(1, SOFT);
  await expect.soft(sidebarLinks.filter({ hasText: /^Notes$/ }), 'workspace sidebar has a Notes item').toHaveCount(1, SOFT);

  await page.goto('/objects/tasks');
  await settle(page, 2500);
  await shot('tasks-list');
  await expect.soft(page.getByRole('link', { name: 'E2E Seed Task Alpha' }), 'seed task row on /objects/tasks').toBeVisible(SOFT);

  await page.goto(`/object/task/${seed.taskId}`);
  await settle(page, 2500);
  await shot('task-record');
  await expect.soft(page.getByRole('heading', { name: 'E2E Seed Task Alpha' }).or(page.locator('[contenteditable=true]').filter({ hasText: 'E2E Seed Task Alpha' })).first(),
    'task record page renders the task (title heading / editor)').toBeVisible(SOFT);

  // Complete the task from its record page: Status "To do" -> "Done".
  const statusValue = page.getByText(/^To ?do$/i).first();
  await expect(statusValue, 'task record page shows a Status field ("To do")').toBeVisible(SOFT);
  await clickCell(page, statusValue);
  await shot('status-open');
  await page.getByRole('listbox').getByText(/^Done$/).first().click();
  await settle(page, 1000);
  await shot('task-completed');
  const status = await gql(page.request, 'FindOneTask', 'query FindOneTask($id: UUID!) { task(filter: { id: { eq: $id } }) { id status } }', { id: seed.taskId });
  expect(status.data?.task?.status, `task status after completing: ${JSON.stringify(status)}`).toBe('DONE');
});

test('notes: list page and record page', async ({ page, seed, shot }) => {
  await page.goto('/objects/notes');
  await settle(page, 2500);
  await shot('notes-list');
  await expect.soft(page.getByRole('link', { name: 'E2E Seed Note Beta' }), 'seed note row on /objects/notes').toBeVisible(SOFT);
  await page.goto(`/object/note/${seed.noteId}`);
  await settle(page, 2500);
  await shot('note-record');
  await expect(page.getByRole('heading', { name: 'E2E Seed Note Beta' }).or(page.locator('[contenteditable=true]').filter({ hasText: 'E2E Seed Note Beta' })).first(),
    'note record page renders the note').toBeVisible(SOFT);
});

test('opportunity record: company + point of contact cards and Tasks/Notes/Files tabs', async ({ page, seed, shot }) => {
  await page.goto(`/object/opportunity/${seed.opportunityId}`);
  await settle(page, 2500);
  await shot('opportunity-record');
  await expect.soft(page.getByRole('heading', { name: 'E2E Reroof Deal' }), 'opportunity heading').toBeVisible(SOFT);
  await expect.soft(page.getByText('Acme Roofing E2E').first(), 'Company card shows the linked company').toBeVisible(SOFT);
  await expect.soft(page.getByText('Pat Contact').first(), 'Point of contact card shows the linked person').toBeVisible(SOFT);
  await expect.soft(page.getByText('Prospecting', { exact: true }).first(), 'Stage field shows Prospecting').toBeVisible(SOFT);
  const missingTabs: string[] = [];
  for (const [tab, expected] of [['Tasks', 'E2E Seed Task Alpha'], ['Notes', 'E2E Seed Note Beta'], ['Files', null]] as const) {
    // Record tabs are plain buttons in the page header; the sidebar also lists Tasks/Notes, so take the last match.
    const tabLocator = page.getByText(tab, { exact: true }).last();
    if (!(await tabLocator.isVisible().catch(() => false))) { missingTabs.push(tab); continue; }
    await tabLocator.click();
    await settle(page, 1200);
    await shot(`tab-${tab.toLowerCase()}`);
    if (expected) await expect.soft(page.getByText(expected).first(), `linked ${tab.toLowerCase()} on the ${tab} tab`).toBeVisible(SOFT);
  }
  expect(missingTabs, 'record tabs missing on the opportunity page').toEqual([]);
});

test('kanban board on opportunities grouped by stage', async ({ page, shot }) => {
  await page.goto('/objects/opportunities');
  await settle(page);
  await shot('opportunities-table');
  await page.getByText(/^All Opportunities/).first().click();
  await settle(page, 800);
  await shot('view-picker');
  const existing = page.getByText(/By Stage/i).first();
  if (await existing.isVisible().catch(() => false)) {
    await existing.click();
  } else {
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: 'Options' }).click();
    await page.getByText('Create custom view').click();
    await page.getByRole('button', { name: 'Table', exact: true }).click({ force: true });
    await page.getByText('Kanban', { exact: true }).first().click({ force: true });
    await settle(page, 500);
    await shot('create-kanban-view');
    await page.getByRole('button', { name: /Create new view/ }).click();
  }
  await settle(page, 2500);
  await shot('kanban');
  const missing: string[] = [];
  for (const stage of ['Prospecting', 'Qualification', 'Proposal', 'Negotiation', 'Won', 'Lost']) {
    if (!(await page.getByText(stage, { exact: true }).first().isVisible().catch(() => false))) missing.push(stage);
  }
  expect.soft(missing, 'kanban stage columns missing').toEqual([]);
  await expect(page.getByText('E2E Reroof Deal').first(), 'seed opportunity card on the board').toBeVisible(SOFT);
});

test('merge records and find duplicates', async ({ page, seed, shot }) => {
  await page.goto(`/object/person/${seed.duplicatePersonIds[0]}`);
  await settle(page, 2500);
  await shot('duplicate-person-record');
  // This bundle has no duplicates block on the record page (only in relation details, disabled);
  // duplicates are found from Merge, which lists the selected records and their duplicates.

  await page.goto('/objects/people');
  await settle(page, 2500);
  await selectRows(page, 'Dana Duplicate', 2);
  await settle(page, 600);
  await shot('two-selected');
  const mergeEntry = page.getByText(/^Merge( People| records)?$/i).first();
  if (!(await mergeEntry.isVisible().catch(() => false))) {
    await page.getByRole('button', { name: /^(More|More actions|Command Menu)$/ }).last().click();
    await settle(page, 600);
    await shot('selection-actions');
  }
  const merge = page.getByText(/^Merge( People| records)?$/i).first();
  await expect(merge, 'a Merge action is offered for 2 selected people (header or command menu)').toBeVisible(SOFT);
  await merge.click();
  await settle(page, 1500);
  await shot('merge-panel');
  await page.getByRole('button', { name: /^Merge( records)?/i }).last().click();
  await settle(page, 2500);
  await shot('merged');
  const count = await gql(page.request, 'FindManyPeople', 'query FindManyPeople($filter: PersonFilterInput) { people(filter: $filter) { totalCount } }',
    { filter: { email: { eq: 'dana.duplicate@example.invalid' } } });
  expect(count.data?.people?.totalCount, `people named Dana Duplicate after merge: ${JSON.stringify(count)}`).toBe(1);
});

test('attachments on a task and a note', async ({ page, seed, shot }) => {
  const failures: string[] = [];
  for (const [kind, id] of [['task', seed.taskId], ['note', seed.noteId]] as const) {
    try {
      await page.goto(`/object/${kind}/${id}`);
      await settle(page, 2500);
      await shot(`${kind}-record`);
      const files = page.getByText('Files', { exact: true }).filter({ visible: true }).last();
      await expect(files, `${kind} record page has a Files tab`).toBeVisible(SOFT);
      await files.click();
      await settle(page, 1200);
      await shot(`${kind}-files-tab`);
      // "Add file" opens the OS picker for the Files widget's own hidden (multiple) input; set the
      // file on that input directly. The page also has single-file inputs (avatar, app root).
      await expect(page.getByText('Add file', { exact: true }).first(), `${kind} Files tab offers Add file`).toBeVisible(SOFT);
      await page.locator('.widget input[type=file][multiple]').last().setInputFiles({ name: `e2e-${kind}.txt`, mimeType: 'text/plain', buffer: Buffer.from(`e2e attachment for ${kind}\n`) });
      await settle(page, 2500);
      await shot(`${kind}-attachment`);
      await expect(page.getByText(`e2e-${kind}`).first(), `${kind} attachment listed`).toBeVisible(SOFT);
    } catch (error) {
      failures.push(`${kind}: ${(error as Error).message.split('\n').slice(0, 2).join(' ')}`);
    }
  }
  expect(failures, 'attachment failures').toEqual([]);
});

test('command-menu search finds a task and a note', async ({ page, shot }) => {
  await page.goto('/objects/people');
  await settle(page);
  await page.getByRole('button', { name: 'Search', exact: true }).click();
  const input = page.getByRole('textbox', { name: 'Type anything...' });
  await expect(input, 'search side panel opens').toBeVisible(SOFT);
  await input.fill('E2E Seed Task');
  await settle(page, 2500);
  await shot('search-task');
  await expect.soft(page.getByText('E2E Seed Task Alpha').first(), 'search finds the task').toBeVisible(SOFT);
  await input.fill('E2E Seed Note');
  await settle(page, 2500);
  await shot('search-note');
  await expect(page.getByText('E2E Seed Note Beta').first(), 'search finds the note').toBeVisible(SOFT);
});
