import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { businessDue, intakeLead, normalizePhone, validateLead } from '../src/lead-intake';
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
  env = { SERVER_URL: 'https://crm.acme.example', LEAD_INTAKE_WORKSPACE_ID: 'acme', CRM_DB: { prepare, batch: async (statements: { run: () => Promise<unknown> }[]) => {
    db.exec('BEGIN');
    try { const results = []; for (const statement of statements) results.push(await statement.run()); db.exec('COMMIT'); return results; }
    catch (error) { db.exec('ROLLBACK'); throw error; }
  } } } as unknown as Env;
});
afterEach(() => db.close());

const lead = (overrides: Record<string, unknown> = {}) => ({
  leadId: 41, name: 'Ana Vega Ruiz', email: 'Ana@Example.com', phone: '(626) 555-0100', zip: '91101',
  street: '1 Main St', city: 'Pasadena', serviceType: 'Emergency roof tarping', details: 'Water in the attic',
  consent: true, submittedAt: now, ipCountry: 'us', ...overrides,
});
const count = (table: string) => (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
const custom = (table: string, id: string) => JSON.parse((db.prepare(`SELECT custom_fields_json AS c FROM ${table} WHERE id=?`).get(id) as { c: string }).c);

it('creates a person, opportunity, note and task linked together', async () => {
  const result = await intakeLead(env, lead());
  expect(result).toMatchObject({ matchedBy: null, replayed: false, personUrl: `https://crm.acme.example/object/person/${result.personId}`, opportunityUrl: `https://crm.acme.example/object/opportunity/${result.opportunityId}` });
  expect(db.prepare('SELECT first_name, last_name, email, owner_subject FROM contacts WHERE id=?').get(result.personId)).toEqual({ first_name: 'Ana', last_name: 'Vega Ruiz', email: 'ana@example.com', owner_subject: 'service:acme-website' });
  expect(custom('contacts', result.personId)).toEqual({ phone: '+16265550100', phones: { primaryPhoneNumber: '6265550100', primaryPhoneCountryCode: 'US', primaryPhoneCallingCode: '+1', additionalPhones: [] }, zip: '91101', street: '1 Main St', city: 'Pasadena', leadSource: 'Website (acme.example)' });
  expect(db.prepare('SELECT name, stage, point_of_contact_id FROM opportunities WHERE id=?').get(result.opportunityId)).toEqual({ name: 'Website request – Emergency roof tarping – 91101', stage: 'prospecting', point_of_contact_id: result.personId });
  expect(custom('opportunities', result.opportunityId)).toEqual({ source: 'Website (acme.example)', serviceType: 'Emergency roof tarping', zip: '91101', websiteLeadId: '41' });
  const note = db.prepare('SELECT title, body_v2_json FROM crm_notes WHERE id=?').get(result.noteId) as { title: string; body_v2_json: string };
  const markdown = JSON.parse(note.body_v2_json).markdown as string;
  for (const text of ['Water in the attic', 'Consent to contact: yes', `Submitted: ${now}`, 'IP country: US', 'Website lead ID (D1 acme-website-leads): 41']) expect(markdown).toContain(text);
  const task = db.prepare('SELECT title, status, assignee_subject, due_at FROM crm_tasks WHERE id=?').get(result.taskId) as Record<string, string>;
  expect(task).toMatchObject({ title: 'Call new website lead: Ana Vega Ruiz', status: 'TODO', assignee_subject: owner });
  expect(Date.parse(task.due_at)).toBeGreaterThan(Date.now());
  for (const kind of ['note', 'task']) expect(db.prepare(`SELECT target_type, target_id FROM crm_${kind}_targets ORDER BY target_type`).all()).toEqual([{ target_type: 'opportunity', target_id: result.opportunityId }, { target_type: 'person', target_id: result.personId }]);
  expect(count('crm_audit_events')).toBeGreaterThan(0);
});

it('dedupes by email first, then by normalized phone, without overwriting the stored name, email, phone or address', async () => {
  const first = await intakeLead(env, lead());
  const byEmail = await intakeLead(env, lead({ leadId: 42, name: 'Someone Else', email: ' ANA@example.com ', phone: '818-555-0199', street: '9 Other Rd' }));
  expect(byEmail).toMatchObject({ personId: first.personId, matchedBy: 'email' });
  // A matched contact is never written to; the phone and street already on file stay.
  expect(custom('contacts', first.personId)).toMatchObject({ phone: '+16265550100', street: '1 Main St' });
  const byPhone = await intakeLead(env, lead({ leadId: 43, email: 'new@example.com', phone: '1 (626) 555 0100' }));
  expect(byPhone).toMatchObject({ personId: first.personId, matchedBy: 'phone' });
  expect(db.prepare('SELECT first_name, email FROM contacts WHERE id=?').get(first.personId)).toEqual({ first_name: 'Ana', email: 'ana@example.com' });
  expect(count('contacts')).toBe(1);
  expect(count('opportunities')).toBe(3);
});

it('never fills empty fields on a matched contact; differing values go in the note only', async () => {
  db.prepare("INSERT INTO contacts (id, workspace_id, first_name, last_name, email, custom_fields_json, created_at, updated_at) VALUES ('c-existing', 'acme', 'Ana', 'Vega Ruiz', NULL, ?, ?, ?)").run(JSON.stringify({ phone: '+16265550100' }), now, now);
  const before = db.prepare("SELECT first_name, last_name, email, custom_fields_json, updated_at FROM contacts WHERE id='c-existing'").get();
  const result = await intakeLead(env, lead({ leadId: 50, name: 'Ana Vega', email: 'ana.new@example.com', phone: '626-555-0100', street: '9 Other Rd', city: 'Pasadena', zip: '91106' }));
  expect(result).toMatchObject({ personId: 'c-existing', matchedBy: 'phone' });
  expect(db.prepare("SELECT first_name, last_name, email, custom_fields_json, updated_at FROM contacts WHERE id='c-existing'").get()).toEqual(before);
  const markdown = JSON.parse((db.prepare('SELECT body_v2_json AS b FROM crm_notes WHERE id=?').get(result.noteId) as { b: string }).b).markdown as string;
  for (const line of ['Submitted name: Ana Vega', 'Submitted email: ana.new@example.com', 'Submitted street: 9 Other Rd', 'Submitted city: Pasadena', 'Submitted ZIP: 91106', 'the contact on file was not changed']) expect(markdown).toContain(line);
  expect(markdown).not.toContain('Submitted phone');
  expect(count('contacts')).toBe(1);
});

it('is idempotent per website lead id so a retried sync creates nothing new', async () => {
  const first = await intakeLead(env, lead());
  const again = await intakeLead(env, lead());
  expect(again).toEqual({ ...first, replayed: true });
  expect([count('contacts'), count('opportunities'), count('crm_notes'), count('crm_tasks')]).toEqual([1, 1, 1, 1]);
});

it('assigns the configured member when active, otherwise the owner', async () => {
  db.prepare("INSERT INTO workspace_members (workspace_id, identity_subject, role, status, created_at) VALUES ('acme', 'user:sales', 'member', 'active', ?)").run(now);
  env.LEAD_INTAKE_ASSIGNEE = 'user:sales';
  const assigned = await intakeLead(env, lead());
  expect((db.prepare('SELECT assignee_subject FROM crm_tasks WHERE id=?').get(assigned.taskId) as Record<string, string>).assignee_subject).toBe('user:sales');
  env.LEAD_INTAKE_ASSIGNEE = 'user:missing';
  const fallback = await intakeLead(env, lead({ leadId: 99 }));
  expect((db.prepare('SELECT assignee_subject FROM crm_tasks WHERE id=?').get(fallback.taskId) as Record<string, string>).assignee_subject).toBe(owner);
});

it('refuses calls on deployments without a configured workspace and rejects invalid leads', async () => {
  await expect(intakeLead({ ...env, LEAD_INTAKE_WORKSPACE_ID: undefined } as Env, lead())).rejects.toThrow('not configured');
  for (const bad of [{ email: 'not-an-email' }, { phone: '555-0100' }, { zip: '9110' }, { name: 'A' }, { submittedAt: 'never' }, { leadId: '' }]) expect(() => validateLead(lead(bad))).toThrow('invalid lead');
  await expect(intakeLead(env, null)).rejects.toThrow();
  expect(count('contacts')).toBe(0);
});

it('normalizes US phone numbers and computes business-hour due times in Los Angeles', () => {
  expect(normalizePhone('(555) 010-0100')).toBe('+15550100100');
  expect(normalizePhone('+1 555 010 0100')).toBe('+15550100100');
  expect(normalizePhone('010-0100')).toBeNull();
  // Monday 10:00 PDT -> 11:00 PDT
  expect(businessDue(new Date('2026-10-26T17:00:00Z')).toISOString()).toBe('2026-10-26T18:00:00.000Z');
  // Monday 16:30 PDT -> Tuesday 08:30 PDT
  expect(businessDue(new Date('2026-10-26T23:30:00Z')).toISOString()).toBe('2026-10-27T15:30:00.000Z');
  // Saturday -> Monday 09:00 PST (after the November DST change)
  expect(businessDue(new Date('2026-11-07T20:00:00Z')).toISOString()).toBe('2026-11-09T17:00:00.000Z');
});

it('resumes a partially failed intake with the same records instead of replaying an incomplete result', async () => {
  const realPrepare = (env.CRM_DB as any).prepare;
  let failTasks = true;
  (env.CRM_DB as any).prepare = (sql: string) => {
    if (failTasks && /INSERT INTO crm_tasks /.test(sql)) throw new Error('isolate died mid-intake');
    return realPrepare(sql);
  };
  await expect(intakeLead(env, lead())).rejects.toThrow();
  expect([count('contacts'), count('opportunities'), count('crm_notes'), count('crm_tasks')]).toEqual([1, 1, 1, 0]);
  failTasks = false;
  // The claim from the crashed attempt is abandoned once its lease expires.
  db.prepare("UPDATE intake_receipts SET claimed_at = '2000-01-01T00:00:00.000Z'").run();
  const resumed = await intakeLead(env, lead());
  expect(resumed.replayed).toBe(false);
  expect(resumed.noteId).toBeTruthy();
  expect(resumed.taskId).toBeTruthy();
  expect([count('contacts'), count('opportunities'), count('crm_notes'), count('crm_tasks'), count('crm_note_targets'), count('crm_task_targets')]).toEqual([1, 1, 1, 1, 2, 2]);
  expect(await intakeLead(env, lead())).toEqual({ ...resumed, replayed: true });
});

it('makes a concurrent duplicate of an in-flight lead back off instead of creating twice', async () => {
  db.prepare("INSERT INTO intake_receipts (workspace_id, source, source_key, status, claim_token, claimed_at, created_at, updated_at) VALUES ('acme', 'website-lead', '41', 'pending', 'other-call', ?, ?, ?)").run(new Date().toISOString(), now, now);
  await expect(intakeLead(env, lead())).rejects.toThrow(/already being processed/);
  expect(count('contacts')).toBe(0);
});

it('reports CRM status for the website follow-up stop conditions', async () => {
  const { leadStatus } = await import('../src/lead-intake');
  expect(await leadStatus(env, 404)).toEqual({ found: false, stage: null, firstStage: false, taskDone: null, personId: null, opportunityId: null });
  const created = await intakeLead(env, lead());
  expect(await leadStatus(env, 41)).toEqual({ found: true, stage: 'prospecting', firstStage: true, taskDone: false, personId: created.personId, opportunityId: created.opportunityId });
  expect(await leadStatus(env, '41')).toMatchObject({ found: true });
  db.prepare("UPDATE crm_tasks SET status='DONE' WHERE id=?").run(created.taskId);
  expect(await leadStatus(env, 41)).toMatchObject({ taskDone: true, firstStage: true });
  db.prepare("UPDATE opportunities SET stage='qualification' WHERE id=?").run(created.opportunityId);
  expect(await leadStatus(env, 41)).toMatchObject({ stage: 'qualification', firstStage: false });
  await expect(leadStatus({ ...env, LEAD_INTAKE_WORKSPACE_ID: undefined } as Env, 41)).rejects.toThrow('not configured');
  await expect(leadStatus(env, '')).rejects.toThrow('website lead id required');
});

it('logs follow-up sends as one note per key on the person and the opportunity', async () => {
  const { addLeadNote } = await import('../src/lead-intake');
  const created = await intakeLead(env, lead());
  const notesBefore = count('crm_notes');
  const first = await addLeadNote(env, 41, 'follow-up', 'Follow-up email sent', ['Sent 2026-10-29', 'Message-ID: <x@acme.example>']);
  expect(first.created).toBe(true);
  expect(await addLeadNote(env, 41, 'follow-up', 'Follow-up email sent', ['again'])).toEqual({ noteId: first.noteId, created: false });
  expect(count('crm_notes')).toBe(notesBefore + 1);
  expect(db.prepare('SELECT target_type, target_id FROM crm_note_targets WHERE note_id=? ORDER BY target_type').all(first.noteId)).toEqual([{ target_type: 'opportunity', target_id: created.opportunityId }, { target_type: 'person', target_id: created.personId }]);
  expect(JSON.parse((db.prepare('SELECT body_v2_json AS b FROM crm_notes WHERE id=?').get(first.noteId) as { b: string }).b).markdown).toContain('Message-ID: <x@acme.example>');
  const final = await addLeadNote(env, 41, 'final-check-in', 'Final check-in sent', ['x']);
  expect(final.noteId).not.toBe(first.noteId);
  await expect(addLeadNote(env, 41, 'Bad Key!', 't', [])).rejects.toThrow('invalid note key');
  await expect(addLeadNote(env, 999, 'follow-up', 't', [])).rejects.toThrow('not found');
});
