import { mkdir, writeFile } from 'node:fs/promises';

const origin = (process.env.PRODUCTION_ORIGIN ?? 'https://crm.initech.example').replace(/\/$/, '');
const output = process.env.EVIDENCE_OUTPUT ?? `artifacts/continuity-${new Date().toISOString().replaceAll(':', '-')}.json`;

async function read(path) {
  // /_status detail and the g3/continuity reports need the deployment's ops bearer.
  const headers = { accept: 'application/json', ...(process.env.OPS_TOKEN ? { authorization: `Bearer ${process.env.OPS_TOKEN}` } : {}) };
  const response = await fetch(`${origin}${path}`, { headers, signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw new Error(`${path} returned HTTP ${response.status}`);
  return response.json();
}

const [health, status, continuity, g3] = await Promise.all([
  read('/healthz'),
  read('/_status'),
  read('/_status/continuity'),
  read('/_status/g3'),
]);
const evidence = { capturedAt: new Date().toISOString(), origin, health, status, continuity, g3 };
await mkdir(new URL(`../${output.split('/').slice(0, -1).join('/') || '.'}/`, import.meta.url), { recursive: true });
await writeFile(new URL(`../${output}`, import.meta.url), `${JSON.stringify(evidence, null, 2)}\n`, { flag: 'wx' });
console.log(JSON.stringify({ output, productionReady: status.productionReady, continuityReady: continuity.ready, g3Ready: g3.ready }));
