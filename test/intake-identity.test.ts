import { afterEach, beforeEach, expect, it } from 'vitest';
import { intakeForm } from '../src/form-intake';
import { intakeLead } from '../src/lead-intake';
import type { Env } from '../src/types';
import { crmHarness } from './helpers/crm-harness';

let h: ReturnType<typeof crmHarness>;
let env: Env;
beforeEach(() => {
  h = crmHarness();
  // D1 runs a batch as one transaction that no other request can enter, so it must not yield here.
  const prepare = (sql: string) => { const bound = (values: unknown[]) => ({ sql, values, bind: (...next: unknown[]) => bound(next),
    first: async () => h.db.prepare(sql).get(...values as never[]) ?? null,
    all: async () => ({ results: h.db.prepare(sql).all(...values as never[]) }),
    run: async () => ({ success: true, meta: h.db.prepare(sql).run(...values as never[]) }) }); return bound([]); };
  const batch = async (statements: { sql: string; values: unknown[] }[]) => {
    h.db.exec('BEGIN');
    try { const out = statements.map(({ sql, values }) => ({ success: true, meta: h.db.prepare(sql).run(...values as never[]) })); h.db.exec('COMMIT'); return out; } catch (error) { h.db.exec('ROLLBACK'); throw error; }
  };
  env = { ...h.env, SERVER_URL: 'https://crm.example.test', FORM_INTAKE_WORKSPACE_ID: h.workspace, LEAD_INTAKE_WORKSPACE_ID: h.workspace, CRM_DB: { prepare, batch } } as unknown as Env;
});
afterEach(() => h.db.close());

const form = (submissionId: string, person: Record<string, unknown> = {}) => ({ source: 'forms.example.test', formId: 'f', formName: 'Inspection', submissionId, submittedAt: h.now, person: { name: `Ana ${submissionId}`, email: 'ana@example.test', phone: '626-555-0100', ...person }, answers: [{ label: 'Ref', value: submissionId }] });
const lead = (leadId: string, overrides: Record<string, unknown> = {}) => ({ leadId, name: `Ana ${leadId}`, email: 'ana@example.test', phone: '626-555-0100', zip: '91001', street: '', city: '', serviceType: '', details: '', consent: true, submittedAt: h.now, ipCountry: 'US', ...overrides });
const people = () => h.db.prepare('SELECT id, workspace_id FROM contacts WHERE deleted_at IS NULL ORDER BY id').all() as { id: string; workspace_id: string }[];
const notesOf = (personId: string) => (h.db.prepare("SELECT COUNT(DISTINCT note_id) AS n FROM crm_note_targets WHERE target_type='person' AND target_id=?").get(personId) as { n: number }).n;

it('gives concurrent distinct form submissions for one email one person and keeps every note', async () => {
  const results = await Promise.all(['s1', 's2', 's3'].map((id, index) => intakeForm(env, form(id, { email: index ? ' ANA@example.test' : 'ana@example.test' }))));
  expect(people()).toHaveLength(1);
  expect(new Set(results.map(result => result.personId))).toEqual(new Set([people()[0].id]));
  expect(new Set(results.map(result => result.noteId)).size).toBe(3);
  expect(notesOf(people()[0].id)).toBe(3);
});

it('agrees on one person across forms and leads, and across leads that share only a phone', async () => {
  const [a, b] = await Promise.all([intakeForm(env, form('s1')), intakeLead(env, lead('1'))]);
  expect(a.personId).toBe(b.personId);
  const [c, d] = await Promise.all([intakeLead(env, lead('2', { email: 'c@example.test', phone: '818-555-0111' })), intakeLead(env, lead('3', { email: 'd@example.test', phone: '(818) 555-0111' }))]);
  expect(c.personId).toBe(d.personId);
  expect(c.opportunityId).not.toBe(d.opportunityId);
  expect(people()).toHaveLength(2);
  expect([notesOf(a.personId), notesOf(c.personId)]).toEqual([2, 2]);
});

it('keeps workspaces independent', async () => {
  h.db.prepare('INSERT INTO workspaces VALUES (?,?,?)').run('other', 'Other', h.now);
  const other = { ...env, FORM_INTAKE_WORKSPACE_ID: 'other' } as Env;
  const [a, b] = await Promise.all([intakeForm(env, form('s1')), intakeForm(other, form('s1'))]);
  expect(a.personId).not.toBe(b.personId);
  expect(people().map(person => person.workspace_id).sort()).toEqual([h.workspace, 'other'].sort());
});

it('still matches a person who was never claimed, and two contacts may share an email', async () => {
  const add = (id: string) => h.db.prepare('INSERT INTO contacts (id,workspace_id,first_name,last_name,email,created_at,updated_at) VALUES (?,?,?,?,?,?,?)').run(id, h.workspace, 'Ana', 'Old', 'Ana@Example.test', h.now, h.now);
  add('old-a'); add('old-b');
  const results = await Promise.all([intakeForm(env, form('s1')), intakeForm(env, form('s2'))]);
  expect(results[0].personId).toBe(results[1].personId);
  expect(people().map(person => person.id)).toEqual(['old-a', 'old-b']);
});

