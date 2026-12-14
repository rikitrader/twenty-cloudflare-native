import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/types';
import { loadSnapshot } from '../scripts/restore-snapshot.mjs';

vi.mock('cloudflare:workers', () => ({ WorkflowEntrypoint: class { constructor(_ctx: unknown, public env: unknown) {} } }));
vi.mock('cloudflare:workflows', () => ({ NonRetryableError: class NonRetryableError extends Error { name = 'NonRetryableError'; } }));
const { BackupWorkflow } = await import('../src/backup');
/** Workers' crypto.DigestStream, which Node does not have. */
(crypto as any).DigestStream = class extends WritableStream<Uint8Array> {
  digest: Promise<ArrayBuffer>;
  constructor() {
    const hash = createHash('sha256'); let done!: (value: ArrayBuffer) => void; const digest = new Promise<ArrayBuffer>(resolve => { done = resolve; });
    super({ write: chunk => { hash.update(chunk); }, close: () => done(new Uint8Array(hash.digest()).buffer) }); this.digest = digest;
  }
};

const now = '2026-12-13T12:00:00.000Z';
const migrated = () => {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  for (const name of readdirSync(new URL('../migrations/', import.meta.url)).filter(name => name.endsWith('.sql')).sort()) db.exec(readFileSync(new URL(`../migrations/${name}`, import.meta.url), 'utf8'));
  return db;
};
/** D1 semantics: statements commit one by one and other writers run between them, a batch is one transaction. */
const d1 = (db: DatabaseSync, betweenQueries: () => void = () => undefined) => {
  let version = 0;
  // Like D1's JSON responses: a BLOB is an array of bytes, an infinity is null, large integers lose digits.
  const wire = (value: unknown) => typeof value === 'bigint' ? Number(value) : value instanceof Uint8Array ? [...value] : typeof value === 'number' && !Number.isFinite(value) ? null : value;
  const run = (sql: string, values: unknown[]) => { const statement = db.prepare(sql); statement.setReadBigInts(true); return statement.all(...values as never[]).map(row => Object.fromEntries(Object.entries(row as object).map(([key, value]) => [key, wire(value)]))); };
  const prepare = (sql: string) => {
    const statement = (values: unknown[]) => ({
      sql, values, bind: (...next: unknown[]) => statement(next),
      all: async () => { const results = run(sql, values); betweenQueries(); return { results }; },
      first: async () => { const row = run(sql, values)[0] ?? null; betweenQueries(); return row; },
      run: async () => { const meta = db.prepare(sql).run(...values as never[]); betweenQueries(); return { success: true, meta }; },
    });
    return statement([]);
  };
  const batch = async (statements: { sql: string; values: unknown[] }[]) => {
    db.exec('BEGIN');
    const results = statements.map(({ sql, values }) => ({ results: run(sql, values) }));
    db.exec('COMMIT'); version++; betweenQueries();
    return results;
  };
  return { prepare, batch, withSession: () => ({ prepare, batch, getBookmark: () => `bookmark-${version}` }) };
};

