import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const scripts = fileURLToPath(new URL('../scripts/', import.meta.url));

it('runs a script that is started through a symlinked path', () => {
  const dir = mkdtempSync(join(tmpdir(), 'is-main-'));
  try {
    symlinkSync(scripts, join(dir, 'scripts'));
    // Without arguments it fails with its usage text; a script that takes itself for an import exits 0.
    expect(() => execFileSync(process.execPath, ['--no-warnings', join(dir, 'scripts/restore-snapshot.mjs')], { stdio: 'pipe' })).toThrow('usage: restore-snapshot.mjs');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it('leaves no script comparing the unresolved path itself', () => {
  const own = readdirSync(scripts).filter(name => name.endsWith('.mjs') && name !== 'is-main.mjs' && readFileSync(join(scripts, name), 'utf8').includes('process.argv[1]'));
  expect(own).toEqual([]);
});
