import { WorkerEntrypoint } from "cloudflare:workers";
import { handleStatusRoutes } from "./status-routes";
import { handleD1Dashboard } from "./d1-dashboard";
import { cleanupExpiredFileUploads, handleD1Crm } from "./d1-crm";
import { consumeBatch, handleWebhook, isEventsDlq, isEventsQueue, isJobsDlq } from "./queue";
import { consumeEventFailureBatch, consumeJobFailureBatch, handleJobFailureOperations } from "./job-failures";
import { consumeJobBatch } from "./jobs";
import { BackupWorkflow } from "./backup";
import { CrmExportWorkflow, CrmImportWorkflow } from "./crm-workflow";
import { TwentyState } from "./cloudflare-state/state-do";
import { TwentyScheduler } from "./schedule-do";
import { TwentyPubSub } from "./pubsub-do";
import { Container } from "./container-compat";
import type { Env } from "./types";
import { handleGraphql } from "./graphql-compat";
import { accessIdentityForRequest } from "./access";
import { opensAppPage, shouldServeSpaShell, withFrontendCachePolicy } from "./frontend-assets";
import { frontendClientConfig } from "./frontend-config";
import { drainMutationOutbox } from "./crm-mutation-ledger";
import { deleteOrphanedAccountFiles } from "./workspace-lifecycle";
import { dispatchScheduledWorkflows } from './workflow-triggers';
import { reconcileQueuePublication } from './queue-publication';
import { healthResponse } from "./health";
import { httpsRedirect, withDocumentPolicy, withSecurityHeaders } from "./security-headers";
import { brandAssetResponse, brandedShell, brandFor } from "./branding";
import { handleWorkflowWebhook } from './workflow-webhook';
import { handleRegisteredWebhookReceiver, handleWebhookSelfTest } from './webhook-receiver';
import { handleWebhookAdminApi, webhookAdminPage } from './webhook-admin';
import { runG3SessionCacheSample } from './g3-session-cache';
import { collectOperationalContinuity } from './continuity';
import { handleProviderIntegrationApi } from './provider-integrations';
import { handleRecordRules } from './record-rules';
import { dispatchDueProviderSync } from './provider-sync-dispatch';
import { handleStripeWebhook } from './billing-provider';
import { cleanupImportArtifacts } from './crm-import';
import { handleCorporateOsApi } from './corporate-os';
import { corporateOsPage } from './corporate-os-page';
import { drainCalendarSyncOutbox, enqueueCalendarReconciliation, handleCalendarIntegrationApi } from './calendar-service';
import { runOperationsAlertCheck } from './operations-alerts';
import { handleHubSso, hubLoginRedirect, hubRequired } from './hub-sso';
import { withoutHubCookies } from './hub-cookies';
import { addLeadNote, intakeLead, leadStatus, type IntakeResult, type LeadStatus } from './lead-intake';
import { intakeForm, type FormIntakeResult } from './form-intake';
import { pruneRateCounters, withD1RateLimiter } from './rate-limit';

// Retain historical Durable Object class exports so existing namespaces can
// be upgraded safely. These classes are retired no-op shims; production
// traffic never binds to them.
export class TwentyServer extends Container<Env> {}
export class TwentyWorker extends Container<Env> {}
export class TwentyBackup extends Container<Env> {}
export class TwentyContainer extends Container<Env> {}
export { TwentyState, TwentyScheduler, TwentyPubSub, BackupWorkflow, CrmExportWorkflow, CrmImportWorkflow };