let crm: DatabaseSync, ops: DatabaseSync;
const objects = new Map<string, Uint8Array>();
const multipart = { key: '', parts: [] as number[], aborted: 0, failPart: 0, alter: (bytes: Uint8Array) => bytes };
const kv = new Map<string, string>();
let kvPut: (key: string, value: string) => void;
const envFor = (betweenQueries?: () => void) => ({
  CRM_DB: d1(crm, betweenQueries), OPS_DB: d1(ops),
  STORAGE: {
    put: async (key: string, body: string) => { objects.set(key, new TextEncoder().encode(body)); return {}; },
    get: async (key: string) => { const bytes = objects.get(key); return bytes ? { size: bytes.byteLength, body: new Blob([bytes as never]).stream(), json: async () => json(key) } : null; },
    createMultipartUpload: async (key: string) => {
      const parts = new Map<number, Uint8Array>(); multipart.parts = []; multipart.key = key;
      return {
        uploadPart: async (partNumber: number, data: Uint8Array) => { if (partNumber === multipart.failPart) throw new Error('R2 unavailable'); parts.set(partNumber, data.slice()); multipart.parts.push(data.byteLength); return { partNumber, etag: String(partNumber) }; },
        complete: async (uploaded: { partNumber: number }[]) => { objects.set(key, multipart.alter(new Uint8Array(Buffer.concat(uploaded.map(({ partNumber }) => parts.get(partNumber)!))))); return {}; },
        abort: async () => { multipart.aborted++; },
      };
    },
  },
  STATUS_KV: { get: async (key: string) => kv.get(key) ?? null, put: async (key: string, value: string) => kvPut(key, value), delete: async (key: string) => { kv.delete(key); } },
}) as unknown as Env;
/** Workflow steps: a step is replayed from its start until it returns, its result is then remembered. */
const backup = (env: Env, instanceId = 'instance-1') => {
  const step = { do: async (_name: string, options: unknown, body?: () => Promise<unknown>) => {
    const callback = (body ?? options) as () => Promise<unknown>;
    for (let attempt = 1; ; attempt++) { try { return await callback(); } catch (error) { if (attempt === 3 || (error as Error).name === 'NonRetryableError') throw error; } }
  } };
  return new (BackupWorkflow as any)({}, env).run({ instanceId, timestamp: new Date(now), payload: { force: true } }, step);
};
const json = (key: string) => JSON.parse(new TextDecoder().decode(objects.get(key)!));

beforeEach(() => {
  crm = migrated(); ops = migrated(); objects.clear(); kv.clear(); Object.assign(multipart, { parts: [], aborted: 0, failPart: 0, alter: (bytes: Uint8Array) => bytes });
  kvPut = (key, value) => { kv.set(key, value); };
  crm.prepare('INSERT INTO workspaces VALUES (?,?,?)').run('w', 'Workspace', now);
});
afterEach(() => { crm.close(); ops.close(); });

it('restores a declared recovery point when linked records change during the backup', async () => {
  // Each commit keeps the books balanced: a new company and its opportunity appear together, the
  // previous pair disappears together. Any torn read shows an opportunity without its company.
  let round = 0;
  const churn = () => {
    crm.exec('BEGIN');
    crm.prepare('DELETE FROM opportunities').run(); crm.prepare('DELETE FROM companies').run();
    const id = String(++round);
    crm.prepare('INSERT INTO companies (id,workspace_id,name,created_at,updated_at) VALUES (?,?,?,?,?)').run(`company-${id}`, 'w', id, now, now);
    crm.prepare('INSERT INTO opportunities (id,workspace_id,name,company_id,created_at,updated_at) VALUES (?,?,?,?,?,?)').run(`deal-${id}`, 'w', id, `company-${id}`, now, now);
    crm.exec('COMMIT');
  };
  churn();
  const artifact = await backup(envFor(churn));
  expect(round).toBeGreaterThan(1); // writes really landed while the backup ran
  const snapshot = json(artifact.key);
  expect(snapshot.recoveryPoints).toEqual(artifact.recoveryPoints);
  expect(artifact.recoveryPoints).toMatchObject([
    { database: 'CRM_DB', bookmark: 'bookmark-1', consistency: 'single-transaction', foreignKeyViolations: 0 },
    { database: 'OPS_DB', bookmark: 'bookmark-1', consistency: 'single-transaction', foreignKeyViolations: 0 },
  ]);
  expect(json(artifact.manifestKey).recovery).toEqual({ points: artifact.recoveryPoints, crossDatabaseAtomic: false });

  const restored = migrated();
  try {
    expect(loadSnapshot(restored, snapshot, 'crm')).toEqual({ status: 'complete', reasons: [], missingTables: [], restoredRows: artifact.recoveryPoints[0].rows, skippedRows: 0, skippedTables: [], foreignKeyViolations: [], recoveryPoint: artifact.recoveryPoints[0] });
    expect(restored.prepare('SELECT o.name AS deal, c.name AS company FROM opportunities o JOIN companies c ON c.id=o.company_id').all()).toEqual([{ deal: expect.any(String), company: expect.any(String) }]);
    const pair = restored.prepare('SELECT o.name AS deal, c.name AS company FROM opportunities o JOIN companies c ON c.id=o.company_id').get() as { deal: string; company: string };
    expect(pair.deal).toBe(pair.company);
  } finally { restored.close(); }
  expect(ops.prepare('SELECT status, bytes, sha256 FROM backups').all()).toEqual([{ status: 'verified', bytes: artifact.bytes, sha256: artifact.sha256 }]);
});

