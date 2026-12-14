import type { Env } from './types';
import { crmRecords } from './crm-records';
import { crmTasksNotes } from './crm-tasks-notes';
import { claimIntake, completeIntake, intakeRecordId, recordIntakePerson, resolveIntakePerson } from './intake-receipts';

/** A acme.example form submission, already validated and stored in the website's D1. */
export type WebsiteLead = {
  leadId: number | string; name: string; email: string; phone: string; zip: string;
  street?: string; city?: string; serviceType?: string; details?: string;
  consent: boolean; submittedAt: string; ipCountry?: string;
};
export type IntakeResult = {
  personId: string; opportunityId: string; noteId: string | null; taskId: string | null;
  personUrl: string; opportunityUrl: string; matchedBy: 'email' | 'phone' | null; replayed: boolean;
};
type Row = Record<string, any>;

export const LEAD_SOURCE = 'Website (acme.example)';
// Records the intake writes are attributed to this actor (created_by / owner_subject).
const ACTOR = 'service:acme-website';
// Built-in role with full record rights; the caller is a bound Worker, not a browser session.
const ROLE = 'admin';
// Sales & Estimates owns new website leads (agent-roster.json: acme-sales-agent).
const DEPARTMENT = 'Sales & Estimates (ACME Sales Agent)';
/** Mon-Fri 08:00-17:00 America/Los_Angeles. Tasks are due one business hour after submission. */
export const BUSINESS_HOURS = { zone: 'America/Los_Angeles', open: 8, close: 17, days: [1, 2, 3, 4, 5] };

const FIELDS: [object: string, key: string, label: string][] = [
  ['contact', 'phone', 'Phone'], ['contact', 'street', 'Street address'], ['contact', 'city', 'City'],
  ['contact', 'zip', 'ZIP code'], ['contact', 'leadSource', 'Lead source'],
  ['opportunity', 'source', 'Source'], ['opportunity', 'serviceType', 'Service type'],
  ['opportunity', 'zip', 'ZIP code'], ['opportunity', 'websiteLeadId', 'Website lead ID'],
];

