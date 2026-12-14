import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { importedRowsState, previewImportRecords, type CrmImportType } from '../src/crm-import';
import { handleD1Crm } from '../src/d1-crm';
import { writeCrmExport } from '../src/crm-export';
import type { Env } from '../src/types';
import { crmHarness } from './helpers/crm-harness';

let h: ReturnType<typeof crmHarness>, env: Env, objects: Map<string, string>;
/** Decides whether one statement fails before it runs. */
let fail: (sql: string, values: unknown[]) => string | null;
/** Runs before a statement; a promise holds the statement back. */
let before: (sql: string, values: unknown[]) => unknown;
let putFails = false;
beforeEach(() => {
  h = crmHarness(); objects = new Map(); fail = () => null; before = () => undefined; putFails = false; vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const prepare = (sql: string) => { const original = (h.env.CRM_DB as any).prepare(sql); return { ...original, bind: (...values: unknown[]) => { const bound = original.bind(...values); return { ...bound, run: async () => { await before(sql, values); const message = fail(sql, values); if (message) throw new Error(message); return bound.run(); } }; } }; };
  env = { ...h.env, CRM_DB: { ...h.env.CRM_DB, prepare }, STORAGE: { list: async ({ prefix, startAfter = '', limit = 1000 }: { prefix: string; startAfter?: string; limit?: number }) => { const keys = [...objects.keys()].filter(key => key.startsWith(prefix) && key > startAfter).sort(); return { objects: keys.slice(0, limit).map(key => ({ key })), truncated: keys.length > limit, cursor: undefined }; }, get: async (key: string) => objects.has(key) ? { json: async () => JSON.parse(objects.get(key)!) } : null, put: async (key: string, body: string) => { if (putFails) throw new Error('R2 unavailable'); objects.set(key, body); return {}; }, head: async (key: string) => objects.has(key) ? {} : null } } as unknown as Env;
});
afterEach(() => { h.db.close(); vi.restoreAllMocks(); });

const call = (body: Record<string, unknown>) => handleD1Crm(new Request('https://crm.example.test/api/crm/import', { method: 'POST', headers: h.headers(), body: JSON.stringify({ objectType: 'contact', ...body }) }), env) as Promise<Response>;
const send = async (body: Record<string, unknown>) => { const response = await call(body); return { status: response.status, body: await response.json() as any }; };
const people = (...names: string[]) => names.map(firstName => ({ firstName, lastName: 'X' }));
const contacts = () => (h.db.prepare('SELECT first_name AS name FROM contacts ORDER BY name').all() as { name: string }[]).map(row => row.name);
const run = (id = 'r') => h.db.prepare('SELECT status,processed,failed,cursor FROM migration_runs WHERE id=?').get(id);

it.each([{ batchId: 'b1' }, {}])('answers a retried batch with its first result and writes nothing again %o', async identity => {
  const body = { runId: 'r', cursor: '2', records: [...people('Ann'), { lastName: 'nameless' }], ...identity };
  const first = await send(body), again = await send(body);
  expect(first.body.data).toMatchObject({ runId: 'r', status: 'running', processed: 1, failed: 1, cursor: '2', replayed: false });
  expect(first.body.data.errorObjectKey).toBe(`imports/${h.workspace}/r/errors-${'0'.repeat(20)}.json`);
  expect(again).toEqual({ status: 200, body: { data: { ...first.body.data, replayed: true } } });
  expect(contacts()).toEqual(['Ann']);
  expect(run()).toEqual({ status: 'running', processed: 1, failed: 1, cursor: '2' });
});

it('recognises a retry that carries no runId, but not the same batch an hour later', async () => {
  const body = { records: people('Ann') };
  const [first, second] = [await send(body), await send(body)];
  expect(second.body.data).toMatchObject({ runId: first.body.data.runId, replayed: true });
  expect(contacts()).toEqual(['Ann']);
  h.db.prepare('UPDATE import_batches SET created_at=?').run(new Date(Date.now() - 61 * 60_000).toISOString());
  expect((await send(body)).body.data.runId).not.toBe(first.body.data.runId);
});

