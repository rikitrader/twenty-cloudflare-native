import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { nameComposerSends } from '../scripts/patch-twenty-email-operation.mjs';
import { executeEmailDelivery } from '../src/crm-email';
import { handleGraphql } from '../src/graphql-compat';
import type { Env } from '../src/types';
import { crmHarness } from './helpers/crm-harness';

let h: ReturnType<typeof crmHarness>;
let env: Env;
const send = vi.fn();
let failWrites: RegExp | null;
beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  send.mockReset().mockResolvedValue({ messageId: 'provider-1' }); failWrites = null;
  h = crmHarness({ CRM_EMAIL: { send }, CRM_EMAIL_FROM: 'crm@example.test' } as unknown as Partial<Env>);
  const { prepare } = h.env.CRM_DB!;
  h.env.CRM_DB!.prepare = (sql: string) => { if (failWrites?.test(sql)) return { bind: () => ({ run: async () => { throw new Error('D1 unavailable'); } }) } as any; return prepare(sql); };
  env = h.env;
});
afterEach(() => { h.db.close(); vi.restoreAllMocks(); });

const mail = (input: Record<string, unknown> = {}, role = 'owner') => handleGraphql(new Request('https://crm.example.test/graphql', { method: 'POST', headers: h.headers(role), body: JSON.stringify({ operationName: 'SendEmail', query: 'mutation SendEmail($input: SendEmailInput!) { sendEmail(input: $input) { success error messageThreadId } }', variables: { input: { to: 'client@example.test', subject: 'Estimate', body: '<p>Hello</p>', ...input } } }) }), env)
  .then(async response => ({ status: response!.status, body: await response!.json() as any }));
const rows = () => h.db.prepare('SELECT id, status, attempts FROM email_deliveries ORDER BY created_at').all() as { id: string; status: string; attempts: number }[];
const age = (minutes: number) => { const at = new Date(Date.now() - minutes * 60_000).toISOString(); h.db.prepare('UPDATE email_deliveries SET created_at=?,updated_at=?,sent_at=CASE WHEN sent_at IS NULL THEN NULL ELSE ? END').run(at, at, at); };

it.each([['with an operation id', { operationId: 'op-1' }], ['from the shipped composer, which sends none', {}]])('never reports a refusal or sends twice after acceptance when the outcome cannot be stored (%s)', async (_label, extra) => {
  failWrites = /status='sent'/;
  const first = await mail(extra);
  expect(first.body.data.sendEmail).toEqual({ success: true, error: null, messageThreadId: rows()[0].id, outcome: 'accepted' });
  expect(rows()).toMatchObject([{ status: 'sending', attempts: 1 }]);
  failWrites = null;
  const retry = await mail(extra);
  expect(retry.status).toBe(200);
  expect(retry.body.data.sendEmail).toMatchObject({ success: false, messageThreadId: rows()[0].id });
  expect(retry.body.data.sendEmail.error).toMatch(/may already have been sent/);
  expect(send).toHaveBeenCalledOnce();
});

it('answers a retry whose first response was lost with the original delivery', async () => {
  const named = await mail({ operationId: 'op-1' }); age(60 * 24);
  expect((await mail({ operationId: 'op-1' })).body).toEqual(named.body);
  expect(send).toHaveBeenCalledTimes(1);
});

it('starts one delivery for a double click', async () => {
  const results = await Promise.all([mail(), mail()]);
  expect(send).toHaveBeenCalledOnce();
  expect(rows()).toHaveLength(1);
  expect(results.every(result => result.body.data.sendEmail.messageThreadId === rows()[0].id)).toBe(true);
  expect(results.filter(result => result.body.data.sendEmail.success)).toHaveLength(1);
});