it.each([
  ['trashed', (id: string) => h.db.prepare('UPDATE contacts SET deleted_at=? WHERE id=?').run(h.now, id)],
  ['destroyed', (id: string) => h.db.prepare('DELETE FROM contacts WHERE id=?').run(id)],
  ['given another email', (id: string) => h.db.prepare("UPDATE contacts SET email='new@example.test' WHERE id=?").run(id)],
])('moves the claim on when its person was %s', async (_label, change) => {
  const first = await intakeForm(env, form('s1'));
  change(first.personId);
  const [a, b] = await Promise.all([intakeForm(env, form('s2')), intakeForm(env, form('s3'))]);
  expect(a.personId).toBe(b.personId);
  expect(a.personId).not.toBe(first.personId);
  expect(h.db.prepare("SELECT COUNT(*) AS n FROM contacts WHERE email='ana@example.test' AND deleted_at IS NULL").get()).toEqual({ n: 1 });
  expect(notesOf(a.personId)).toBe(2);
});

it('lets another submission finish a claim whose owner died before creating the person', async () => {
  const real = env.CRM_DB!.prepare.bind(env.CRM_DB!); let dead = true;
  const dying = { ...env, CRM_DB: { ...env.CRM_DB!, prepare: (sql: string) => real(sql), batch: (statements: any[]) => { if (dead && statements.some(statement => /INSERT INTO contacts/.test(statement.sql))) throw new Error('isolate died'); return env.CRM_DB!.batch(statements); } } } as unknown as Env;
  await expect(intakeForm(dying, form('s1'))).rejects.toThrow();
  expect(people()).toHaveLength(0);
  const second = await intakeForm(env, form('s2'));
  dead = false;
  h.db.prepare("UPDATE intake_receipts SET claimed_at='2000-01-01T00:00:00.000Z' WHERE status='pending'").run();
  expect((await intakeForm(env, form('s1'))).personId).toBe(second.personId);
  expect(people()).toHaveLength(1);
  expect(notesOf(second.personId)).toBe(2);
});

const matches = (personId: string, email: string, phone?: string) => {
  const person = h.db.prepare("SELECT email, json_extract(custom_fields_json,'$.phone') AS phone FROM contacts WHERE id=? AND deleted_at IS NULL").get(personId) as { email: string; phone: string } | undefined;
  return person?.email === email || Boolean(phone) && person?.phone === phone;
};
const noteTitles = (personId: string) => h.db.prepare("SELECT n.body_v2_json AS body FROM crm_notes n JOIN crm_note_targets t ON t.note_id=n.id WHERE t.target_id=?").all(personId).map(row => String((row as { body: string }).body));
/** Fails the insert of a contact with this email, as if the isolate died after the claim. */
const dyingFor = (email: string) => ({ ...env, CRM_DB: { ...env.CRM_DB!, batch: (statements: any[]) => { if (statements.some(statement => /INSERT INTO contacts/.test(statement.sql) && statement.values.includes(email))) throw new Error('isolate died'); return env.CRM_DB!.batch(statements); } } }) as unknown as Env;
const expireClaims = () => h.db.prepare("UPDATE intake_receipts SET claimed_at='2000-01-01T00:00:00.000Z' WHERE status='pending'").run();

it('never files a retried form under a person another submission created with only the phone in common', async () => {
  await expect(intakeForm(dyingFor('ana@example.test'), form('s1'))).rejects.toThrow();
  const other = await intakeLead(env, lead('1', { email: 'ben@example.test' }));
  expireClaims();
  const retried = await intakeForm(env, form('s1'));
  expect(retried.personId).not.toBe(other.personId);
  expect(matches(retried.personId, 'ana@example.test')).toBe(true);
  expect(noteTitles(other.personId).some(body => body.includes('Ana s1'))).toBe(false);
});

it('takes a new id when its own reached an unrelated person through a chain of unfinished claims', async () => {
  const dying = dyingFor('ana@example.test');
  await expect(intakeForm(dying, form('s1'))).rejects.toThrow(); // claims Ana's email for its own id
  await expect(intakeLead(dying, lead('1'))).rejects.toThrow(); // extends that claim to the phone
  const other = await intakeLead(env, lead('2', { email: 'ben@example.test' })); // Ben shares the phone and creates that id
  expireClaims();
  const retried = await intakeForm(env, form('s1'));
  expect(retried.personId).not.toBe(other.personId);
  expect(matches(retried.personId, 'ana@example.test')).toBe(true);
});

it('files every one of 200 random simultaneous pairs and triples, with random failures, under a person it matches', async () => {
  let seed = 20261213; const random = (n: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor(seed / 65536) % n; };
  for (let round = 0; round < 200; round++) {
    const submit = Array.from({ length: 2 + random(2) }, (_, index) => {
      const email = `r${round}-${random(2)}@example.test`, digits = `626555${String(1000 + round * 2 + random(2))}`, isForm = random(2) === 0, id = `${round}-${index}`;
      const prefix = random(8);
      // Random yields before each D1 call vary how they interleave.
      const late = (target: Env): Env => ({ ...target, CRM_DB: { ...target.CRM_DB!, batch: async (statements: any[]) => { for (let wait = prefix; wait > 0; wait--) await null; return target.CRM_DB!.batch(statements); } } }) as unknown as Env;
      const call = (target: Env) => isForm ? intakeForm(late(target), form(id, { email, phone: digits })) : intakeLead(late(target), lead(id, { email, phone: digits }));
      return { email, phone: isForm ? undefined : `+1${digits}`, call, dies: random(4) === 0 };
    });
    const first = await Promise.allSettled(submit.map(({ call, email, dies }) => call(dies ? dyingFor(email) : env)));
    expireClaims();
    for (const [index, { call, email, phone }] of submit.entries()) {
      const outcome = first[index]; const { personId } = outcome.status === 'fulfilled' ? outcome.value : await call(env);
      expect(matches(personId, email, phone), `round ${round}`).toBe(true);
    }
  }
}, 30_000);
