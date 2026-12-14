import type { Env } from './types';
import { call, normalizeEmail, normalizePhone, splitName, submittedDifferences, usPhones } from './lead-intake';
import { claimIntake, completeIntake, intakeRecordId, recordIntakePerson, resolveIntakePerson } from './intake-receipts';

/** One forms-site submission (forms-rollout contract). */
export type FormSubmission = {
  source: string; formId: string; formName: string; submissionId: string; submittedAt: string;
  person: { name: string; email: string; phone?: string };
  answers: { label: string; value: string }[];
};
export type FormIntakeResult = { personId: string; noteId: string; personUrl: string; replayed: boolean };
type Row = Record<string, any>;

const SOURCE = 'form';
const ACTOR = 'service:forms';
const EMAIL = /^[^\s@<>()[\]\\,;:"]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;
const clean = (value: unknown, max: number) => typeof value === 'string' ? value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim().slice(0, max) : '';
const answerText = (value: unknown) => Array.isArray(value) ? value.map(item => clean(String(item ?? ''), 500)).filter(Boolean).join(', ') : typeof value === 'number' || typeof value === 'boolean' ? String(value) : clean(value, 5000);

/** Never trusts the forms site: every field is re-checked and bounded. */
export function validateSubmission(raw: unknown): FormSubmission {
  if (!raw || typeof raw !== 'object') throw new Error('submission payload required');
  const input = raw as Row; const person = (input.person && typeof input.person === 'object' ? input.person : {}) as Row;
  const out: FormSubmission = {
    source: clean(input.source, 60), formId: clean(input.formId, 128), formName: clean(input.formName, 200),
    submissionId: clean(input.submissionId, 128), submittedAt: clean(input.submittedAt, 40),
    person: { name: clean(person.name, 120), email: normalizeEmail(clean(person.email, 254)), ...(clean(person.phone, 30) ? { phone: clean(person.phone, 30) } : {}) },
    answers: Array.isArray(input.answers) ? input.answers.slice(0, 100).map((answer: Row) => ({ label: clean(answer?.label, 200), value: answerText(answer?.value) })).filter(answer => answer.label) : [],
  };
  if (!/^[A-Za-z0-9._:-]{1,60}$/.test(out.source) || !out.formId || !out.formName || !/^[A-Za-z0-9._:-]{1,128}$/.test(out.submissionId) || !Number.isFinite(Date.parse(out.submittedAt)) || !out.person.name || !EMAIL.test(out.person.email)) throw new Error('invalid submission');
  return out;
}

/** Markdown mirror escaping: a label like "**Budget**" or "# Rooms" stays literal text. */
const escapeMarkdown = (text: string) => text.replace(/([\\`*_{}\[\]()#+\-.!|>~<])/g, '\\$1');

/** Twenty bodyV2: BlockNote text nodes carry the raw text; the markdown mirror is escaped. */
export function formNoteBody(submission: FormSubmission, differences: string[] = []) {
  const lines: [label: string, value: string][] = [
    ['Form', `${submission.formName} (${submission.formId})`], ['Source', submission.source], ['Submitted', submission.submittedAt],
    ['Name', submission.person.name], ['Email', submission.person.email], ...(submission.person.phone ? [['Phone', submission.person.phone] as [string, string]] : []),
    ...submission.answers.map(answer => [answer.label, answer.value || '(no answer)'] as [string, string]),
    ...differences.map(line => { const at = line.indexOf(': '); return [line.slice(0, at), line.slice(at + 2)] as [string, string]; }),
  ];
  const blocks = lines.map(([label, value]) => ({ id: crypto.randomUUID(), type: 'paragraph', props: { textColor: 'default', backgroundColor: 'default', textAlignment: 'left' }, content: [{ type: 'text', text: `${label}: `, styles: { bold: true } }, { type: 'text', text: value, styles: {} }], children: [] }));
  return { blocknote: JSON.stringify(blocks), markdown: lines.map(([label, value]) => `**${escapeMarkdown(label)}:** ${escapeMarkdown(value)}`).join('\n\n') };
}

/**
 * Records a forms-site submission as a CRM Person (deduped by email) plus one Note holding every
 * answer. Idempotent and resumable per (source, submissionId) through intake_receipts. Persons are
 * CRM contacts only; this never creates or links a workspace member or hub identity.
 */
export async function intakeForm(env: Env, raw: unknown): Promise<FormIntakeResult> {
  const workspaceId = env.FORM_INTAKE_WORKSPACE_ID;
  if (!workspaceId || !env.CRM_DB) throw new Error('form intake is not configured for this deployment');
  const submission = validateSubmission(raw);
  const db = env.CRM_DB;
  const key = `${submission.source}:${submission.submissionId}`;
  const base = (env.SERVER_URL || '').replace(/\/$/, '');
  const claim = await claimIntake(db, workspaceId, SOURCE, key);
  if (claim.state === 'complete') return { ...(claim.result as FormIntakeResult), replayed: true };

  const phone = submission.person.phone ? normalizePhone(submission.person.phone) ?? submission.person.phone : null;
  if (phone) await db.prepare("INSERT OR IGNORE INTO custom_fields (id,workspace_id,object_type,field_key,label,field_type,created_at) VALUES (?,?,'contact','phone','Phone','text',?)").bind(crypto.randomUUID(), workspaceId, new Date().toISOString()).run();
  let personId = claim.personId;
  let differences: string[] = [];
  if (!personId) {
    const resolved = await resolveIntakePerson(db, workspaceId, {
      mine: await intakeRecordId(workspaceId, SOURCE, key, 'person'), matchOn: [`email:${submission.person.email}`],
      find: () => db.prepare('SELECT id, first_name, last_name, custom_fields_json FROM contacts WHERE workspace_id=? AND deleted_at IS NULL AND lower(trim(email))=? ORDER BY created_at LIMIT 1').bind(workspaceId, submission.person.email).first<Row & { id: string }>(),
      create: id => call(env, workspaceId, 'CreateOnePerson', 'createPerson', { input: { id, name: splitName(submission.person.name), email: submission.person.email, ...(phone ? { phone, phones: usPhones(phone) } : {}) } }, ACTOR),
    });
    const existing = resolved.existing;
    personId = resolved.personId;
    if (existing) {
      let stored: Row = {};
      try { stored = JSON.parse(existing.custom_fields_json ?? '{}'); } catch { stored = {}; }
      // Never write identity/contact fields onto a matched contact; differences go in the note.
      differences = submittedDifferences({ ...stored, name: [existing.first_name, existing.last_name].filter(Boolean).join(' ') }, [['name', 'name', submission.person.name], ['phone', 'phone', phone]]);
    }
    await recordIntakePerson(db, workspaceId, SOURCE, key, claim.token, personId, existing ? 'email' : null);
  }

  const noteId = await intakeRecordId(workspaceId, SOURCE, key, 'note');
  if (!(await db.prepare('SELECT 1 FROM crm_notes WHERE id=? AND workspace_id=?').bind(noteId, workspaceId).first()))
    await call(env, workspaceId, 'CreateOneNote', 'createNote', { input: { id: noteId, title: `${submission.formName} submission`, position: 'last', bodyV2: formNoteBody(submission, differences) } }, ACTOR);
  const linkId = await intakeRecordId(workspaceId, SOURCE, key, 'noteTarget');
  if (!(await db.prepare('SELECT 1 FROM crm_note_targets WHERE id=? AND workspace_id=?').bind(linkId, workspaceId).first()))
    await call(env, workspaceId, 'CreateOneNoteTarget', 'createNoteTarget', { input: { id: linkId, noteId, targetPersonId: personId } }, ACTOR);

  const result: FormIntakeResult = { personId, noteId, personUrl: `${base}/object/person/${personId}`, replayed: false };
  await completeIntake(db, workspaceId, SOURCE, key, claim.token, result);
  return result;
}
