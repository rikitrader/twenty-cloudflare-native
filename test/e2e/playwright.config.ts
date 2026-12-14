import { defineConfig, devices } from '@playwright/test';
import { join } from 'node:path';
import { E2E_BASE_URL, STATE_DIR } from './support/env';

// Local-only click-through. Started by scripts/e2e-clickthrough.sh, which boots `wrangler dev --local`
// with test/e2e/wrangler.e2e.jsonc over https on 127.0.0.1:8789 (the worker 301s every http:// request).
export default defineConfig({
  testDir: './specs',
  timeout: 90_000,
  expect: { timeout: 10_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  globalSetup: './support/global-setup.ts',
  reporter: [['list'], ['./support/report-reporter.ts']],
  outputDir: './.results',
  use: {
    baseURL: E2E_BASE_URL,
    ignoreHTTPSErrors: true,
    storageState: join(STATE_DIR, 'owner.json'),
    actionTimeout: 10_000,
    navigationTimeout: 30_000,
    trace: 'retain-on-failure',
    ...devices['Desktop Chrome'],
    viewport: { width: 1440, height: 900 },
    locale: 'en-US',
  },
});
