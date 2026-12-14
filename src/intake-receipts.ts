import { compatibilityId } from './compatibility-id';

/** A claim older than this is presumed abandoned (the isolate died mid-intake) and may be taken over. */
const LEASE_MS = 60_000;

export class IntakeInProgressError extends Error {
  constructor() { super('this submission is already being processed; retry shortly'); }
}

export type IntakeClaim =
  | { state: 'complete'; result: Record<string, unknown> }
  | { state: 'claimed'; token: string; personId: string | null; matchedBy: string | null };

/**
 * Claims the receipt for one external submission before anything is written. A finished
 * submission returns its stored result; a live claim held by another call throws so the caller
 * retries; an abandoned claim is taken over so the new call resumes the same work.
 */
export async function claimIntake(db: D1Database, workspaceId: string, source: string, sourceKey: string, nowMs = Date.now()): Promise<IntakeClaim> {
  const token = crypto.randomUUID();
  const now = new Date(nowMs).toISOString();
  const inserted = await db.prepare("INSERT OR IGNORE INTO intake_receipts (workspace_id, source, source_key, status, claim_token, claimed_at, created_at, updated_at) VALUES (?, ?, ?, 'pending', ?, ?, ?, ?)")
    .bind(workspaceId, source, sourceKey, token, now, now, now).run();
  if (Number(inserted.meta?.changes ?? 0) !== 1) {
    const row = await db.prepare('SELECT status, result_json AS resultJson FROM intake_receipts WHERE workspace_id = ? AND source = ? AND source_key = ?').bind(workspaceId, source, sourceKey).first<{ status: string; resultJson: string | null }>();
    if (row?.status === 'complete') return { state: 'complete', result: JSON.parse(row.resultJson ?? '{}') };
    const taken = await db.prepare("UPDATE intake_receipts SET claim_token = ?, claimed_at = ?, updated_at = ? WHERE workspace_id = ? AND source = ? AND source_key = ? AND status = 'pending' AND claimed_at < ?")
      .bind(token, now, now, workspaceId, source, sourceKey, new Date(nowMs - LEASE_MS).toISOString()).run();
    if (Number(taken.meta?.changes ?? 0) !== 1) throw new IntakeInProgressError();
  }
  const held = await db.prepare('SELECT person_id AS personId, matched_by AS matchedBy FROM intake_receipts WHERE workspace_id = ? AND source = ? AND source_key = ? AND claim_token = ?').bind(workspaceId, source, sourceKey, token).first<{ personId: string | null; matchedBy: string | null }>();
  if (!held) throw new IntakeInProgressError();
  return { state: 'claimed', token, personId: held.personId, matchedBy: held.matchedBy };
}

/** Records the person decision once, so a resumed intake never re-runs dedupe against records it created itself. */
export async function recordIntakePerson(db: D1Database, workspaceId: string, source: string, sourceKey: string, token: string, personId: string, matchedBy: string | null): Promise<void> {
  const changed = await db.prepare("UPDATE intake_receipts SET person_id = ?, matched_by = ?, updated_at = ? WHERE workspace_id = ? AND source = ? AND source_key = ? AND claim_token = ? AND status = 'pending'")
    .bind(personId, matchedBy, new Date().toISOString(), workspaceId, source, sourceKey, token).run();
  if (Number(changed.meta?.changes ?? 0) !== 1) throw new IntakeInProgressError();
}

export async function completeIntake(db: D1Database, workspaceId: string, source: string, sourceKey: string, token: string, result: Record<string, unknown>): Promise<void> {
  const changed = await db.prepare("UPDATE intake_receipts SET status = 'complete', result_json = ?, updated_at = ? WHERE workspace_id = ? AND source = ? AND source_key = ? AND claim_token = ? AND status = 'pending'")
    .bind(JSON.stringify(result), new Date().toISOString(), workspaceId, source, sourceKey, token).run();
  if (Number(changed.meta?.changes ?? 0) !== 1) throw new IntakeInProgressError();
}

