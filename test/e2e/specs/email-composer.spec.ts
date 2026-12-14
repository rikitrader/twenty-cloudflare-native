// The email composer's "at most once" promise, through the real side panel. Nothing leaves the machine: the
// send_email binding in wrangler.e2e.jsonc is local, and every address is @example.invalid.
import type { Page, Route } from '@playwright/test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { STATE_DIR } from '../support/env';
import { expect, settle, test, type Seed } from '../support/fixtures';

const STORE = 'crm-email-operations';
const LOST = 'No clear answer came back, so this email may already have been sent. Press Send again here to check: the same email is not sent twice.';
const ACCOUNT = 'composer-e2e-account';

function db<T>(work: (db: DatabaseSync) => T): T {
  const dir = join(STATE_DIR, 'wrangler/v3/d1/miniflare-D1DatabaseObject');
  for (const file of readdirSync(dir).filter(name => name.endsWith('.sqlite') && name !== 'metadata.sqlite')) {
    const found = new DatabaseSync(join(dir, file));
    try {
      found.exec('PRAGMA busy_timeout=5000');
      if (found.prepare('SELECT 1 FROM workspace_members LIMIT 1').get()) return work(found);
    } finally { found.close(); }
  }
  throw new Error('local CRM database not found');
}
const deliveries = (subject: string) => db(d => d.prepare('SELECT id, status FROM email_deliveries WHERE subject=? ORDER BY created_at').all(subject)) as { id: string; status: string }[];
/** Messages the local send_email stand-in was really handed. */
const handedOver = (subject: string) => readFileSync(join(STATE_DIR, 'wrangler-dev.log'), 'utf8').split(`Subject: ${subject}\n`).length - 1;

const delivered = (subject: string, part: 'Text' | 'HTML') => {
  const [, message] = readFileSync(join(STATE_DIR, 'wrangler-dev.log'), 'utf8').split(`Subject: ${subject}\n`);
  return readFileSync(new RegExp(`^${part}: (.+)$`, 'm').exec(message)![1], 'utf8');
};

type Next = 'pass' | 'lose' | 'bare403' | 'wrongSender';

async function open(page: Page, seed: Seed) {
  const net = { sends: 0, next: 'pass' as Next, dialogs: [] as string[], answer: true };
  page.on('dialog', dialog => { net.dialogs.push(dialog.message()); void (net.answer ? dialog.accept() : dialog.dismiss()); });
  await page.route(url => ['/graphql', '/metadata'].includes(url.pathname), async (route: Route) => {
    const body = route.request().postData() ?? '';
    const operation = /"operationName":"(\w+)"/.exec(body)?.[1] ?? '';
    if (operation === 'SendEmail') {
      net.sends += 1;
      const next = net.next;
      net.next = 'pass';
      if (next === 'lose') { await route.fetch(); return route.abort('connectionreset'); }
      if (next === 'bare403') return route.fulfill({ status: 403, contentType: 'text/html', body: '<h1>Forbidden</h1>' });
      if (next === 'wrongSender') {
        const changed = JSON.parse(body);
        changed.variables.input.fromHandle = 'someone-else@example.invalid';
        return route.continue({ postData: JSON.stringify(changed) });
      }
      return route.continue();
    }
    return route.fallback();
  });
  await page.goto(`/object/person/${seed.personId}`);
  await settle(page, 2500);
  return net;
}

const sendButton = (page: Page) => page.getByRole('button', { name: /^Send/ });
const toast = (page: Page, text: string) => page.getByRole('region', { name: 'Notifications' }).getByText(text, { exact: true }).last();

async function compose(page: Page, to: string, subject: string, body = 'Made-up test message.') {
  await page.getByRole('button', { name: /Compose email/ }).first().click();
  await expect(page.getByRole('textbox', { name: 'Subject' })).toBeVisible();
  await page.getByRole('combobox', { name: 'To' }).fill(to);
  await page.keyboard.press('Enter');
  await page.getByRole('textbox', { name: 'Subject' }).fill(subject);
  await page.locator('.ProseMirror[contenteditable=true]').last().click();
  await page.keyboard.type(body);
  await page.waitForTimeout(700);
}

