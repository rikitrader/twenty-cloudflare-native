import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isMain } from "./is-main.mjs";

// The production config uses JSONC comments only; remove comments while
// preserving URL strings (a regex would corrupt https:// values).
export function stripJsonComments(input) {
  let output = "";
  let quoted = false;
  let escaped = false;
  let lineComment = false;
  let blockComment = false;
  for (let i = 0; i < input.length; i += 1) {
    const char = input[i];
    const next = input[i + 1];
    if (lineComment) {
      if (char === "\n") {
        lineComment = false;
        output += char;
      }
      continue;
    }
    if (blockComment) {
      if (char === "*" && next === "/") {
        blockComment = false;
        i += 1;
      }
      continue;
    }
    if (quoted) {
      output += char;
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') quoted = false;
      continue;
    }
    if (char === '"') {
      quoted = true;
      output += char;
    } else if (char === "/" && next === "/") {
      lineComment = true;
      i += 1;
    } else if (char === "/" && next === "*") {
      blockComment = true;
      i += 1;
    } else {
      output += char;
    }
  }
  return output;
}
export function checkConfig(config) {
  const vars = config.vars ?? {};
  const failures = [];

  if (vars.REDIS_BACKEND !== "cloudflare")
    failures.push("vars.REDIS_BACKEND must be cloudflare");
  if (vars.ACCESS_REQUIRED !== "true")
    failures.push("vars.ACCESS_REQUIRED must be true");
  // Cloudflare Access is optional (native sessions are the identity boundary),
  // but a configured Access app must be complete and point at an HTTPS issuer.
  const hasAccessIssuer = vars.ACCESS_TEAM_DOMAIN !== undefined;
  const hasAccessAudience = vars.ACCESS_AUD !== undefined;
  if (hasAccessIssuer !== hasAccessAudience)
    failures.push("vars.ACCESS_TEAM_DOMAIN and vars.ACCESS_AUD must be set together");
  if (
    hasAccessIssuer &&
    (typeof vars.ACCESS_TEAM_DOMAIN !== "string" ||
      !vars.ACCESS_TEAM_DOMAIN.startsWith("https://"))
  )
    failures.push("vars.ACCESS_TEAM_DOMAIN must be an HTTPS Cloudflare Access issuer");
  if (
    hasAccessAudience &&
    (typeof vars.ACCESS_AUD !== "string" ||
      vars.ACCESS_AUD.length < 32 ||
      vars.ACCESS_AUD.includes("CHANGE"))
  )
    failures.push("vars.ACCESS_AUD must be the production Access application audience");
  if (config.workers_dev !== false || config.preview_urls !== false)
    failures.push("workers_dev and preview_urls must be false so the Worker is reachable only on its custom domain");
  if (typeof vars.SERVER_URL !== "string" || vars.SERVER_URL.includes(".workers.dev"))
    failures.push("vars.SERVER_URL must be the custom domain, not *.workers.dev");
  if (Object.prototype.hasOwnProperty.call(vars, "REDIS_URL"))
    failures.push("REDIS_URL must not be present in plaintext production vars");
  if (config.observability?.enabled !== true)
    failures.push("observability.enabled must be true");

  return failures;
}

export const productionConfigs = ["wrangler.jsonc", "wrangler.globex.jsonc", "wrangler.acme.jsonc"];

// Binding labels, class names, the account, AI, and shared service dependencies
// may legitimately repeat. Compare the actual storage/queue/workflow identities.
export function checkIsolation(entries) {
  const failures = [];
  const owners = new Map();
  for (const { path, config } of entries) {
    const account = config.account_id ?? "default";
    const resources = [
      ["worker", config.name],
      ...(config.d1_databases ?? []).map(item => ["D1", item.database_id]),
      ...(config.kv_namespaces ?? []).map(item => ["KV", item.id]),
      ...(config.r2_buckets ?? []).map(item => ["R2", `${item.jurisdiction ?? "default"}:${item.bucket_name}`]),
      ...(config.queues?.producers ?? []).map(item => ["queue", item.queue]),
      ...(config.queues?.consumers ?? []).flatMap(item => [["queue", item.queue], ["queue", item.dead_letter_queue]]),
      ...(config.workflows ?? []).map(item => ["workflow", item.name]),
      ...(config.durable_objects?.bindings ?? []).map(item => ["Durable Object", `${item.script_name ?? config.name}:${item.environment ?? "production"}:${item.class_name}`]),
    ];
    for (const [type, identity] of resources) {
      if (!identity) continue;
      const key = JSON.stringify([account, type, identity]);
      const owner = owners.get(key);
      if (owner && owner !== path) {
        const failure = `${path}: ${type} resource ${identity} is also used by ${owner}`;
        if (!failures.includes(failure)) failures.push(failure);
      } else owners.set(key, path);
    }
  }
  return failures;
}

export async function run(args = process.argv.slice(2)) {
  const paths = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] !== "--config" || !args[i + 1] || args[i + 1].startsWith("--")) {
      throw new Error("Usage: node scripts/check-production-security.mjs [--config path]...");
    }
    paths.push(resolve(args[++i]));
  }
  // Defaults are anchored to this checkout, explicit paths follow the caller's cwd.
  const selected = paths.length ? [...new Set(paths)] : productionConfigs.map(path => fileURLToPath(new URL(`../${path}`, import.meta.url)));
  const entries = await Promise.all(selected.map(async path => ({ path, config: JSON.parse(stripJsonComments(await readFile(path, "utf8"))) })));
  const checks = entries.map(({ path, config }) => ({ config: path, failures: checkConfig(config) }));
  const isolationFailures = checkIsolation(entries);
  const failures = [...checks.flatMap(check => check.failures.map(failure => `${check.config}: ${failure}`)), ...isolationFailures];
  const result = {
    checkedAt: new Date().toISOString(),
    result: failures.length ? "failed" : "passed",
    checks,
    isolation: { scope: selected.length > 1 ? "selected-configs" : "single-config-only", failures: isolationFailures },
    failures,
  };
  console.log(JSON.stringify(result, null, 2));
  if (failures.length) process.exitCode = 1;
  return result;
}

if (isMain(import.meta.url)) {
  run().catch(error => {
    console.error(JSON.stringify({ result: "failed", error: error.message }));
    process.exitCode = 1;
  });
}
