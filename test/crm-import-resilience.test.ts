import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, expect, it, vi } from 'vitest';
import { processImportChunk } from '../src/crm-import';
import { CrmImportWorkflow } from '../src/crm-workflow';
import type { Env } from '../src/types';

vi.mock('cloudflare:workers', () => ({ WorkflowEntrypoint: class { constructor(_ctx: unknown, public env: unknown) {} } }));

// Codex audit P2 #10 (reproduced): an NDJSON record larger than one 512 KiB read window never
// advanced the cursor, and rows without ids were inserted again when a chunk was retried.
const workspace = 'import-workspace', run = 'import-run', now = '2026-10-27T12:00:00.000Z';
let db: DatabaseSync;
function setup(source: Uint8Array, failOnStatusUpdate = false): Env {
  db = new DatabaseSync(':memory:'); db.exec('PRAGMA foreign_keys=ON');
  for (const name of readdirSync(new URL('../migrations/', import.meta.url)).filter(name => name.endsWith('.sql')).sort()) db.exec(readFileSync(new URL(`../migrations/${name}`, import.meta.url), 'utf8'));
  let failed = false;
  const prepare = (sql: string) => ({ bind(...values: unknown[]) { const statement = db.prepare(sql); return {
    first: async () => statement.get(...values as never[]) ?? null,
    all: async () => ({ results: statement.all(...values as never[]) }),
    run: async () => { if (failOnStatusUpdate && !failed && sql.startsWith('UPDATE migration_runs')) { failed = true; throw new Error('worker evicted'); } return { success: true, meta: statement.run(...values as never[]) }; },
  }; } });
  db.prepare('INSERT INTO workspaces VALUES (?,?,?)').run(workspace, 'Import', now);
  db.prepare("INSERT INTO migration_runs (id,workspace_id,status,cursor,processed,failed,mapping_json,object_key,object_type,bytes,created_at,updated_at) VALUES (?,?,'running','0',0,0,'{}','imports/source.ndjson','contact',?,?,?)").run(run, workspace, source.byteLength, now, now);
  return { CRM_DB: { prepare }, STORAGE: { delete: async () => undefined, get: async (_key: string, options: { range?: { offset: number; length: number } } = {}) => { const offset = options.range?.offset ?? 0, length = options.range?.length ?? source.byteLength; const bytes = source.slice(offset, offset + length); return { arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) }; }, put: async () => ({}) } } as unknown as Env;
}
afterEach(() => db.close());
const ndjson = (rows: unknown[]) => new TextEncoder().encode(rows.map(row => JSON.stringify(row)).join('\n') + '\n');

it('imports a record larger than one read window instead of stalling', async () => {
  const env = setup(ndjson([{ id: 'big', firstName: 'Big', lastName: 'Notes', customFields: { notes: 'x'.repeat(700 * 1024) } }, { id: 'small', firstName: 'Small', lastName: 'One' }]));
  let result = { done: false, cursor: 0, processed: 0, failed: 0 };
  for (let step = 0; step < 5 && !result.done; step++) result = await processImportChunk(env, { workspaceId: workspace, importId: run });
  expect(result.done).toBe(true);
  expect(db.prepare('SELECT id FROM contacts ORDER BY id').all()).toEqual([{ id: 'big' }, { id: 'small' }]);
});

it('fails a record over 1 MiB instead of looping on it', async () => {
  const env = setup(ndjson([{ id: 'huge', firstName: 'Huge', lastName: 'Row', customFields: { notes: 'x'.repeat(1100 * 1024) } }, { id: 'after', firstName: 'A', lastName: 'B' }]));
  await expect(processImportChunk(env, { workspaceId: workspace, importId: run })).rejects.toThrow('import record exceeds 1 MiB');
});

it('does not duplicate id-less rows when a chunk is retried after a partial commit', async () => {
  const env = setup(ndjson([{ firstName: 'No', lastName: 'Id' }, { firstName: 'Also', lastName: 'Anonymous' }]), true);
  await expect(processImportChunk(env, { workspaceId: workspace, importId: run })).rejects.toThrow('worker evicted');
  expect((await processImportChunk(env, { workspaceId: workspace, importId: run })).done).toBe(true);
  expect(db.prepare('SELECT COUNT(*) AS count FROM contacts').get()).toEqual({ count: 2 });
});

/** Makes writes of the contact with this first name fail, `times` times. */
const failing = (env: Env, name: string, message: string, times = Infinity): Env => {
  const original = env.CRM_DB!.prepare.bind(env.CRM_DB);
  return { ...env, CRM_DB: { prepare: (sql: string) => ({ bind: (...values: unknown[]) => {
    const statement = original(sql).bind(...values);
    return sql.startsWith('INSERT INTO contacts') && values.includes(name) ? { ...statement, run: async () => { if (times-- > 0) throw new Error(message); return statement.run(); } } : statement;
  } }) } } as unknown as Env;
};
/** Runs the Workflow with a small stand-in for the engine: every step is tried `attempts` times. */
const workflow = async (env: Env, attempts = 3, instanceId = 'wf') => {
  db.prepare("UPDATE migration_runs SET status='pending',workflow_id=? WHERE id=?").run(instanceId, run);
  const step = { do: async (_name: string, work: () => Promise<unknown>) => { for (let attempt = 1; ; attempt++) try { return await work(); } catch (error) { if (attempt === attempts) throw error; } } };
  return new CrmImportWorkflow({} as never, env).run({ payload: { workspaceId: workspace, importId: run }, instanceId } as never, step as never);
};
const state = () => db.prepare('SELECT status,cursor,processed,failed,error FROM migration_runs WHERE id=?').get(run) as Record<string, unknown>;
const three = [{ firstName: 'Ann', lastName: 'A' }, { firstName: 'Bob', lastName: 'B' }, { firstName: 'Cid', lastName: 'C' }];

