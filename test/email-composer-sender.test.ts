import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { liftMessages } from '../scripts/patch-twenty-email-operation.mjs';
import { handleGraphql } from '../src/graphql-compat';
import type { Env } from '../src/types';
import { crmHarness } from './helpers/crm-harness';

const FROM = 'crm@example.test';
const send = vi.fn();
let h: ReturnType<typeof crmHarness>;
beforeEach(() => { send.mockReset().mockResolvedValue({ messageId: 'provider-1' }); h = crmHarness({ CRM_EMAIL: { send }, CRM_EMAIL_FROM: FROM } as unknown as Partial<Env>); });
afterEach(() => h.db.close());

const call = async (operationName: string, query: string, variables: Record<string, unknown> = {}, role = 'owner', path = '/graphql') => {
  const response = await handleGraphql(new Request(`https://crm.example.test${path}`, { method: 'POST', headers: h.headers(role), body: JSON.stringify({ operationName, query, variables }) }), h.env);
  return { status: response!.status, body: await response!.json() as any };
};
const accounts = async (role?: string) => (await call('MyConnectedAccounts', 'query MyConnectedAccounts { myConnectedAccounts { id } }', {}, role)).body.data.myConnectedAccounts;
const commands = async () => (await call('FindManyCommandMenuItems', 'query FindManyCommandMenuItems { commandMenuItems { id } }', {}, 'owner', '/metadata')).body.data.commandMenuItems as any[];

it('offers the CRM address as the one account that can send, ahead of connected accounts that cannot', async () => {
  h.db.prepare("INSERT INTO integration_accounts (id,workspace_id,account_type,name,created_at,updated_at) VALUES ('g',?,'google','Gmail',?,?)").run(h.workspace, h.now, h.now);
  h.db.prepare("INSERT INTO integration_account_owners (account_id,workspace_id,identity_subject,created_at) VALUES ('g',?,'user:owner',?)").run(h.workspace, h.now);
  h.db.prepare("INSERT INTO integration_credentials (account_id,workspace_id,provider,encrypted_tokens,token_iv,created_at,updated_at) VALUES ('g',?,'google','x','x',?,?)").run(h.workspace, h.now, h.now);
  const [sender, gmail] = await accounts();
  expect(sender).toMatchObject({ provider: 'imap_smtp_caldav', handle: FROM, handleAliases: [], connectionParameters: { SMTP: { username: FROM } } });
  expect(gmail).toMatchObject({ id: 'g', provider: 'GOOGLE' });
  expect(await accounts('member')).toHaveLength(1);
});

it('offers Compose email for one person, company or opportunity, and not at all where email is not set up', async () => {
  const compose = (await commands()).find(item => item.engineComponentKey === 'COMPOSE_EMAIL');
  expect(compose).toMatchObject({ label: 'Compose email', availabilityType: 'RECORD_SELECTION', isActive: true });
  expect(compose.conditionalAvailabilityExpression).toMatch(/^numberOfSelectedRecords == 1 /);
  (h.env as any).CRM_EMAIL_FROM = undefined;
  expect((await commands()).some(item => item.engineComponentKey === 'COMPOSE_EMAIL')).toBe(false);
  expect(await accounts()).toEqual([]);
});

const compose = (role: string) => call('SendEmail', 'mutation SendEmail($input: SendEmailInput!) { sendEmail(input: $input) { success } }', { input: { to: 'client@example.test', subject: 'Estimate', body: '<p>Hello</p>', fromHandle: FROM } }, role);
it('sends answers to the person who wrote the email, not to the CRM address', async () => {
  h.db.prepare("INSERT INTO voter_profiles (workspace_id,identity_subject,display_name,created_at,updated_at) VALUES (?,'user:member','Pat Member',?,?)").run(h.workspace, h.now, h.now);
  expect((await compose('member')).body.data.sendEmail.success).toBe(true);
  await compose('owner');
  expect(send.mock.calls.map(([mail]) => [mail.from.email, mail.replyTo])).toEqual([[FROM, { email: 'member@example.invalid', name: 'Pat Member' }], [FROM, { email: 'owner@example.invalid', name: 'owner@example.invalid' }]]);
});

const find = async (primaryEmail: Record<string, unknown>) => {
  const { body } = await call('FindManyPeople', 'query FindManyPeople($filter: PersonFilterInput) { people(filter: $filter) { edges { node { id } } } }', { filter: { or: [{ emails: { primaryEmail } }] } });
  return body.errors ?? body.data.people.edges.map((edge: any) => edge.node.id).sort();
};
it('finds a person by whole address, literally and whatever its length', async () => {
  const long = `${'long.name.'.repeat(6)}x@example.test`;
  for (const [id, email] of [['a', 'Pat_Lee@Example.test'], ['b', 'patxlee@example.test'], ['c', long]]) h.db.prepare("INSERT INTO contacts (id,workspace_id,first_name,last_name,email,created_at,updated_at) VALUES (?,?,'A','B',?,?,?)").run(id, h.workspace, email, h.now, h.now);
  expect(await find({ ilike: 'pat\\_lee@example.test' })).toEqual(['a']);
  expect(await find({ ilike: long })).toEqual(['c']);
  expect(await find({ ilike: 'pat%' })).toEqual(['a', 'b']);
  expect(await find({ eq: 'patxlee@example.test' })).toEqual(['b']);
  expect(await find({ ilike: long, neq: long })).toEqual([]);
  expect((await find({ nonsense: 'x' }))[0].message).toMatch(/Unsupported filter operator/);
});

it('lifts messages above the Send button once, and refuses a bundle it does not know', () => {
  const bundle = readFileSync(new URL('../frontend/assets/index-D6X3OEUa.js', import.meta.url), 'utf8'), lifted = liftMessages(bundle);
  expect(lifted).toContain('style:{zIndex:ame.Toaster,insetBlockEnd:72}');
  expect(liftMessages(lifted)).toBe(lifted);
  expect(() => liftMessages('nothing')).toThrow(/Expected one message area/);
});
