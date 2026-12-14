import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const E2E_BASE_URL = process.env.E2E_BASE_URL ?? 'https://127.0.0.1:8789';
const host = new URL(E2E_BASE_URL).hostname;
if (!['127.0.0.1', 'localhost', '[::1]'].includes(host)) {
  throw new Error(`e2e click-through is local-only; refusing to run against ${E2E_BASE_URL}`);
}

export const E2E_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');
export const STATE_DIR = join(E2E_DIR, '.state');
export const SHOTS_DIR = join(E2E_DIR, 'shots');
export const REPORT_PATH = join(E2E_DIR, 'report.json');
export const OWNER = { email: 'owner@example.invalid', password: 'E2e-Local-Passw0rd!' };