it('keeps a snapshot with broken references but does not call it verified', async () => {
  crm.exec('PRAGMA foreign_keys = OFF');
  crm.prepare('INSERT INTO contacts (id,workspace_id,first_name,last_name,created_at,updated_at) VALUES (?,?,?,?,?,?)').run('orphan', 'missing-workspace', 'A', 'B', now, now);
  const artifact = await backup(envFor());
  expect(objects.has(artifact.key)).toBe(true);
  expect(ops.prepare('SELECT status FROM backups').all()).toEqual([{ status: 'inconsistent' }]);
  expect(kv.get('last-backup-error')).toBe('CRM_DB: 1 foreign key violations');
});

it('finishes with exactly one matching ledger row when the status write fails after the ledger commit', async () => {
  let failures = 0;
  kvPut = (key, value) => { if (key === 'last-backup' && !failures++) throw new Error('KV unavailable'); kv.set(key, value); };
  const artifact = await backup(envFor());
  expect(failures).toBe(2);
  expect(ops.prepare('SELECT r2_key, bytes, sha256, status FROM backups').all()).toEqual([{ r2_key: artifact.key, bytes: artifact.bytes, sha256: artifact.sha256, status: 'verified' }]);
  expect(kv.has('last-backup')).toBe(true);
});

it('refuses a ledger row that describes a different artifact', async () => {
  // The row appears between the dump and the ledger step.
  multipart.alter = bytes => { ops.prepare("INSERT INTO backups (r2_key,bytes,status,manifest_key,sha256) VALUES (?,?,'verified','m',?)").run(multipart.key, bytes.byteLength, '0'.repeat(64)); return bytes; };
  await expect(backup(envFor())).rejects.toThrow('different artifact');
  expect(kv.has('last-backup')).toBe(false);
});

it('leaves the verified artifact alone when its finished instance is restarted', async () => {
  const { key, manifestKey, sha256 } = await backup(envFor()), manifest = objects.get(manifestKey);
  crm.prepare('INSERT INTO workspaces VALUES (?,?,?)').run('later', 'Later', now);
  multipart.key = '';
  await expect(backup(envFor())).rejects.toThrow('already in the backup ledger');
  expect(multipart.key).toBe(''); // not even an upload was started
  expect(createHash('sha256').update(objects.get(key)!).digest('hex')).toBe(sha256);
  expect(objects.get(manifestKey)).toBe(manifest);
});

it('still retries a dump whose manifest write failed', async () => {
  const env = envFor(), put = env.STORAGE.put; let failures = 0;
  env.STORAGE.put = (async (...args: never[]) => { if (!failures++) throw new Error('R2 unavailable'); return (put as any)(...args); }) as never;
  const { sha256 } = await backup(env);
  expect(failures).toBe(2);
  expect(ops.prepare('SELECT status, sha256 FROM backups').all()).toEqual([{ status: 'verified', sha256 }]);
});

const leftovers = (db: DatabaseSync) => db.prepare("SELECT name FROM sqlite_master WHERE name LIKE '\\_backup\\_%' ESCAPE '\\'").all().map(row => (row as { name: string }).name);