it('refuses a batchId used for other content, and takes identical batches with their own batchId as two', async () => {
  await send({ runId: 'r', batchId: 'b1', records: people('Ann') });
  const changed = await send({ runId: 'r', batchId: 'b1', records: people('Bob') });
  expect(changed.status).toBe(409); expect(changed.body.error).toContain('different content');
  expect(contacts()).toEqual(['Ann']);
  expect((await send({ runId: 'r', batchId: 'b2', records: people('Ann') })).body.data.replayed).toBe(false);
  expect((await send({ runId: 'r', cursor: '3', records: people('Ann') })).body.data.replayed).toBe(false);
  expect((await send({ runId: 'r', cursor: '4', records: people('Ann') })).body.data.replayed).toBe(false);
  expect(contacts()).toEqual(['Ann', 'Ann', 'Ann', 'Ann']);
  expect(run()).toMatchObject({ processed: 4 });
  expect((await send({ runId: 'r', batchId: 'no spaces', records: people('Ann') })).status).toBe(400);
});

it('counts concurrent copies once and parallel batches all', async () => {
  const same = { runId: 'r', cursor: '1', records: people('Ann', 'Bob') };
  const copies = await Promise.all([send(same), send(same), send(same), send({ runId: 'r', cursor: '2', records: people('Cid') }), send({ runId: 'r', cursor: '3', records: [...people('Dee'), {}] })]);
  expect(copies.map(copy => copy.status)).toEqual([200, 200, 200, 200, 200]);
  expect(copies.slice(0, 3).filter(copy => !copy.body.data.replayed)).toHaveLength(1);
  expect(contacts()).toEqual(['Ann', 'Bob', 'Cid', 'Dee']);
  expect(run()).toMatchObject({ processed: 4, failed: 1 });
  const unnamed = await Promise.all([send({ records: people('Eve') }), send({ records: people('Eve') })]);
  expect(unnamed[0].body.data.runId).toBe(unnamed[1].body.data.runId);
  expect(contacts().filter(name => name === 'Eve')).toHaveLength(1);
});

it('counts nothing when the database fails in the middle, names the row, and finishes on a retry', async () => {
  const body = { runId: 'r', cursor: '9', records: [...people('Ann'), { id: 'bob', firstName: 'Bob', lastName: 'X' }, ...people('Cid')] };
  fail = (sql, values) => sql.startsWith('INSERT INTO contacts') && values.includes('Bob') ? 'D1_ERROR: Network connection lost.' : null;
  const cut = await send(body);
  expect(cut).toMatchObject({ status: 503, body: { retryable: true, runId: 'r', index: 1 } }); expect(cut.body.error).toContain('record 1 (id bob)');
  expect(run()).toEqual({ status: 'running', processed: 0, failed: 0, cursor: null });
  expect(objects.size).toBe(0);
  fail = () => null;
  expect((await send(body)).body.data).toMatchObject({ processed: 3, failed: 0, replayed: false });
  expect(contacts()).toEqual(['Ann', 'Bob', 'Cid']);
  expect(run()).toMatchObject({ processed: 3, failed: 0, cursor: '9' });
});

it('commits the receipt and the counters together or not at all', async () => {
  const body = { runId: 'r', batchId: 'b', records: people('Ann') };
  fail = sql => /^UPDATE migration_runs/.test(sql) ? 'D1_ERROR: storage operation exceeded timeout' : null;
  expect((await send(body)).status).toBe(503);
  expect(h.db.prepare('SELECT result_json FROM import_batches').get()).toEqual({ result_json: null });
  fail = () => null;
  expect((await send(body)).body.data).toMatchObject({ processed: 1, replayed: false });
  expect(run()).toMatchObject({ processed: 1 }); expect(contacts()).toEqual(['Ann']);
});

it('records a row the database refuses and goes on', async () => {
  fail = (sql, values) => sql.startsWith('INSERT INTO contacts') && values.includes('Bob') ? 'D1_ERROR: UNIQUE constraint failed: contacts.email: SQLITE_CONSTRAINT' : null;
  expect((await send({ runId: 'r', records: people('Ann', 'Bob', 'Cid') })).body.data).toMatchObject({ processed: 2, failed: 1 });
});

it('closes the run when the last batch is sent, and drops the receipts with the workspace', async () => {
  await send({ runId: 'r', records: people('Ann') });
  expect((await send({ runId: 'r', records: [], done: true })).body.data).toMatchObject({ status: 'completed', processed: 0 });
  expect(run()).toMatchObject({ status: 'completed', processed: 1 });
  expect(h.db.prepare('SELECT COUNT(*) AS n FROM import_batches').get()).toEqual({ n: 1 });
  h.db.prepare('DELETE FROM contacts').run(); h.db.prepare('DELETE FROM workspaces').run();
  expect(h.db.prepare('SELECT COUNT(*) AS n FROM import_batches').get()).toEqual({ n: 0 });
});