it('sends again when the person repeats the email later, changes it, or another member sends it', async () => {
  await mail(); await mail({ subject: 'Estimate 2' }); await mail({ inReplyTo: 'thread-2' }); await mail({}, 'admin');
  expect(send).toHaveBeenCalledTimes(4);
  age(11); await mail();
  expect(send).toHaveBeenCalledTimes(5);
});

it('refuses to reuse an operation id for a different email', async () => {
  await mail({ operationId: 'op-1' });
  expect((await mail({ operationId: 'op-1', body: '<p>Other</p>' })).status).toBe(409);
  expect((await mail({ operationId: 'has spaces' })).status).toBe(400);
  expect(send).toHaveBeenCalledOnce();
});

it('separates a known refusal, which can be retried, from an unknown outcome, which is not resent', async () => {
  send.mockRejectedValueOnce(Object.assign(new Error('slow down'), { code: 'E_RATE_LIMIT_EXCEEDED' }));
  const refused = await mail({ operationId: 'op-1' });
  expect(refused.status).toBe(503);
  expect(refused.body.data.sendEmail).toMatchObject({ success: false, error: 'Cloudflare Email Service did not accept the message' });
  expect((await mail({ operationId: 'op-1' })).body.data.sendEmail.success).toBe(true);
  send.mockClear();
  send.mockRejectedValueOnce(new Error('Network connection lost'));
  for (let attempt = 0; attempt < 2; attempt++) expect((await mail({ subject: 'Second' })).body.data.sendEmail.error).toMatch(/may already have been sent/);
  expect(send).toHaveBeenCalledOnce();
});

it('does not resend a redelivered job whose earlier attempt never recorded its outcome', async () => {
  h.db.prepare("INSERT INTO email_deliveries (id,workspace_id,actor_subject,recipient_json,subject,body_html,status,attempts,created_at,updated_at) VALUES ('n',?,'system','{\"to\":[\"a@example.test\"],\"cc\":[],\"bcc\":[]}','S','B','sending',1,?,?)").run(h.workspace, h.now, h.now);
  const response = await executeEmailDelivery({ schemaVersion: 1, id: 'n', queueName: 'twenty-jobs', jobName: 'email.send', data: { deliveryId: 'n', workspaceId: h.workspace }, createdAt: h.now, retryLimit: 5, priority: 0 }, env);
  expect(response.status).toBe(503);
  expect(send).not.toHaveBeenCalled();
});

it.each(['E_SENDER_DOMAIN_NOT_CONFIGURED', 'E_EMAIL_SENDING_NOT_READY', 'E_RECIPIENT_PLAN_RESTRICTED', 'E_ACCOUNT_SUSPENDED', 'E_TOO_MANY_ATTACHMENTS', 'E_HEADERS_TOO_LARGE', 'E_HEADERS_TOO_MANY'])('reports %s as a refusal, not as maybe sent', async code => {
  send.mockRejectedValueOnce(Object.assign(new Error('no'), { code }));
  expect((await mail()).body.data.sendEmail.error).toBe('Cloudflare Email Service did not accept the message');
});

it('keeps an internal provider error uncertain', async () => {
  send.mockRejectedValueOnce(Object.assign(new Error('no'), { code: 'E_INTERNAL_SERVER_ERROR' }));
  expect((await mail()).body.data.sendEmail.error).toMatch(/may already have been sent/);
});

it.each([['sending', null], ['failed', 'OUTCOME_UNKNOWN  Error: Network connection lost']])('never resends an unresolved delivery (%s) silently, however old and under whatever operation id', async (status, lastError) => {
  await mail({ operationId: 'op-1' });
  h.db.prepare('UPDATE email_deliveries SET status=?,last_error=?,sent_at=NULL').run(status, lastError); age(60 * 24 * 30); send.mockClear();
  const at = (h.db.prepare('SELECT updated_at AS at FROM email_deliveries').get() as { at: string }).at.slice(0, 16).replace('T', ' ');
  for (const extra of [{}, { operationId: 'op-1' }, { operationId: 'op-2' }]) {
    const { sendEmail } = (await mail(extra)).body.data;
    expect(sendEmail).toMatchObject({ success: false, outcome: 'unknown', messageThreadId: rows()[0].id });
    expect(sendEmail.error).toContain(`the attempt at ${at} UTC has no known outcome`);
  }
  expect(send).not.toHaveBeenCalled(); expect(rows()).toHaveLength(1);
  expect((await mail({ subject: 'Another' })).body.data.sendEmail.success).toBe(true);
});