async function send(page: Page, net: { sends: number }, requests = 1) {
  const before = net.sends;
  await expect(sendButton(page)).toBeEnabled();
  await sendButton(page).click();
  if (requests) await expect.poll(() => net.sends).toBeGreaterThan(before);
  // Longer than the client's own retry delay (up to 3 s), so a hidden second request would be counted.
  await page.waitForTimeout(4000);
  expect(net.sends - before).toBe(requests);
}
const closed = (page: Page) => expect(page.getByRole('textbox', { name: 'Subject' })).toHaveCount(0);

test.beforeAll(() => db(d => {
  const owner = d.prepare('SELECT workspace_id AS w, identity_subject AS s FROM workspace_members LIMIT 1').get() as { w: string; s: string };
  const now = new Date().toISOString();
  d.prepare("INSERT OR IGNORE INTO integration_accounts (id,workspace_id,account_type,name,created_at,updated_at) VALUES (?,?,'google','Made-up account',?,?)").run(ACCOUNT, owner.w, now, now);
  d.prepare('INSERT OR IGNORE INTO integration_account_owners (account_id,workspace_id,identity_subject,created_at) VALUES (?,?,?,?)').run(ACCOUNT, owner.w, owner.s, now);
  d.prepare("INSERT OR IGNORE INTO integration_credentials (account_id,workspace_id,provider,encrypted_tokens,token_iv,created_at,updated_at) VALUES (?,?,'google','none','none',?,?)").run(ACCOUNT, owner.w, now, now);
}));

// Other specs expect a workspace without connected accounts.
test.afterAll(() => db(d => {
  for (const [table, column] of [['integration_credentials', 'account_id'], ['integration_account_owners', 'account_id'], ['integration_accounts', 'id']]) d.prepare(`DELETE FROM ${table} WHERE ${column}=?`).run(ACCOUNT);
}));

test('composer 1 sends once', async ({ page, seed, shot }) => {
  const net = await open(page, seed);
  await compose(page, 'one@example.invalid', 'Step one');
  await page.keyboard.press('Enter');
  await page.keyboard.press('ControlOrMeta+b');
  await page.keyboard.type('R&D <b> price');
  await page.waitForTimeout(700);
  await shot('filled');
  await sendButton(page).click();
  await expect(toast(page, 'Email sent successfully')).toBeVisible();
  await shot('sent');
  await closed(page);
  await page.waitForTimeout(4000);
  expect(net.sends).toBe(1);
  expect(deliveries('Step one').map(row => row.status)).toEqual(['sent']);
  expect(handedOver('Step one')).toBe(1);
  // What the recipient reads: the words, never the editor's own format.
  expect(delivered('Step one', 'Text')).toContain('Made-up test message.\nR&D <b> price');
  expect(delivered('Step one', 'HTML')).toContain('<p>Made-up test message.</p><p><strong>R&#38;D &#60;b&#62; price</strong></p>');
  expect(delivered('Step one', 'HTML')).not.toContain('schemaVersion');
});

test('composer 2 lost answer', async ({ page, seed, shot }) => {
  const net = await open(page, seed);
  await compose(page, 'two@example.invalid', 'Step two');
  net.next = 'lose';
  await send(page, net);
  await expect(toast(page, LOST)).toBeVisible();
  await shot('may-already-have-been-sent');
  expect(deliveries('Step two')).toHaveLength(1);
  await send(page, net);
  await shot('after-send-again');
  expect(deliveries('Step two').map(row => row.status)).toEqual(['sent']);
  expect(handedOver('Step two')).toBe(1);
  await closed(page);
});

test('composer 3 lost A then B then A', async ({ page, seed, shot }) => {
  const net = await open(page, seed);
  await compose(page, 'three@example.invalid', 'Step three A');
  net.next = 'lose';
  await send(page, net);
  await expect(toast(page, LOST)).toBeVisible();
  await page.getByRole('textbox', { name: 'Subject' }).fill('Step three B');
  await page.waitForTimeout(500);
  await send(page, net);
  await closed(page);
  await shot('b-sent');
  await compose(page, 'three@example.invalid', 'Step three A');
  await send(page, net);
  await shot('a-again');
  await closed(page);
  for (const subject of ['Step three A', 'Step three B']) {
    expect(deliveries(subject).map(row => row.status)).toEqual(['sent']);
    expect(handedOver(subject)).toBe(1);
  }
});

