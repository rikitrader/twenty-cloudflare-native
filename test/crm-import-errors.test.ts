import { afterEach, beforeEach, expect, it } from 'vitest';
import { cleanupImportArtifacts, processImportChunk } from '../src/crm-import';
import { handleD1Crm } from '../src/d1-crm';
import type { Env } from '../src/types';
import { crmHarness } from './helpers/crm-harness';

let h: ReturnType<typeof crmHarness>;
let env: Env;
let failPut = false;
let lists = 0, reads = 0, listSize = 1000;
const objects = new Map<string, Uint8Array>();
const writes: string[] = [];
const encode = (value: string) => new TextEncoder().encode(value);
beforeEach(() => {
  objects.clear(); writes.length = 0; failPut = false; listSize = 1000; h = crmHarness();
  const STORAGE = {
    put: async (key: string, body: string) => { if (failPut) throw new Error('R2 unavailable'); writes.push(key); objects.set(key, encode(body)); return {}; },
    get: async (key: string, options: { range?: { offset: number; length: number } } = {}) => {
      reads++; const found = objects.get(key); if (!found) return null;
      const bytes = options.range ? found.slice(options.range.offset, options.range.offset + options.range.length) : found;
      return { body: bytes, size: bytes.byteLength, httpEtag: '"e"', writeHttpMetadata() {}, arrayBuffer: async () => bytes.slice().buffer, json: async () => JSON.parse(new TextDecoder().decode(bytes)) };
    },
    delete: async (keys: string | string[]) => { const list = [keys].flat(); if (list.length > 1000) throw new Error('too many keys'); list.forEach(key => objects.delete(key)); },
    // Two keys per page unless a limit is given, so cleanup has to follow the cursor.
    list: async ({ prefix, cursor, startAfter, limit }: { prefix: string; cursor?: string; startAfter?: string; limit?: number }) => {
      lists++;
      const size = Math.min(limit ?? 2, listSize), keys = [...objects.keys()].filter(key => key.startsWith(prefix) && key > (cursor ?? startAfter ?? '')).sort(); const page = keys.slice(0, size);
      return { objects: page.map(key => ({ key })), truncated: keys.length > size, cursor: page.at(-1) };
    },
  };
  env = { ...h.env, STORAGE } as unknown as Env;
});
afterEach(() => h.db.close());

const start = (id: string, lines: string[]) => {
  const key = `imports/${h.workspace}/${id}/source.ndjson`, source = encode(lines.join('\n') + '\n'); objects.set(key, source);
  h.db.prepare("INSERT INTO migration_runs (id,workspace_id,status,cursor,processed,failed,mapping_json,object_key,object_type,bytes,created_at,updated_at) VALUES (?,?,'running','0',0,0,'{}',?,'contact',?,?,?)").run(id, h.workspace, key, source.byteLength, h.now, h.now);
};
const run = async (id: string) => { while (!(await processImportChunk(env, { workspaceId: h.workspace, importId: id })).done); };
const shown = async (id: string) => (await handleD1Crm(new Request(`https://crm.example.test/api/crm/import/${id}/errors`, { headers: h.headers() }), env))!.json() as Promise<any>;
// 250 rows make three chunks of at most 100; rows 5, 105 and 205 fail.
const rows = Array.from({ length: 250 }, (_, index) => index % 100 === 5 ? `bad ${index}` : JSON.stringify({ id: `c${index}`, firstName: 'A', lastName: 'B' }));

it('shows the errors of every failing chunk, once each, also after a chunk is retried', async () => {
  start('a', rows); await run('a');
  const errors = await shown('a');
  expect(errors.chunks).toHaveLength(3);
  expect(errors.errors).toHaveLength(3);
  expect(errors.truncated).toBe(false);
  for (const chunk of errors.chunks) expect(objects.has(chunk.key)).toBe(true);
  h.db.prepare("UPDATE migration_runs SET status='running',cursor=? WHERE id='a'").run(String(errors.chunks[2].offset));
  await run('a');
  expect((await shown('a')).errors).toHaveLength(3);
});

it('removes every artifact of an expired run and nothing of a run whose id starts the same', async () => {
  start('a', rows); start('ab', rows); await run('a'); await run('ab');
  objects.set(`imports/${h.workspace}/a/errors-1700000000000.json`, encode('{}')); // legacy batch import name
  const kept = [...objects.keys()].filter(key => key.startsWith(`imports/${h.workspace}/ab/`));
  h.db.prepare("UPDATE migration_runs SET updated_at='2026-01-01T00:00:00.000Z' WHERE id='a'").run();
  h.db.prepare("UPDATE migration_runs SET updated_at='2026-01-09T00:00:00.000Z' WHERE id='ab'").run();
  expect(await cleanupImportArtifacts(env, new Date('2026-01-10T00:00:00.000Z'))).toEqual({ runs: 1, objects: 5 });
  expect([...objects.keys()]).toEqual(kept);
  expect(kept).toHaveLength(4);
  expect(h.db.prepare("SELECT artifacts_cleaned_at IS NOT NULL AS cleaned FROM migration_runs ORDER BY id").all()).toEqual([{ cleaned: 1 }, { cleaned: 0 }]);
});

