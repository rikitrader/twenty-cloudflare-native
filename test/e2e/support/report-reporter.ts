import type { Reporter, TestCase, TestResult } from '@playwright/test/reporter';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { REPORT_PATH, STATE_DIR } from './env';

type Row = {
  scenario: string; status: string; durationMs: number; error: string | null;
  firstGraphqlFailure: unknown; graphqlFailures: unknown[]; consoleErrors: unknown[]; screenshots: string[];
};

/** Writes test/e2e/report.json: per-scenario status, every console error and failing GraphQL response. */
export default class ReportReporter implements Reporter {
  private rows: Row[] = [];

  onTestEnd(test: TestCase, result: TestResult) {
    const attachment = result.attachments.find(a => a.name === 'diagnostics');
    const diag = attachment?.body ? JSON.parse(attachment.body.toString()) : { consoleErrors: [], graphqlFailures: [], screenshots: [] };
    this.rows.push({
      scenario: test.title,
      status: result.status === 'passed' ? 'PASS' : result.status === 'skipped' ? 'SKIP' : 'FAIL',
      durationMs: result.duration,
      error: result.errors.length ? result.errors.map(e => (e.message ?? '').replace(/\u001b\[[0-9;]*m/g, '')).join('\n---\n').slice(0, 3000) : null,
      firstGraphqlFailure: diag.graphqlFailures[0] ?? null,
      graphqlFailures: diag.graphqlFailures,
      consoleErrors: diag.consoleErrors,
      screenshots: diag.screenshots,
    });
  }

  onEnd() {
    const seedPath = join(STATE_DIR, 'seed.json');
    const seed = existsSync(seedPath) ? JSON.parse(readFileSync(seedPath, 'utf8')) : null;
    const summary = {
      generatedAt: new Date().toISOString(),
      baseURL: process.env.E2E_BASE_URL ?? 'https://127.0.0.1:8789',
      passed: this.rows.filter(r => r.status === 'PASS').length,
      failed: this.rows.filter(r => r.status === 'FAIL').length,
      seed,
      scenarios: this.rows,
    };
    writeFileSync(REPORT_PATH, JSON.stringify(summary, null, 2));
  }
}