test('composer 4 refused then corrected', async ({ page, seed, shot }) => {
  const net = await open(page, seed);
  await compose(page, 'not-an-address', 'Step four');
  await expect(sendButton(page)).toBeDisabled();
  await shot('invalid-address-send-disabled');
  await page.getByRole('button', { name: 'Discard' }).click();

  await compose(page, 'four@example.invalid', '');
  await send(page, net);
  await expect(toast(page, 'Not sent: subject and body are required')).toBeVisible();
  await shot('server-reason-no-subject');
  await page.getByRole('textbox', { name: 'Subject' }).fill('Step four');
  await page.waitForTimeout(500);

  net.next = 'wrongSender';
  await send(page, net);
  await expect(toast(page, 'Not sent: sender is not authorized')).toBeVisible();
  await shot('server-reason-403');

  net.next = 'bare403';
  await send(page, net);
  await expect(toast(page, 'Failed to send email')).toBeVisible();
  await shot('bare-403');
  expect(deliveries('Step four')).toHaveLength(0);

  await send(page, net);
  await closed(page);
  await shot('corrected-sent');
  expect(deliveries('Step four').map(row => row.status)).toEqual(['sent']);
  expect(handedOver('Step four')).toBe(1);
});

test('composer 5 fifty unresolved', async ({ page, seed, shot }) => {
  const net = await open(page, seed);
  const oldest = Date.now() - 3 * 3_600_000;
  const when = await page.evaluate(({ key, at }) => {
    const all = Object.fromEntries(Array.from({ length: 50 }, (_, n) => [`made-up-${n}`, { id: crypto.randomUUID(), at: at + n * 1000, open: 1, to: n ? `later-${n}@example.invalid` : 'oldest@example.invalid' }]));
    sessionStorage.setItem(key, JSON.stringify(all));
    return new Date(at).toLocaleString();
  }, { key: STORE, at: oldest });
  const kept = () => page.evaluate(key => Object.keys(JSON.parse(sessionStorage.getItem(key) ?? '{}')), STORE);

  await compose(page, 'five@example.invalid', 'Step five');
  net.answer = false;
  await send(page, net, 0);
  expect(net.dialogs).toHaveLength(1);
  expect(net.dialogs[0]).toContain(`The CRM then forgets the oldest of them, to oldest@example.invalid, first tried ${when}`);
  await expect(toast(page, 'Not sent: 50 emails from this tab never got a clear answer. Press Send again and confirm to send this one anyway.')).toBeVisible();
  await shot('answered-no');
  expect(await kept()).toHaveLength(50);
  expect(await kept()).toContain('made-up-0');
  expect(deliveries('Step five')).toHaveLength(0);

  net.answer = true;
  await send(page, net);
  expect(net.dialogs).toHaveLength(2);
  await closed(page);
  await shot('answered-yes');
  expect(await kept()).toHaveLength(49);
  expect(await kept()).not.toContain('made-up-0');
  expect(deliveries('Step five').map(row => row.status)).toEqual(['sent']);
  expect(handedOver('Step five')).toBe(1);
});

test('composer 6 second copy on purpose', async ({ page, seed, shot }) => {
  const net = await open(page, seed);
  await compose(page, 'six@example.invalid', 'Step six');
  net.next = 'lose';
  await send(page, net);
  // As if the Worker had stopped between handing the email over and writing that down.
  db(d => d.prepare("UPDATE email_deliveries SET status='sending', sent_at=NULL WHERE subject='Step six'").run());
  await send(page, net);
  await expect(page.getByRole('region', { name: 'Notifications' }).getByText(/To send another copy anyway, press Send again\.$/).last()).toBeVisible();
  await shot('outcome-unknown');
  expect(net.dialogs).toHaveLength(0);

  net.answer = false;
  await send(page, net);
  expect(net.dialogs).toHaveLength(1);
  expect(net.dialogs[0]).toMatch(/Send another copy anyway\?$/);
  expect(deliveries('Step six')).toHaveLength(1);
  console.log(`dialog: ${net.dialogs[0]}`);

  net.answer = true;
  await send(page, net, 2); // the check, then the confirmed copy
  await closed(page);
  await shot('second-copy-sent');
  expect(deliveries('Step six').map(row => row.status)).toEqual(['sending', 'sent']);
  expect(handedOver('Step six')).toBe(2);
});
