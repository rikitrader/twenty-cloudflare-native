import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ComposerError, composerHtml, emailText } from '../src/composer-document';
import { handleGraphql } from '../src/graphql-compat';
import type { Env } from '../src/types';
import { crmHarness } from './helpers/crm-harness';

const text = (value: string, ...marks: object[]) => ({ type: 'text', text: value, ...(marks.length ? { marks } : {}) });
const p = (...content: object[]) => ({ type: 'paragraph', ...(content.length ? { content } : {}) });
/** Serialized exactly as the bundled composer does it. */
const doc = (...content: object[]) => JSON.stringify({ type: 'doc', content, attrs: { schemaVersion: 1 } });

describe('composer document', () => {
  it('becomes the HTML and text a person would expect', () => {
    const html = composerHtml(doc(
      { type: 'heading', attrs: { level: 2 }, content: [text('Estimate')] },
      p(text('Hi '), text('Pat', { type: 'bold' }, { type: 'italic' }), text(' & co'), { type: 'hardBreak' }, text('1 < 2')),
      p(),
      { type: 'bulletList', content: [{ type: 'listItem', content: [p(text('Roof'))] }, { type: 'listItem', content: [p(text('Gutters'))] }] },
      p(text('see ', { type: 'underline' }), text('the plan', { type: 'link', attrs: { href: 'https://example.test/?a=1&b="2"' } })),
    ));
    expect(html).toBe('<h2>Estimate</h2><p>Hi <em><strong>Pat</strong></em> &#38; co<br>1 &#60; 2</p><p><br></p><ul><li><p>Roof</p></li><li><p>Gutters</p></li></ul><p><u>see </u><a href="https://example.test/?a=1&#38;b=&#34;2&#34;">the plan</a></p>');
    expect(emailText(html)).toBe('Estimate\nHi Pat & co\n1 < 2\n\n- Roof\n- Gutters\nsee the plan (https://example.test/?a=1&b="2")');
  });
  it('keeps list numbers, checklists and table cells readable in plain text', () => {
    const item = (type: string, value: string, attrs?: object, ...more: object[]) => ({ type, attrs, content: [p(text(value)), ...more] });
    const html = composerHtml(doc(
      { type: 'orderedList', attrs: { start: 3 }, content: [item('listItem', 'Three', undefined, { type: 'bulletList', content: [item('listItem', 'inside')] }), item('listItem', 'Four')] },
      { type: 'taskList', content: [item('taskItem', 'Done', { checked: true }), item('taskItem', 'Open', { checked: false })] },
    ));
    expect(html).toContain('<ul><li><p>☑ Done</p></li><li><p>☐ Open</p></li></ul>');
    expect(emailText(html)).toBe('3. Three\n\n- inside\n\n4. Four\n- ☑ Done\n- ☐ Open');
    expect(emailText('<table><tr><td>Total</td><td>$500</td></tr></table>')).toBe('Total $500');
  });
  it('never lets typed text or a link act as code', () => {
    expect(composerHtml(doc(p(text('<img src=x onerror=alert(1)>'))))).toBe('<p>&#60;img src=x onerror=alert(1)&#62;</p>');
    for (const href of ['javascript:alert(1)', ' JavaScript:alert(1)', 'data:text/html,x', '/objects/people', '']) expect(() => composerHtml(doc(p(text('go', { type: 'link', attrs: { href } }))))).toThrow(/does not work in an email/);
  });
  it('refuses what the recipient would not get, and treats a blank message as blank', () => {
    expect(() => composerHtml(doc({ type: 'image', attrs: { src: '/api/crm/files/1' } }))).toThrow(/cannot send pictures yet/);
    expect(() => composerHtml(doc(p({ type: 'mentionTag' })))).toThrow(ComposerError);
    let deep: object = p(text('x')); for (let i = 0; i < 60; i++) deep = { type: 'blockquote', content: [deep] };
    expect(() => composerHtml(doc(deep))).toThrow(ComposerError);
    for (const type of ['constructor', '__proto__']) expect(() => composerHtml(doc({ type }))).toThrow(ComposerError);
    expect(() => composerHtml(doc(p(text('"'.repeat(400_000)))))).toThrow(/too long/);
    for (const blank of [doc(), doc({ type: 'bulletList', content: [{ type: 'listItem', content: [p()] }] }), doc(p()), doc(p(text('   ')), p())]) expect(composerHtml(blank)).toBe('');
  });
  it("leaves an API caller's own HTML alone", () => {
    for (const body of ['<p>Hello</p>', 'plain', '[1]', '{"a":1}', '5']) expect(composerHtml(body)).toBe(body);
  });
});

describe('sending a composed message', () => {
  const send = vi.fn();
  let h: ReturnType<typeof crmHarness>;
  beforeEach(() => { send.mockReset().mockResolvedValue({ messageId: 'provider-1' }); h = crmHarness({ CRM_EMAIL: { send }, CRM_EMAIL_FROM: 'crm@example.test' } as unknown as Partial<Env>); });
  afterEach(() => h.db.close());
  const mail = async (body: string, operationId?: string) => {
    const response = (await handleGraphql(new Request('https://crm.example.test/graphql', { method: 'POST', headers: h.headers(), body: JSON.stringify({ operationName: 'SendEmail', query: 'mutation SendEmail($input: SendEmailInput!) { sendEmail(input: $input) { success } }', variables: { input: { to: 'client@example.test', subject: 'Estimate', body, fromHandle: 'crm@example.test', operationId } } }) }), h.env))!;
    return { status: response.status, body: await response.json() as any };
  };
  it('delivers the words, not the editor format, and a repeat is still recognised', async () => {
    const body = doc(p(text('Hello Pat')), p(text("It's ready")));
    expect((await mail(body, 'op-1')).body.data.sendEmail.success).toBe(true);
    expect(send.mock.calls[0][0]).toMatchObject({ text: "Hello Pat\nIt's ready" });
    expect(send.mock.calls[0][0].html).toContain('<p>Hello Pat</p>');
    expect(JSON.stringify(send.mock.calls[0][0])).not.toMatch(/schemaVersion|paragraph/);
    await mail(body, 'op-1');
    expect(send).toHaveBeenCalledTimes(1);
  });
  it('sends nothing for a blank message, a picture or an oversized one', async () => {
    for (const body of [doc(p()), doc({ type: 'image', attrs: { src: '/x' } }), 'x'.repeat(500_001)]) {
      const { status, body: answer } = await mail(body);
      expect(status).toBe(400);
      expect(answer.errors[0].extensions.outcome).toBe('rejected');
    }
    expect(send).not.toHaveBeenCalled();
    expect(h.db.prepare('SELECT COUNT(*) AS n FROM email_deliveries').get()).toEqual({ n: 0 });
  });
  it('keeps line breaks in a name out of the reply address', async () => {
    h.db.prepare("INSERT INTO voter_profiles (workspace_id,identity_subject,display_name,created_at,updated_at) VALUES (?,'user:owner',?,?,?)").run(h.workspace, 'Pat\r\nBcc: x@example.test', h.now, h.now);
    await mail(doc(p(text('Hi'))));
    expect(send.mock.calls[0][0].replyTo.name).toBe('Pat Bcc: x@example.test');
  });
});