it('sends another copy once when the person confirms it under a new operation id', async () => {
  await mail({ operationId: 'op-1' }); h.db.prepare("UPDATE email_deliveries SET status='sending',sent_at=NULL").run(); age(60); send.mockClear();
  expect((await mail({ confirmPossibleDuplicate: true })).status).toBe(400);
  expect((await mail({ operationId: 'op-1', confirmPossibleDuplicate: true })).body.data.sendEmail.outcome).toBe('unknown');
  expect(send).not.toHaveBeenCalled();
  const copies = [await mail({ operationId: 'op-2', confirmPossibleDuplicate: true }), await mail({ operationId: 'op-2', confirmPossibleDuplicate: true })];
  expect(copies.map(copy => copy.body.data.sendEmail.outcome)).toEqual(['accepted', 'accepted']);
  expect(send).toHaveBeenCalledOnce();
  // The copy settles it: later the same email is an ordinary new one again.
  expect((await mail({ operationId: 'op-3' })).body.data.sendEmail.outcome).toBe('repeated');
  h.db.prepare("UPDATE email_deliveries SET created_at='2026-01-01T00:00:01.000Z',sent_at='2026-01-01T00:00:01.000Z' WHERE operation_id='op-2'").run();
  h.db.prepare("UPDATE email_deliveries SET created_at='2026-01-01T00:00:00.000Z' WHERE operation_id='op-1'").run();
  expect((await mail({ operationId: 'op-4' })).body.data.sendEmail.outcome).toBe('accepted');
});

it('still blocks when the confirmed copy itself was refused', async () => {
  await mail({ operationId: 'op-1' }); h.db.prepare("UPDATE email_deliveries SET status='sending',sent_at=NULL").run(); age(60); send.mockClear();
  send.mockRejectedValueOnce(Object.assign(new Error('no'), { code: 'E_RATE_LIMIT_EXCEEDED' }));
  expect((await mail({ operationId: 'op-2', confirmPossibleDuplicate: true })).status).toBe(503);
  expect((await mail({ operationId: 'op-3' })).body.data.sendEmail.outcome).toBe('unknown');
  expect((await mail({ operationId: 'op-2', confirmPossibleDuplicate: true })).body.data.sendEmail.outcome).toBe('accepted');
  expect(send).toHaveBeenCalledTimes(2);
});

it('resumes a delivery that never left the queue, and keeps counting it as sent now', async () => {
  failWrites = /status='sending'/;
  await mail({ operationId: 'op-1' }).catch(() => undefined);
  expect(rows()).toMatchObject([{ status: 'queued', attempts: 0 }]); expect(send).not.toHaveBeenCalled();
  failWrites = null; age(60 * 24);
  for (let attempt = 0; attempt < 2; attempt++) expect((await mail({ operationId: 'op-2' })).body.data.sendEmail).toMatchObject({ success: true, messageThreadId: rows()[0].id });
  expect((await mail()).body.data.sendEmail.outcome).toBe('repeated');
  expect(send).toHaveBeenCalledOnce(); expect(rows()).toMatchObject([{ status: 'sent' }]);
});

it.each(['E_RATE_LIMIT_EXCEEDED', 'E_SENDER_NOT_VERIFIED'])('retries a known refusal at once under the same operation id (%s)', async code => {
  send.mockRejectedValueOnce(Object.assign(new Error('no'), { code }));
  expect((await mail({ operationId: 'op-1' })).body.data.sendEmail.outcome).toBe('rejected');
  expect((await mail({ operationId: 'op-1' })).body.data.sendEmail.outcome).toBe('accepted');
  expect(rows()).toHaveLength(1);
});

