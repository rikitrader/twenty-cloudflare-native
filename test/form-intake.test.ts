import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { formNoteBody, intakeForm, validateSubmission } from '../src/form-intake';
import type { Env } from '../src/types';

let db: DatabaseSync;
let env: Env;
const now = '2026-10-26T12:00:00.000Z';
const owner = 'user:owner';
beforeEach(() => {
  db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  for (const name of readdirSync(new URL('../migrations/', import.meta.url)).filter(name => name.endsWith('.sql')).sort()) db.exec(readFileSync(new URL(`../migrations/${name}`, import.meta.url), 'utf8'));
  db.prepare('INSERT INTO workspaces VALUES (?, ?, ?)').run('acme', 'ACME', now);
  db.prepare('INSERT INTO workspaces VALUES (?, ?, ?)').run('other', 'Other', now);
  db.prepare("INSERT INTO workspace_members (workspace_id, identity_subject, role, status, created_at) VALUES ('acme', ?, 'owner', 'active', ?)").run(owner, now);
  const prepare = (sql: string) => ({ bind(...values: unknown[]) {
    const statement = db.prepare(sql);
    return { first: async () => statement.get(...values as never[]) ?? null, all: async () => ({ results: statement.all(...values as never[]) }), run: async () => ({ success: true, meta: statement.run(...values as never[]) }) };
  } });
  env = { SERVER_URL: 'https://crm.acme.example', FORM_INTAKE_WORKSPACE_ID: 'acme', CRM_DB: { prepare, batch: async (statements: { run: () => Promise<unknown> }[]) => {
    db.exec('BEGIN');
    try { const results = []; for (const statement of statements) results.push(await statement.run()); db.exec('COMMIT'); return results; }
    catch (error) { db.exec('ROLLBACK'); throw error; }
  } } } as unknown as Env;
});
afterEach(() => db.close());