const batch = async (runId: string, names: string[]) => (await handleD1Crm(new Request('https://crm.example.test/api/crm/import', { method: 'POST', headers: h.headers(), body: JSON.stringify({ objectType: 'company', runId, records: names.map(name => name.startsWith('bad') ? { id: name } : { id: name, name }) }) }), env))!;

it('keeps the errors of REST batches that run at the same time, each under its own key', async () => {
  const names = [['a', 'bad-1'], ['bad-2', 'b'], ['c', 'bad-3'], ['bad-4', 'bad-5']];
  const results = await Promise.all(names.map(batchNames => batch('r', batchNames)));
  expect(results.map(result => result.status)).toEqual([200, 200, 200, 200]);
  expect(new Set(writes).size).toBe(4);
  expect(writes).toHaveLength(4); // never two writes to one key, which R2 limits to one per second
  const errors = await shown('r');
  expect(errors).toMatchObject({ runId: 'r', importId: 'r', truncated: false });
  expect(errors.chunks.map((chunk: { offset: number }) => chunk.offset)).toEqual([0, 2, 4, 6]);
  expect(errors.errors).toHaveLength(5);
  for (const error of errors.errors) expect(error.offset).toBe(error.chunk + error.index);
  expect(h.db.prepare("SELECT processed, failed FROM migration_runs WHERE id='r'").get()).toEqual({ processed: 3, failed: 5 });
  expect(objects.has((h.db.prepare("SELECT error_object_key AS k FROM migration_runs WHERE id='r'").get() as { k: string }).k)).toBe(true);
});

it('answers with the errors themselves when they cannot be stored, since the records are written', async () => {
  failPut = true;
  const response = await batch('r', ['a', 'bad-1']);
  expect(response.status).toBe(200);
  expect((await response.json() as any).data).toMatchObject({ processed: 1, failed: 1, errorObjectKey: null, errors: [{ index: 1 }] });
});

it('reads the error files production already wrote, and bounds how much one request returns', async () => {
  start('a', ['x']); h.db.prepare("UPDATE migration_runs SET error_object_key='x' WHERE id='a'").run();
  const put = (offset: number, count: number) => objects.set(`imports/${h.workspace}/a/errors-${offset}.json`, encode(JSON.stringify({ runId: 'a', cursor: null, errors: Array.from({ length: count }, (_, index) => ({ index, message: 'm' })) })));
  put(1700000000000, 2);
  expect((await shown('a')).errors).toEqual([0, 1].map(index => ({ index, message: 'm', chunk: 1700000000000 })));
  for (let offset = 0; offset < 600; offset++) put(offset, 1);
  const many = await shown('a');
  expect(many.truncated).toBe(true);
  expect(many.chunks).toHaveLength(500);
});

it('drops the errors of a chunk once a retry writes all its rows', async () => {
  start('a', rows); await run('a');
  const [first, second, third] = (await shown('a')).chunks, source = `imports/${h.workspace}/a/source.ndjson`;
  // The last chunk is tried again and its bad row is gone this time (same length, so offsets hold).
  const text = new TextDecoder().decode(objects.get(source)!);
  objects.set(source, encode(text.replace('bad 205', ' '.repeat(7))));
  h.db.prepare("UPDATE migration_runs SET status='running',cursor=? WHERE id='a'").run(String(third.offset));
  await run('a');
  expect(objects.has(third.key)).toBe(false);
  expect((await shown('a')).chunks).toEqual([first, second]);
});

const page = async (id: string, query: string) => {
  lists = reads = 0;
  const response = (await handleD1Crm(new Request(`https://crm.example.test/api/crm/import/${id}/errors${query}`, { headers: h.headers() }), env))!;
  return { status: response.status, body: await response.json() as any };
};

