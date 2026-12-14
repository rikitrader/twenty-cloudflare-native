import { afterEach, beforeEach, expect, it } from 'vitest';
import { handleGraphql } from '../src/graphql-compat';
import { crmHarness } from './helpers/crm-harness';

// Codex audit P2 #6: campaign create upserts by id with no workspace predicate and no admin gate.
let h: ReturnType<typeof crmHarness>;
const other = '7e2d4c1a-0b9f-4e3d-8a6c-5f4e3d2c1b0a';
beforeEach(() => {
  h = crmHarness();
  h.db.prepare('INSERT INTO workspaces VALUES (?,?,?)').run(other, 'Other', h.now);
  h.db.prepare("INSERT INTO native_message_campaigns (id,workspace_id,name,subject,body,status,audience_json,created_by,created_at,updated_at) VALUES ('c-other',?,'Theirs','Original','Body','draft','[]','user:x',?,?)").run(other, h.now, h.now);
});
afterEach(() => h.db.close());
const create = async (role: string, input: Record<string, unknown>) => {
  const response = (await handleGraphql(new Request('https://crm.example.test/graphql', { method: 'POST', headers: h.headers(role), body: JSON.stringify({ operationName: 'CreateMessageCampaign', variables: { input }, query: 'mutation CreateMessageCampaign($input: CreateMessageCampaignInput!) { createMessageCampaign(input: $input) { id } }' }) }), h.env))!;
  return { status: response.status, body: await response.json() as Record<string, any> };
};

it('never overwrites another workspace campaign that shares the id', async () => {
  expect((await create('owner', { id: 'c-other', name: 'Mine', subject: 'Hijacked' })).status).toBe(409);
  expect(h.db.prepare("SELECT workspace_id, subject FROM native_message_campaigns WHERE id='c-other'").get()).toEqual({ workspace_id: other, subject: 'Original' });
});

it('keeps campaign writes to owners and admins', async () => {
  expect((await create('member', { name: 'Spam' })).status).toBe(403);
  expect((await create('admin', { name: 'Newsletter' })).status).toBe(200);
});