const submission = (overrides: Record<string, unknown> = {}) => ({
  source: 'forms.acme.example', formId: 'roof-inspection', formName: 'Roof inspection request', submissionId: 'sub_001', submittedAt: now,
  person: { name: 'Ana Vega Ruiz', email: 'Ana@Example.com', phone: '(626) 555-0100' },
  answers: [{ label: '**Roof type** [tile]', value: 'Clay tile' }, { label: '# Stories', value: '2' }, { label: 'Issues', value: ['leak', 'missing tiles'] }],
  ...overrides,
});
const count = (table: string) => (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
const custom = (id: string) => JSON.parse((db.prepare('SELECT custom_fields_json AS c FROM contacts WHERE id=?').get(id) as { c: string }).c);

it('creates a person and one note holding every answer, linked to the person', async () => {
  const result = await intakeForm(env, submission());
  expect(result).toMatchObject({ replayed: false, personUrl: `https://crm.acme.example/object/person/${result.personId}` });
  expect(db.prepare('SELECT first_name, last_name, email FROM contacts').get()).toEqual({ first_name: 'Ana', last_name: 'Vega Ruiz', email: 'ana@example.com' });
  expect(custom(result.personId).phone).toBe('+16265550100');
  const row = db.prepare('SELECT title, body_v2_json AS body FROM crm_notes WHERE id=?').get(result.noteId) as { title: string; body: string };
  const note = { title: row.title, md: JSON.parse(row.body).markdown as string };
  expect(note.title).toBe('Roof inspection request submission');
  expect(note.md).toContain('**\\*\\*Roof type\\*\\* \\[tile\\]:** Clay tile');
  expect(note.md).toContain('**\\# Stories:** 2');
  expect(note.md).toContain('**Issues:** leak, missing tiles');
  expect(db.prepare('SELECT note_id, target_type, target_id FROM crm_note_targets').get()).toEqual({ note_id: result.noteId, target_type: 'person', target_id: result.personId });
});

it('keeps answer labels as literal text in the rich-text body', () => {
  const blocks = JSON.parse(formNoteBody(validateSubmission(submission())).blocknote);
  expect(blocks.map((block: any) => block.content[0].text)).toContain('**Roof type** [tile]: ');
});

it('dedupes the person by email and never overwrites what is on file', async () => {
  const first = await intakeForm(env, submission());
  const second = await intakeForm(env, submission({ submissionId: 'sub_002', person: { name: 'Someone Else', email: ' ANA@example.com ', phone: '818-555-0199' } }));
  expect(second.personId).toBe(first.personId);
  expect(second.noteId).not.toBe(first.noteId);
  expect(custom(first.personId).phone).toBe('+16265550100');
  expect(db.prepare('SELECT first_name FROM contacts').get()).toEqual({ first_name: 'Ana' });
  expect([count('contacts'), count('crm_notes')]).toEqual([1, 2]);
});

it('never fills empty fields on a matched contact; differing values go in the note only', async () => {
  const first = await intakeForm(env, submission({ person: { name: 'Ana Vega Ruiz', email: 'ana@example.com' } }));
  const before = db.prepare('SELECT first_name, last_name, email, custom_fields_json, updated_at FROM contacts WHERE id=?').get(first.personId);
  const second = await intakeForm(env, submission({ submissionId: 'sub_003', person: { name: 'Ana V. Ruiz', email: 'ANA@example.com', phone: '818-555-0199' } }));
  expect(second.personId).toBe(first.personId);
  expect(db.prepare('SELECT first_name, last_name, email, custom_fields_json, updated_at FROM contacts WHERE id=?').get(first.personId)).toEqual(before);
  expect(custom(first.personId).phone).toBeUndefined();
  const md = JSON.parse((db.prepare('SELECT body_v2_json AS b FROM crm_notes WHERE id=?').get(second.noteId) as { b: string }).b).markdown as string;
  expect(md).toContain('**Submitted phone:** \\+18185550199');
  expect(md).toContain('**Submitted name:** Ana V\\. Ruiz');
  const same = await intakeForm(env, submission({ submissionId: 'sub_004', person: { name: 'ana  vega ruiz', email: 'ana@example.com' } }));
  const sameMd = JSON.parse((db.prepare('SELECT body_v2_json AS b FROM crm_notes WHERE id=?').get(same.noteId) as { b: string }).b).markdown as string;
  expect(sameMd).not.toContain('Submitted name');
});

it('is idempotent per submission id and resumes a partial failure with the same records', async () => {
  const realPrepare = (env.CRM_DB as any).prepare;
  let failTargets = true;
  (env.CRM_DB as any).prepare = (sql: string) => { if (failTargets && /INSERT INTO crm_note_targets/.test(sql)) throw new Error('isolate died'); return realPrepare(sql); };
  await expect(intakeForm(env, submission())).rejects.toThrow();
  failTargets = false;
  db.prepare("UPDATE intake_receipts SET claimed_at = '2000-01-01T00:00:00.000Z'").run();
  const resumed = await intakeForm(env, submission());
  expect([count('contacts'), count('crm_notes'), count('crm_note_targets')]).toEqual([1, 1, 1]);
  expect(await intakeForm(env, submission())).toEqual({ ...resumed, replayed: true });
  expect([count('contacts'), count('crm_notes'), count('crm_note_targets')]).toEqual([1, 1, 1]);
});

it('refuses deployments without a workspace and rejects invalid submissions, touching no members', async () => {
  await expect(intakeForm({ ...env, FORM_INTAKE_WORKSPACE_ID: undefined } as Env, submission())).rejects.toThrow(/not configured/);
  for (const bad of [{ submissionId: '' }, { submissionId: 'has spaces' }, { person: { name: 'X', email: 'not-an-email' } }, { submittedAt: 'yesterday' }, { source: '' }]) {
    await expect(intakeForm(env, submission(bad))).rejects.toThrow(/invalid submission/);
  }
  const members = count('workspace_members'); const users = count('native_users');
  await intakeForm(env, submission());
  expect([count('workspace_members'), count('native_users')]).toEqual([members, users]);
});
