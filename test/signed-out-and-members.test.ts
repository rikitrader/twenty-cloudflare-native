import { afterEach, beforeEach, expect, it, vi } from 'vitest';
vi.mock('cloudflare:workers', () => ({ WorkerEntrypoint: class {}, WorkflowEntrypoint: class {}, DurableObject: class {} }));
vi.mock('cloudflare:workflows', () => ({ NonRetryableError: class extends Error {} }));
import worker from '../src/index-native';
import { crmHarness } from './helpers/crm-harness';

const LOGIN = 'https://hub.example.test/login?next=/go/crm';
const PAGE = { 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' };
let h: ReturnType<typeof crmHarness>;
const env = (over: Record<string, unknown> = {}) => ({
  ...h.env, ACCESS_REQUIRED: 'true', HUB_REQUIRED: 'true', HUB_LOGIN_URL: LOGIN, HUB: { sessionActive: async () => true },
  ASSETS: { fetch: async () => new Response('<html><head></head>shell</html>', { headers: { 'content-type': 'text/html' } }) }, ...over,
}) as never;
const open = (path: string, headers: Record<string, string> = PAGE, over = {}) =>
  worker.fetch(new Request(`https://crm.example.test${path}`, { headers }), env(over));
const hubSession = () => {
  h.db.prepare('INSERT INTO hub_session_links (native_session_id,hub_session_id,created_at) VALUES (?,?,?)').run(h.sessions.member, crypto.randomUUID(), h.now);
  return { ...PAGE, cookie: `twenty_session=${h.sessions.member}` };
};
beforeEach(() => { h = crmHarness(); });
afterEach(() => h.db.close());

it.each(['/', '/objects/people', '/object/person/p1', '/settings/members'])('sends a signed-out visit to %s to the hub sign-in', async path => {
  const response = await open(path);
  expect(response.status).toBe(302);
  expect(response.headers.get('location')).toBe(LOGIN);
  expect(response.headers.get('cache-control')).toBe('no-store');
});

it('sends a visit with an ended session to the hub, and opens the app for a live one', async () => {
  const headers = hubSession();
  expect((await open('/objects/people', headers)).status).toBe(200);
  h.db.prepare('UPDATE native_sessions SET revoked_at=? WHERE id=?').run(h.now, h.sessions.member);
  expect((await open('/objects/people', headers)).headers.get('location')).toBe(LOGIN);
});

it.each(['/invite/hash', '/reset-password/token', '/verify?loginToken=x', '/verify-email', '/dpa'])('keeps %s open without a session', async path => {
  expect((await open(path)).status).toBe(200);
});

it('leaves probes, assets and deployments without the hub gate alone', async () => {
  expect((await open('/', {})).status).toBe(200);
  expect((await open('/assets/index.js')).status).toBe(200);
  expect((await open('/objects/people', PAGE, { HUB_REQUIRED: 'false' })).status).toBe(200);
});

it('sends people to the hub, without ending their session, while the hub cannot confirm it', async () => {
  const headers = hubSession();
  const down = { HUB: { sessionActive: async () => { throw new Error('hub unreachable'); } } };
  expect((await open('/objects/people', headers, down)).headers.get('location')).toBe(LOGIN);
  expect(h.db.prepare('SELECT revoked_at FROM native_sessions WHERE id=?').get(h.sessions.member)).toEqual({ revoked_at: null });
});

it('serves the app when the database fails', async () => {
  const broken = { prepare: () => { throw new Error('D1 down'); } };
  expect((await open('/objects/people', hubSession(), { CRM_DB: broken })).status).toBe(200);
});

const graphql = async (operationName: string, variables: object, session = h.sessions.owner) => (await worker.fetch(new Request('https://crm.example.test/graphql', { method: 'POST',
  headers: { 'content-type': 'application/json', cookie: `twenty_session=${session}`, 'x-workspace-id': h.workspace, origin: 'https://crm.example.test' },
  body: JSON.stringify({ operationName, variables, query: `query ${operationName} { x }` }) }), env({ HUB_REQUIRED: 'false' }))).json() as Promise<any>;
/** A second workspace with its own active member, who must never be listed here. */
const stranger = () => {
  const other = crypto.randomUUID();
  h.db.prepare('INSERT INTO workspaces VALUES (?,?,?)').run(other, 'Other', h.now);
  h.db.prepare('INSERT INTO native_users VALUES (?,?,?,?,?,?)').run('stranger', 'stranger@example.test', 'h', 's', h.now, h.now);
  h.db.prepare("INSERT INTO workspace_members VALUES (?, 'user:stranger', 'member', 'active', ?)").run(other, h.now);
};
const activeMembers = () => (h.db.prepare("SELECT count(*) n FROM workspace_members WHERE workspace_id=? AND status='active'").get(h.workspace) as { n: number }).n;

it('lists every active member of this workspace only, so a role can be assigned to a colleague', async () => {
  stranger();
  const all = activeMembers(); expect(all).toBeGreaterThan(1);
  const list = async () => (await graphql('GetCurrentUser', {})).data.currentUser;
  const user = await list();
  expect(user.workspaceMembers).toHaveLength(all);
  expect(new Set(user.workspaceMembers.map((member: any) => member.id)).size).toBe(all);
  expect(JSON.stringify(user.workspaceMembers)).not.toContain('stranger');
  expect(user.workspaceMembers[0]).toEqual(user.workspaceMember);
  h.db.prepare("UPDATE workspace_members SET status='suspended' WHERE workspace_id=? AND role='member'").run(h.workspace);
  expect(activeMembers()).toBeLessThan(all);
  expect((await list()).workspaceMembers).toHaveLength(activeMembers());
});

it('finds members for a picker, in pages, with its filter, and only when asked for members', async () => {
  const search = (variables: object) => graphql('Search', { searchInput: '', includedObjectNameSingulars: ['workspaceMember'], ...variables });
  const ids = (body: any) => body.data.search.edges.map((edge: any) => edge.node.recordId);
  stranger();
  expect(ids(await search({ searchInput: 'stranger' }))).toEqual([]);
  const everyone = ids(await search({}));
  expect(everyone).toHaveLength(activeMembers());
  const first = await search({ limit: 1 });
  expect(first.data.search.pageInfo.hasNextPage).toBe(true);
  expect(ids(await search({ after: first.data.search.pageInfo.endCursor }))).toEqual(everyone.slice(1));
  expect(ids(await search({ filter: { not: { id: { in: [everyone[0]] } } } }))).toEqual(everyone.slice(1));
  expect((await search({ filter: { email: { eq: 'x' } } })).errors).toBeDefined();
  expect(ids(await search({ searchInput: 'nobody-has-this-name' }))).toEqual([]);
  const general = await graphql('Search', { searchInput: '' });
  expect(general.data.search.edges.some((edge: any) => edge.node.objectNameSingular === 'workspaceMember')).toBe(false);
});