const shipped = readFileSync(new URL('../frontend/assets/index-D6X3OEUa.js', import.meta.url), 'utf8');
const errorClasses = await import(/* @vite-ignore */ new URL('../frontend/assets/errors-CNNrflUJ.js', import.meta.url).href);
/** The bundle's own GraphQL client reading an answer: it throws on every status from 300 up. */
const parse = new Function('Fy', 'tH', `${/function mZe\(e,t\).*?(?=function vZe\()/s.exec(shipped)![0]};return gZe`)(errorClasses.a, errorClasses.i) as (response: Response, text: string) => { data: object };
/** Whether that client silently repeats a failed request, after about 3 s; it makes two requests at most. */
const retries = new Function('console', `return (${/attempts:\{max:2,retryIf:(\(T,R\)=>.*?!!T\))\}/s.exec(shipped)![1]})`).call({ isAuthenticationError: () => false, isPayloadTooLargeError: () => false }, { log: () => undefined }) as (error: unknown, operation: { getContext: () => object }) => boolean;
/** The composer's own send hook, cut out of the bundle and run against the real handler. `lose` drops an answer;
 * `instead` answers in the server's place. */
function composer() {
  const hook = /,(nativeEmailOps=.*?),ign=(\(\)=>\{const e=dn\(\).*?loading:n\}\}),NA=/s.exec(shipped)!;
  const page = { toasts: [] as { variant: string; children: string }[], stored: new Map<string, string>(), asked: [] as string[], answer: false, lose: false, blocked: false, inputs: [] as Record<string, unknown>[], instead: null as (() => Response) | null, entries: () => Object.keys(JSON.parse(page.stored.get('crm-email-operations') ?? '{}')).length };
  const open = () => { if (page.blocked) throw new Error('denied'); return page.stored; };
  const sessionStorage = { getItem: (key: string) => open().get(key) ?? null, setItem: (key: string, value: string) => { open().set(key, value); } };
  const request = async (variables: { input: Record<string, unknown> }) => { page.inputs.push(variables.input); const answer = page.instead ? page.instead() : await mail(variables.input).then(({ status, body }) => Response.json(body, { status })); if (page.lose) throw new Error('timeout'); return Object.freeze({ data: Object.freeze(parse(answer, await answer.text()).data) }); };
  const mutate = ({ variables, context = {} }: { variables: { input: Record<string, unknown> }; context?: object }) => request(variables).catch(error => { if (retries(error, { getContext: () => context })) return request(variables); throw error; });
  // Calling it again is a reload: only what is in storage survives.
  const load = () => new Function('dn', 'Mt', 'rgn', 'Zt', 'p', 'w', 'V6e', 'sessionStorage', 'window', `const ${hook[1]};return (${hook[2]})()`)(
    () => ({ refetchQueries: async () => undefined }), () => [mutate, { loading: false }], null, () => ({ enqueueToast: (toast: never) => page.toasts.push(toast) }), { useCallback: (callback: unknown) => callback }, { _: ({ id }: { id: string }) => id }, null, sessionStorage, { confirm: (text: string) => { page.asked.push(text); return page.answer; } }).sendEmail as (input: Record<string, unknown>) => Promise<{ success: boolean }>;
  return { page, load };
}
const composed = { to: 'client@example.test', subject: 'Estimate', body: '<p>Secret text</p>' };

