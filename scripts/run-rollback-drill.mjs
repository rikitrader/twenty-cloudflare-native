import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';

const CONFIG = 'wrangler.recovery-canary.jsonc';
const BASE_URL = 'https://twenty-crm-native-recovery-canary.example.workers.dev';
const EVIDENCE_PATH = 'docs/evidence/g12-rollback-drill.json';
const TARGET_ROLLBACK_MS = 15 * 60_000;
const startedAt = Date.now();

function command(commandName, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(commandName, args, { stdio: ['inherit', 'pipe', 'pipe'] });
    const stdout = [];
    const stderr = [];
    child.stdout.on('data', (chunk) => stdout.push(chunk));
    child.stderr.on('data', (chunk) => stderr.push(chunk));
    child.once('error', reject);
    child.once('exit', (code) => {
      const result = { code, stdout: Buffer.concat(stdout).toString(), stderr: Buffer.concat(stderr).toString() };
      if (code === 0 || options.allowFailure) resolve(result);
      else reject(new Error(`${commandName} ${args.join(' ')} failed (${code}): ${(result.stderr || result.stdout).slice(-3000)}`));
    });
  });
}

function versionId(output) {
  return output.match(/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}/g)?.at(-1) ?? null;
}

async function deploymentVersion(config) {
  const result = await command('./node_modules/.bin/wrangler', ['deployments', 'status', '--config', config]);
  const version = versionId(result.stdout);
  assert.ok(version, `deployment version missing for ${config}`);
  return version;
}

async function deploy(message) {
  const result = await command('./node_modules/.bin/wrangler', ['deploy', '--config', CONFIG, '--message', message]);
  const version = versionId(result.stdout);
  assert.ok(version, 'deployed canary version missing');
  return version;
}

async function status(expectedVersion) {
  const deadline = Date.now() + 5 * 60_000;
  let last;
  while (Date.now() < deadline) {
    const response = await fetch(`${BASE_URL}/_status`, { signal: AbortSignal.timeout(30_000) }).catch(() => null);
    last = response ? await response.json().catch(() => null) : null;
    if (response?.ok && last?.status === 'ok' && last?.runtime === 'cloudflare-d1' && last?.cloudflareVersionId === expectedVersion) return last;
    await new Promise((resolve) => setTimeout(resolve, 2_000));
  }
  throw new Error(`canary did not report version ${expectedVersion}: ${JSON.stringify(last)}`);
}

const productionBefore = await deploymentVersion('wrangler.jsonc');
const baselineVersion = await deploy('G12 current-native baseline');
await status(baselineVersion);
const checkpointVersion = await deploy('G12 current-native rollback checkpoint');
assert.notEqual(checkpointVersion, baselineVersion);
await status(checkpointVersion);

const decisionAt = Date.now();
await command('./node_modules/.bin/wrangler', ['rollback', baselineVersion, '--config', CONFIG, '--message', 'G12 current-native rollback rehearsal']);
await status(baselineVersion);
const rollbackCompletedAt = Date.now();
const rollbackMs = rollbackCompletedAt - decisionAt;
assert.ok(rollbackMs < TARGET_ROLLBACK_MS, `rollback exceeded target: ${rollbackMs}ms`);

const productionAfter = await deploymentVersion('wrangler.jsonc');
assert.equal(productionAfter, productionBefore, 'production Worker changed during isolated rehearsal');

const evidence = {
  gate: 'G12',
  passed: true,
  environment: 'isolated-current-native-worker-canary',
  productionTouched: false,
  productionVersionBefore: productionBefore,
  productionVersionAfter: productionAfter,
  startedAt: new Date(startedAt).toISOString(),
  decisionAt: new Date(decisionAt).toISOString(),
  rollbackCompletedAt: new Date(rollbackCompletedAt).toISOString(),
  rollback: {
    fromVersion: checkpointVersion,
    toVersion: baselineVersion,
    mechanism: 'wrangler rollback with explicit version id',
    statusEndpointVerified: true,
    runtime: 'cloudflare-d1',
    decisionToCompletionMs: rollbackMs,
    targetMs: TARGET_ROLLBACK_MS,
  },
  schemaRecoveryEvidence: 'docs/evidence/g13-native-recovery-rehearsal.json',
};

await writeFile(EVIDENCE_PATH, `${JSON.stringify(evidence, null, 2)}\n`);
console.log(JSON.stringify(evidence, null, 2));
