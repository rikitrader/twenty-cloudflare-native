import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { observe } from "../scripts/run-production-observation.mjs";
import { handleStatusRoutes } from "../src/status-routes";

const token = "test-ops-observation-secret";
const env = { OPS_TOKEN: token, REDIS_BACKEND: "cloudflare", STATE_DO: {} } as never;
const statusFetch = (runtime = env) => vi.fn(async (url: string, options: RequestInit) => (await handleStatusRoutes(new Request(url, options), runtime))!);

describe("authenticated production observation", () => {
  it("fails clearly without a token and does not make a request", async () => {
    const fetcher = vi.fn();
    const result = await observe({}, fetcher);
    expect(result.result).toBe("blocked"); expect(result.reason).toContain("OPS_TOKEN is required");
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("passes with the real authenticated status route without making productionReady a circular requirement", async () => {
    const fetcher = statusFetch();
    const result = await observe({ OPS_TOKEN: token, OBSERVATION_URL: "" }, fetcher);
    expect(result).toMatchObject({ result: "passed", productionReady: false, durableRedis: true, cloudflareStateReady: true });
    expect(fetcher.mock.calls[0][1]).toMatchObject({ headers: { authorization: `Bearer ${token}` }, redirect: "error" });
    expect(JSON.stringify(result)).not.toContain(token);
  });

  it("distinguishes a redacted HTTP 200 from unhealthy operational state", async () => {
    const redacted = await observe({ OPS_TOKEN: "wrong-token" }, statusFetch());
    expect(redacted).toMatchObject({ result: "failed", httpStatus: 200 });
    expect(redacted.reason).toContain("redacted");
    const unhealthy = await observe({ OPS_TOKEN: token }, statusFetch({ ...env, STATE_DO: undefined } as never));
    expect(unhealthy).toMatchObject({ result: "failed", cloudflareStateReady: false });
    expect(unhealthy.reason).toContain("operational state");
  });

  it.each([401, 403, 500])("fails for HTTP %s without echoing upstream contents", async code => {
    const result = await observe({ OPS_TOKEN: token }, async () => new Response(token, { status: code }));
    expect(result.result).toBe("failed"); expect(result.httpStatus).toBe(code);
    expect(JSON.stringify(result)).not.toContain(token);
  });

  it("does not echo response strings or exception messages containing secrets", async () => {
    const result = await observe({ OPS_TOKEN: token }, async () => Response.json({ status: token, durableRedis: false, redisBackend: token, cloudflareStateReady: false }));
    expect(JSON.stringify(result)).not.toContain(token);
    const error = await observe({ OPS_TOKEN: token }, async () => { throw new Error(token); });
    expect(error.result).toBe("failed"); expect(JSON.stringify(error)).not.toContain(token);
  });

  it.each(["https://other.example", "http://globex.example", "https://user:password@globex.example", "https://globex.example/path", "https://globex.example?token=secret", "https://globex.example#secret"])("does not transmit credentials to unsupported target %s", async origin => {
    const fetcher = vi.fn();
    const result = await observe({ OPS_TOKEN: token, OBSERVATION_URL: origin }, fetcher);
    expect(result.result).toBe("failed"); expect(fetcher).not.toHaveBeenCalled();
    expect(JSON.stringify(result)).not.toContain(origin);
  });

  it.each(["https://globex.example", "https://crm.acme.example/"])("allows known production target %s", async origin => {
    expect((await observe({ OPS_TOKEN: token, OBSERVATION_URL: origin }, statusFetch())).result).toBe("passed");
  });

  it("rejects malformed JSON", async () => {
    const result = await observe({ OPS_TOKEN: token }, async () => new Response("<html>error</html>"));
    expect(result.result).toBe("failed"); expect(result.reason).toContain("invalid JSON");
  });

  it("captures one workflow sample and selects a dedicated secret for each target", () => {
    const workflow = readFileSync(".github/workflows/g13-production-observation.yml", "utf8");
    expect(workflow.match(/bun run scripts\/run-production-observation.mjs/g)).toHaveLength(1);
    expect(workflow).toContain("set -o pipefail");
    expect(workflow).toContain('export OPS_TOKEN="$GLOBEX_OPS_TOKEN"');
    expect(workflow).toContain('export OPS_TOKEN="$ACME_OPS_TOKEN"');
    expect(workflow).toContain("secrets.OPS_TOKEN");
    expect(workflow).toContain("secrets.GLOBEX_OPS_TOKEN");
    expect(workflow).toContain("secrets.ACME_OPS_TOKEN");
  });

  it("skips scheduled runs cleanly without a token but keeps manual runs strict", () => {
    const workflow = readFileSync(".github/workflows/g13-production-observation.yml", "utf8");
    const guard = workflow.slice(workflow.indexOf('if [ -z "${OPS_TOKEN'), workflow.indexOf("bun run scripts/run-production-observation.mjs"));
    expect(guard).toContain('[ "$GITHUB_EVENT_NAME" = "schedule" ]');
    expect(guard).toContain('"result": "blocked"');
    expect(guard).toContain("exit 0");
    expect(guard.indexOf('export OPS_TOKEN')).toBe(-1);
    expect(workflow).toContain("if: always()");
  });
});