it('makes the shipped composer show that a repeat was not sent, and when the first one was', async () => {
  const { page, load } = composer(), sendEmail = load();
  expect((await sendEmail(composed)).success).toBe(true);
  h.db.prepare("UPDATE email_deliveries SET sent_at='2099-12-13T09:41:07.000Z'").run();
  expect((await sendEmail(composed)).success).toBe(false);
  expect(page.toasts.map(toast => toast.variant)).toEqual(['success', 'error']);
  expect(page.toasts[1].children).toMatch(/already sent at 2099-12-13 09:41 UTC, so it was not sent again/);
  expect(page.entries()).toBe(0); expect(page.asked).toEqual([]);
  expect(send).toHaveBeenCalledOnce();
});

it('lets the shipped composer retry after a lost answer and a reload, even a day later, without a second copy', async () => {
  const { page, load } = composer();
  const composed = { to: 'client@example.test', cc: 'hidden@example.test', subject: 'Estimate', body: '<p>Secret text</p>' };
  page.lose = true; expect((await load()(composed)).success).toBe(false); page.lose = false;
  expect(page.toasts[0].children).toMatch(/^No clear answer came back, so this email may already have been sent\. Press Send again/);
  // Of the email only the To address is kept.
  expect(Object.values(JSON.parse(page.stored.get('crm-email-operations')!))).toEqual([{ id: page.inputs[0].operationId, at: expect.any(Number), open: 1, to: 'client@example.test' }]);
  expect([...page.stored.values()].join()).not.toMatch(/Estimate|Secret|hidden/);
  age(60 * 24);
  expect((await load()(composed)).success).toBe(true);
  expect(page.inputs[1].operationId).toBe(page.inputs[0].operationId);
  expect(send).toHaveBeenCalledOnce(); expect(page.entries()).toBe(0);
  await load()({ ...composed, subject: 'Other' });
  expect(page.inputs[2].operationId).not.toBe(page.inputs[0].operationId);
});

it('gives the composer a deliberate way to send another copy after an unknown outcome', async () => {
  const { page, load } = composer();
  send.mockRejectedValueOnce(new Error('Network connection lost'));
  await load()(composed);
  expect(page.asked).toEqual([]);
  expect(page.toasts[0].children).toMatch(/has no known outcome.*To send another copy anyway, press Send again\.$/);
  expect((await load()(composed)).success).toBe(false); // asked, and the person says no
  expect(page.asked).toHaveLength(1); expect(send).toHaveBeenCalledOnce();
  page.answer = true; page.lose = true; // the person says yes, and the answers of that press are lost
  expect((await load()(composed)).success).toBe(false); expect(send).toHaveBeenCalledOnce();
  page.lose = false;
  expect((await load()(composed)).success).toBe(true);
  expect(page.asked).toHaveLength(2); expect(send).toHaveBeenCalledTimes(2);
  expect(page.inputs.at(-1)).toMatchObject({ confirmPossibleDuplicate: true });
  expect(page.entries()).toBe(0);
});

it('does not ask in the composer once the first send turns out to have been recorded', async () => {
  const { page, load } = composer();
  send.mockRejectedValueOnce(new Error('Network connection lost')); await load()(composed);
  h.db.prepare("UPDATE email_deliveries SET status='sent',sent_at=updated_at").run();
  expect((await load()(composed)).success).toBe(true);
  expect(page.asked).toEqual([]); expect(send).toHaveBeenCalledOnce();
});

it('patches the composer once and refuses a bundle it does not know', () => {
  expect(nameComposerSends(shipped)).toBe(shipped); // shipped already patched
  expect(() => nameComposerSends('different upstream bundle')).toThrow('email composer anchor');
  expect(() => nameComposerSends(shipped.replace('"crm-email-operations"', '"other"'))).toThrow('another version');
});