it('lets the transfer script start again after a failure without losing or repeating a row', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'crm-ndjson-')), input = join(folder, 'in.ndjson');
  writeFileSync(input, [...people('Ann', 'Bob', 'Cid', 'Dee', 'Eve').map(record => ({ objectType: 'contact', record })), { objectType: 'company', record: { name: 'Acme' } }].map(line => JSON.stringify(line)).join('\n'));
  let requests = 0;
  const server = createServer(async (request, response) => {
    let text = ''; for await (const part of request) text += part;
    const answer = await handleD1Crm(new Request('https://crm.example.test/api/crm/import', { method: 'POST', headers: h.headers(), body: text }), env) as Response;
    // The second batch is written, but its answer is lost.
    response.writeHead(++requests === 2 ? 502 : answer.status, { 'content-type': 'application/json' }).end(await answer.text());
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  const transfer = () => new Promise<number | null>(done => spawn(process.execPath, [new URL('../scripts/migrate-crm-ndjson.mjs', import.meta.url).pathname, '--input', input, '--endpoint', `http://127.0.0.1:${(server.address() as AddressInfo).port}`, '--workspace-id', h.workspace, '--access-token', 'test', '--batch-size', '2'], { stdio: 'ignore' }).on('close', done));
  try {
    expect(await transfer()).toBe(1);
    expect(await transfer()).toBe(0);
    const state = JSON.parse(readFileSync(`${input}.state.json`, 'utf8'));
    expect(state).toMatchObject({ processed: 6, failed: 0, completed: true });
    expect(contacts()).toEqual(['Ann', 'Bob', 'Cid', 'Dee', 'Eve']);
    expect(h.db.prepare('SELECT status,processed,failed FROM migration_runs').all()).toEqual([{ status: 'completed', processed: 6, failed: 0 }]);
  } finally { server.close(); rmSync(folder, { recursive: true, force: true }); }
});

const errors = async (query = '') => { const response = await handleD1Crm(new Request(`https://crm.example.test/api/crm/import/r/errors${query}`, { headers: h.headers() }), env) as Response; return { status: response.status, body: await response.json() as any }; };
/** The database refuses this contact for a reason that is not known to be the row's fault. */
const stuck = (name: string) => { fail = (sql, values) => sql.startsWith('INSERT INTO contacts') && values.includes(name) ? 'D1_ERROR: something new: SQLITE_ERROR' : null; };

it('leaves the run completed when two copies of its last batch run at once, and when it is sent again', async () => {
  const last = { runId: 'r', cursor: '1', done: true, records: people('Ann') };
  let release = () => {}, starts = 0; const gate = new Promise<void>(done => { release = done; });
  before = sql => sql.startsWith('INSERT INTO migration_runs') && ++starts === 2 ? gate : undefined;
  const copies = [send(last), send(last)]; await Promise.race(copies); release();
  expect((await Promise.all(copies)).map(copy => copy.body.data.status)).toEqual(['completed', 'completed']);
  expect(run()).toMatchObject({ status: 'completed', processed: 1 });
  expect((await send(last)).body.data).toMatchObject({ status: 'completed', replayed: true });
  // Cancelled before it closed, resumed, and sent again: now it closes the run.
  h.db.prepare("UPDATE migration_runs SET status='pending' WHERE id='r'").run();
  expect((await send(last)).body.data.status).toBe('completed'); expect(run()).toMatchObject({ status: 'completed' });
});

it('does not reopen a completed run for a batch that was interrupted or comes late, but counts it', async () => {
  const middle = { runId: 'r', cursor: '1', records: people('Bob') };
  stuck('Bob'); expect((await send(middle)).status).toBe(503); fail = () => null;
  await send({ runId: 'r', cursor: '2', records: [], done: true });
  expect((await send(middle)).body.data).toMatchObject({ status: 'completed', processed: 1, replayed: false });
  expect(run()).toEqual({ status: 'completed', processed: 1, failed: 0, cursor: '2' });
});

