import { afterEach, beforeEach, expect, it } from 'vitest';
import { crmAttachments } from '../src/crm-attachments';
import { crmHarness } from './helpers/crm-harness';
import { readFileSync } from 'node:fs';
import { pageFilesTab } from '../scripts/patch-twenty-files-paging.mjs';

let h: ReturnType<typeof crmHarness>;
beforeEach(() => {
  h = crmHarness();
  h.db.prepare('INSERT INTO companies (id,workspace_id,name,created_at,updated_at) VALUES (?,?,?,?,?)').run('co', h.workspace, 'Co', h.now, h.now);
  for (let index = 0; index < 250; index++) {
    const id = `a${String((index * 7) % 250).padStart(3, '0')}`;
    h.db.prepare('INSERT INTO crm_files (id,workspace_id,object_key,filename,content_type,bytes,created_at) VALUES (?,?,?,?,?,?,?)').run(id, h.workspace, `crm/${id}`, 'x.pdf', 'application/pdf', 1, h.now);
    // Every created_at is shared by 125 rows.
    h.db.prepare("INSERT INTO crm_attachments (id,workspace_id,file_id,name,target_type,target_id,created_by,created_at,updated_at,deleted_at) VALUES (?,?,?,?,'company','co','user:owner',?,?,?)").run(id, h.workspace, id, id, index % 2 ? h.now : '2026-01-01T00:00:00.000Z', h.now, index === 249 ? h.now : null);
  }
});
afterEach(() => h.db.close());
const find = async (variables: Record<string, unknown>, query = 'query FindManyAttachments { attachments { edges { node { id } } } }') => {
  const response = (await crmAttachments('FindManyAttachments', query, { filter: { targetCompanyId: { eq: 'co' } }, ...variables }, h.env, h.workspace, 'owner', 'user:owner'))!;
  return { status: response.status, body: await response.json() as any };
};

it.each([{}, { first: 60 }, { limit: 200 }])('traverses more than 100 attachments once without gaps (%o)', async paging => {
  const seen: string[] = []; let lastCursor: string | undefined, more = true;
  while (more) {
    const { attachments } = (await find({ ...paging, lastCursor })).body.data;
    expect(attachments.totalCount).toBe(249);
    seen.push(...attachments.nodes.map((node: { id: string }) => node.id));
    expect(attachments.pageInfo.endCursor).toBe(attachments.edges.at(-1).cursor);
    ({ hasNextPage: more, endCursor: lastCursor } = attachments.pageInfo);
  }
  expect(seen).toHaveLength(249);
  expect(new Set(seen).size).toBe(249);
});

it('pages backwards, honours offset and refuses bad paging like the record lists', async () => {
  const ids = async (variables: Record<string, unknown>, query?: string) => (await find(variables, query)).body.data.attachments.nodes.map((node: { id: string }) => node.id);
  const all = [...await ids({ first: 200 }), ...await ids({ first: 200, offset: 200 })];
  const page = (await find({ first: 10, offset: 30 })).body.data.attachments;
  expect(await ids({ last: 10, before: page.pageInfo.startCursor })).toEqual(all.slice(20, 30));
  expect(await ids({ last: 5 })).toEqual(all.slice(-5));
  for (const bad of [{ first: 0 }, { first: 201 }, { offset: -1 }, { after: 'nope' }, { after: page.pageInfo.endCursor, before: page.pageInfo.endCursor }]) expect((await find(bad)).status).toBe(400);
});