it('round-trips every kind of value exactly, across pages and wide tables', async () => {
  const wide = Array.from({ length: 100 }, (_, index) => `c${index}`);
  const create = `CREATE TABLE odd (id INTEGER PRIMARY KEY, i INTEGER, r REAL, t TEXT, b BLOB, "quo""ted col" TEXT); CREATE TABLE wide (${wide.join(' TEXT, ')} TEXT)`;
  crm.exec(create);
  const insert = crm.prepare('INSERT INTO odd (i,r,t,b,"quo""ted col") VALUES (?,?,?,?,?)');
  const texts = ['', 'null', '"\\\'`\n\r\t', '\u0000nul\u0001\u2028', 'Ñandú 日本 👩‍🚀 \ud83d\ude00', '{"$number":"1"}', '[1,2]', 'x'.repeat(1_900_000), 'ü'.repeat(600_000)];
  const integers = [0n, -1n, 9007199254740991n, 9007199254740993n, -9007199254740993n, 9223372036854775807n, -9223372036854775808n, null, 42n];
  const reals = [0.1, 1 / 3, 5e-324, 1.7976931348623157e308, -1e21, 123456789.12345679, Infinity, -Infinity, null];
  const blobs = [new Uint8Array(0), new Uint8Array([0, 255, 128]), null, new Uint8Array(300_000).fill(200), null, null, null, null, null];
  texts.forEach((text, index) => insert.run(integers[index], reals[index], text, blobs[index], index % 2 ? null : text.slice(0, 5)));
  crm.prepare(`INSERT INTO wide VALUES (${wide.map(() => '?')})`).run(...wide);
  const all = (db: DatabaseSync, table: string) => { const statement = db.prepare(`SELECT *${table === 'odd' ? ', typeof(i) AS ti, typeof(r) AS tr, typeof(t) AS tt, typeof(b) AS tb' : ''} FROM ${table} ORDER BY rowid`); statement.setReadBigInts(true); return statement.all(); };
  const artifact = await backup(envFor());
  const restored = migrated(); restored.exec(create);
  try {
    loadSnapshot(restored, json(artifact.key), 'crm');
    for (const table of ['odd', 'wide', 'workspaces']) expect(all(restored, table)).toEqual(all(crm, table));
  } finally { restored.close(); }
  expect(leftovers(crm)).toEqual([]);
});

it('uploads equal parts and reads a large database in small pages', async () => {
  const insert = crm.prepare('INSERT INTO companies (id,workspace_id,name,created_at,updated_at) VALUES (?,?,?,?,?)');
  crm.exec('BEGIN'); for (let index = 0; index < 3_000; index++) insert.run(`c${index}`, 'w', 'n'.repeat(4_000), now, now); crm.exec('COMMIT');
  const env = envFor(); let largest = 0; const open = env.CRM_DB!.withSession.bind(env.CRM_DB!);
  env.CRM_DB!.withSession = (() => { const session = open(); return { ...session, getBookmark: () => session.getBookmark(), prepare: (sql: string) => { const wrap = (statement: any): any => ({ ...statement, bind: (...values: unknown[]) => wrap(statement.bind(...values)), all: async () => { const result = await statement.all(); largest = Math.max(largest, JSON.stringify(result).length); return result; } }); return wrap(session.prepare(sql)); } }; }) as never;
  const artifact = await backup(env);
  expect(artifact.bytes).toBeGreaterThan(12_000_000);
  expect(multipart.parts.slice(0, -1)).toEqual([5 * 1024 * 1024, 5 * 1024 * 1024]);
  expect(largest).toBeLessThan(1_500_000);
  expect(json(artifact.key).crm.companies).toHaveLength(3_000);
});

it('stays far below the 1,000 D1 queries an invocation may make, whatever the number of tables', async () => {
  const env = envFor(); let calls = 0;
  // A batch is one query against the limit; so is every statement run on its own.
  for (const db of [env.CRM_DB!, env.OPS_DB]) {
    const open = db.withSession.bind(db);
    db.withSession = (() => {
      const session = open();
      const wrap = (statement: any): any => ({ ...statement, bind: (...values: unknown[]) => wrap(statement.bind(...values)), all: () => { calls++; return statement.all(); } });
      return { getBookmark: () => session.getBookmark(), prepare: (sql: string) => wrap(session.prepare(sql)), batch: (statements: never[]) => { calls++; return session.batch(statements); } };
    }) as never;
  }
  const artifact = await backup(env), snapshot = json(artifact.key);
  const tables = [...Object.values(snapshot.crm), ...Object.values(snapshot.ops)] as unknown[][];
  const filled = tables.filter(rows => rows.length).length;
  expect(tables.length).toBeGreaterThan(200);
  // Per database: two listings, the copy, two plans, and listing and dropping the copies. Then one query per page.
  expect(calls).toBe(2 * 7 + filled);
  expect(calls).toBeLessThan(30);
});