it('keeps a run cancelled when the cancel lands during a request, and resumes only when asked', async () => {
  await send({ runId: 'r', cursor: '0', records: people('Ann') });
  const cancel = () => { before = () => undefined; h.db.prepare("UPDATE migration_runs SET status='cancelled' WHERE id='r'").run(); };
  before = sql => { if (sql.startsWith('INSERT INTO migration_runs')) cancel(); };
  expect((await send({ runId: 'r', cursor: '1', records: people('Bob') })).status).toBe(409);
  expect(run()).toMatchObject({ status: 'cancelled', processed: 1 });
  h.db.prepare("UPDATE migration_runs SET status='running'").run();
  before = sql => { if (sql.startsWith('INSERT INTO contacts')) cancel(); };
  expect((await send({ runId: 'r', cursor: '2', records: people('Cid') })).body.data).toMatchObject({ status: 'cancelled', processed: 1 });
  expect(run()).toMatchObject({ status: 'cancelled', processed: 2 });
  expect((await send({ runId: 'r', cursor: '3', records: people('Dee'), resume: true })).body.data.status).toBe('running');
});

it.each([{ batchId: 'b', cursor: '1' }, { cursor: '1' }])('keeps the other rows when the row it stopped at is corrected %o', async identity => {
  stuck('Bad');
  expect((await send({ runId: 'r', ...identity, records: people('Ann', 'Ann', 'Bad', 'Cid') })).body).toMatchObject({ index: 2 });
  expect((await send({ runId: 'r', ...identity, total: 4, records: people('Ann', 'Ann', 'Good', 'Cid') })).body.data).toMatchObject({ processed: 4, replayed: false });
  expect(contacts()).toEqual(['Ann', 'Ann', 'Cid', 'Good']);
  expect(run()).toMatchObject({ processed: 4, failed: 0 });
  // Once counted, the batchId or cursor is taken.
  expect((await send({ runId: 'r', ...identity, records: people('Ann') })).status).toBe(409);
});

it('counts only the corrected batch when the original is still running', async () => {
  let release = () => {}, held = false; const gate = new Promise<void>(done => { release = done; });
  before = (sql, values) => { if (!held && sql.startsWith('INSERT INTO contacts') && values.includes('Cid')) { held = true; return gate; } };
  const original = send({ runId: 'r', batchId: 'b', records: people('Ann', 'Cid') });
  while (!held) await new Promise(done => setTimeout(done, 1));
  expect((await send({ runId: 'r', batchId: 'b', records: people('Ann', 'Cid', 'Dee') })).body.data).toMatchObject({ processed: 3 });
  release(); const late = await original;
  expect(late.status).toBe(409); expect(late.body.error).toContain('replaced by a corrected one');
  expect(contacts()).toEqual(['Ann', 'Cid', 'Dee']); expect(run()).toMatchObject({ processed: 3, failed: 0 });
});

it('refuses other content under a cursor that was counted, and takes it under another cursor', async () => {
  const first = { runId: 'r', cursor: '1', records: people('Ann', 'Bob') }, other = { runId: 'r', records: people('Ann', 'Cid') };
  await send(first);
  const refused = await send({ ...other, cursor: '1' });
  expect(refused.status).toBe(409); expect(refused.body.error).toBe('cursor was already used in this run for different content; use a new one');
  expect((await send(first)).body.data.replayed).toBe(true);
  expect((await send({ ...other, cursor: '2' })).status).toBe(200);
  expect(contacts()).toEqual(['Ann', 'Ann', 'Bob', 'Cid']); expect(run()).toMatchObject({ processed: 4 });
  // The transfer script closes a run under the cursor of its last batch.
  expect((await send({ runId: 'r', cursor: '2', records: [], done: true })).body.data.status).toBe('completed');
  // A cursor belongs to its run, also when the server names the run.
  for (const name of ['Dee', 'Eve']) expect((await send({ cursor: '1', records: people(name) })).status).toBe(200);
});

