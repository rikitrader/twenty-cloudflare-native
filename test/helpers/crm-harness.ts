import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import type { Env } from '../../src/types';

/** In-memory D1 with every migration applied, one workspace, and owner/admin/member sessions. */
export function crmHarness(overrides: Partial<Env> = {}) {
  const workspace = '5c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f';
  const now = '2026-10-26T12:00:00.000Z';
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  for (const name of readdirSync(new URL('../../migrations/', import.meta.url)).filter(name => name.endsWith('.sql')).sort()) db.exec(readFileSync(new URL(`../../migrations/${name}`, import.meta.url), 'utf8'));
  const prepare = (sql: string) => {
    const bound = (values: unknown[]) => { const statement = () => db.prepare(sql); return {
      first: async () => statement().get(...values as never[]) ?? null,
      all: async () => ({ results: statement().all(...values as never[]) }),
      // Like D1, run() and batch() return the rows a statement yields.
      run: async () => { if (!/\bRETURNING\b|^\s*SELECT\b/i.test(sql)) return { success: true, results: [], meta: statement().run(...values as never[]) }; const results = statement().all(...values as never[]); return { success: true, results, meta: { changes: results.length } }; },
    }; };
    return { bind: (...values: unknown[]) => bound(values), ...bound([]) };
  };
  const env = { ACCESS_REQUIRED: 'true', SERVER_URL: 'https://crm.example.test', CRM_DB: { prepare, batch: async (statements: { run: () => Promise<unknown> }[]) => {
    db.exec('BEGIN');
    try { const out = []; for (const statement of statements) out.push(await statement.run()); db.exec('COMMIT'); return out; } catch (error) { db.exec('ROLLBACK'); throw error; }
  } }, OPS_DB: { prepare, batch: async () => [] }, ...overrides } as unknown as Env;
  db.prepare('INSERT INTO workspaces VALUES (?,?,?)').run(workspace, 'Contract workspace', now);
  const sessions: Record<string, string> = {};
  for (const role of ['owner', 'admin', 'member']) {
    db.prepare('INSERT INTO native_users (id,email,password_hash,password_salt,created_at,updated_at) VALUES (?,?,?,?,?,?)').run(role, `${role}@example.invalid`, 'x', 'x', now, now);
    db.prepare("INSERT INTO workspace_members VALUES (?,?,?,'active',?)").run(workspace, `user:${role}`, role, now);
    sessions[role] = `contract-harness-session-${role}`;
    db.prepare('INSERT INTO native_sessions VALUES (?,?,?,?,?,?,NULL)').run(sessions[role], workspace, `user:${role}`, now, now, '2099-01-01T00:00:00.000Z');
  }
  db.prepare('INSERT INTO workspace_settings VALUES (?,?,?,?,?)').run(workspace, 'permissions', JSON.stringify({ owner: { read: true, create: true, update: true, delete: true }, admin: { read: true, create: true, update: true, delete: true }, member: { read: true, create: true, update: true, delete: true } }), now, 'user:owner');
  const headers = (role = 'owner') => ({ 'content-type': 'application/json', cookie: `twenty_session=${sessions[role]}`, 'x-workspace-id': workspace });
  return { db, env, workspace, now, sessions, headers };
}