it('imports every row once when the database fails for a moment in the middle of a chunk', async () => {
  const env = failing(setup(ndjson(three)), 'Bob', 'D1_ERROR: Network connection lost.', 2);
  expect(await workflow(env)).toMatchObject({ done: true });
  expect(state()).toMatchObject({ status: 'completed', processed: 3, failed: 0 });
  expect(db.prepare('SELECT first_name AS name FROM contacts ORDER BY name').all()).toEqual([{ name: 'Ann' }, { name: 'Bob' }, { name: 'Cid' }]);
});

it('fails the run at the row that keeps failing for an unknown reason, and resumes from there', async () => {
  const source = ndjson(three), env = setup(source);
  await expect(workflow(failing(env, 'Bob', 'D1_ERROR: something new'))).rejects.toThrow();
  const at = new TextDecoder().decode(source).indexOf('{"firstName":"Bob"');
  expect(state()).toMatchObject({ status: 'failed', cursor: '0', processed: 0, failed: 0, error: expect.stringContaining(`at byte ${at}`) });
  expect(state().error).toContain('something new');
  expect(await workflow(env, 3, 'wf-resumed')).toMatchObject({ done: true });
  expect(state()).toMatchObject({ status: 'completed', processed: 3, failed: 0, error: null });
  expect(db.prepare('SELECT COUNT(*) AS count FROM contacts').get()).toEqual({ count: 3 });
});

it.each(['UNIQUE constraint failed: contacts.email: SQLITE_CONSTRAINT', 'CHECK constraint failed: x', 'NOT NULL constraint failed: x', 'FOREIGN KEY constraint failed', 'datatype mismatch: SQLITE_MISMATCH', 'string or blob too big: SQLITE_TOOBIG'])('records and skips a row the database refuses: %s', async message => {
  const env = failing(setup(ndjson(three)), 'Bob', `D1_ERROR: ${message}`);
  expect(await workflow(env, 1)).toMatchObject({ done: true });
  expect(state()).toMatchObject({ status: 'completed', processed: 2, failed: 1 });
});

it('records a line that is not JSON, or not a valid record, as a row error', async () => {
  const bytes = new TextEncoder().encode(`{"firstName":"Ann","lastName":"A"}\nnot json\n[1]\n{"firstName":7,"lastName":"B"}\n`);
  expect(await workflow(setup(bytes), 1)).toMatchObject({ done: true });
  expect(state()).toMatchObject({ status: 'completed', processed: 1, failed: 3 });
});

it('leaves a run alone that was resumed under another workflow or cancelled', async () => {
  const env = setup(ndjson(three));
  db.prepare("UPDATE migration_runs SET status='pending',workflow_id='newer' WHERE id=?").run(run);
  const step = { do: async (_name: string, work: () => Promise<unknown>) => work() };
  expect(await new CrmImportWorkflow({} as never, env).run({ payload: { workspaceId: workspace, importId: run }, instanceId: 'older' } as never, step as never)).toEqual({ cancelled: true });
  expect(state()).toMatchObject({ status: 'pending', processed: 0 });
});

it('refuses only the line that is not valid UTF-8, says where it is, and keeps characters cut by a read whole', async () => {
  const line = (name: string) => new TextEncoder().encode(`${JSON.stringify({ firstName: name, lastName: 'X' })}\n`);
  const broken = line('M?x').map(byte => byte === 63 ? 0xe9 : byte), filler = line('é'.repeat(100));
  // 'é' lies across the end of the 512 KiB window, so the first read ends inside a character.
  const parts = [line('Zoë'), broken, line('José')]; let size = parts.reduce((sum, part) => sum + part.length, 0);
  const big = new TextEncoder().encode(`${JSON.stringify({ firstName: 'Big', lastName: 'X', customFields: { notes: 'x'.repeat(512 * 1024 - size - filler.length - 80) } })}\n`);
  parts.push(big); size += big.length; while (size < 512 * 1024 + filler.length * 3) { parts.push(filler); size += filler.length; }
  for (let pad = 0; pad < 2; pad++) {
    const source = new Uint8Array(Buffer.concat(pad ? [line('a'), ...parts] : parts)), env = setup(source), stored: string[] = [];
    env.STORAGE.put = (async (_key: string, body: string) => { stored.push(body); return {}; }) as never;
    expect(await workflow(env, 1)).toMatchObject({ done: true });
    expect(state()).toMatchObject({ status: 'completed', failed: 1, processed: parts.length - 1 + pad });
    expect(JSON.parse(stored[0]).errors).toEqual([{ offset: 1 + pad, byte: parts[0].length + pad * line('a').length, message: 'the line is not valid UTF-8 text' }]);
    expect(db.prepare("SELECT COUNT(*) AS n FROM contacts WHERE first_name LIKE '%�%'").get()).toEqual({ n: 0 });
    expect(db.prepare("SELECT COUNT(*) AS n FROM contacts WHERE first_name IN ('Zoë','José')").get()).toEqual({ n: 2 });
    if (!pad) db.close();
  }
});