it.each<CrmImportType>(['contact', 'company', 'pipeline', 'opportunity', 'activity', 'file', 'task', 'taskTarget', 'note', 'noteTarget', 'attachment', 'relationship', 'customObject', 'customField', 'customRecord', 'view', 'fileLink'])('checks the rows of a batch by their own key, not by reading the workspace (%s)', async type => {
  const asked: { sql: string; values: unknown[] }[] = [];
  const CRM_DB = { prepare: (sql: string) => ({ bind: (...values: unknown[]) => { asked.push({ sql, values }); return (h.env.CRM_DB as any).prepare(sql).bind(...values); } }) };
  await importedRowsState({ ...env, CRM_DB } as unknown as Env, h.workspace, type, ['a:company:b']);
  const plan = (h.db.prepare(`EXPLAIN QUERY PLAN ${asked[0].sql}`).all(...asked[0].values as string[]) as { detail: string }[]).map(step => step.detail);
  expect(plan[0]).toMatch(type === 'fileLink' ? /^SEARCH crm_file_links USING .*\(file_id=\? AND record_type=\? AND record_id=\?\)$/ : /^SEARCH \w+ USING .*\(id=\?\)$/);
  expect(plan.filter(step => /workspace|SCAN (?!json_each)/.test(step))).toEqual([]);
});

it('keeps rows apart that only look alike across batches without a batchId or cursor', async () => {
  await send({ runId: 'r', records: people('Ann', 'Bob') }); await send({ runId: 'r', records: people('Ann', 'Cid') });
  expect(contacts()).toEqual(['Ann', 'Ann', 'Bob', 'Cid']);
});

it.each([['deleted', 'DELETE FROM contacts'], ['put in the bin', "UPDATE contacts SET deleted_at='x'"], ['edited', "UPDATE contacts SET last_name='Edited',updated_at='x'"]])('imports again without a runId once a record was %s', async (_label, sql) => {
  const body = { records: people('Ann', 'Bob'), done: true }, first = await send(body);
  expect((await send(body)).body.data).toMatchObject({ runId: first.body.data.runId, replayed: true });
  h.db.prepare(sql).run();
  const again = await Promise.all([send(body), send(body)]);
  expect(again[0].body.data.runId).not.toBe(first.body.data.runId); expect(again[1].body.data.runId).toBe(again[0].body.data.runId);
  expect(contacts().length).toBe(sql.startsWith('DELETE') ? 2 : 4);
});

it('joins and checks the rows of every kind of record', async () => {
  await send({ objectType: 'company', records: [{ id: 'co', name: 'Acme' }] });
  h.db.prepare("INSERT INTO crm_files (id,workspace_id,object_key,filename,content_type,bytes,created_at) VALUES ('f',?,'k','x.pdf','application/pdf',1,?)").run(h.workspace, h.now);
  const body = { objectType: 'fileLink', records: [{ fileId: 'f', recordType: 'company', recordId: 'co' }] }, first = await send(body);
  expect(first.body.data.processed).toBe(1); expect((await send(body)).body.data.replayed).toBe(true);
  h.db.prepare('DELETE FROM crm_file_links').run();
  expect((await send(body)).body.data.replayed).toBe(false); expect(h.db.prepare('SELECT COUNT(*) AS n FROM crm_file_links').get()).toEqual({ n: 1 });
  const pipeline = { objectType: 'pipeline', records: [{ name: 'Sales' }] };
  await send(pipeline); h.db.prepare("UPDATE pipelines SET name='Renamed'").run();
  expect((await send(pipeline)).body.data.replayed).toBe(false);
});

it('stores who uploaded a file on the first import only, and only a member of the workspace', async () => {
  h.db.prepare("INSERT INTO workspaces (id,name,created_at) VALUES ('other','Other',?)").run(h.now);
  const join = h.db.prepare("INSERT INTO workspace_members (workspace_id,identity_subject,role,status,created_at) VALUES (?,?,'member','active',?)");
  join.run(h.workspace, 'user:ann', h.now); join.run(h.workspace, 'user:bob', h.now); join.run('other', 'user:eve', h.now);
  for (const id of 'abcdef') objects.set(`crm/${h.workspace}/${id}`, id);
  const file = (id: string, extra = {}) => ({ id, objectKey: `crm/${h.workspace}/${id}`, filename: 'x.pdf', contentType: 'application/pdf', bytes: 1, ...extra });
  const put = async (cursor: string, ...records: object[]) => (await send({ runId: 'r', cursor, objectType: 'file', records })).body.data;
  const stored = () => h.db.prepare('SELECT id,filename,uploaded_by AS by FROM crm_files ORDER BY id').all();
  expect(await put('1', file('a', { uploadedBy: 'user:ann' }), file('b'), file('c', { uploadedBy: 'user:eve' }), file('d', { uploadedBy: 'nobody' }), file('e', { uploadedBy: 7 }), file('f', { uploadedBy: '' }))).toMatchObject({ processed: 2, failed: 4 });
  expect((await errors()).body.errors.map((error: { message: string }) => error.message)).toEqual([...Array(2).fill('uploadedBy is not a member of this workspace'), 'uploadedBy must be text', 'uploadedBy is not a member of this workspace']);
  expect(stored()).toEqual([{ id: 'a', filename: 'x.pdf', by: 'user:ann' }, { id: 'b', filename: 'x.pdf', by: null }]);
  await put('2', file('a', { uploadedBy: 'user:bob', filename: 'y.pdf' }), file('b', { uploadedBy: 'user:bob' })); await put('3', file('a', { filename: 'z.pdf' }));
  expect(stored()).toEqual([{ id: 'a', filename: 'z.pdf', by: 'user:ann' }, { id: 'b', filename: 'x.pdf', by: null }]);
});