async function handleFetch(incoming: Request, env: Env): Promise<Response> {
    let request = incoming;
    const url = new URL(request.url);
    // Twenty's first-load bootstrap calls this REST endpoint before GraphQL.
    // Returning a same-origin config is required for the frontend to mark the
    // backend as reachable and expose the native D1 password flow.
    const brandAsset = await brandAssetResponse(request, env);
    if (brandAsset) return brandAsset;
    if (url.pathname === "/client-config" && request.method === "GET") {
      return Response.json(frontendClientConfig(url, env), { headers: { "cache-control": "no-store" } });
    }
    // Recover tabs that a previous expired-session race left on Twenty's
    // internal not-found route. The client-side auth callback now performs a
    // hard /welcome reset, while this redirect repairs already-open tabs on
    // their next reload.
    if (url.pathname === "/not-found" && request.method === "GET") {
      return Response.redirect(new URL("/", url).toString(), 302);
    }
    if (url.pathname === "/healthz" && request.method === "GET") {
      return healthResponse(env);
    }
    const hubSso = await handleHubSso(request, env);
    if (hubSso) return hubSso;
    // /api/auth/hub above is the only place that reads the project-hub session cookie. Past this
    // point nothing needs it, so webhooks, workflows, the CRM and assets never receive it.
    request = withoutHubCookies(request);
    // With the hub gate on, the password sign-in page is replaced by the hub's.
    if (hubRequired(env) && env.HUB_LOGIN_URL && request.method === "GET" && (url.pathname === "/welcome" || url.pathname === "/sign-in-up")) {
      return hubLoginRedirect(env);
    }
    const status = await handleStatusRoutes(request, env);
    if (status) return status;
    if (url.pathname === "/webhooks/twenty") return handleWebhook(request, env);
    if (url.pathname === "/webhooks/receiver") return handleRegisteredWebhookReceiver(request, env);
    if (url.pathname === "/webhooks/stripe") return handleStripeWebhook(request, env);
    if (url.pathname === "/_ops/webhooks/self-test") return handleWebhookSelfTest(request, env);
    if (url.pathname === "/_ops/webhooks" && request.method === "GET") return webhookAdminPage(request, env);
    if (url.pathname === "/_ops/corporate-os" && request.method === "GET") return corporateOsPage(request, env);
    const jobFailures = await handleJobFailureOperations(request, env);
    if (jobFailures) return jobFailures;
    const webhookAdmin = await handleWebhookAdminApi(request, env);
    if (webhookAdmin) return webhookAdmin;
    const calendarApi = await handleCalendarIntegrationApi(request, env);
    if (calendarApi) return calendarApi;
    const recordRules = await handleRecordRules(request, env);
    if (recordRules) return recordRules;
    const providerApi = await handleProviderIntegrationApi(request, env);
    if (providerApi) return providerApi;
    const corporateOsApi = await handleCorporateOsApi(request, env);
    if (corporateOsApi) return corporateOsApi;
    const workflowWebhook=url.pathname.match(/^\/api\/workflows\/([A-Za-z0-9_-]{1,128})\/webhook$/);
    if(workflowWebhook)return handleWorkflowWebhook(request,env,workflowWebhook[1]);
    if (url.pathname === "/d1-dashboard") return handleD1Dashboard(request, env);
    const graphql = await handleGraphql(request, env);
    if (graphql) return graphql;
    const crm = await handleD1Crm(request, env);
    if (crm) return crm;
    // Signed out: the app would end on a welcome page whose password form the hub gate removed.
    // A session the hub can't confirm right now also goes there, and is not ended. If the database
    // fails, the app is served as before.
    if (hubRequired(env) && env.HUB_LOGIN_URL && opensAppPage(request)
      && await accessIdentityForRequest(request, env).then(identity => !identity, () => false)) return hubLoginRedirect(env);
    if (env.ASSETS) {
      const asset = await env.ASSETS.fetch(request);
      if (!shouldServeSpaShell(request, asset)) {
        const served = withFrontendCachePolicy(asset, url.pathname);
        return served.headers.get("content-type")?.includes("text/html") ? withDocumentPolicy(served, brandedShell(await served.text(), brandFor(env), url.origin)) : served;
      }
      // Static Assets canonicalizes `/index.html` to `/`. Fetch the canonical
      // shell directly so React Router keeps the original navigation URL.
      const fallback = await env.ASSETS.fetch(new Request(new URL("/", request.url), request));
      const headers = new Headers(fallback.headers);
      headers.set("cache-control", "no-store, max-age=0");
      headers.set("pragma", "no-cache");
      return withDocumentPolicy(new Response(null, { status: fallback.status, statusText: fallback.statusText, headers }), brandedShell(await fallback.text(), brandFor(env), url.origin));
    }
    return Response.json({ error: "not found" }, { status: 404 });
}

