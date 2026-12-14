import { afterEach, beforeEach, expect, it } from 'vitest';
import { handleGraphql } from '../src/graphql-compat';
import { crmHarness } from './helpers/crm-harness';

// Codex audit P2 #10 (reproduced): GetQueueJobs listed every workspace's failed jobs.
let h: ReturnType<typeof crmHarness>;
beforeEach(() => {
  h = crmHarness();
  const insert = h.db.prepare("INSERT INTO job_failures (id,source,status,reason,job_id,queue_name,job_name,job_json,failed_at,first_seen_at,last_seen_at) VALUES (?,'application','quarantined','boom',?,'jobs','workflow.run',?,?,?,?)");
  insert.run('mine', 'j1', JSON.stringify({ id: 'j1', data: { workspaceId: h.workspace } }), h.now, h.now, h.now);
  insert.run('theirs', 'j2', JSON.stringify({ id: 'j2', data: { workspaceId: 'another-workspace' } }), h.now, h.now, h.now);
  insert.run('platform', 'j3', 'not json', h.now, h.now, h.now);
});
afterEach(() => h.db.close());

it("lists only the caller's workspace failures", async () => {
  const response = (await handleGraphql(new Request('https://crm.example.test/graphql', { method: 'POST', headers: h.headers('admin'), body: JSON.stringify({ operationName: 'GetQueueJobs', variables: {}, query: 'query GetQueueJobs { queueJobs { id } }' }) }), h.env))!;
  const body = await response.json() as Record<string, any>;
  expect(response.status, JSON.stringify(body)).toBe(200);
  expect(body.data.getQueueJobs.jobs.map((row: { id: string }) => row.id)).toEqual(['mine']);
});
