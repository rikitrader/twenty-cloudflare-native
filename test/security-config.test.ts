import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

describe("security configuration", () => {
  const production = readFileSync(resolve("wrangler.jsonc"), "utf8");
  const canary = readFileSync(resolve("wrangler.canary.jsonc"), "utf8");
  const staging = readFileSync(resolve("wrangler.staging.jsonc"), "utf8");
  const acme = readFileSync(resolve("wrangler.acme.jsonc"), "utf8");
  const globex = readFileSync(resolve("wrangler.globex.jsonc"), "utf8");
  const probe = readFileSync(resolve("src/g9-access-probe.ts"), "utf8");
  const packageJson = JSON.parse(readFileSync(resolve("package.json"), "utf8"));

  it("requires Access JWT validation on the isolated operations plane", () => {
    expect(canary).toContain('"ACCESS_REQUIRED": "true"');
    expect(canary).toContain(
      '"ACCESS_TEAM_DOMAIN": "https://example.cloudflareaccess.com"',
    );
    expect(canary).toContain('"ACCESS_AUD":');
  });

  it("rate limits operations with the D1 counter, not the permissive ratelimit binding", () => {
    // OPS_RATE_LIMITER is installed per request from src/rate-limit.ts (rate_counters, 60/key/min).
    for (const config of [production, canary, staging, acme, globex]) expect(config).not.toContain('"ratelimits"');
    expect(readFileSync(resolve("src/index-native.ts"), "utf8")).toContain("withD1RateLimiter(env)");
  });

  it("sends each CRM's operations alerts from its own onboarded domain", () => {
    expect(production).toContain('"allowed_sender_addresses": ["crm-alerts@initech.example"]');
    expect(production).toContain('"OPS_ALERT_FROM": "crm-alerts@initech.example"');
    expect(acme).toContain('"allowed_sender_addresses": ["crm-alerts@acme.example"]');
    expect(acme).toContain('"OPS_ALERT_FROM": "crm-alerts@acme.example"');
    expect(globex).toContain('"allowed_sender_addresses": ["crm-alerts@globex.example"]');
    expect(globex).toContain('"OPS_ALERT_FROM": "crm-alerts@globex.example"');
    for (const config of [production, acme, globex]) expect(config).not.toContain("example.com");
  });

  it("serves every production CRM only on its custom domain", () => {
    for (const config of [production, acme, globex]) {
      expect(config).toContain('"workers_dev": false');
      expect(config).toContain('"preview_urls": false');
      expect(config).not.toMatch(/"(SERVER_URL|WEBHOOK_ALLOWED_HOSTS)": "[^"]*workers\.dev/);
      expect(config).toContain('"CONTINUITY_REQUIRED_PROVIDERS": "ai,email,webhooks"');
      // No Access app fronts these hosts; a half-configured issuer would report a false green.
      expect(config).not.toContain('"ACCESS_TEAM_DOMAIN"');
    }
    expect(production).toContain('"SERVER_URL": "https://crm.initech.example"');
  });

  it("restricts operations alert email sender and destination", () => {
    for (const config of [canary, staging]) {
      expect(config).toContain('"name": "OPS_ALERT_EMAIL"');
      expect(config).toContain(
        '"destination_address": "owner@initech.example"',
      );
      expect(config).toContain(
        '"allowed_sender_addresses": ["crm-alerts@initech.example"]',
      );
    }
  });

  it("keeps bearer credentials out of plaintext vars", () => {
    for (const config of [production, canary, staging]) {
      expect(config).not.toMatch(
        /"(?:OPS|CANARY|BACKUP|WEBHOOK|INTERNAL_SERVICE)_TOKEN"\s*:/,
      );
    }
  });

  it("constrains the service-auth probe to canary operations routes", () => {
    expect(probe).toContain('url.pathname !== "/probe"');
    expect(probe).toContain("target.origin !== TARGET_ORIGIN");
    expect(probe).toContain('/^\\/_ops\\/job-failures\\/');
    expect(probe).toContain('"cf-access-client-id"');
    expect(probe).toContain('"cf-access-client-secret"');
    expect(production).not.toContain("ACCESS_SERVICE_CLIENT_SECRET");
    expect(canary).not.toContain("ACCESS_SERVICE_CLIENT_SECRET");
  });

  it("keeps production-topology staging Redis-free and resource-isolated", () => {
    expect(staging).toContain('"name": "twenty-crm-enterprise-staging"');
    expect(staging).toContain('"class_name": "TwentyServer"');
    expect(staging).toContain('"class_name": "TwentyWorker"');
    expect(staging).not.toContain('"class_name": "TwentyContainer"');
    expect(staging).toContain('"binding": "HYPERDRIVE"');
    expect(staging).toContain('"REDIS_BACKEND": "cloudflare"');
    expect(staging).not.toContain("REDIS_URL");
    expect(staging).toContain("twenty-ops-enterprise-staging");
    expect(staging).toContain("twenty-storage-enterprise-staging");
    expect(staging).toContain("twenty-jobs-enterprise-staging");
    expect(staging).not.toContain('"database_name": "twenty-ops"');
    expect(staging).not.toContain('"bucket_name": "twenty-storage"');
    expect(staging).not.toContain('"queue": "twenty-jobs"');
  });

  it("keeps production free of external database and container resources", () => {
    expect(production).not.toContain('"class_name": "TwentyContainer"');
    expect(production).not.toContain('"class_name": "TwentyServer"');
    expect(production).not.toContain('"class_name": "TwentyWorker"');
    expect(production).not.toContain('"class_name": "TwentyBackup"');
    expect(production).toContain('"D1_NATIVE_MODE": "true"');
    expect(production).not.toContain('"containers"');
  });


  it("cannot bypass enterprise gates through the local production deploy script", () => {
    expect(packageJson.scripts.deploy).toContain("readiness:check");
    expect(packageJson.scripts.deploy).toContain("security:production:check");
  });

  it("requires pre-cutover gates without circularly requiring G13", () => {
    const cutover = readFileSync(
      resolve("scripts/run-production-cutover.mjs"),
      "utf8",
    );
    expect(cutover).toContain('"--through"');
    expect(cutover).toContain('"G12"');
  });

  it("ships the starter cost guard in CI", () => {
    expect(packageJson.scripts["cost:starter:check"]).toBe(
      "node scripts/check-starter-cost-config.mjs",
    );
    const workflow = readFileSync(resolve(".github/workflows/deploy.yml"), "utf8");
    expect(workflow).toContain("npm run cost:starter:check");
  });
});