/** Cloudflare-native production entrypoint. Legacy Twenty runtime code is not
 * imported here and therefore cannot be bundled or reached in production. */
export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    return httpsRedirect(new URL(request.url)) ?? withSecurityHeaders(await handleFetch(request, withD1RateLimiter(env)));
  },
  async queue(batch: MessageBatch<unknown>, env: Env, ctx: ExecutionContext): Promise<void> {
    if (isEventsQueue(batch.queue)) return consumeBatch(batch as MessageBatch<never>, env);
    // Dead letters are recorded once in the job_failures ledger; re-running them as jobs re-wrapped them into the DLQ forever.
    if (isJobsDlq(batch.queue)) return consumeJobFailureBatch(batch, env);
    if (isEventsDlq(batch.queue)) return consumeEventFailureBatch(batch, env);
    return consumeJobBatch(batch as MessageBatch<never>, env);
  },
  async scheduled(event: ScheduledEvent, env: Env, ctx: ExecutionContext): Promise<void> {
    // Workflows own durable backup/export orchestration; cron only starts the
    // workflow and never performs blocking or filesystem work in the Worker.
    if (event.cron === '0 * * * *' && env.BACKUP_WF) ctx.waitUntil(env.BACKUP_WF.create({}));
    if (event.cron === '0 * * * *') ctx.waitUntil(pruneRateCounters(env).catch(() => undefined));
    if (event.cron === '*/15 * * * *') {
      ctx.waitUntil(cleanupExpiredFileUploads(env));
      ctx.waitUntil(deleteOrphanedAccountFiles(env));
      ctx.waitUntil(drainMutationOutbox(env));
      ctx.waitUntil(runG3SessionCacheSample(env, event.scheduledTime));
      ctx.waitUntil(collectOperationalContinuity(env, event.scheduledTime));
      ctx.waitUntil(cleanupImportArtifacts(env,new Date(event.scheduledTime)));
      ctx.waitUntil(enqueueCalendarReconciliation(env));
      ctx.waitUntil(runOperationsAlertCheck(env, event.scheduledTime).catch((error) => console.error('operations alert check failed', error instanceof Error ? error.message : String(error))));
    }
    if (event.cron === '* * * * *') {
      ctx.waitUntil(dispatchScheduledWorkflows(env, event.scheduledTime));
      ctx.waitUntil(reconcileQueuePublication(env,new Date(event.scheduledTime)));
      ctx.waitUntil(dispatchDueProviderSync(env,new Date(event.scheduledTime)));
      ctx.waitUntil(drainCalendarSyncOutbox(env));
    }
  },
};

export class NativeEntrypoint extends WorkerEntrypoint<Env> {}

/** Website lead intake over RPC. Reachable only through a service binding (acme-website binds
 * service "acme-crm", entrypoint "LeadIntake"), so it needs no token. Deployments without
 * LEAD_INTAKE_WORKSPACE_ID refuse every call. */
export class LeadIntake extends WorkerEntrypoint<Env> {
  async submit(lead: unknown): Promise<IntakeResult> {
    return intakeLead(this.env, lead);
  }
  /** Read-only stage/task status for the website's follow-up stop conditions. */
  async status(websiteLeadId: unknown): Promise<LeadStatus> {
    return leadStatus(this.env, websiteLeadId);
  }
  /** Logs a follow-up send as a Note on the lead's Person and Opportunity (idempotent per noteKey). */
  async note(websiteLeadId: unknown, noteKey: string, title: string, lines: string[]): Promise<{ noteId: string; created: boolean }> {
    return addLeadNote(this.env, websiteLeadId, noteKey, title, lines);
  }
}

/** Forms-site submissions over RPC. Reachable only through a service binding (entrypoint
 * "FormIntake"), so it needs no token. Deployments without FORM_INTAKE_WORKSPACE_ID refuse
 * every call. */
export class FormIntake extends WorkerEntrypoint<Env> {
  async submit(submission: unknown): Promise<FormIntakeResult> {
    return intakeForm(this.env, submission);
  }
}