it('brings every file back from our own export, with its attachment and link, whoever uploaded it', async () => {
  const uploaders = { current: 'user:ann', suspended: 'user:sue', removed: 'user:gone', key: 'api-key:k1', service: 'service:sync', empty: null };
  await send({ objectType: 'company', records: [{ id: 'co', name: 'Acme' }] });
  for (const subject of ['user:ann', 'user:sue', 'user:gone']) h.db.prepare("INSERT INTO workspace_members (workspace_id,identity_subject,role,status,created_at) VALUES (?,?,'member',?,?)").run(h.workspace, subject, subject === 'user:sue' ? 'suspended' : 'active', h.now);
  for (const [id, uploader] of Object.entries(uploaders)) {
    const key = `crm/${h.workspace}/${id}`; objects.set(key, id);
    h.db.prepare("INSERT INTO crm_files (id,workspace_id,object_key,filename,content_type,bytes,created_at,uploaded_by) VALUES (?,?,?,'x.pdf','application/pdf',1,?,?)").run(id, h.workspace, key, h.now, uploader);
    h.db.prepare("INSERT INTO crm_attachments (id,workspace_id,file_id,name,target_type,target_id,created_by,created_at,updated_at) VALUES (?,?,?,'x.pdf','company','co','u',?,?)").run(`a-${id}`, h.workspace, id, h.now, h.now);
    h.db.prepare("INSERT INTO crm_file_links (file_id,workspace_id,record_type,record_id,created_at) VALUES (?,?,'company','co',?)").run(id, h.workspace, h.now);
  }
  h.db.prepare("DELETE FROM workspace_members WHERE identity_subject='user:gone'").run();
  const tables = ['crm_files', 'crm_attachments', 'crm_file_links'], stored = () => tables.map(table => h.db.prepare(`SELECT * FROM ${table} ORDER BY 1`).all() as Record<string, unknown>[]), before = stored();
  let text = ''; const upload = { uploadPart: async (partNumber: number, bytes: Uint8Array) => { text += new TextDecoder().decode(bytes); return { partNumber, etag: '' }; }, complete: async () => undefined, abort: async () => undefined };
  await writeCrmExport({ ...env, STORAGE: { createMultipartUpload: async () => upload } } as unknown as Env, { workspaceId: h.workspace, objectType: 'all', exportId: 'e' });
  for (const table of [...tables].reverse()) h.db.prepare(`DELETE FROM ${table}`).run();
  const lines = text.trim().split('\n').map(line => JSON.parse(line)).filter(line => line.kind === 'record');
  for (const objectType of ['file', 'attachment', 'fileLink']) expect((await send({ runId: 'r', cursor: objectType, objectType, records: lines.filter(line => line.objectType === objectType).map(line => line.record) })).body.data).toMatchObject({ processed: 6, failed: 0 });
  const members = ['user:ann', 'user:sue'];
  expect(stored()).toEqual([before[0].map(file => ({ ...file, uploaded_by: members.includes(file.uploaded_by as string) ? file.uploaded_by : null })), before[1], before[2]]);
});