it('keeps the operations of several drafts apart, also when their answers overlap', async () => {
  const { page, load } = composer(), sendEmail = load(), other = { ...composed, subject: 'Other' };
  const copies = (subject: string) => send.mock.calls.filter(([message]) => message.subject === subject).length;
  page.lose = true; await sendEmail(composed); page.lose = false;
  await sendEmail(other); age(11);
  expect((await sendEmail(composed)).success).toBe(true);
  expect([copies('Estimate'), copies('Other')]).toEqual([1, 1]); expect(page.entries()).toBe(0);
  // The first draft is answered while the second one's answer is lost.
  age(60); const answered = sendEmail(composed); page.lose = true; await Promise.all([answered, sendEmail(other)]); page.lose = false;
  const before = copies('Other'); age(11); await load()(other);
  expect(copies('Other')).toBe(before);
});

it('asks and keeps its operation within the page when the browser blocks storage', async () => {
  const { page, load } = composer(), sendEmail = load(); page.blocked = true;
  page.lose = true; await sendEmail(composed); page.lose = false; age(11);
  expect((await sendEmail(composed)).success).toBe(true); expect(send).toHaveBeenCalledOnce();
  send.mockRejectedValueOnce(new Error('Network connection lost')); const other = { ...composed, subject: 'Other' };
  await sendEmail(other); await sendEmail(other);
  expect(page.asked).toHaveLength(1);
});

it('never forgets an unanswered email to make room: it stops and says so', async () => {
  const { page, load } = composer(), sendEmail = load();
  send.mockRejectedValue(Object.assign(new Error('no'), { code: 'E_RATE_LIMIT_EXCEEDED' }));
  await sendEmail({ ...composed, subject: 'Refused' }); send.mockReset().mockResolvedValue({ messageId: 'm' });
  page.lose = true; for (let index = 0; index < 50; index++) await sendEmail({ ...composed, subject: `Lost ${index}` });
  page.lose = false; expect(page.entries()).toBe(50); const calls = send.mock.calls.length;
  expect((await sendEmail({ ...composed, subject: 'One more' })).success).toBe(false);
  expect(page.toasts.at(-1)!.children).toContain('Not sent: 50 emails'); expect(send).toHaveBeenCalledTimes(calls);
  expect(page.asked).toHaveLength(1); expect(page.entries()).toBe(50);
  age(11); expect((await sendEmail({ ...composed, subject: 'Lost 0' })).success).toBe(true); expect(send).toHaveBeenCalledTimes(calls);
  expect((await sendEmail({ ...composed, subject: 'One more' })).success).toBe(true);
});

it('lets a person with 50 unanswered emails send a new one after a question, and gives up only the oldest', async () => {
  const { page, load } = composer(), sendEmail = load();
  page.lose = true; for (let index = 0; index < 50; index++) await sendEmail({ ...composed, subject: `Lost ${index}` }); page.lose = false;
  const oldest = page.inputs[0].operationId, second = page.inputs[1].operationId, stored = () => [...page.stored.values()].join();
  page.answer = true; page.lose = true;
  expect((await sendEmail({ ...composed, subject: 'One more' })).success).toBe(false); page.lose = false;
  expect(page.asked[0]).toMatch(/^50 emails .* may or may not have been sent\.\n\nSend this email now\? The CRM then forgets the oldest of them, to client@example\.test, first tried .*\d.*: check with its recipient/);
  expect(page.entries()).toBe(50); expect(stored()).not.toContain(oldest); expect(stored()).toContain(second);
  expect((await sendEmail({ ...composed, subject: 'One more' })).success).toBe(true); expect(page.asked).toHaveLength(1);
  expect(send.mock.calls.filter(([message]) => message.subject === 'One more')).toHaveLength(1);
});

