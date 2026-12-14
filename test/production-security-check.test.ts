import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import { checkConfig, checkIsolation, stripJsonComments } from "../scripts/check-production-security.mjs";

const names = ["wrangler.jsonc", "wrangler.globex.jsonc", "wrangler.acme.jsonc"];
const configs = () => names.map(path => ({ path, config: JSON.parse(stripJsonComments(readFileSync(resolve(path), "utf8"))) }));
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const cli = (args: string[]) => spawnSync(process.execPath, [resolve("scripts/check-production-security.mjs"), ...args], { encoding: "utf8" });

describe("production security checker", () => {
  it("checks all three production deployments by default", () => {
    const result = cli([]);
    expect(result.status).toBe(0);
    const report = JSON.parse(result.stdout);
    expect(report.result).toBe("passed");
    expect(report.checks.map((item: { config: string }) => item.config)).toEqual(names.map(name => resolve(name)));
    expect(report.isolation.scope).toBe("selected-configs");
  });

  it("fails for an insecure explicitly selected config outside the checkout", () => {
    const dir = mkdtempSync(join(tmpdir(), "crm-security-")); dirs.push(dir);
    const config = configs()[1].config;
    config.vars.ACCESS_REQUIRED = "false";
    const path = join(dir, "insecure.jsonc"); writeFileSync(path, JSON.stringify(config));
    const result = cli(["--config", path]);
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout).failures).toContain(`${path}: vars.ACCESS_REQUIRED must be true`);
    expect(JSON.parse(result.stdout).isolation.scope).toBe("single-config-only");
  });

  it("checks isolation across repeated --config arguments", () => {
    const dir = mkdtempSync(join(tmpdir(), "crm-security-")); dirs.push(dir);
    const entries = configs().slice(0, 2);
    entries[1].config.d1_databases[0].database_id = entries[0].config.d1_databases[1].database_id;
    const args = entries.flatMap(({ config }, index) => {
      const path = join(dir, `${index}.jsonc`); writeFileSync(path, JSON.stringify(config));
      return ["--config", path];
    });
    const result = cli(args);
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout).isolation.failures.join(" ")).toContain("D1 resource");
  });

  it("rejects missing configuration arguments and unreadable files", () => {
    for (const args of [["--config"], ["--unknown"], ["--config", "missing-config.jsonc"]]) {
      expect(cli(args).status).toBe(1);
    }
  });

  it("preserves the existing security checks for every production config", () => {
    for (const { config } of configs()) {
      config.vars.ACCESS_REQUIRED = "false";
      config.vars.REDIS_BACKEND = "redis";
      config.vars.ACCESS_TEAM_DOMAIN = "http://invalid";
      config.vars.ACCESS_AUD = "CHANGE_ME";
      config.vars.SERVER_URL = "https://example.workers.dev";
      config.vars.REDIS_URL = "disabled-test-value";
      config.workers_dev = true;
      config.observability.enabled = false;
      expect(checkConfig(config)).toHaveLength(8);
    }
  });

  it.each(["D1", "KV", "R2", "queue", "workflow", "Durable Object"])("rejects cross-deployment %s resource reuse", type => {
    const entries = configs(); const a = entries[0].config; const b = entries[1].config;
    if (type === "D1") b.d1_databases[0].database_id = a.d1_databases[1].database_id;
    if (type === "KV") b.kv_namespaces[0].id = a.kv_namespaces[0].id;
    if (type === "R2") b.r2_buckets[0].bucket_name = a.r2_buckets[0].bucket_name;
    if (type === "queue") b.queues.consumers[0].dead_letter_queue = a.queues.producers[1].queue;
    if (type === "workflow") b.workflows[0].name = a.workflows[0].name;
    if (type === "Durable Object") b.durable_objects.bindings[0].script_name = a.name;
    expect(checkIsolation(entries).some((failure: string) => failure.includes(`${type} resource`))).toBe(true);
  });

  it("allows shared accounts, service dependencies, binding labels and local DO class names", () => {
    const entries = configs(); entries[1].config.services = entries[0].config.services;
    expect(checkIsolation(entries)).toEqual([]);
  });

  it("scopes named resources to their Cloudflare account", () => {
    const entries = configs(); const copy = structuredClone(entries[0]);
    copy.path = "another-account.jsonc"; copy.config.account_id = "another-account";
    expect(checkIsolation([...entries, copy])).toEqual([]);
  });
});
