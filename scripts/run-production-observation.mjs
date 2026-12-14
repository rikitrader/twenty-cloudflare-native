import { isMain } from "./is-main.mjs";

export const observationOrigins = [
  "https://crm.initech.example",
  "https://globex.example",
  "https://crm.acme.example",
];

export async function observe(env = process.env, fetcher = fetch) {
  const sample = { capturedAt: new Date().toISOString(), result: "failed" };
  // Never emit environment values, response bodies, or fetch exception messages:
  // they may include credentials or untrusted upstream text.
  if (!env.OPS_TOKEN?.trim()) return { ...sample, result: "blocked", reason: "OPS_TOKEN is required for authenticated observation" };
  let target;
  try {
    target = new URL(env.OBSERVATION_URL || observationOrigins[0]);
    if (!observationOrigins.includes(target.origin) || target.username || target.password || target.search || target.hash || target.pathname !== "/") throw new Error();
  } catch {
    return { ...sample, reason: "OBSERVATION_URL must be a supported production CRM HTTPS origin" };
  }
  const endpoint = `${target.origin}/_status`;
  let response;
  try {
    response = await fetcher(endpoint, {
      headers: { accept: "application/json", authorization: `Bearer ${env.OPS_TOKEN}` },
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    return { ...sample, endpoint, reason: "Observation request failed, timed out, or was redirected" };
  }
  const httpStatus = response.status;
  if (httpStatus === 401 || httpStatus === 403) return { ...sample, endpoint, httpStatus, reason: "Observation access denied; verify the deployment OPS_TOKEN and edge access" };
  if (!response.ok) return { ...sample, endpoint, httpStatus, reason: "Production status endpoint returned an unsuccessful HTTP status" };
  const body = await response.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) return { ...sample, endpoint, httpStatus, reason: "Production status endpoint returned invalid JSON" };
  const fields = ["durableRedis", "redisBackend", "cloudflareStateReady"];
  if (fields.some(field => !Object.hasOwn(body, field))) {
    return { ...sample, endpoint, httpStatus, reason: "Operational detail is missing or redacted; verify the deployment OPS_TOKEN" };
  }
  const passed = body.status === "ok" && body.durableRedis === true && body.redisBackend === "cloudflare" && body.cloudflareStateReady === true;
  return {
    ...sample, endpoint, httpStatus,
    status: body.status === "ok" ? "ok" : "unexpected",
    // This remains recorded, not required: the Worker keeps it false until
    // the separate observation evidence exists. Do not create a circular gate.
    productionReady: body.productionReady === true,
    durableRedis: body.durableRedis === true,
    redisBackend: body.redisBackend === "cloudflare" ? "cloudflare" : "unexpected",
    cloudflareStateReady: body.cloudflareStateReady === true,
    result: passed ? "passed" : "failed",
    ...(passed ? {} : { reason: "Production operational state does not satisfy the observation requirements" }),
  };
}

if (isMain(import.meta.url)) {
  const sample = await observe();
  console.log(JSON.stringify(sample, null, 2));
  if (sample.result !== "passed") process.exitCode = 1;
}