it('records nothing when the upload fails, and drops its working copies', async () => {
  multipart.failPart = 1;
  await expect(backup(envFor())).rejects.toThrow('R2 unavailable');
  expect(multipart.aborted).toBe(3);
  expect(objects.size).toBe(0);
  expect(ops.prepare('SELECT COUNT(*) AS n FROM backups').get()).toEqual({ n: 0 });
  expect(kv.has('last-backup')).toBe(false);
  expect(kv.get('last-backup-error')).toContain('R2 unavailable');
  expect([...leftovers(crm), ...leftovers(ops)]).toEqual([]);
});

it('never ledgers an artifact whose stored bytes differ, even at the same size', async () => {
  multipart.alter = bytes => { const copy = bytes.slice(); copy[copy.length >> 1] ^= 1; return copy; };
  await expect(backup(envFor())).rejects.toThrow('artifact verify failed');
  expect(kv.get('last-backup-error')).toContain('artifact verify failed');
  expect(ops.prepare('SELECT COUNT(*) AS n FROM backups').get()).toEqual({ n: 0 });
});

it('drops stale working copies of a dead backup, leaves a running one alone and snapshots neither', async () => {
  const running = `_backup_${Date.now() - 1_000}_aaaaaaaa_0`;
  crm.exec(`CREATE TABLE _backup_1700000000000_bbbbbbbb_0 (a); CREATE TABLE "${running}" (a); CREATE TABLE _backup_contacts_2025 (a); INSERT INTO _backup_contacts_2025 VALUES (7); CREATE TABLE _backup_1700000000000_old (a)`);
  const artifact = await backup(envFor());
  expect(leftovers(crm).sort()).toEqual(['_backup_1700000000000_old', running, '_backup_contacts_2025'].sort());
  expect(Object.keys(json(artifact.key).crm).filter(name => name.startsWith('_backup_'))).toEqual(['_backup_1700000000000_old', '_backup_contacts_2025']);
  expect(json(artifact.key).crm._backup_contacts_2025).toEqual([{ a: 7 }]);
});

it('restores format 1 files, written before recovery points existed, and refuses unknown formats', () => {
  const warn = vi.spyOn(console, 'error').mockImplementation(() => undefined), restored = migrated();
  try {
    const old = { schemaVersion: 1, createdAt: now, crm: { workspaces: [{ id: 'old', name: 'Old', created_at: now }] }, ops: {} };
    expect(() => loadSnapshot(restored, old, 'crm')).toThrow(/cannot be verified.*no recovery point.*contacts/);
    expect(loadSnapshot(restored, old, 'crm', { partial: true })).toMatchObject({ status: 'unverified', reasons: [expect.stringContaining('no recovery point')], restoredRows: 1, skippedRows: 0, skippedTables: [], missingTables: expect.arrayContaining(['contacts', 'companies']), foreignKeyViolations: [], recoveryPoint: null });
    expect(warn.mock.calls.flat().join()).toContain('UNVERIFIED RESTORE');
    expect(restored.prepare('SELECT id FROM workspaces').all()).toEqual([{ id: 'old' }]);
    expect(() => loadSnapshot(restored, { schemaVersion: 3, crm: {} }, 'crm')).toThrow('unsupported');
  } finally { restored.close(); warn.mockRestore(); }
});

it('keeps the artifact of every backup started in the same minute', async () => {
  const first = await backup(envFor(), 'run-a');
  crm.prepare('INSERT INTO workspaces VALUES (?,?,?)').run('w2', 'Second', now);
  const second = await backup(envFor(), 'run-b');
  expect(second.key).not.toBe(first.key);
  for (const { key, sha256 } of [first, second]) {
    expect(createHash('sha256').update(objects.get(key)!).digest('hex')).toBe(sha256);
    expect(ops.prepare('SELECT status, sha256 FROM backups WHERE r2_key=?').get(key)).toEqual({ status: 'verified', sha256 });
  }
});