it('neither skips nor repeats a file when others are added or trashed between pages', async () => {
  const before = h.db.prepare('SELECT id FROM crm_attachments WHERE deleted_at IS NULL ORDER BY created_at DESC, id').all().map(row => (row as { id: string }).id);
  const first = (await find({ first: 60 })).body.data.attachments;
  h.db.prepare('UPDATE crm_attachments SET deleted_at=? WHERE id IN (?,?,?)').run(h.now, before[0], before[30], before[59]); // the last one is the cursor row
  for (const id of ['new-1', 'new-2']) {
    h.db.prepare('INSERT INTO crm_files (id,workspace_id,object_key,filename,content_type,bytes,created_at) VALUES (?,?,?,?,?,?,?)').run(id, h.workspace, `crm/${id}`, 'x.pdf', 'application/pdf', 1, h.now);
    h.db.prepare("INSERT INTO crm_attachments (id,workspace_id,file_id,name,target_type,target_id,created_by,created_at,updated_at) VALUES (?,?,?,?,'company','co','user:owner','2099-01-01T00:00:00.000Z',?)").run(id, h.workspace, id, id, h.now);
  }
  const second = (await find({ first: 60, after: first.pageInfo.endCursor })).body.data.attachments;
  expect(second.nodes.map((node: { id: string }) => node.id)).toEqual(before.slice(60, 120));
  const back = (await find({ last: 60, before: second.pageInfo.startCursor })).body.data.attachments;
  expect(back.nodes.map((node: { id: string }) => node.id)).toEqual(['new-1', 'new-2', ...before.slice(1, 30), ...before.slice(31, 59)].slice(-60));
  expect(back.pageInfo).toMatchObject({ hasNextPage: true, hasPreviousPage: false });
});

it('lets the shipped Files tab reach every file', async () => {
  const bundle = readFileSync(new URL('../frontend/assets/index-D6X3OEUa.js', import.meta.url), 'utf8');
  expect(pageFilesTab(bundle)).toBe(bundle); // shipped already patched
  expect(() => pageFilesTab('different upstream bundle')).toThrow('Files tab anchor');
  // The edits call `wk`; a bundle where that is something else must be refused, patched or not.
  expect(() => pageFilesTab(bundle.replace(',wk=({loading:e,onLastRowVisible:t})', ',wq=({loading:e,onLastRowVisible:t})'))).toThrow('found 0: ,wk=');
  const code = /,(zjn=\(.*?),Gjn=/s.exec(bundle)![1];
  // The tab's own components, rendered by a small stand-in for React over the real handler.
  type Node = { type: unknown; props: Record<string, any>; key?: unknown };
  const records: { id: string }[] = []; let info: any = { hasNextPage: false }, total = 0;
  const load = async () => { const { attachments } = (await find({ limit: 60, lastCursor: info.endCursor })).body.data; records.push(...attachments.nodes); info = attachments.pageInfo; total = attachments.totalCount; };
  const ns = () => ({ records: [...records], loading: false, totalCount: total, fetchMoreRecords: load, hasNextPage: info.hasNextPage });
  const wk = () => null, Vjn = () => null, jsx = (type: unknown, props: Node['props'], key?: unknown): Node => ({ type, props, key });
  const Ujn = new Function('i', 'p', 'fe', 'ns', 'wk', 'Vjn', 'Pa', 's7e', 'i7e', 'd7e', 'Ce', 'Hb', 'Bjn', 'R3', `const ${code};return Ujn`)({ jsx, jsxs: jsx, Fragment: 'fragment' }, { useState: (value: unknown) => [value, () => undefined] }, () => ({ i18n: {}, _: null }), ns, wk, Vjn, () => ({ id: 'co', targetObjectNameSingular: 'company' }), () => 'targetCompanyId', () => ({}), () => ({ canUploadFiles: true }), { Attachment: 'attachment' }, 'count', 'div', 'loader');
  const all = (node: any): Node[] => !node || typeof node !== 'object' ? [] : Array.isArray(node) ? node.flatMap(all) : [node, ...(typeof node.type === 'function' && node.type !== wk && node.type !== Vjn ? all(node.type(node.props)) : all(node.props.children))];
  await load();
  const keys = new Set();
  for (;;) {
    const nodes = all(jsx(Ujn, {})), trigger = nodes.find(node => node.type === wk);
    expect(nodes.find(node => node.type === Vjn)!.props.attachments).toHaveLength(records.length);
    if (!trigger) break;
    expect(keys.has(trigger.key)).toBe(false); keys.add(trigger.key); // a new trigger per page, so it fires again while in view
    await trigger.props.onLastRowVisible();
  }
  expect(new Set(records.map(record => record.id)).size).toBe(249);
});
