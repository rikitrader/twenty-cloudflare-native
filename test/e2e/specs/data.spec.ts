import { expect, settle, test } from '../support/fixtures';
import { gql } from '../support/gql';

const PEOPLE_CSV = [
  'First Name,Last Name,Email,City',
  'Imogen,Imported,imogen.imported@example.invalid,Pasadena',
  'Ivan,Imported,ivan.imported@example.invalid,Glendale',
].join('\n');

async function openViewOptions(page: import('@playwright/test').Page) {
  // The "..." header button ("Command Menu") opens the side panel with Import People / Export View.
  await page.getByRole('button', { name: 'Command Menu' }).click();
}

test('CSV import of people', async ({ page, shot }) => {
  await page.goto('/objects/people');
  await settle(page);
  await openViewOptions(page);
  await settle(page, 600);
  await shot('actions-menu');
  await page.getByText('Import People', { exact: true }).click();
  await settle(page, 1000);
  await shot('import-dialog');
  const chooser = page.waitForEvent('filechooser', { timeout: 10_000 });
  await page.getByRole('dialog').getByRole('button', { name: 'Select file' }).click();
  await (await chooser).setFiles({ name: 'people.csv', mimeType: 'text/csv', buffer: Buffer.from(PEOPLE_CSV) });
  // Spreadsheet importer steps: select header row -> match columns -> validate -> submit.
  for (let step = 0; step < 6; step++) {
    await settle(page, 1200);
    await shot(`import-step-${step}`);
    const next = page.getByRole('dialog').getByRole('button', { name: /^(Next( step)?|Continue|Confirm|Submit|Import)/i }).last();
    if (!(await next.isVisible().catch(() => false))) break;
    await next.click();
  }
  await settle(page, 3000);
  await shot('import-done');
  const imported = await gql(page.request, 'FindManyPeople', 'query FindManyPeople($filter: PersonFilterInput) { people(filter: $filter) { totalCount } }',
    { filter: { name: { lastName: { eq: 'Imported' } } } });
  expect(imported.data?.people?.totalCount, `imported people: ${JSON.stringify(imported)}`).toBe(2);
});

test('export view downloads a CSV', async ({ page, shot }) => {
  await page.goto('/objects/people');
  await settle(page);
  await openViewOptions(page);
  await settle(page, 600);
  const download = page.waitForEvent('download', { timeout: 20_000 });
  await page.getByText('Export View', { exact: true }).click();
  const file = await download;
  await shot('export');
  const path = await file.path();
  expect(path, 'export produced a file').toBeTruthy();
  const { readFileSync } = await import('node:fs');
  const csv = readFileSync(path!, 'utf8');
  expect(csv, 'exported CSV contains a seeded person').toContain('Pat');
});

const FIELD_TYPES: [label: RegExp, name: string][] = [
  [/^Text$/, 'E2E Text'],
  [/^Number$/, 'E2E Number'],
  [/^Currency$/, 'E2E Currency'],
  [/^Address$/, 'E2E Address'],
  [/^Phones?$/, 'E2E Phones'],
  [/^Multi-?select$/i, 'E2E Multi'],
  [/^Rich Text$/i, 'E2E Rich'],
  [/^Date$/, 'E2E Date'],
];

test('custom object: create, add every field type, create a record', async ({ page, shot }) => {
  // ~20 field-create round trips: about 1 min locally, over 90 s on a CI runner.
  test.slow();
  await page.goto('/settings/objects/new');
  await settle(page);
  await shot('new-object');
  await page.getByRole('textbox', { name: 'Singular' }).fill('Inspection');
  await page.getByRole('textbox', { name: 'Plural' }).fill('Inspections');
  await page.getByRole('button', { name: /^Save/ }).click();
  await settle(page, 2500);
  await shot('object-created');
  await expect(page, 'navigated to the new object settings page').toHaveURL(/\/settings\/objects\/inspections/);

  const fieldFailures: string[] = [];
  for (const [label, name] of FIELD_TYPES) {
    try {
      await page.goto('/settings/objects/inspections/new-field/select');
      await settle(page, 1200);
      await page.getByText(label).first().click();
      await settle(page, 1000);
      // Configure step: the field-name textbox sits under "Icon and Name" (placeholder "Employees").
      await page.getByRole('textbox', { name: 'Employees' }).fill(name);
      if (/Multi/.test(name)) {
        const option = page.getByPlaceholder(/option/i).first();
        if (await option.isVisible().catch(() => false)) await option.fill('Alpha');
      }
      await page.getByRole('button', { name: /^Save/ }).click();
      await settle(page, 1500);
      await shot(`field-${name.replace('E2E ', '').toLowerCase()}`);
      if (/new-field/.test(page.url())) fieldFailures.push(`${name}: still on ${page.url()} after Save`);
    } catch (error) {
      fieldFailures.push(`${name}: ${(error as Error).message.split('\n')[0]}`);
      await shot(`field-${name.replace('E2E ', '').toLowerCase()}-error`);
    }
  }
  await page.goto('/settings/objects/inspections');
  await settle(page, 1500);
  await shot('object-fields');
  for (const [, name] of FIELD_TYPES) await expect.soft(page.getByText(name).first(), `field ${name} listed`).toBeVisible();
  expect.soft(fieldFailures, 'field creation failures').toEqual([]);

  await page.goto('/objects/inspections');
  await settle(page, 2000);
  await shot('inspections-list');
  await page.getByRole('button', { name: /Create new Inspection|New Inspection|New record/i }).first().click();
  await settle(page, 1500);
  await page.keyboard.type('E2E Inspection One');
  await page.keyboard.press('Enter');
  await settle(page, 2000);
  await shot('inspection-record');
  const records = await gql(page.request, 'FindManyInspections', 'query FindManyInspections { inspections { totalCount edges { node { id name } } } }');
  expect(records.data?.inspections?.totalCount ?? 0, `inspection records: ${JSON.stringify(records)}`).toBeGreaterThan(0);
});
