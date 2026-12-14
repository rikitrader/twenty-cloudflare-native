import { test as base, expect, type Page, type TestInfo } from '@playwright/test';
import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { SHOTS_DIR, STATE_DIR } from './env';

export type GqlFailure = { operationName: string; endpoint: string; status: number; message: string; at: string };
export type Diagnostics = { consoleErrors: { text: string; url: string; at: string }[]; graphqlFailures: GqlFailure[]; screenshots: string[] };
export type Seed = {
  companyId: string; personId: string; opportunityId: string; taskId: string; noteId: string;
  duplicatePersonIds: string[]; links: Record<string, string>; seedWarnings: string[];
};

const GRAPHQL_PATHS = new Set(['/graphql', '/metadata']);

function operationNameOf(postData: string | null): string {
  if (!postData) return '(none)';
  try {
    const body = JSON.parse(postData);
    const items = Array.isArray(body) ? body : [body];
    return items.map(item => item.operationName ?? item.query?.match(/(?:query|mutation|subscription)\s+(\w+)/)?.[1] ?? '(anonymous)').join(',');
  } catch {
    // multipart uploads carry the operation in an `operations` part.
    return postData.match(/"operationName"\s*:\s*"(\w+)"/)?.[1] ?? '(unparsed)';
  }
}

export const test = base.extend<{ diag: Diagnostics; seed: Seed; shot: (step: string) => Promise<void> }>({
  diag: [async ({ page }, use, testInfo) => {
    const diag: Diagnostics = { consoleErrors: [], graphqlFailures: [], screenshots: [] };
    const at = () => page.url();
    page.on('console', message => {
      if (message.type() === 'error') diag.consoleErrors.push({ text: message.text().slice(0, 600), url: message.location()?.url ?? '', at: at() });
    });
    page.on('pageerror', error => diag.consoleErrors.push({ text: `pageerror: ${error.message}`.slice(0, 600), url: '', at: at() }));
    page.on('response', async response => {
      const url = new URL(response.url());
      if (!GRAPHQL_PATHS.has(url.pathname) || response.request().method() !== 'POST') return;
      const operationName = operationNameOf(response.request().postData());
      let body: any = null;
      let text = '';
      try { text = await response.text(); body = JSON.parse(text); } catch { /* streamed / non-JSON: keep the raw text */ }
      const errors = (Array.isArray(body) ? body.flatMap((b: any) => b?.errors ?? []) : body?.errors) ?? [];
      // E2E_TRACE=1: every GraphQL exchange of this scenario, for debugging silent UI failures.
      if (process.env.E2E_TRACE) appendFileSync(join(STATE_DIR, `trace-${testInfo.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 40)}.jsonl`),
        `${JSON.stringify({ operationName, status: response.status(), variables: (() => { try { return JSON.parse(response.request().postData() ?? '{}').variables; } catch { return null; } })(), response: text.slice(0, 1500) })}\n`);
      if (response.status() !== 200 || errors.length) {
        diag.graphqlFailures.push({
          operationName, endpoint: url.pathname, status: response.status(),
          message: errors.length ? errors.map((e: any) => e.message).join(' | ').slice(0, 600) : `HTTP ${response.status()}: ${text.split('\n')[0].slice(0, 400)}`,
          at: at(),
        });
      }
    });
    await use(diag);
    await testInfo.attach('diagnostics', { body: JSON.stringify(diag), contentType: 'application/json' });
  }, { auto: true }],

  seed: async ({}, use) => {
    await use(JSON.parse(readFileSync(join(STATE_DIR, 'seed.json'), 'utf8')));
  },

  shot: async ({ page, diag }, use, testInfo) => {
    let n = 0;
    await use(async (step: string) => {
      n += 1;
      const slug = testInfo.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);
      const file = join(SHOTS_DIR, `${slug}-${String(n).padStart(2, '0')}-${step.replace(/[^a-z0-9]+/gi, '-')}.png`);
      await page.waitForTimeout(400);
      await page.screenshot({ path: file, fullPage: false }).catch(() => undefined);
      diag.screenshots.push(file);
    });
  },
});

export { expect };

/** Waits for the SPA shell to settle after navigation. */
export async function settle(page: Page, ms = 1500) {
  await page.waitForLoadState('domcontentloaded');
  await page.waitForTimeout(ms);
}

/** Open a record-page field the way a person does: hover first (the cell mounts its hover
 * overlay), then click. A synthetic locator.click() lands while the overlay is mounting and the
 * editor closes again. */
export async function clickCell(page: Page, locator: ReturnType<Page['locator']>) {
  const box = await locator.boundingBox();
  if (!box) throw new Error('cell not visible');
  await page.mouse.move(box.x + Math.min(8, box.width / 2), box.y + box.height / 2);
  await page.waitForTimeout(400);
  await page.mouse.click(box.x + Math.min(8, box.width / 2), box.y + box.height / 2);
  await page.waitForTimeout(500);
}

export function settingsNav(page: Page) {
  return page.locator('nav, aside').first();
}

export type { Page, TestInfo };
