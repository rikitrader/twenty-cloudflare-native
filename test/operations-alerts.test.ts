import { describe, expect, it, vi } from "vitest";

import {
  evaluateOperationsAlerts,
  runOperationsAlertCheck,
  sendOperationsAlertTest,
} from "../src/operations-alerts";
import type { Env } from "../src/types";

function metrics(oldest?: string): QueueMetrics {
  return {
    backlogCount: oldest ? 1 : 0,
    backlogBytes: oldest ? 100 : 0,
    oldestMessageTimestamp: oldest ? new Date(oldest) : undefined,
  };
}

describe("operations alerting", () => {
  it("evaluates executor, job age, and DLQ age independently", () => {
    const alerts = evaluateOperationsAlerts(
      {
        jobs: metrics("2026-07-25T00:00:00.000Z"),
        dlq: metrics("2026-07-24T23:50:00.000Z"),
        executorReady: false,
      },
      new Date("2026-07-25T00:11:00.000Z").getTime(),
    );
    expect(alerts.map(({ code }) => code).sort()).toEqual([
      "dlq-age",
      "executor-not-ready",
      "job-queue-age",
    ]);
  });

  it("sends once for a stable alert fingerprint and persists dedupe state", async () => {
    let state: string | null = null;
    const send = vi.fn().mockResolvedValue({ messageId: "email-1" });
    const env = {
      INTERNAL_SERVICE_TOKEN: "internal",
      OPS_ALERT_EMAIL: { send },
      OPS_ALERT_FROM: "crm-alerts@initech.example",
      OPS_ALERT_TO: "owner@initech.example",
      JOBS_QUEUE: {
        metrics: vi
          .fn()
          .mockResolvedValue(metrics("2026-07-25T00:00:00.000Z")),
      },
      JOBS_DLQ: { metrics: vi.fn().mockResolvedValue(metrics()) },
      STATUS_KV: {
        get: vi.fn().mockImplementation(async () =>
          state ? JSON.parse(state) : null,
        ),
        put: vi.fn().mockImplementation(async (_key, value) => {
          state = value;
        }),
      },
    } as unknown as Env;
    const now = new Date("2026-07-25T00:06:00.000Z").getTime();

    await runOperationsAlertCheck(env, now);
    await runOperationsAlertCheck(env, now + 60_000);

    expect(send).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        to: "owner@initech.example",
        subject: "[HIGH] Twenty Cloudflare operations alert",
      }),
    );
    expect(env.STATUS_KV.put).toHaveBeenCalledTimes(2);
  });

  it("sends a clearly labeled synthetic threshold delivery test", async () => {
    const send = vi.fn().mockResolvedValue({ messageId: "email-test" });
    const alerts = await sendOperationsAlertTest(
      {
        OPS_ALERT_EMAIL: { send },
        OPS_ALERT_FROM: "crm-alerts@initech.example",
        OPS_ALERT_TO: "owner@initech.example",
      } as unknown as Env,
      new Date("2026-07-25T00:11:00.000Z").getTime(),
    );
    expect(alerts.map(({ code }) => code).sort()).toEqual([
      "dlq-age",
      "executor-not-ready",
      "job-queue-age",
    ]);
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        subject: "[TEST][CRITICAL] Twenty Cloudflare operations alert",
      }),
    );
  });

  it("wraps the ACME deployment's alert in the shared kit layout and keeps the text part", async () => {
    const send = vi.fn().mockResolvedValue({ messageId: "email-test" });
    await sendOperationsAlertTest({ OPS_ALERT_EMAIL: { send }, OPS_ALERT_FROM: "crm-alerts@acme.example", OPS_ALERT_TO: "ops@example.com", BRAND_ID: "acme", BRAND_NAME: "ACME CRM", BRAND_KIT: "true" } as unknown as Env);
    const mail = send.mock.calls[0][0];
    expect(mail.html).toContain("https://acme.example/brand/logo/acme-logo-black-480w.png");
    expect(mail.html).toContain("Your licence line");
    expect(mail.text).toContain("This is an isolated canary delivery test.");
    expect(mail.text).toContain("Your licence line");
  });
});