it('previews an uploader the way the import treats it', async () => {
  h.db.prepare("INSERT INTO workspace_members (workspace_id,identity_subject,role,status,created_at) VALUES (?,'user:ann','member','active',?)").run(h.workspace, h.now);
  const records = [{ uploadedBy: 'user:ann' }, { uploadedBy: 'user:gone' }, { uploaded_by: 'user:gone' }, {}].map((extra, index) => ({ id: `f${index}`, objectKey: `crm/${h.workspace}/f${index}`, filename: 'x.pdf', contentType: 'application/pdf', bytes: 1, ...extra }));
  for (const { objectKey } of records) objects.set(objectKey, 'x');
  const { rows } = await previewImportRecords(env, h.workspace, 'file', records, {});
  expect(rows.map(row => row.errors)).toEqual([[], ['uploadedBy is not a member of this workspace'], [], []]);
  expect(h.db.prepare('SELECT COUNT(*) AS n FROM crm_files').get()).toEqual({ n: 0 });
  expect((await send({ runId: 'r', objectType: 'file', records })).body.data).toMatchObject({ processed: 3, failed: 1 });
});

it('lets only an admin import, so a member cannot name an uploader', async () => {
  const response = await handleD1Crm(new Request('https://crm.example.test/api/crm/import', { method: 'POST', headers: h.headers('member'), body: JSON.stringify({ objectType: 'file', records: [{ id: 'a', uploadedBy: 'user:ann' }] }) }), env) as Response;
  expect(response.status).toBe(403); expect(h.db.prepare('SELECT COUNT(*) AS n FROM crm_files').get()).toEqual({ n: 0 });
});

it('imports a link to a custom object again once it was deleted', async () => {
  h.db.prepare("INSERT INTO crm_files (id,workspace_id,object_key,filename,content_type,bytes,created_at) VALUES ('f',?,'k','x.pdf','application/pdf',1,?)").run(h.workspace, h.now);
  await send({ objectType: 'customObject', records: [{ id: 'o', objectKey: 'roof', label: 'Roof', pluralLabel: 'Roofs' }] });
  h.db.prepare("INSERT INTO custom_records (id,workspace_id,object_key,data_json,created_at,updated_at) VALUES ('r1',?,'roof','{}',?,?)").run(h.workspace, h.now, h.now);
  const body = { objectType: 'fileLink', records: [{ fileId: 'f', recordType: 'custom:roof', recordId: 'r1' }] };
  expect((await send(body)).body.data.processed).toBe(1); expect((await send(body)).body.data.replayed).toBe(true);
  h.db.prepare('DELETE FROM crm_file_links').run();
  expect((await send(body)).body.data.replayed).toBe(false);
  expect(h.db.prepare('SELECT record_type AS type FROM crm_file_links').all()).toEqual([{ type: 'custom:roof' }]);
});

it('refuses other content under the same batchId also without a runId', async () => {
  const first = await send({ batchId: 'b', records: people('Ann') });
  expect((await send({ batchId: 'b', records: people('Bob') })).status).toBe(409);
  expect((await send({ batchId: 'b', records: people('Ann') })).body.data).toMatchObject({ runId: first.body.data.runId, replayed: true });
  expect(contacts()).toEqual(['Ann']);
});

it('shows errors whose file could not be written', async () => {
  putFails = true; await send({ runId: 'r', cursor: '1', records: [{}, ...people('Ann')] }); putFails = false;
  expect((await errors()).body.errors).toMatchObject([{ index: 0, offset: 0 }]);
  await send({ runId: 'r', cursor: '2', records: [...people('Bob'), {}] });
  expect((await errors()).body).toMatchObject({ runStatus: 'running', complete: false, errors: [{ offset: 0 }, { offset: 3 }], nextCursor: null });
  await send({ runId: 'r', records: [], done: true });
  expect((await errors()).body).toMatchObject({ runStatus: 'completed', complete: true });
  expect((await errors('?limit=1')).body).toMatchObject({ truncated: true, complete: false });
});

it('finds every error while the import goes on adding them', async () => {
  const bad = (from: number, count: number) => Promise.all(Array.from({ length: count }, (_, index) => send({ runId: 'r', cursor: `c${from + index}`, records: [...people('A'), {}] })));
  await bad(0, 10); const seen: number[] = []; let cursor: string | null = null, page = 0;
  do {
    const { body } = await errors(`?limit=1${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`); seen.push(...body.errors.map((error: { offset: number }) => error.offset)); cursor = body.nextCursor;
    if (++page === 6) await bad(10, 45);
  } while (cursor);
  expect(seen).toEqual(Array.from({ length: 55 }, (_, index) => index * 2 + 1));
});