it('names the oldest unanswered email by its address and time, or by its time alone for an entry without an address', async () => {
  const at = Date.UTC(2026, 10, 3, 9, 41);
  for (const [entry, named] of [[{ to: 'first@example.test' }, ', to first@example.test, first tried '], [{}, ' the oldest of them, first tried ']] as const) {
    const { page, load } = composer();
    page.stored.set('crm-email-operations', JSON.stringify(Object.fromEntries(Array.from({ length: 50 }, (_, index) => [`h${index}`, { id: `op-${index}`, at: at + (index === 7 ? 0 : index + 1) * 60_000, open: 1, ...entry }]))));
    page.answer = true; expect((await load()({ ...composed, subject: JSON.stringify(entry) })).success).toBe(true);
    expect(page.asked[0]).toContain(`${named}${new Date(at).toLocaleString()}: check`);
    expect(page.stored.get('crm-email-operations')).not.toContain('"op-7"'); expect(page.entries()).toBe(49);
  }
});

it.each([['a 403', () => new Response('denied', { status: 403 })], ['our own 429', () => Response.json({ errors: [{ message: 'email rate limit exceeded', extensions: { outcome: 'rejected' } }] }, { status: 429 })]])('does not let a silent retry answered with %s hide that the first answer was lost', async (_label, refusal) => {
  const { page, load } = composer(); let requests = 0;
  send.mockImplementationOnce(async () => { page.instead = () => { requests++; page.lose = false; return refusal(); }; return { messageId: 'm' }; });
  page.lose = true; await load()(composed); page.instead = null; page.lose = false;
  expect(requests).toBe(0); expect(page.toasts[0].children).toMatch(/may already have been sent/);
  age(11); for (let index = 0; index < 50; index++) await load()({ ...composed, subject: `Other ${index}` });
  expect((await load()(composed)).success).toBe(true);
  expect(page.inputs.at(-1)!.operationId).toBe(page.inputs[0].operationId);
  expect(send.mock.calls.filter(([message]) => message.subject === 'Estimate')).toHaveLength(1);
});

it.each<[string, string, () => void, Record<string, unknown>]>([
  ['by the provider for good', 'Cloudflare Email Service did not accept the message', () => { send.mockRejectedValue(Object.assign(new Error('no'), { code: 'E_SENDER_NOT_VERIFIED' })); }, {}],
  ['by the provider for now', 'Cloudflare Email Service did not accept the message', () => { send.mockRejectedValue(Object.assign(new Error('no'), { code: 'E_RATE_LIMIT_EXCEEDED' })); }, {}],
  ['for an invalid recipient', 'Not sent: valid recipients are required (maximum 50)', () => undefined, { to: 'nobody' }],
  ['for the sender', 'Not sent: sender is not authorized', () => undefined, { fromHandle: 'other@example.test' }],
  ['by our own rate limit', 'Not sent: email rate limit exceeded', () => { env.OPS_RATE_LIMITER = { limit: async () => ({ success: false }) } as never; }, {}],
  ['for attachments', 'Not sent: this CRM cannot send attachments yet. Remove the file, or put a link to it in the message', () => undefined, { files: [{ id: 'f' }] }],
])('does not lock the composer after 50 emails refused %s, and shows the reason', async (_label, reason, refuse, extra) => {
  const { page, load } = composer(), sendEmail = load(); refuse();
  for (let index = 0; index < 51; index++) expect((await sendEmail({ ...composed, ...extra, subject: `Refused ${index}` })).success).toBe(false);
  expect(page.toasts.at(-1)!.children).toBe(reason);
  send.mockReset().mockResolvedValue({ messageId: 'm' }); delete env.OPS_RATE_LIMITER;
  expect((await sendEmail(composed)).success).toBe(true); expect(page.asked).toEqual([]);
});

it.each<[string, () => Response, boolean]>([
  ['a bare 503', () => new Response('upstream', { status: 503 }), true],
  ['a 503 with another error', () => Response.json({ errors: [{ message: 'unavailable' }] }, { status: 503 }), true],
  ['a 429 that is not ours', () => new Response('slow down', { status: 429 }), true],
  ['a 400 that is not ours', () => Response.json({ errors: [{ message: 'bad' }] }, { status: 400 }), true],
  ['an unreadable 200', () => new Response('<html>'), true],
  ['a 403 from the edge', () => new Response('denied', { status: 403 }), false],
])('keeps %s unresolved unless it proves that nothing was sent', async (_label, instead, unresolved) => {
  const { page, load } = composer(), sendEmail = load(); page.instead = instead;
  for (let index = 0; index < 51; index++) await sendEmail({ ...composed, subject: `Unclear ${index}` });
  expect(page.asked).toHaveLength(unresolved ? 1 : 0); expect(page.entries()).toBe(50);
});