it('reaches every failed row by following nextCursor, within one page of work per request', async () => {
  start('a', ['x']); h.db.prepare("UPDATE migration_runs SET error_object_key='x' WHERE id='a'").run();
  const put = (offset: number, count: number) => objects.set(`imports/${h.workspace}/a/errors-${offset}.json`, encode(JSON.stringify({ runId: 'a', cursor: null, errors: Array.from({ length: count }, (_, index) => ({ index, message: `${offset}:${index}` })) })));
  // Keys sort as text ('1000' before '7'), one legacy artifact is far larger than a page, and one is empty.
  const expected: string[] = [];
  for (const [offset, count] of [[7, 3], [20, 1], [100, 0], [1000, 4], [1700000000000, 25]]) { put(offset, count); for (let index = 0; index < count; index++) expected.push(`${offset}:${index}`); }
  for (const size of [2, 1000]) {
    listSize = size; const seen: string[] = []; let cursor: string | null = null, pages = 0;
    do {
      const { status, body } = await page('a', `?limit=10${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
      expect(status).toBe(200); expect(body.errors.length).toBeLessThanOrEqual(10); expect(body.truncated).toBe(body.nextCursor !== null);
      expect(lists).toBeLessThanOrEqual(10);
      seen.push(...body.errors.map((error: { message: string }) => error.message)); cursor = body.nextCursor; pages++;
    } while (cursor && pages < 50);
    expect(seen).toHaveLength(expected.length); expect(new Set(seen)).toEqual(new Set(expected));
  }
});

it('continues past the most artifacts one request reads', async () => {
  start('a', ['x']); h.db.prepare("UPDATE migration_runs SET error_object_key='x' WHERE id='a'").run();
  for (let offset = 0; offset < 1203; offset++) objects.set(`imports/${h.workspace}/a/errors-${offset}.json`, encode(JSON.stringify({ errors: [{ offset, message: String(offset) }] })));
  const seen: string[] = []; let query = '', pages = 0;
  for (; pages < 10; pages++) {
    const { body } = await page('a', query); expect(reads).toBeLessThanOrEqual(501); expect(lists).toBeLessThanOrEqual(10);
    seen.push(...body.errors.map((error: { message: string }) => error.message)); if (!body.nextCursor) break; query = `?cursor=${encodeURIComponent(body.nextCursor)}`;
  }
  expect(pages).toBe(2); expect(seen).toHaveLength(1203); expect(new Set(seen).size).toBe(1203);
});

it('refuses a cursor or limit it did not hand out', async () => {
  start('a', rows); await run('a');
  expect((await page('a', '?cursor=%21%21')).status).toBe(400);
  expect((await page('a', `?cursor=${btoa('../x:1')}`)).status).toBe(400);
  expect((await page('a', '?limit=0')).status).toBe(400);
  expect((await page('a', '')).body).toMatchObject({ truncated: false, nextCursor: null });
});

it('pages files with plain numbers first, then padded ones that are added meanwhile', async () => {
  start('a', ['x']); const name = (offset: number, padded: boolean) => `imports/${h.workspace}/a/errors-${padded ? String(offset).padStart(20, '0') : offset}.json`;
  const put = (offset: number, padded: boolean) => objects.set(name(offset, padded), encode(JSON.stringify({ errors: [{ offset, message: String(offset) }] })));
  for (const offset of [0, 50, 100, 900]) put(offset, false); for (const offset of [1000, 2000]) put(offset, true);
  const seen: string[] = []; let query = '?limit=1';
  for (let pages = 0; pages < 20; pages++) {
    const { body } = await page('a', query); seen.push(...body.errors.map((error: { message: string }) => error.message));
    if (pages === 2) { put(3000, true); put(10000, true); }
    if (!body.nextCursor) break; query = `?limit=1&cursor=${encodeURIComponent(body.nextCursor)}`;
  }
  expect(seen).toHaveLength(8); expect(new Set(seen).size).toBe(8);
});

it('replaces the plainly numbered file of a chunk that is tried again', async () => {
  start('a', rows); const legacy = `imports/${h.workspace}/a/errors-0.json`; objects.set(legacy, encode(JSON.stringify({ errors: [{ message: 'old' }] })));
  await run('a');
  expect(objects.has(legacy)).toBe(false); expect((await shown('a')).errors).toHaveLength(3);
});

it('keeps the errors found before a chunk stopped', async () => {
  start('a', ['bad', JSON.stringify({ firstName: 'Ann', lastName: 'A' })]);
  const { prepare } = env.CRM_DB!; env = { ...env, CRM_DB: { ...env.CRM_DB, prepare: (sql: string) => { if (sql.startsWith('INSERT INTO contacts')) throw new Error('D1_ERROR: lost'); return prepare(sql); } } } as Env;
  await expect(run('a')).rejects.toThrow('at byte 4');
  expect(await shown('a')).toMatchObject({ errors: [{ offset: 0, byte: 0 }], runStatus: 'running', complete: false });
});