/** Stable record ids per submission, so a retry targets the records the first attempt began. */
export const intakeRecordId = (workspaceId: string, source: string, sourceKey: string, kind: string) =>
  compatibilityId(`intake:${workspaceId}:${source}:${sourceKey}:${kind}`);

/**
 * Decides which contact a submission belongs to. `find` is the normal lookup of a live contact and
 * always wins, so people who were never claimed still match. Only when it finds nobody is the
 * identity claimed atomically; every concurrent submission then creates, or reuses, the same id.
 * A claimed id may have been used meanwhile for a person `find` does not match (another submission
 * shared only part of the identity), so a stored contact is only ever returned through `find`.
 */
export async function resolveIntakePerson<T extends { id: string }>(db: D1Database, workspaceId: string, options: {
  mine: string; matchOn: string[]; find: () => Promise<T | null>; create: (id: string) => Promise<unknown>;
}): Promise<{ personId: string; existing: T | null }> {
  const { mine, find, create } = options;
  const digest = (identity: string) => compatibilityId(`intake-identity:${workspaceId}:${identity}`);
  const keys = await Promise.all(options.matchOn.map(digest));
  const marks = keys.map(() => '?').join(',');
  const stored = (id: string) => db.prepare('SELECT 1 FROM contacts WHERE workspace_id = ? AND id = ?').bind(workspaceId, id).first();
  const owner = `SELECT person_id FROM intake_identities WHERE workspace_id = ? AND identity_key IN (${marks}) ORDER BY identity_key = ? DESC LIMIT 1`;
  for (let attempt = 0; attempt < 4; attempt++) {
    const existing = await find();
    if (existing) return { personId: existing.id, existing };
    const now = new Date().toISOString();
    await db.batch(keys.map(key => db.prepare(`INSERT OR IGNORE INTO intake_identities (workspace_id, identity_key, person_id, created_at, updated_at) VALUES (?, ?, COALESCE((${owner}), ?), ?, ?)`)
      .bind(workspaceId, key, workspaceId, ...keys, keys[0], mine, now, now)));
    const claimed = await db.prepare(owner).bind(workspaceId, ...keys, keys[0]).first<{ person_id: string }>();
    if (!claimed) continue;
    const personId = claimed.person_id;
    const state = await db.prepare(`SELECT EXISTS (SELECT 1 FROM contacts WHERE workspace_id = ? AND id = ?) AS present, EXISTS (SELECT 1 FROM intake_identities WHERE workspace_id = ? AND person_id = ? AND person_created = 1 AND identity_key IN (${marks})) AS created`)
      .bind(workspaceId, personId, workspaceId, personId, ...keys).first<{ present: number; created: number }>();
    if (!state?.present && (!state?.created || personId === mine)) {
      try { await create(personId); } catch (error) {
        // Another submission created the agreed contact first: match it like any existing one.
        if (await stored(personId)) continue;
        throw error;
      }
      await db.prepare(`UPDATE intake_identities SET person_created = 1, updated_at = ? WHERE workspace_id = ? AND person_id = ? AND identity_key IN (${marks})`).bind(now, workspaceId, personId, ...keys).run();
      return { personId, existing: null };
    }
    // The owner was just created (look again), or is not this person: trashed, destroyed, given another
    // identity, or created by a submission that shared only part of this one's.
    const arrived = await find();
    if (arrived) return { personId: arrived.id, existing: arrived };
    const fresh = await stored(mine) ? crypto.randomUUID() : mine;
    await db.prepare(`UPDATE intake_identities SET person_id = ?, person_created = 0, updated_at = ? WHERE workspace_id = ? AND person_id = ? AND identity_key IN (${marks})`).bind(fresh, now, workspaceId, personId, ...keys).run();
  }
  throw new IntakeInProgressError();
}