describe('restore-snapshot.mjs', () => {
  const files = readdirSync(new URL('../migrations/', import.meta.url)).filter(name => name.endsWith('.sql')).sort();
  const ledger = (names: string[]) => names.map((name, index) => ({ id: index + 1, name, applied_at: '2026-01-01 00:00:00' }));
  const workspaces = [{ id: 'old', name: 'Old', created_at: now }];
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'restore-')); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const target = () => join(dir, 'out.sqlite');
  const pointOf = (crm: Record<string, unknown>) => ({ database: 'CRM_DB', tables: Object.keys(crm).length, rows: Object.entries(crm).reduce((sum, [table, rows]) => table.startsWith('_backup_') ? sum : sum + (rows as unknown[]).length, 0) });
  const command = (crm: Record<string, unknown>, ...flags: string[]) => {
    const source = join(dir, 'snapshot.json'); writeFileSync(source, JSON.stringify({ schemaVersion: 2, createdAt: now, crm, ops: {}, recoveryPoints: [pointOf(crm)] }));
    return spawnSync(process.execPath, ['--no-warnings', new URL('../scripts/restore-snapshot.mjs', import.meta.url).pathname, source, 'crm', target(), ...flags], { encoding: 'utf8' });
  };
  const restore = (crm: Record<string, unknown>) => {
    const { status, stderr } = command(crm); if (status !== 0) throw new Error(stderr);
    return new DatabaseSync(target());
  };
  // A contact of a workspace that is not there, and tables no migration creates, one of them empty.
  const orphans = ['a', 'b'].map(id => ({ id, workspace_id: 'gone', first_name: 'A', last_name: 'B', custom_fields_json: '{}', created_at: now, updated_at: now }));
  const unknown = { made_by_hand: [{ a: 1 }, { a: 2 }], _cf_KV: [] };

  it('restores the migration list with the schema it describes, so only newer migrations are pending', () => {
    const applied = files.slice(0, -2), db = restore({ d1_migrations: ledger(applied), workspaces });
    try {
      expect(db.prepare('SELECT name, applied_at FROM d1_migrations ORDER BY id').all()).toEqual(applied.map(name => ({ name, applied_at: '2026-01-01 00:00:00' })));
      for (const name of files.slice(-2)) db.exec(readFileSync(new URL(`../migrations/${name}`, import.meta.url), 'utf8'));
    } finally { db.close(); }
  });

  it('lists every applied migration when the snapshot has no list, and ignores old working copies', () => {
    const db = restore({ workspaces, _backup_1700000000000_bbbbbbbb_0: [{ a: 1 }] });
    try {
      expect(db.prepare('SELECT name FROM d1_migrations ORDER BY id').all()).toEqual(files.map(name => ({ name })));
      expect(db.prepare('SELECT id FROM workspaces').all()).toEqual([{ id: 'old' }]);
    } finally { db.close(); }
  });

  it('fails and removes the file when a table cannot be restored, also an empty one, and names them all', () => {
    const { status, stdout, stderr } = command({ workspaces, ...unknown });
    expect(status).not.toBe(0); expect(stdout).toBe('');
    expect(stderr).toContain('made_by_hand (2 rows), _cf_KV (0 rows)');
    expect(command({ workspaces, _cf_KV: [] }).status).not.toBe(0);
    expect(existsSync(target())).toBe(false);
  });

  it('fails and removes the file when references are broken', () => {
    const { status, stderr } = command({ workspaces, contacts: orphans, made_by_hand: [{ a: 1 }] });
    expect(status).not.toBe(0); expect(stderr).toContain('contacts (2 violations)'); expect(stderr).toContain('made_by_hand (1 rows)');
    expect(existsSync(target())).toBe(false);
  });

  it('keeps an incomplete restore only with --partial, and says exactly what is missing', () => {
    const { status, stdout, stderr } = command({ workspaces, contacts: orphans, ...unknown }, '--partial');
    expect(status).toBe(0); expect(stderr).toContain('PARTIAL RESTORE, NOT A COMPLETE COPY');
    expect(JSON.parse(stdout)).toMatchObject({ status: 'partial', restoredRows: 3, skippedRows: 2, skippedTables: [{ table: 'made_by_hand', rows: 2 }, { table: '_cf_KV', rows: 0 }], foreignKeyViolations: [{ table: 'contacts', rows: 2 }] });
    const db = new DatabaseSync(target()); try { expect(db.prepare('SELECT id FROM workspaces').all()).toEqual([{ id: 'old' }]); } finally { db.close(); }
  });

  it('calls a restore with nothing missing complete, with or without --partial', () => {
    const { status, stdout, stderr } = command({ workspaces }, '--partial');
    expect({ status, stderr }).toEqual({ status: 0, stderr: '' });
    expect(JSON.parse(stdout)).toMatchObject({ status: 'complete', restoredRows: 1, skippedRows: 0, skippedTables: [], foreignKeyViolations: [] });
  });

  it('checks the row count against the recovery point, skipped rows included', () => {
    const warn = vi.spyOn(console, 'error').mockImplementation(() => undefined), db = migrated();
    try {
      const crm = { workspaces, ...unknown }, load = (rows: number) => loadSnapshot(db, { schemaVersion: 2, crm, recoveryPoints: [{ ...pointOf(crm), rows }] }, 'crm', { partial: true });
      expect(load(3)).toMatchObject({ status: 'partial', restoredRows: 1, skippedRows: 2 });
      expect(() => load(4)).toThrow('declares 4');
    } finally { db.close(); warn.mockRestore(); }
  });

  it('fails when the snapshot holds fewer tables than its recovery point declares, though the rows match', () => {
    const warn = vi.spyOn(console, 'error').mockImplementation(() => undefined), db = migrated();
    try {
      const crm = { workspaces, companies: [] }, snapshot = { schemaVersion: 2, crm, recoveryPoints: [{ ...pointOf(crm), tables: 3 }] };
      expect(() => loadSnapshot(db, snapshot, 'crm')).toThrow(/holds 2 tables, the recovery point declares 3; the schema also has .*contacts/);
      const result = loadSnapshot(db, snapshot, 'crm', { partial: true });
      expect(result.status).toBe('partial'); expect(result.missingTables).toContain('contacts'); expect(result.missingTables).not.toContain('companies');
      expect(result.missingTables.filter((table: string) => /^(sqlite_|d1_)/.test(table))).toEqual([]);
    } finally { db.close(); warn.mockRestore(); }
  });

  it('accepts a real backup that counts d1_migrations and leaves out the tables of D1 itself', async () => {
    crm.exec('CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL); CREATE TABLE _cf_KV (key TEXT PRIMARY KEY, value BLOB)');
    for (const name of files) crm.prepare('INSERT INTO d1_migrations (name) VALUES (?)').run(name);
    const artifact = await backup(envFor()), source = join(dir, 'real.json'); writeFileSync(source, Buffer.from(objects.get(artifact.key)!));
    expect(Object.keys(json(artifact.key).crm)).toContain('d1_migrations');
    const { status, stdout } = spawnSync(process.execPath, ['--no-warnings', new URL('../scripts/restore-snapshot.mjs', import.meta.url).pathname, source, 'crm', target()], { encoding: 'utf8' });
    expect(status).toBe(0); expect(JSON.parse(stdout)).toMatchObject({ status: 'complete', reasons: [], missingTables: [], skippedTables: [] });
  });

  it('leaves no file behind when the restore fails', () => {
    expect(() => restore({ workspaces: [{ id: 'old', no_such_column: 1 }] })).toThrow('no_such_column');
    expect(() => restore({ workspaces, d1_migrations: ledger(['9999_future.sql']) })).toThrow('9999_future.sql');
    expect(existsSync(join(dir, 'out.sqlite'))).toBe(false);
  });
});