const EMAIL = /^[^\s@<>()[\]\\,;:"]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;
export const normalizeEmail = (value: string) => value.trim().toLowerCase();

/** For a matched existing contact: one "Submitted <label>: <value>" line per submitted value that is
 * missing from or differs from what is on file. Matched contacts are never written to; these lines
 * go in the note so a person can decide. Comparison ignores case and surrounding/inner whitespace. */
export function submittedDifferences(onFile: Record<string, unknown>, submitted: [label: string, key: string, value: string | null | undefined][]): string[] {
  const norm = (value: unknown) => String(value ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
  return submitted.filter(([, key, value]) => value && norm(value) !== norm(onFile[key])).map(([label, , value]) => `Submitted ${label}: ${value}`);
}
/** Person.phones (Twenty PHONES) for a normalized number: US E.164 is split into calling code and national number. */
export function usPhones(phone: string) {
  const us = /^\+1(\d{10})$/.exec(phone);
  return { primaryPhoneNumber: us ? us[1] : phone, primaryPhoneCountryCode: us ? 'US' : '', primaryPhoneCallingCode: us ? '+1' : '', additionalPhones: [] };
}
/** US numbers only: 10 digits, or 11 starting with 1. Returns E.164 or null. */
export function normalizePhone(value: string): string | null {
  const digits = value.replace(/\D/g, '');
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits[0] === '1') return `+${digits}`;
  return null;
}
const clean = (value: unknown, max: number) => typeof value === 'string' ? value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim().slice(0, max) : '';

/** The website validates first; this re-checks so the RPC never trusts its caller blindly. */
export function validateLead(raw: unknown): WebsiteLead {
  if (!raw || typeof raw !== 'object') throw new Error('lead payload required');
  const lead = raw as Record<string, unknown>;
  const out: WebsiteLead = {
    leadId: typeof lead.leadId === 'number' && Number.isSafeInteger(lead.leadId) ? lead.leadId : clean(lead.leadId, 64),
    name: clean(lead.name, 100), email: normalizeEmail(clean(lead.email, 254)), phone: clean(lead.phone, 30), zip: clean(lead.zip, 10),
    street: clean(lead.street, 200), city: clean(lead.city, 100), serviceType: clean(lead.serviceType, 60), details: clean(lead.details, 2000),
    consent: lead.consent === true, submittedAt: clean(lead.submittedAt, 40), ipCountry: clean(lead.ipCountry, 2).toUpperCase(),
  };
  if (out.leadId === '' || out.name.length < 2 || !EMAIL.test(out.email) || !normalizePhone(out.phone) || !/^\d{5}(-\d{4})?$/.test(out.zip) || !Number.isFinite(Date.parse(out.submittedAt))) throw new Error('invalid lead');
  return out;
}

const zoneParts = new Intl.DateTimeFormat('en-US', { timeZone: BUSINESS_HOURS.zone, weekday: 'short', hour: 'numeric', hourCycle: 'h23' });
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const inBusinessHours = (at: Date) => {
  const parts = Object.fromEntries(zoneParts.formatToParts(at).map(part => [part.type, part.value]));
  const hour = Number(parts.hour);
  return BUSINESS_HOURS.days.includes(WEEKDAYS.indexOf(parts.weekday)) && hour >= BUSINESS_HOURS.open && hour < BUSINESS_HOURS.close;
};
/** Adds business minutes, skipping nights and weekends (DST-safe: each minute is checked in the zone). */
export function businessDue(from: Date, minutes = 60): Date {
  let at = new Date(Math.floor(from.getTime() / 60_000) * 60_000), left = minutes;
  for (let step = 0; left > 0 && step < 20_000; step++) { if (inBusinessHours(at)) left--; at = new Date(at.getTime() + 60_000); }
  return at;
}

/** Twenty's bodyV2 rich text: BlockNote JSON plus a markdown mirror. */
export function richText(lines: string[]) {
  const blocks = lines.map(text => ({ id: crypto.randomUUID(), type: 'paragraph', props: { textColor: 'default', backgroundColor: 'default', textAlignment: 'left' }, content: text ? [{ type: 'text', text, styles: {} }] : [], children: [] }));
  return { blocknote: JSON.stringify(blocks), markdown: lines.join('\n\n') };
}

export const splitName = (name: string) => { const [first, ...rest] = name.split(/\s+/); return { firstName: first, lastName: rest.join(' ') }; };

/** Calls the same GraphQL resolvers the CRM UI uses, so records carry the usual audit and webhook side effects. */
export async function call(env: Env, workspaceId: string, op: string, root: string, vars: Row, actor = ACTOR): Promise<Row> {
  const query = `mutation ${op} { ${root} { id } }`;
  const response = await crmTasksNotes(op, query, vars, env, workspaceId, ROLE, actor) ?? await crmRecords(op, query, vars, env, workspaceId, ROLE, actor);
  const body = await response?.json() as { data?: Row; errors?: { message: string }[] } | undefined;
  if (!response || response.status !== 200 || !body?.data?.[root]) throw new Error(`${op} failed: ${body?.errors?.[0]?.message ?? response?.status ?? 'no resolver'}`);
  return body.data[root];
}

async function ensureFields(env: Env, workspaceId: string) {
  const now = new Date().toISOString();
  await env.CRM_DB!.batch(FIELDS.map(([object, key, label]) => env.CRM_DB!.prepare("INSERT OR IGNORE INTO custom_fields (id,workspace_id,object_type,field_key,label,field_type,created_at) VALUES (?,?,?,?,?,'text',?)").bind(crypto.randomUUID(), workspaceId, object, key, label, now)));
}

async function assignee(env: Env, workspaceId: string): Promise<string | null> {
  if (env.LEAD_INTAKE_ASSIGNEE) {
    const configured = await env.CRM_DB!.prepare("SELECT identity_subject FROM workspace_members WHERE workspace_id=? AND identity_subject=? AND status='active'").bind(workspaceId, env.LEAD_INTAKE_ASSIGNEE).first<Row>();
    if (configured) return configured.identity_subject;
  }
  const fallback = await env.CRM_DB!.prepare("SELECT identity_subject FROM workspace_members WHERE workspace_id=? AND status='active' ORDER BY CASE role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END, created_at LIMIT 1").bind(workspaceId).first<Row>();
  return fallback?.identity_subject ?? null;
}

const urls = (env: Env, personId: string, opportunityId: string) => {
  const base = (env.SERVER_URL || '').replace(/\/$/, '');
  return { personUrl: `${base}/object/person/${personId}`, opportunityUrl: `${base}/object/opportunity/${opportunityId}` };
};

const SOURCE = 'website-lead';
const TABLE: Record<string, string> = { person: 'contacts', opportunity: 'opportunities', note: 'crm_notes', task: 'crm_tasks', noteTarget: 'crm_note_targets', taskTarget: 'crm_task_targets' };
const exists = async (env: Env, workspaceId: string, kind: string, id: string) =>
  Boolean(await env.CRM_DB!.prepare(`SELECT 1 FROM ${TABLE[kind]} WHERE id=? AND workspace_id=?`).bind(id, workspaceId).first());

/**
 * Creates or updates a Person (deduped by email, then phone), then an Opportunity, Note and Task for one website lead.
 * Idempotent and resumable per website lead id: a receipt is claimed first, every record gets an id derived from the
 * lead, and each step is skipped when its record already exists, so a retry after a partial failure completes the
 * same records instead of duplicating them or replaying an incomplete result. Concurrent duplicates back off.
 */
export async function intakeLead(env: Env, raw: unknown): Promise<IntakeResult> {
  const workspaceId = env.LEAD_INTAKE_WORKSPACE_ID;
  if (!workspaceId || !env.CRM_DB) throw new Error('lead intake is not configured for this deployment');
  const lead = validateLead(raw);
  const db = env.CRM_DB;
  const leadKey = String(lead.leadId);

  const claim = await claimIntake(db, workspaceId, SOURCE, leadKey);
  if (claim.state === 'complete') return { ...(claim.result as IntakeResult), replayed: true };
  // Leads taken before receipts existed are recognised by the opportunity they created.
  const legacy = await db.prepare("SELECT id, point_of_contact_id FROM opportunities WHERE workspace_id=? AND deleted_at IS NULL AND json_extract(custom_fields_json,'$.websiteLeadId')=? LIMIT 1").bind(workspaceId, leadKey).first<Row>();
  const ids = Object.fromEntries(await Promise.all(['opportunity', 'note', 'task', 'person'].map(async kind => [kind, await intakeRecordId(workspaceId, SOURCE, leadKey, kind)]))) as Record<string, string>;
  if (legacy && legacy.id !== ids.opportunity) {
    const [note, task] = await Promise.all(['note', 'task'].map(kind => db.prepare(`SELECT ${kind}_id AS id FROM crm_${kind}_targets WHERE workspace_id=? AND target_type='opportunity' AND target_id=? AND deleted_at IS NULL ORDER BY created_at LIMIT 1`).bind(workspaceId, legacy.id).first<Row>()));
    const result: IntakeResult = { personId: legacy.point_of_contact_id, opportunityId: legacy.id, noteId: note?.id ?? null, taskId: task?.id ?? null, ...urls(env, legacy.point_of_contact_id, legacy.id), matchedBy: null, replayed: true };
    await completeIntake(db, workspaceId, SOURCE, leadKey, claim.token, { ...result, replayed: false });
    return result;
  }
  await ensureFields(env, workspaceId);

  const phone = normalizePhone(lead.phone)!;
  const contactFields: Row = { phone, phones: usPhones(phone), zip: lead.zip, ...(lead.street ? { street: lead.street } : {}), ...(lead.city ? { city: lead.city } : {}) };
  let personId = claim.personId;
  let matchedBy = claim.matchedBy as IntakeResult['matchedBy'];
  let differences: string[] = [];
  if (!personId) {
    const columns = 'SELECT id, first_name, last_name, email, custom_fields_json FROM contacts WHERE workspace_id=? AND deleted_at IS NULL AND';
    const resolved = await resolveIntakePerson(db, workspaceId, {
      mine: ids.person, matchOn: [`email:${lead.email}`, `phone:${phone}`],
      find: async () => {
        const byEmail = await db.prepare(`${columns} lower(trim(email))=? ORDER BY created_at LIMIT 1`).bind(workspaceId, lead.email).first<Row & { id: string }>();
        matchedBy = byEmail ? 'email' : null;
        if (byEmail) return byEmail;
        const byPhone = await db.prepare(`${columns} json_extract(custom_fields_json,'$.phone')=? ORDER BY created_at LIMIT 1`).bind(workspaceId, phone).first<Row & { id: string }>();
        matchedBy = byPhone ? 'phone' : null;
        return byPhone;
      },
      create: id => call(env, workspaceId, 'CreateOnePerson', 'createPerson', { input: { id, name: splitName(lead.name), email: lead.email, ...contactFields, leadSource: LEAD_SOURCE } }),
    });
    const existing = resolved.existing;
    personId = resolved.personId;
    if (existing) {
      // Never write identity/contact fields onto a matched contact; differences go in the note.
      let stored: Row = {};
      try { stored = JSON.parse(existing.custom_fields_json ?? '{}'); } catch { stored = {}; }
      differences = submittedDifferences({ ...stored, name: [existing.first_name, existing.last_name].filter(Boolean).join(' '), email: existing.email }, [
        ['name', 'name', lead.name], ['email', 'email', lead.email], ['phone', 'phone', phone],
        ['street', 'street', lead.street], ['city', 'city', lead.city], ['ZIP', 'zip', lead.zip],
      ]);
    }
    await recordIntakePerson(db, workspaceId, SOURCE, leadKey, claim.token, personId, matchedBy);
  }

  const service = lead.serviceType || 'General request';
  const opportunityId = ids.opportunity;
  if (!(await exists(env, workspaceId, 'opportunity', opportunityId))) await call(env, workspaceId, 'CreateOneOpportunity', 'createOpportunity', { input: {
    id: opportunityId, name: `Website request – ${service} – ${lead.zip}`, stage: 'prospecting', pointOfContactId: personId,
    source: LEAD_SOURCE, serviceType: service, zip: lead.zip, websiteLeadId: leadKey,
  } });

  const address = [lead.street, lead.city, lead.zip].filter(Boolean).join(', ');
  const noteId = ids.note;
  if (!(await exists(env, workspaceId, 'note', noteId))) await call(env, workspaceId, 'CreateOneNote', 'createNote', { input: { id: noteId, title: `Website request from ${lead.name}`, position: 'last', bodyV2: richText([
    `Service: ${service}`, `Name: ${lead.name}`, `Email: ${lead.email}`, `Phone: ${lead.phone}`, `Property: ${address}`,
    `Details: ${lead.details || '(none given)'}`, `Consent to contact: ${lead.consent ? 'yes' : 'no'}`,
    `Submitted: ${lead.submittedAt}`, `IP country: ${lead.ipCountry || 'unknown'}`, `Website lead ID (D1 acme-website-leads): ${leadKey}`,
    matchedBy ? `Matched existing person by ${matchedBy}; the contact on file was not changed.` : 'New person created from this request.',
    ...differences,
  ]) } });

  const taskId = ids.task;
  if (!(await exists(env, workspaceId, 'task', taskId))) {
    const owner = await assignee(env, workspaceId);
    await call(env, workspaceId, 'CreateOneTask', 'createTask', { input: {
      id: taskId, title: `Call new website lead: ${lead.name}`, position: 'last', status: 'TODO', dueAt: businessDue(new Date()).toISOString(),
      ...(owner ? { assigneeId: owner } : {}),
      bodyV2: richText([`Department: ${DEPARTMENT}`, `Call ${lead.name} at ${lead.phone} within one business hour.`, `Service: ${service} · ZIP ${lead.zip}`, `Email: ${lead.email}`]),
    } });
  }

  for (const [kind, id] of [['note', noteId], ['task', taskId]] as const) {
    for (const [targetKey, targetId] of [['targetOpportunityId', opportunityId], ['targetPersonId', personId]] as const) {
      const targetKind = kind === 'note' ? 'noteTarget' : 'taskTarget';
      const linkId = await intakeRecordId(workspaceId, SOURCE, leadKey, `${targetKind}:${targetKey}`);
      if (await exists(env, workspaceId, targetKind, linkId)) continue;
      await call(env, workspaceId, `CreateOne${kind === 'note' ? 'NoteTarget' : 'TaskTarget'}`, kind === 'note' ? 'createNoteTarget' : 'createTaskTarget', { input: { id: linkId, [`${kind}Id`]: id, [targetKey]: targetId } });
    }
  }
  const result: IntakeResult = { personId, opportunityId, noteId, taskId, ...urls(env, personId, opportunityId), matchedBy, replayed: false };
  await completeIntake(db, workspaceId, SOURCE, leadKey, claim.token, result);
  return result;
}

export type LeadStatus = { found: boolean; stage: string | null; firstStage: boolean; taskDone: boolean | null; personId: string | null; opportunityId: string | null };
/** First pipeline stage of the D1 port's opportunity stage list (crm-metadata.ts). */
export const FIRST_STAGE = 'prospecting';

/** Read-only: where a website lead stands in the CRM, for the website's follow-up stop conditions. */
export async function leadStatus(env: Env, websiteLeadId: unknown): Promise<LeadStatus> {
  const workspaceId = env.LEAD_INTAKE_WORKSPACE_ID;
  if (!workspaceId || !env.CRM_DB) throw new Error('lead intake is not configured for this deployment');
  const leadKey = typeof websiteLeadId === 'number' && Number.isSafeInteger(websiteLeadId) ? String(websiteLeadId) : clean(websiteLeadId, 64);
  if (!leadKey) throw new Error('website lead id required');
  const opportunity = await env.CRM_DB.prepare("SELECT id, stage, point_of_contact_id FROM opportunities WHERE workspace_id=? AND deleted_at IS NULL AND json_extract(custom_fields_json,'$.websiteLeadId')=? ORDER BY created_at LIMIT 1").bind(workspaceId, leadKey).first<Row>();
  if (!opportunity) return { found: false, stage: null, firstStage: false, taskDone: null, personId: null, opportunityId: null };
  const task = await env.CRM_DB.prepare("SELECT t.status FROM crm_tasks t JOIN crm_task_targets x ON x.task_id=t.id AND x.workspace_id=t.workspace_id WHERE t.workspace_id=? AND x.target_type='opportunity' AND x.target_id=? AND x.deleted_at IS NULL AND t.deleted_at IS NULL AND t.title LIKE 'Call new website lead%' ORDER BY t.created_at LIMIT 1").bind(workspaceId, opportunity.id).first<Row>();
  return { found: true, stage: opportunity.stage, firstStage: opportunity.stage === FIRST_STAGE, taskDone: task ? task.status === 'DONE' : null, personId: opportunity.point_of_contact_id ?? null, opportunityId: opportunity.id };
}

/** Logs an event (e.g. "Follow-up email sent") as a Note on the lead's Person and Opportunity.
 * Idempotent per (lead, noteKey): a retry returns the existing note instead of adding another. */
export async function addLeadNote(env: Env, websiteLeadId: unknown, noteKey: string, title: string, lines: string[]): Promise<{ noteId: string; created: boolean }> {
  const workspaceId = env.LEAD_INTAKE_WORKSPACE_ID;
  if (!workspaceId || !env.CRM_DB) throw new Error('lead intake is not configured for this deployment');
  const key = clean(noteKey, 40);
  if (!/^[a-z0-9-]{1,40}$/.test(key)) throw new Error('invalid note key');
  const status = await leadStatus(env, websiteLeadId);
  if (!status.found || !status.opportunityId) throw new Error('lead not found in the CRM');
  const leadKey = typeof websiteLeadId === 'number' ? String(websiteLeadId) : clean(websiteLeadId, 64);
  const noteId = await intakeRecordId(workspaceId, SOURCE, leadKey, `note:${key}`);
  if (await exists(env, workspaceId, 'note', noteId)) return { noteId, created: false };
  await call(env, workspaceId, 'CreateOneNote', 'createNote', { input: { id: noteId, title: clean(title, 200), position: 'last', bodyV2: richText(lines.slice(0, 30).map(line => clean(line, 500))) } });
  for (const [field, target] of [['targetOpportunityId', status.opportunityId], ['targetPersonId', status.personId]] as const) {
    if (target) await call(env, workspaceId, 'CreateOneNoteTarget', 'createNoteTarget', { input: { noteId, [field]: target } });
  }
  return { noteId, created: true };
}