it('does not take a later refusal as the answer to an earlier attempt that was lost', async () => {
  const { page, load } = composer();
  page.lose = true; await load()(composed); page.lose = false;
  env.OPS_RATE_LIMITER = { limit: async () => ({ success: false }) } as never;
  for (const sendEmail of [load(), load()]) expect((await sendEmail(composed)).success).toBe(false);
  for (let index = 0; index < 60; index++) await load()({ ...composed, subject: `Refused ${index}` });
  delete env.OPS_RATE_LIMITER; age(60 * 24);
  expect((await load()(composed)).success).toBe(true);
  expect(page.inputs.at(-1)!.operationId).toBe(page.inputs[0].operationId); expect(send).toHaveBeenCalledOnce();
});

it('does not send a late retry of an email that was answered as already sent', async () => {
  await mail({ operationId: 'x' });
  const first = (await mail({ operationId: 'y' })).body.data.sendEmail;
  expect(first.outcome).toBe('repeated'); age(11);
  const late = (await mail({ operationId: 'y' })).body.data.sendEmail;
  expect(late).toMatchObject({ success: false, outcome: 'repeated', messageThreadId: first.messageThreadId });
  expect(send).toHaveBeenCalledOnce();
  expect((await mail({ operationId: 'y', subject: 'Changed' })).status).toBe(409);
});

it.each(['y', 'z'])('still sends the deliberate copy a person confirmed after that answer, once (%s)', async operationId => {
  await mail({ operationId: 'x' }); await mail({ operationId: 'y' });
  for (let attempt = 0; attempt < 2; attempt++) { expect((await mail({ operationId, confirmPossibleDuplicate: true })).body.data.sendEmail).toMatchObject({ outcome: 'accepted', success: true }); age(11); }
  expect((await mail({ operationId })).body.data.sendEmail.outcome).toBe('accepted');
  expect(send).toHaveBeenCalledTimes(2); expect(rows()).toHaveLength(2);
});

it('lets the composer send the same email again later although the first repeat was blocked', async () => {
  const { page, load } = composer(), sendEmail = load();
  await sendEmail(composed); expect((await sendEmail(composed)).success).toBe(false); age(11);
  expect((await sendEmail(composed)).success).toBe(true);
  expect(send).toHaveBeenCalledTimes(2); expect(page.entries()).toBe(0);
});

it('answers every operation that met an unresolved delivery with that delivery, also later', async () => {
  failWrites = /status='sending'/; await mail({ operationId: 'x' }).catch(() => undefined); failWrites = null;
  for (const operationId of ['y', 'y', 'x']) { expect((await mail({ operationId })).body.data.sendEmail).toMatchObject({ outcome: 'accepted', messageThreadId: rows()[0].id }); age(11); }
  expect(send).toHaveBeenCalledOnce();
  h.db.prepare("UPDATE email_deliveries SET status='sending',sent_at=NULL").run();
  expect((await mail({ operationId: 'z' })).body.data.sendEmail.outcome).toBe('unknown');
  h.db.prepare("UPDATE email_deliveries SET status='sent',sent_at='2026-01-01T00:00:00.000Z'").run();
  expect((await mail({ operationId: 'z' })).body.data.sendEmail.outcome).toBe('accepted');
  expect(send).toHaveBeenCalledOnce(); expect(rows()).toHaveLength(1);
  expect((await mail({ operationId: 'z', subject: 'Changed' })).status).toBe(409);
});
