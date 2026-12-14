import { ComposerError, composerHtml } from './composer-document';
import { ledgeredWrite } from './crm-mutation-ledger';
import { crmSender, myProviderAccounts } from './provider-account-projection';
import { accessIdentityForRequest } from "./access";
import { brandFor, brandLogoUrl, memberLocale } from "./branding";
import type { Env } from "./types";
import { hubRequired, resolveHubLoginCode } from "./hub-sso";
import { handleWebhookGraphql } from "./webhook-graphql";
import { handleApiKeyGraphql } from "./api-key-graphql";
import { handleCoreWorkflowGraphql } from "./core-workflow-graphql";
import { createNativeSession, hashPassword, nativeSessionCookie, nativeSessionExpiresAt, nativeSessionIdentity, nativeSessionToken, verifyPassword } from "./native-auth";
import { workspaceSignup } from "./workspace-signup";
import { currentUserResponse } from "./current-user";
import { workspaceBootstrap } from "./workspace-bootstrap";
import { frontendClientConfig } from "./frontend-config";
import { crmCanAccessRecord, crmCustomRecordAuthorization, crmRecords, crmPermissions, crmSortDirection } from "./crm-records";
import { commitKeepingOwner, crmRoles, FINAL_OWNER, ownerChangeError } from "./crm-roles";
import { workflowEditor } from "./crm-workflow-editor";
import { crmSearch } from "./crm-search";
import { handleCrmLayouts } from "./crm-layouts";
import { toolbarRecords } from "./toolbar-records";
import { frontendGapOps } from "./frontend-gap-ops";
import { crmMergeAndDuplicates } from "./crm-merge";
import { crmMetadata } from "./crm-metadata";
import { CustomFilterError, customFilterSql } from "./crm-custom-filter";
import { workspaceMemberRecords } from "./workspace-members";
import { crmAttachments } from "./crm-attachments";
import { visibleEvents } from "./realtime-access";
import { compatibilityId } from "./compatibility-id";
import { crmTasksNotes } from "./crm-tasks-notes";
import { crmNotifications } from './crm-notifications';
import { validateWebhookDestination } from './outbound-webhooks';
import { emailRecipients, sendComposedEmail } from './crm-email';
import { requestPasswordReset, validatePasswordReset } from './password-reset';
import { workspaceLifecycle } from './workspace-lifecycle';
import { workflowRuntime } from './crm-workflow-runtime';
import { publicationLease, publishWorkflowRun } from './queue-publication';
import { billingProvider } from './billing-provider';
import { authenticatedTwoFactorOperation, createTwoFactorLoginChallenge, hasVerifiedTwoFactor, publicTwoFactorOperation } from './native-two-factor';
import { evaluateAiInput } from './ai-input-policy';
import { deleteQueuedAiChat, retryAiChat, sendAiChat } from './ai-chat';
import { crmMessageLists } from './crm-message-lists';
import { calendarOutboxStatement, calendarServicePayload, drainCalendarSyncOutbox } from './calendar-service';

type Vars = Record<string, unknown>;
type Entity = { table: string; singular: string; plural: string; columns: string[] };
const ENTITIES: Record<string, Entity> = {
  people: { table: "contacts", singular: "person", plural: "people", columns: ["id", "first_name", "last_name", "email", "created_at", "updated_at"] },
  person: { table: "contacts", singular: "person", plural: "people", columns: ["id", "first_name", "last_name", "email", "created_at", "updated_at"] },
  companies: { table: "companies", singular: "company", plural: "companies", columns: ["id", "name", "domain", "created_at", "updated_at"] },
  company: { table: "companies", singular: "company", plural: "companies", columns: ["id", "name", "domain", "created_at", "updated_at"] },
  opportunities: { table: "opportunities", singular: "opportunity", plural: "opportunities", columns: ["id", "name", "amount_cents", "stage", "company_id", "point_of_contact_id", "pipeline_id", "created_at", "updated_at"] },
  opportunity: { table: "opportunities", singular: "opportunity", plural: "opportunities", columns: ["id", "name", "amount_cents", "stage", "company_id", "point_of_contact_id", "pipeline_id", "created_at", "updated_at"] },
  activities: { table: "activities", singular: "activity", plural: "activities", columns: ["id", "type", "title", "body", "contact_id", "company_id", "opportunity_id", "due_at", "completed_at", "created_at", "updated_at"] },
  activity: { table: "activities", singular: "activity", plural: "activities", columns: ["id", "type", "title", "body", "contact_id", "company_id", "opportunity_id", "due_at", "completed_at", "created_at", "updated_at"] },
};
const camel = (key: string) => key.replace(/_([a-z])/g, (_, c) => c.toUpperCase());
function mapRow(row: Record<string, unknown>): Record<string, unknown> { const out: Record<string, unknown> = {}; for (const [key, value] of Object.entries(row)) out[camel(key)] = value; if ("firstName" in out || "lastName" in out) out.name = { firstName: out.firstName ?? "", lastName: out.lastName ?? "" }; if ("amountCents" in out) out.amount = out.amountCents == null ? null : Number(out.amountCents) / 100; return out; }
function unwrapInput(vars: Vars): Record<string, unknown> { for (const key of ["input", "data", "record", "createInput", "updateInput"]) { const value = vars[key]; if (value && typeof value === "object" && !Array.isArray(value)) { const obj = value as Record<string, unknown>; const unwrapped = (obj.data && typeof obj.data === "object" ? obj.data : obj) as Record<string, unknown>; for (const nested of ["field", "object", "record", "view"]) if (unwrapped[nested] && typeof unwrapped[nested] === "object" && !Array.isArray(unwrapped[nested])) return unwrapped[nested] as Record<string, unknown>; return unwrapped; } } return vars; }
function operationName(body: { query?: string; operationName?: string }): string { return body.operationName || body.query?.match(/\b(?:query|mutation|subscription)\s+([A-Za-z0-9_]+)/)?.[1] || ""; }
function rootField(query?: string): string | null { const match = query?.match(/\{\s*([A-Za-z_][A-Za-z0-9_]*)/); return match?.[1] ?? null; }
function entityFor(op: string): Entity | null { const match = op.match(/(?:People|Person|Companies|Company|Opportunities|Opportunity|Activities|Activity)/i)?.[0].toLowerCase(); return match ? ENTITIES[match] ?? null : null; }
function entityForRoot(root: string | null): Entity | null { if (!root) return null; const match = root.match(/(?:People|Person|Companies|Company|Opportunities|Opportunity|Activities|Activity)/i)?.[0].toLowerCase(); return match ? ENTITIES[match] ?? null : null; }
function withRoot(root: string | null, payload: Record<string, unknown>): Record<string, unknown> { return root && !(root in payload) ? { ...payload, [root]: Object.values(payload)[0] } : payload; }
function entityFromVars(vars: Vars): Entity | null { const name = String(vars.objectName ?? vars.objectType ?? vars.recordType ?? vars.table ?? "").toLowerCase(); if (name.includes("person") || name.includes("contact")) return ENTITIES.people; if (name.includes("compan")) return ENTITIES.companies; if (name.includes("opportun") || name.includes("deal")) return ENTITIES.opportunities; if (name.includes("activ") || name.includes("task") || name.includes("note")) return ENTITIES.activities; return null; }
function customObjectHint(vars: Vars): string | null {
  const raw = String(vars.objectName ?? vars.objectType ?? vars.customObjectKey ?? "").trim();
  return /^[A-Za-z][A-Za-z0-9_ -]{0,127}$/.test(raw) && !entityFromVars(vars) ? raw : null;
}
const compactObjectName = (value: string): string => value.replace(/[^A-Za-z0-9]/g, '').toLowerCase();
/** Custom-record ordering: createdAt/updatedAt in Twenty's OrderByDirection, newest first by default, id as tie-breaker. */
function customOrder(orderBy: unknown): string {
  const terms = (Array.isArray(orderBy) ? orderBy : orderBy && typeof orderBy === 'object' ? [orderBy] : []).flatMap(item => item && typeof item === 'object' ? Object.entries(item as Record<string, unknown>) : []);
  const sql = terms.map(([key, direction]) => { const column = key === 'createdAt' ? 'created_at' : key === 'updatedAt' ? 'updated_at' : null; const order = crmSortDirection(direction); return column && order ? `${column} ${order}` : null; }).filter(Boolean);
  return [...(sql.length ? sql : ['created_at DESC']), 'id'].join(',');
}
// Frontend roots: create${S}/create${P}, update${S}, delete${S}, destroy${S}, restore${S}, ${singular}, ${plural}.
const customRootHint = (root: string): string => root.replace(/^(?:findMany|findOne|getOne|createOne|createMany|updateOne|updateMany|deleteOne|deleteMany|destroyOne|destroyMany|restoreOne|restoreMany|create|update|delete|destroy|restore|aggregate)/i, '');
function valueFor(input: Record<string, unknown>, field: string): unknown { const aliases: Record<string, string[]> = { first_name: ["firstName", "name"], last_name: ["lastName"], amount_cents: ["amountCents", "amount"], point_of_contact_id: ["pointOfContactId"], company_id: ["companyId"], pipeline_id: ["pipelineId"], contact_id: ["contactId"], opportunity_id: ["opportunityId"], due_at: ["dueAt"], completed_at: ["completedAt"] }; const value = input[field] ?? (aliases[field] ?? []).map((x) => input[x]).find((x) => x !== undefined); return field === "amount_cents" && typeof value === "number" ? Math.round(value * 100) : value; }
async function sha256(value: string): Promise<string> { const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)); return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join(""); }
function unavailable(operation: string, reason: string, code = 'NOT_IMPLEMENTED'): Response {
  return Response.json({ errors: [{ message: reason, extensions: { code, operation } }] }, { status: 501 });
}
async function graphqlRequestBody(request: Request): Promise<{ query?: string; operationName?: string; variables?: Vars }> {
  if (!request.headers.get('content-type')?.toLowerCase().startsWith('multipart/form-data')) {
    return await request.json().catch(() => ({})) as { query?: string; operationName?: string; variables?: Vars };
  }
  const form = await request.formData();
  const operations = JSON.parse(String(form.get('operations') ?? '{}')) as { query?: string; operationName?: string; variables?: Vars };
  const map = JSON.parse(String(form.get('map') ?? '{}')) as Record<string, string[]>;
  operations.variables ??= {};
  for (const [part, paths] of Object.entries(map)) {
    const file = form.get(part);
    if (!(file instanceof File)) continue;
    for (const path of paths) {
      const keys = path.split('.').filter(Boolean);
      if (keys[0] === 'variables') keys.shift();
      let target: Record<string, unknown> = operations.variables;
      for (const key of keys.slice(0, -1)) {
        const next = target[key];
        target = next && typeof next === 'object' && !Array.isArray(next) ? next as Record<string, unknown> : (target[key] = {}) as Record<string, unknown>;
      }
      if (keys.length) target[keys.at(-1)!] = file;
    }
  }
  return operations;
}
function uploadContentType(filename: string): string {
  const extension = filename.toLowerCase().split('.').pop();
  return ({
    csv: 'text/csv', txt: 'text/plain', json: 'application/json', pdf: 'application/pdf',
    png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
    svg: 'image/svg+xml', doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  } as Record<string, string>)[extension ?? ''] ?? 'application/octet-stream';
}
async function enrich(env: Env, workspaceId: string, entity: Entity, row: Record<string, unknown>): Promise<Record<string, unknown>> { const out = mapRow(row); if (entity.table === "opportunities") { if (row.company_id) out.company = await env.CRM_DB!.prepare("SELECT id, name, domain FROM companies WHERE workspace_id = ? AND id = ?").bind(workspaceId, row.company_id).first(); if (row.point_of_contact_id) out.pointOfContact = await env.CRM_DB!.prepare("SELECT id, first_name as firstName, last_name as lastName, email FROM contacts WHERE workspace_id = ? AND id = ?").bind(workspaceId, row.point_of_contact_id).first(); } if (entity.table === "activities") { if (row.contact_id) out.contact = await env.CRM_DB!.prepare("SELECT id, first_name as firstName, last_name as lastName, email FROM contacts WHERE workspace_id = ? AND id = ?").bind(workspaceId, row.contact_id).first(); if (row.company_id) out.company = await env.CRM_DB!.prepare("SELECT id, name, domain FROM companies WHERE workspace_id = ? AND id = ?").bind(workspaceId, row.company_id).first(); if (row.opportunity_id) out.opportunity = await env.CRM_DB!.prepare("SELECT id, name, stage FROM opportunities WHERE workspace_id = ? AND id = ?").bind(workspaceId, row.opportunity_id).first(); } return out; }
 function listStatement(entity: Entity, vars: Vars, workspaceId: string, limit: number, offset: number): { sql: string; binds: unknown[] } { const filter = vars.filter && typeof vars.filter === "object" ? vars.filter as Record<string, unknown> : {}; const clauses = ["workspace_id = ?"]; const binds: unknown[] = [workspaceId]; const allowed: Record<string, string> = { id: "id", name: "name", firstName: "first_name", lastName: "last_name", email: "email", domain: "domain", stage: "stage", type: "type", amount: "amount_cents", amountCents: "amount_cents" }; for (const [key, value] of Object.entries(filter)) { const column = allowed[key]; if (!column || !value || typeof value !== "object") continue; const condition = value as Record<string, unknown>; if (condition.eq !== undefined) { clauses.push(`${column} = ?`); binds.push(valueFor(condition, column)); } else if (condition.ilike !== undefined) { clauses.push(`${column} LIKE ?`); binds.push(`%${String(condition.ilike).slice(0, 120)}%`); } else if (Array.isArray(condition.in) && condition.in.length > 0 && condition.in.length <= 60) { clauses.push(`${column} IN (${condition.in.map(() => "?").join(",")})`); binds.push(...condition.in); } else if (condition.gt !== undefined || condition.gte !== undefined || condition.lt !== undefined || condition.lte !== undefined) { for (const [operator, sqlOperator] of [["gt", ">"], ["gte", ">="], ["lt", "<"], ["lte", "<="]] as const) if (condition[operator] !== undefined) { clauses.push(`${column} ${sqlOperator} ?`); binds.push(condition[operator]); } } else if (condition.is === null || condition.is === "NULL") clauses.push(`${column} IS NULL`); } const order = typeof vars.orderBy === "string" && allowed[vars.orderBy] ? allowed[vars.orderBy] : "created_at"; const direction = String(vars.orderDirection ?? "DESC").toUpperCase() === "ASC" ? "ASC" : "DESC"; binds.push(limit, offset); return { sql: `SELECT * FROM ${entity.table} WHERE ${clauses.join(" AND ")} ORDER BY ${order} ${direction} LIMIT ? OFFSET ?`, binds }; }

/** Compatibility resolver for the upstream Twenty GraphQL client, backed only by tenant-scoped D1. */
export async function handleGraphql(request: Request, env: Env): Promise<Response | null> {
  // Twenty uses a second same-origin GraphQL path for metadata operations.
  // Both endpoints share the D1 compatibility resolver and auth boundary.
  const pathname = new URL(request.url).pathname.replace(/\/+$/, "") || "/";
  // Apollo's metadata client opens a same-origin SSE stream. Resolve its
  // workspace exclusively from an authenticated identity and replay the
  // workspace's Durable Object event log from the supplied cursor.
  if (pathname === "/metadata" && request.method === "GET") {
    const actor=await accessIdentityForRequest(request,env);if(!actor)return Response.json({error:'unauthorized'},{status:401});
    if (!env.CRM_DB || !env.PUBSUB_DO) return Response.json({error:'realtime unavailable'},{status:503});
    const requestedWorkspace=new URL(request.url).searchParams.get('workspaceId');
    const membership=actor.authenticationType==='api-key'&&actor.workspaceId
      ? {workspaceId:actor.workspaceId}
      : await env.CRM_DB.prepare("SELECT workspace_id AS workspaceId FROM workspace_members WHERE identity_subject=? AND status='active' AND (? IS NULL OR workspace_id=?) ORDER BY created_at LIMIT 1").bind(actor.subject,requestedWorkspace,requestedWorkspace).first<{workspaceId:string}>();
    if(!membership||requestedWorkspace&&membership.workspaceId!==requestedWorkspace)return Response.json({error:'forbidden'},{status:403});
    const parsedCursor=Number(new URL(request.url).searchParams.get('after')??request.headers.get('last-event-id')??0);const initialCursor=Number.isSafeInteger(parsedCursor)&&parsedCursor>=0?parsedCursor:0;
    // Resolves the role again on every call: it may change while the stream is open.
    const authorize=async():Promise<{revoked:'session_ended'|'membership_or_credential_revoked'}|{revoked:null;role:string}>=>{
      const current=await accessIdentityForRequest(request,env);if(!current||current.subject!==actor.subject)return{revoked:'session_ended'};
      const valid=actor.authenticationType==='api-key'
        ? await env.CRM_DB!.prepare('SELECT role FROM native_api_keys WHERE id=? AND workspace_id=? AND revoked_at IS NULL').bind(actor.subject.replace(/^api-key:/,''),membership.workspaceId).first<{role:string}>()
        : await env.CRM_DB!.prepare("SELECT COALESCE('custom:' || ra.role_id,m.role) AS role FROM workspace_members m LEFT JOIN role_assignments ra ON ra.workspace_id=m.workspace_id AND ra.identity_subject=m.identity_subject WHERE m.workspace_id=? AND m.identity_subject=? AND m.status='active'").bind(membership.workspaceId,actor.subject).first<{role:string}>();
      return valid?{revoked:null,role:valid.role}:{revoked:'membership_or_credential_revoked'};
    };
    // Chats are private to their author, but their events share the workspace channel: deliver
    // them, replayed or live, only to the thread's author. Record events follow the recipient's
    // own permissions (visibleEvents).
    const ownThreads=new Map<string,boolean>();
    const mayReceive=async(payload:unknown):Promise<boolean>=>{
      const event=(payload??{}) as {type?:unknown;threadId?:unknown};
      if(event.threadId===undefined&&!String(event.type??'').startsWith('ai.chat'))return true;
      const threadId=String(event.threadId??'');
      if(!ownThreads.has(threadId))ownThreads.set(threadId,Boolean(await env.CRM_DB!.prepare('SELECT 1 FROM ai_chat_threads WHERE workspace_id=? AND id=? AND created_by=?').bind(membership.workspaceId,threadId,actor.subject).first()));
      return ownThreads.get(threadId)!;
    };
    const stub=env.PUBSUB_DO.get(env.PUBSUB_DO.idFromName(membership.workspaceId)) as unknown as {poll(channel:string,after:number,timeoutMs:number):Promise<{id:number;payload:unknown}|null>;replay?(channel:string,after:number,limit:number):Promise<{events:Array<{id:number;payload:unknown}>;latestCursor:number;retentionFloor:number;gap:boolean;truncated:boolean}>};let cancelled=false;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const encoder = new TextEncoder();
        controller.enqueue(encoder.encode(`event: ready\ndata: ${JSON.stringify({workspaceId:membership.workspaceId,cursor:initialCursor})}\n\n`));
        void (async()=>{let cursor=initialCursor;const channel=`workspace:${membership.workspaceId}`;while(!cancelled){try{const access=await authorize();if(access.revoked!==null){controller.enqueue(encoder.encode(`event: authorization_revoked\ndata: ${JSON.stringify({reason:access.revoked})}\n\n`));controller.close();break;}
          if(stub.replay){const replay=await stub.replay(channel,cursor,1000);if(replay.gap){controller.enqueue(encoder.encode(`event: replay_required\ndata: ${JSON.stringify({requestedCursor:cursor,retentionFloor:replay.retentionFloor,latestCursor:replay.latestCursor})}\n\n`));controller.close();break;}if(replay.events.length){const visible=await visibleEvents(env,membership.workspaceId,access.role,actor.subject,replay.events.map(event=>event.payload));for(const [index,event] of replay.events.entries()){if(event.id<=cursor)continue;cursor=event.id;if(!visible[index]||!await mayReceive(event.payload))continue;controller.enqueue(encoder.encode(`id: ${event.id}\nevent: next\ndata: ${JSON.stringify(event.payload)}\n\n`));}if(replay.truncated)continue;}}
          const event=await stub.poll(channel,cursor,25_000);if(cancelled)break;
          if(event&&event.id>cursor){
            // Access may have been revoked while the poll was open. Leave the cursor where it is:
            // the next pass re-checks access first, then ends the stream.
            const now=await authorize();if(now.revoked!==null)continue;
            cursor=event.id;if(!(await visibleEvents(env,membership.workspaceId,now.role,actor.subject,[event.payload]))[0]||!await mayReceive(event.payload))continue;controller.enqueue(encoder.encode(`id: ${event.id}\nevent: next\ndata: ${JSON.stringify(event.payload)}\n\n`));}else controller.enqueue(encoder.encode(`: heartbeat ${Date.now()}\n\n`));}catch{if(!cancelled)controller.error(new Error('realtime delivery failed'));break;}}})();
      },
      cancel() { cancelled=true; },
    });
    return new Response(stream, {
      headers: { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" },
    });
  }
  if (!["/graphql", "/metadata", "/api/graphql", "/api/metadata"].includes(pathname) || request.method !== "POST") return null;
  const body = await graphqlRequestBody(request); const op = operationName(body); const requestedOp = `${op} ${body.query ?? ""}`; const vars = body.variables ?? {};
  // Twenty emits welcome-page analytics even when collection is disabled.
  // Acknowledge that it was not collected; do not persist unauthenticated data
  // or relax authorization for any other operation.
  if (op === 'TrackAnalytics' && !frontendClientConfig(new URL(request.url)).analyticsEnabled) {
    return Response.json({data:{trackAnalytics:{__typename:'Analytics',success:false}}});
  }
  // Generated Twenty auth mutations vary between top-level variables and an
  // input/data envelope; normalize both without changing the public contract.
  if (vars.input && typeof vars.input === "object" && !Array.isArray(vars.input)) Object.assign(vars, vars.input);
  if (vars.data && typeof vars.data === "object" && !Array.isArray(vars.data)) Object.assign(vars, vars.data);
  // Apollo adds __typename to ordinary queries and auth mutations. Match only
  // complete introspection field names, never the __type prefix of __typename.
  if (op === "IntrospectionQuery" || /\b__(?:schema|type)\b/.test(body.query ?? "")) return Response.json({ data: { __schema: { queryType: { name: "Query" }, mutationType: { name: "Mutation" }, types: [] } } });
  if (/GetCurrentUser|CurrentUser|^Me$/i.test(op) && !request.headers.get("cf-access-jwt-assertion") && !request.headers.get("authorization")) { const native = await nativeSessionIdentity(request, env); if (!native) return new Response(JSON.stringify({ data: { currentUser: null, me: null } }), { headers: { "content-type": "application/json", "cache-control": "no-store", "set-cookie": "twenty_session=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0" } }); }
  // These are public welcome-page bootstrap queries. A stale native session
  // cookie must not turn them into protected requests; actual CRM operations
  // still require a valid server-side session below.
  if (/AvailableWorkspacesForAuth|AvailableWorkspacesForSignIn|GetWorkspaceCreationDefaults/i.test(op) && env.CRM_DB && !request.headers.get("cf-access-jwt-assertion") && !request.headers.get("authorization")) {
    const native = await nativeSessionIdentity(request, env);
    const suggestedName = native?.email ? `${native.email.split('@')[0]}'s workspace` : '';
    const defaults = { displayName: suggestedName, subdomain: '' };
    return Response.json({ data: { availableWorkspaces: { availableWorkspacesForSignIn: [], availableWorkspacesForSignUp: [] }, availableWorkspacesForAuth: [], workspaceCreationDefaults: defaults, getWorkspaceCreationDefaults: defaults } });
  }
  if (/GetPublicWorkspaceDataByDomain|GetPublicWorkspaceDataById|CheckWorkspaceSubdomainAvailability|getPublicWorkspaceDataByDomain|getPublicWorkspaceDataById/i.test(`${op} ${body.query ?? ""}`) && env.CRM_DB) {
    const domain = String(vars.domain ?? vars.subdomain ?? vars.origin ?? "").trim().toLowerCase(); const id = String(vars.workspaceId ?? vars.id ?? "");
    const requested = `${op} ${body.query ?? ""}`;
    if (/CheckWorkspaceSubdomainAvailability/i.test(requested)) {
      const isValid = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(domain);
      const exists = isValid ? await env.CRM_DB.prepare("SELECT 1 FROM workspace_subdomains WHERE subdomain = ? COLLATE NOCASE LIMIT 1").bind(domain).first() : null;
      const suffix = crypto.randomUUID().slice(0, 4);
      return Response.json({ data: { checkWorkspaceSubdomainAvailability: {
        isValid, available: isValid && !exists, suggestedSubdomain: isValid && !exists ? domain : `${domain.replace(/-+$/,'').slice(0,58) || 'workspace'}-${suffix}`,
        suggestedSubdomains: exists ? [`${domain.slice(0,58)}-${suffix}`] : [],
      } } });
    }
    const workspace = id ? await env.CRM_DB.prepare("SELECT id, name, created_at as createdAt FROM workspaces WHERE id = ? LIMIT 1").bind(id).first() : domain ? await env.CRM_DB.prepare("SELECT id, name, created_at as createdAt FROM workspaces WHERE lower(name) = ? LIMIT 1").bind(domain).first() : null;
    const authProviders = { google: false, magicLink: false, password: !hubRequired(env), microsoft: false, sso: [] };
    const publicWorkspace = { ...(workspace ?? {}), displayName: brandFor(env).id ? brandFor(env).name : workspace?.name ?? "Twenty", logo: brandLogoUrl(brandFor(env), new URL(request.url).origin), authProviders, authBypassProviders: { google: false, password: false, microsoft: false }, isPublicInviteLinkEnabled: false, workspaceUrls: { subdomainUrl: new URL(request.url).origin, customUrl: null } };
    return Response.json({ data: { publicWorkspaceData: publicWorkspace, workspace: publicWorkspace, getPublicWorkspaceDataByDomain: publicWorkspace, getPublicWorkspaceDataById: publicWorkspace } });
  }
  // Behind the hub there is no CRM password: don't reveal which emails exist or send reset mails
  // for a password that can't be used to sign in.
  if (/CheckUserExists|EmailPasswordResetLink|ValidatePasswordResetToken|UpdatePasswordViaResetToken/i.test(op) && hubRequired(env)) return Response.json({ errors: [{ message: 'accounts are managed by the hub; sign in there', extensions: { code: 'HUB_REQUIRED', hubLoginUrl: env.HUB_LOGIN_URL ?? null } }] }, { status: 403 });
  if (/CheckUserExists/i.test(op) && env.CRM_DB) {
    const email = String(vars.email ?? "").trim().toLowerCase();
    const row = email ? await env.CRM_DB.prepare("SELECT id FROM native_users WHERE email = ? COLLATE NOCASE LIMIT 1").bind(email).first<{ id: string }>() : null;
    const availableWorkspacesCount = row
      ? Number((await env.CRM_DB.prepare("SELECT COUNT(*) as count FROM workspace_members WHERE identity_subject = ? AND status = 'active'").bind(`user:${row.id}`).first<{ count: number }>())?.count ?? 0)
      : 0;
    return Response.json({ data: { checkUserExists: { exists: Boolean(row), availableWorkspacesCount, isEmailVerified: false } } });
  }
  // Invite links are resolved before a session exists.  Invitation hashes are
  // stored as one-way digests, so only an exact stored hash may reveal the
  // workspace; unknown/expired hashes return a valid null payload rather than
  // falling through to the authenticated boundary.
  if (/GetWorkspaceFromInviteHash/i.test(op) && env.CRM_DB) {
    const inviteHash = String(vars.inviteHash ?? vars.workspaceInviteHash ?? vars.hash ?? "").trim();
    const row = inviteHash ? await env.CRM_DB.prepare("SELECT i.id, i.email, i.role, i.status, i.expires_at as expiresAt, w.id as workspaceId, w.name as workspaceName FROM workspace_invitations i JOIN workspaces w ON w.id = i.workspace_id WHERE i.token_hash = ? AND i.status = 'pending' AND i.expires_at > ? LIMIT 1").bind(inviteHash, new Date().toISOString()).first() : null;
    const workspace = row ? { id: row.workspaceId, name: row.workspaceName, displayName: row.workspaceName } : null;
    return Response.json({ data: { findWorkspaceFromInviteHash: workspace ? { __typename: 'Workspace', ...workspace, displayName: (workspace as Record<string, unknown>).displayName ?? (workspace as Record<string, unknown>).name ?? null, logo: (workspace as Record<string, unknown>).logo ?? null, allowImpersonation: false } : null, workspaceFromInviteHash: workspace, getWorkspaceFromInviteHash: workspace, workspace, invitation: row ? { id: row.id, email: row.email, role: row.role, expiresAt: row.expiresAt } : null } });
  }
  // The upstream client preloads minimal metadata on the unauthenticated
  // welcome route. Keep that bootstrap request non-failing; full metadata is
  // returned after the membership boundary below.
  if (/FindMinimalMetadata/i.test(op) && !request.headers.get("cf-access-jwt-assertion") && !request.headers.get("authorization") && !(await nativeSessionIdentity(request, env))) {
    const minimalMetadata = { objectMetadataItems: [], views: [], collectionHashes: [], fields: [], objects: [] };
    return Response.json({ data: { minimalMetadata, findMinimalMetadata: minimalMetadata, findManyObjectMetadata: [], objectMetadataItems: [], views: [], collectionHashes: {} } });
  }
  if (/GetInviteSuggestions/i.test(op)) return Response.json({ data: { getInviteSuggestions: [], inviteSuggestions: [] } });
  if (/GetLoginTokenFromCredentials|^SignIn$/i.test(op) && hubRequired(env)) return Response.json({ errors: [{ message: 'password sign-in is disabled; sign in through the hub', extensions: { code: 'HUB_REQUIRED', hubLoginUrl: env.HUB_LOGIN_URL ?? null } }] }, { status: 403 });
  if (/GetLoginTokenFromCredentials/i.test(op) && env.CRM_DB) {
    const email=String(vars.email??'').trim().toLowerCase(),password=String(vars.password??'');
    const limited=await signInRateLimited(request,env,email);if(limited)return limited;
    const user=await env.CRM_DB.prepare('SELECT id,email,password_hash as passwordHash,password_salt as passwordSalt FROM native_users WHERE email=? COLLATE NOCASE LIMIT 1').bind(email).first<{id:string;email:string;passwordHash:string;passwordSalt:string}>();
    if(!user||!(await verifyPassword(password,user.passwordHash,user.passwordSalt)))return Response.json({errors:[{message:'invalid email or password'}]},{status:401});
    const workspace=await env.CRM_DB.prepare("SELECT workspace_id as workspaceId FROM workspace_members WHERE identity_subject=? AND status='active' ORDER BY created_at LIMIT 1").bind(`user:${user.id}`).first<{workspaceId:string}>();
    if(!workspace)return Response.json({errors:[{message:'no active workspace'}]},{status:403});
    const requiresTwoFactor=await hasVerifiedTwoFactor(env,user.id);
    const issued=requiresTwoFactor?await createTwoFactorLoginChallenge(env,user.id,workspace.workspaceId):await createNativeSession(env,user.id,workspace.workspaceId);
    const login={token:requiresTwoFactor?(issued as {token:string}).token:(issued as {id:string}).id,expiresAt:issued.expiresAt};
    const headers:Record<string,string>={'content-type':'application/json','cache-control':'no-store'};if(!requiresTwoFactor)headers['set-cookie']=nativeSessionCookie(login.token,env.SESSION_COOKIE_DOMAIN);
    return new Response(JSON.stringify({data:{getLoginTokenFromCredentials:{loginToken:login}}}),{headers});
  }
  // Behind the hub every account, including invite acceptance, is provisioned by hub SSO.
  if (/^SignUp$|SignUpInNewWorkspace|SignUpInWorkspace/i.test(op) && hubRequired(env)) return Response.json({ errors: [{ message: 'sign-up is disabled; sign in through the hub', extensions: { code: 'HUB_REQUIRED', hubLoginUrl: env.HUB_LOGIN_URL ?? null } }] }, { status: 403 });
  if (/^SignUp$|SignUpInNewWorkspace/i.test(op) && !publicSignupAllowed(env) && !(await nativeSessionIdentity(request, env))?.subject.startsWith('user:')) return Response.json({ errors: [{ message: 'public sign-up is disabled; ask an administrator for an invitation' }] }, { status: 403 });
  if (/SignUpInNewWorkspace|SignUpInWorkspace/i.test(op) && env.CRM_DB) return workspaceSignup(request, env, vars, unwrapInput(vars), op);
  if (env.CRM_DB) { const twoFactor=await publicTwoFactorOperation(op,vars,env);if(twoFactor)return twoFactor; }
  if (/GetAuthTokensFromLoginToken|VerifyEmailAndGetLoginToken|VerifyEmailAndGetWorkspaceAgnosticToken/i.test(op) && env.CRM_DB) { const rawLoginToken = String(vars.loginToken ?? vars.token ?? ""); const loginToken = (await resolveHubLoginCode(env, rawLoginToken)) ?? rawLoginToken; const session = await env.CRM_DB.prepare("SELECT id, expires_at as expiresAt FROM native_sessions WHERE id = ? AND revoked_at IS NULL AND expires_at > ? LIMIT 1").bind(loginToken, new Date().toISOString()).first<{ id: string; expiresAt: string }>(); if (!session) return Response.json({ errors: [{ message: "login token is invalid or expired" }] }, { status: 401 }); const token = { token: session.id, expiresAt: session.expiresAt }; const tokens = { accessOrWorkspaceAgnosticToken: token, refreshToken: token }; return new Response(JSON.stringify({ data: { getAuthTokensFromLoginToken: { tokens, accessToken: token, refreshToken: token }, verifyEmailAndGetLoginToken: { loginToken: token }, verifyEmailAndGetWorkspaceAgnosticToken: { token } } }), { headers: { "content-type": "application/json", "cache-control": "no-store", "set-cookie": nativeSessionCookie(session.id,env.SESSION_COOKIE_DOMAIN) } }); }
  if (/^SignIn$/i.test(op)) {
    if (!env.CRM_DB) return Response.json({ errors: [{ message: "CRM database unavailable" }] }, { status: 503 });
    const email = String(vars.email ?? "").trim().toLowerCase(); const password = String(vars.password ?? "");
    const limited = await signInRateLimited(request, env, email); if (limited) return limited;
    const user = await env.CRM_DB.prepare("SELECT id, email, password_hash as passwordHash, password_salt as passwordSalt FROM native_users WHERE email = ? COLLATE NOCASE LIMIT 1").bind(email).first<{ id: string; email: string; passwordHash: string; passwordSalt: string }>();
    if (!user || !(await verifyPassword(password, user.passwordHash, user.passwordSalt))) return Response.json({ errors: [{ message: "invalid email or password" }] }, { status: 401 });
    const workspace = await env.CRM_DB.prepare("SELECT workspace_id as workspaceId FROM workspace_members WHERE identity_subject = ? AND status = 'active' ORDER BY created_at LIMIT 1").bind(`user:${user.id}`).first<{ workspaceId: string }>();
    if (!workspace) return Response.json({ errors: [{ message: "no active workspace" }] }, { status: 403 });
    if(await hasVerifiedTwoFactor(env,user.id)){const challenge=await createTwoFactorLoginChallenge(env,user.id,workspace.workspaceId);return Response.json({data:{signIn:{availableWorkspaces:{availableWorkspacesForSignIn:[{id:workspace.workspaceId,displayName:workspace.workspaceId,loginToken:challenge.token}]},tokens:null}}},{headers:{'cache-control':'no-store'}});}
    const session = await createNativeSession(env, user.id, workspace.workspaceId); const token = { token: session.id, expiresAt: session.expiresAt };
    return new Response(JSON.stringify({ data: { signIn: { availableWorkspaces: { availableWorkspacesForSignIn: [{ id: workspace.workspaceId, displayName: workspace.workspaceId, loginToken: session.id }] }, tokens: { accessOrWorkspaceAgnosticToken: token, refreshToken: token } } } }), { headers: { "content-type": "application/json", "cache-control": "no-store", "set-cookie": nativeSessionCookie(session.id,env.SESSION_COOKIE_DOMAIN) } });
  }
  if (/^SignUp$/i.test(op)) {
    if (!env.CRM_DB) return Response.json({ errors: [{ message: "CRM database unavailable" }] }, { status: 503 });
    const email = String(vars.email ?? "").trim().toLowerCase(); const password = String(vars.password ?? "");
    if (!/^\S+@\S+\.\S+$/.test(email) || password.length < 10 || password.length > 256) return Response.json({ errors: [{ message: "email or password does not meet requirements" }] }, { status: 400 });
    const existing = await env.CRM_DB.prepare("SELECT id FROM native_users WHERE email = ? COLLATE NOCASE").bind(email).first(); if (existing) return Response.json({ errors: [{ message: "account already exists" }] }, { status: 409 });
    const userId = crypto.randomUUID(); const workspaceId = crypto.randomUUID(); const now = new Date().toISOString(); const passwordData = await hashPassword(password); const workspaceName = `${email.split("@")[0]}'s workspace`;
    await env.CRM_DB.batch([env.CRM_DB.prepare("INSERT INTO native_users (id, email, password_hash, password_salt, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)").bind(userId, email, passwordData.hash, passwordData.salt, now, now), env.CRM_DB.prepare("INSERT INTO workspaces (id, name, created_at) VALUES (?, ?, ?)").bind(workspaceId, workspaceName, now), env.CRM_DB.prepare("INSERT INTO workspace_members (workspace_id, identity_subject, role, status, created_at) VALUES (?, ?, 'owner', 'active', ?)").bind(workspaceId, `user:${userId}`, now)]);
    const session = await createNativeSession(env, userId, workspaceId); const token = { token: session.id, expiresAt: session.expiresAt };
    return new Response(JSON.stringify({ data: { signUp: { availableWorkspaces: { availableWorkspacesForSignUp: [{ id: workspaceId, displayName: workspaceName, loginToken: session.id }] }, tokens: { accessOrWorkspaceAgnosticToken: token, refreshToken: token } } } }), { headers: { "content-type": "application/json", "cache-control": "no-store", "set-cookie": nativeSessionCookie(session.id,env.SESSION_COOKIE_DOMAIN) } });
  }
  if (/EmailPasswordResetLink/i.test(op) && env.CRM_DB) {
    return requestPasswordReset(request, env, String(vars.email ?? ""));
  }
  if (/ValidatePasswordResetToken/i.test(op) && env.CRM_DB) {
    return validatePasswordReset(env, String(vars.token ?? vars.passwordResetToken ?? vars.resetToken ?? ""));
  }
  if (/UpdatePasswordViaResetToken/i.test(op) && env.CRM_DB) {
    const token = String(vars.token ?? vars.passwordResetToken ?? vars.resetToken ?? ''); const password = String(vars.password ?? vars.newPassword ?? '');
    if (password.length < 10 || password.length > 256) return Response.json({ errors: [{ message: 'password does not meet requirements' }] }, { status: 400 });
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token)); const tokenHash = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
    const row = await env.CRM_DB.prepare('SELECT id, user_id as userId, expires_at as expiresAt, used_at as usedAt FROM native_password_resets WHERE token_hash = ? LIMIT 1').bind(tokenHash).first<{ id: string; userId: string; expiresAt: string; usedAt: string | null }>(); const now = new Date().toISOString();
    if (!row || row.usedAt || row.expiresAt <= now) return Response.json({ errors: [{ message: 'password reset token is invalid or expired' }] }, { status: 400 });
    const passwordData = await hashPassword(password); const consumptionMarker = `${now}:${crypto.randomUUID()}`;
    const results = await env.CRM_DB.batch([
      env.CRM_DB.prepare('UPDATE native_password_resets SET used_at = ? WHERE id = ? AND used_at IS NULL AND expires_at > ?').bind(consumptionMarker, row.id, now),
      env.CRM_DB.prepare('UPDATE native_users SET password_hash = ?, password_salt = ?, updated_at = ? WHERE id = ? AND EXISTS (SELECT 1 FROM native_password_resets WHERE id = ? AND used_at = ?)').bind(passwordData.hash, passwordData.salt, now, row.userId, row.id, consumptionMarker),
      env.CRM_DB.prepare('UPDATE native_sessions SET revoked_at = ? WHERE identity_subject = ? AND revoked_at IS NULL AND EXISTS (SELECT 1 FROM native_password_resets WHERE id = ? AND used_at = ?)').bind(now, `user:${row.userId}`, row.id, consumptionMarker),
    ]);
    if (Number(results[0]?.meta?.changes ?? 0) !== 1 || Number(results[1]?.meta?.changes ?? 0) !== 1) return Response.json({ errors: [{ message: 'password reset token was already consumed' }] }, { status: 409 });
    return Response.json({ data: { updatePasswordViaResetToken: { success: true } } });
  }
  if (/Impersonate|StopImpersonation/i.test(op)) return unavailable(op,'Impersonation is disabled in the Cloudflare-native runtime','NOT_IMPLEMENTED');
  const actor = await accessIdentityForRequest(request, env);
  if (!actor) return Response.json({ errors: [{ message: "unauthorized", extensions: { code: "UNAUTHENTICATED" } }] }, { headers: { "cache-control": "no-store" } });
  if (!env.CRM_DB) return Response.json({ errors: [{ message: "CRM database unavailable" }] }, { status: 503 });
  const requestedWorkspaceId = request.headers.get("x-workspace-id") || String(vars.workspaceId ?? ((vars.workspace && typeof vars.workspace === "object") ? (vars.workspace as Record<string, unknown>).id : "") ?? "");
  // A native login token is workspace-scoped. The client may retain the prior
  // x-workspace-id briefly during a same-origin switch. Accept that stale ID
  // only when the same identity is an active member there; forged or foreign
  // tenant IDs still fail closed. The authenticated session selects the data.
  if (actor.authenticationType === "native-session" && actor.workspaceId && requestedWorkspaceId && requestedWorkspaceId !== actor.workspaceId) {
    const staleMembership = await env.CRM_DB.prepare("SELECT 1 FROM workspace_members WHERE workspace_id = ? AND identity_subject = ? AND status = 'active' LIMIT 1").bind(requestedWorkspaceId, actor.subject).first();
    if (!staleMembership) return Response.json({ errors: [{ message: "forbidden" }] }, { status: 403 });
  }
  let workspaceId = actor.authenticationType === "native-session" && actor.workspaceId
    ? actor.workspaceId
    : requestedWorkspaceId;
  if (!workspaceId) {
    const membership = await env.CRM_DB.prepare("SELECT workspace_id as workspaceId FROM workspace_members WHERE identity_subject = ? AND status = 'active' ORDER BY created_at LIMIT 1").bind(actor.subject).first<{ workspaceId: string }>();
    workspaceId = membership?.workspaceId ?? "";
  }
  // Cloudflare Access has already authenticated this identity.  Provision its
  // first CRM session into the shared Observatorio workspace so standard
  // members do not need a second password database.  Native `user:*` accounts
  // still require explicit signup and are never silently created here.
  if (!workspaceId && env.AUTO_PROVISION_ACCESS_MEMBERS === "true" && !actor.subject.startsWith("user:")) {
    const provisionedWorkspaceId = "observatorio-publico";
    const now = new Date().toISOString();
    await env.CRM_DB.batch([
      env.CRM_DB.prepare("INSERT OR IGNORE INTO workspaces (id, name, created_at) VALUES (?, ?, ?)").bind(provisionedWorkspaceId, "Observatorio Público", now),
      env.CRM_DB.prepare("INSERT OR IGNORE INTO workspace_members (workspace_id, identity_subject, role, status, created_at) VALUES (?, ?, 'member', 'active', ?)").bind(provisionedWorkspaceId, actor.subject, now),
      env.CRM_DB.prepare("INSERT OR IGNORE INTO voter_profiles (workspace_id, identity_subject, display_name, locale, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)").bind(provisionedWorkspaceId, actor.subject, actor.email?.split("@")[0] ?? actor.actor, brandFor(env).locale, now, now),
    ]);
    workspaceId = provisionedWorkspaceId;
  }
  if (!workspaceId) return Response.json({ errors: [{ message: "x-workspace-id required" }] }, { status: 400 });
  const member = actor.authenticationType === "api-key"
    ? actor.workspaceId === workspaceId && actor.workspaceRole ? { role: actor.workspaceRole } : null
    : await env.CRM_DB.prepare("SELECT COALESCE('custom:' || ra.role_id,m.role) AS role FROM workspace_members m JOIN workspaces w ON w.id=m.workspace_id LEFT JOIN workspace_lifecycle wl ON wl.workspace_id=w.id LEFT JOIN role_assignments ra ON ra.workspace_id=m.workspace_id AND ra.identity_subject=m.identity_subject WHERE m.workspace_id = ? AND m.identity_subject = ? AND m.status = 'active' AND COALESCE(wl.activation_status,'ACTIVE')!='DELETING' LIMIT 1").bind(workspaceId, actor.subject).first<{ role: string }>();
  if (!member) return Response.json({ errors: [{ message: "forbidden" }] }, { status: 403 });
  const lifecycle = await workspaceLifecycle(op, vars, env, workspaceId, { subject: actor.subject, role: member.role });
  if (lifecycle) return lifecycle;
  const runtime = await workflowRuntime(op, vars, env, workspaceId, { subject: actor.subject, role: member.role });
  if (runtime) return runtime;
  const billing = await billingProvider(op, vars, request, env, workspaceId, { subject: actor.subject, role: member.role });
  if (billing) return billing;
  const roles = await crmRoles(op, vars, env, workspaceId, member.role);
  if (roles) return roles;
  const gap = await frontendGapOps(op, vars, env, workspaceId, member);
  if (gap) return gap;
  const workflowEditing = await workflowEditor(op, vars, env, workspaceId, member.role, actor.subject);
  if (workflowEditing) return workflowEditing;
  const notifications=await crmNotifications(op,body.query??'',vars,env,workspaceId,member.role,actor.subject);
  if(notifications)return notifications;
  const messageLists=await crmMessageLists(op,vars,env,workspaceId,{subject:actor.subject,role:member.role});
  if(messageLists)return messageLists;
  const twoFactor=await authenticatedTwoFactorOperation(op,vars,env,actor,nativeSessionToken(request));
  if(twoFactor)return twoFactor;
  const search = await crmSearch(op, body.query ?? '', vars, env, workspaceId, member.role, actor.subject);
  if (search) return search;
  const attachments = await crmAttachments(op, body.query ?? '', vars, env, workspaceId, member.role, actor.subject);
  if (attachments) return attachments;
  const tasksNotes = await crmTasksNotes(op, body.query ?? '', vars, env, workspaceId, member.role, actor.subject);
  if (tasksNotes) return tasksNotes;
  // Merge / find duplicates render their results through this same handler (auth + field policies).
  const merged = await crmMergeAndDuplicates(op, vars, env, workspaceId, member.role, actor.subject, async (operationName, root, variables) => {
    const response = (await handleGraphql(new Request(request.url, { method: 'POST', headers: request.headers, body: JSON.stringify({ operationName, variables, query: `query ${operationName} { ${root} { id } }` }) }), env))!;
    const result = await response.json() as Record<string, any>;
    return { status: response.status, data: result.data?.[root], body: result };
  });
  if (merged) return merged;
  const records = await crmRecords(op, body.query ?? '', vars, env, workspaceId, member.role, actor.subject);
  if (records) return records;
  const coreWorkflow = await handleCoreWorkflowGraphql(op, vars, env, workspaceId, member.role, actor.subject);
  if (coreWorkflow) return coreWorkflow;
  const toolbar = await toolbarRecords(op, body.query ?? '', vars, env, workspaceId, member.role);
  if (toolbar) return toolbar;
  const layouts = await handleCrmLayouts(op, env, workspaceId, vars, {subject:actor.subject,role:member.role});
  if (layouts) return layouts;
  const workspaceMembers = await workspaceMemberRecords(op,vars,env,workspaceId,{subject:actor.subject,role:member.role});
  if (workspaceMembers) return workspaceMembers;
  if (/GetAiChatUsage/i.test(op)) {
    const usage = await env.CRM_DB.prepare("SELECT COUNT(*) AS messages, COALESCE(SUM(LENGTH(content)),0) AS characters FROM ai_chat_messages WHERE workspace_id=?").bind(workspaceId).first<{messages:number;characters:number}>();
    return Response.json({ data: { aiChatUsage: { used: Number(usage?.messages ?? 0), messages: Number(usage?.messages ?? 0), characters: Number(usage?.characters ?? 0), limit: 1000 } } });
  }
  if (/GetApprovedAccessDomains|GetSSOIdentityProviders|GetEmailingDomains|GetUsageAnalytics|GetResourceCreditUsage/i.test(op)) {
    const empty = { edges: [], nodes: [], totalCount: 0, pageInfo: { hasNextPage: false, hasPreviousPage: false } };
    return Response.json({ data: { applications: empty, webhooks: empty, workspaceInvitations: [], invitations: [], roles: [{ id: "member", name: "Member", label: "Member" }, { id: "admin", name: "Admin", label: "Admin" }], approvedAccessDomains: [], ssoIdentityProviders: [], emailingDomains: [], usageAnalytics: [], aiChatUsage: { used: 0, limit: 0 }, resourceCreditUsage: { used: 0, limit: 0 } } });
  }
  const bootstrap = await workspaceBootstrap(op, env, workspaceId, vars, {subject:actor.subject,role:member.role});
  if (bootstrap) return bootstrap;
  // Unknown aliases must not reach legacy broad metadata writers that lack
  // the scoped ownership/admin validation used by the exact handlers above.
  if (/ObjectMetadata|FieldMetadata|NavigationMenu|CommandMenu|PageLayout|Widget|View/i.test(op) && /Create|Update|Upsert|Delete|Destroy|Reset|Duplicate/i.test(op)) {
    return Response.json({errors:[{message:'Unsupported metadata mutation',extensions:{code:'UNSUPPORTED_OPERATION'}}]},{status:400});
  }
  // GetCurrentUser includes metadata fragments in its selection set. Routing
  // on the entire document incorrectly returned metadata instead of the user.
  if (/^(FindMinimalMetadata|FindManyObjectMetadata|ObjectMetadataItems|FindManyViews|ViewMetadata|FindManyFields|FieldMetadata|FindManyIndexMetadata|FindManyViewFields)$/i.test(op)) {
    const now = new Date().toISOString();
    const objectMetadataItems = [
      { id: `${workspaceId}:person`, nameSingular: "person", namePlural: "people", labelSingular: "Person", labelPlural: "People", icon: "IconUser", isActive: true, isSystem: true, isRemote: false, createdAt: now, updatedAt: now },
      { id: `${workspaceId}:company`, nameSingular: "company", namePlural: "companies", labelSingular: "Company", labelPlural: "Companies", icon: "IconBuildingSkyscraper", isActive: true, isSystem: true, isRemote: false, createdAt: now, updatedAt: now },
      { id: `${workspaceId}:opportunity`, nameSingular: "opportunity", namePlural: "opportunities", labelSingular: "Opportunity", labelPlural: "Opportunities", icon: "IconTargetArrow", isActive: true, isSystem: true, isRemote: false, createdAt: now, updatedAt: now },
      { id: `${workspaceId}:activity`, nameSingular: "activity", namePlural: "activities", labelSingular: "Activity", labelPlural: "Activities", icon: "IconTimelineEvent", isActive: true, isSystem: true, isRemote: false, createdAt: now, updatedAt: now },
    ];
    const views: unknown[] = [];
    const fieldMetadataItems = objectMetadataItems.flatMap((object) => [
      { id: `${object.id}:id`, objectMetadataId: object.id, name: "id", label: "ID", type: "TEXT", isActive: true, isSystem: true },
      { id: `${object.id}:createdAt`, objectMetadataId: object.id, name: "createdAt", label: "Created At", type: "DATE_TIME", isActive: true, isSystem: true },
      { id: `${object.id}:updatedAt`, objectMetadataId: object.id, name: "updatedAt", label: "Updated At", type: "DATE_TIME", isActive: true, isSystem: true },
    ]);
    const minimalMetadata = { objectMetadataItems, views, collectionHashes: [], fields: fieldMetadataItems, objects: objectMetadataItems };
    return Response.json({ data: { minimalMetadata, findMinimalMetadata: minimalMetadata, objectMetadataItems, findManyObjectMetadata: objectMetadataItems, views, findManyViews: views, fieldMetadataItems, fields: fieldMetadataItems, findManyFields: fieldMetadataItems, indexMetadataItems: [], findManyIndexMetadata: [], viewFields: [], findManyViewFields: [], collectionHashes: [] } });
  }
  if (/^(GetCurrentUser|CurrentUser|Me)$/i.test(op)) return currentUserResponse(request, env, actor, workspaceId);
  // The hub owns identity, and hub sign-in once linked accounts by email: a self-assigned,
  // unverified email could take over another person's sign-in. No deployment offers an
  // email-verification flow, so self-service email change is refused everywhere.
  if (/UpdateUserEmail/i.test(op) && hubRequired(env)) return Response.json({ errors: [{ message: 'your email is managed by the hub; change it there', extensions: { code: 'HUB_REQUIRED', hubLoginUrl: env.HUB_LOGIN_URL ?? null } }] }, { status: 403 });
  if (/UpdateUserEmail/i.test(op)) return Response.json({ errors: [{ message: 'email changes require verification, which is not available; ask an administrator', extensions: { code: 'EMAIL_VERIFICATION_REQUIRED' } }] }, { status: 403 });
  if (/Session/i.test(op) || /SignOut|RenewToken|RevokeAllOtherUserSessions/i.test(op)) {
    const now = new Date();
    const currentSessionId = nativeSessionToken(request);
    const requestedSessionId = String(vars.sessionId ?? vars.id ?? "");
    if (/^SignOut$/i.test(op)) {
      if (currentSessionId) await env.CRM_DB.prepare("UPDATE native_sessions SET revoked_at = ? WHERE workspace_id = ? AND identity_subject = ? AND id = ? AND revoked_at IS NULL").bind(now.toISOString(), workspaceId, actor.subject, currentSessionId).run();
      return new Response(JSON.stringify({ data: { signOut: { success: true } } }), { headers: { "content-type": "application/json", "cache-control": "no-store", "set-cookie": "twenty_session=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0" } });
    }
    if (/^RenewToken$/i.test(op)) {
      if (!currentSessionId || !actor.subject.startsWith("user:")) return Response.json({ errors: [{ message: "native session required" }] }, { status: 401 });
      const expiresAt = nativeSessionExpiresAt(now);
      const changed = await env.CRM_DB.prepare("UPDATE native_sessions SET expires_at = ?, last_seen_at = ? WHERE id = ? AND workspace_id = ? AND identity_subject = ? AND revoked_at IS NULL").bind(expiresAt, now.toISOString(), currentSessionId, workspaceId, actor.subject).run();
      if (Number(changed.meta?.changes ?? 0) !== 1) return Response.json({ errors: [{ message: "session is no longer active" }] }, { status: 401 });
      const token = { token: currentSessionId, expiresAt };
      return new Response(JSON.stringify({ data: { renewToken: { accessToken: token, refreshToken: token, tokens: { accessOrWorkspaceAgnosticToken: token, refreshToken: token } } } }), { headers: { "content-type": "application/json", "cache-control": "no-store", "set-cookie": nativeSessionCookie(currentSessionId,env.SESSION_COOKIE_DOMAIN) } });
    }
    if (/RevokeAllOtherUserSessions/i.test(op)) {
      if (!currentSessionId) return Response.json({ errors: [{ message: "native session required" }] }, { status: 401 });
      await env.CRM_DB.prepare("UPDATE native_sessions SET revoked_at = ? WHERE workspace_id = ? AND identity_subject = ? AND id <> ? AND revoked_at IS NULL").bind(now.toISOString(), workspaceId, actor.subject, currentSessionId).run();
    } else if (/RevokeUserSession/i.test(op)) {
      if (!requestedSessionId || requestedSessionId === currentSessionId) return Response.json({ errors: [{ message: "use sign out to revoke the current session" }] }, { status: 400 });
      const changed = await env.CRM_DB.prepare("UPDATE native_sessions SET revoked_at = ? WHERE workspace_id = ? AND identity_subject = ? AND id = ? AND revoked_at IS NULL").bind(now.toISOString(), workspaceId, actor.subject, requestedSessionId).run();
      if (Number(changed.meta?.changes ?? 0) !== 1) return Response.json({ errors: [{ message: "active session not found" }] }, { status: 404 });
    }
    const rows = await env.CRM_DB.prepare("SELECT id, created_at as createdAt, last_seen_at as lastActiveAt, expires_at as expiresAt, revoked_at as revokedAt FROM native_sessions WHERE workspace_id = ? AND identity_subject = ? ORDER BY created_at DESC LIMIT 50").bind(workspaceId, actor.subject).all<Record<string,unknown>>();
    const sessions = rows.results.map(session => ({ __typename:'UserSession', ...session, isCurrent:session.id===currentSessionId, userAgent:null, ipAddress:null, location:null }));
    return Response.json({ data: { currentUserSessions: sessions, sessions, revokeUserSession: { success: true }, revokeAllOtherUserSessions: { success: true } } });
  }

  if (/ApplicationConnectedAccounts/i.test(op)) { const rows = await env.CRM_DB.prepare("SELECT id, account_type as accountType, name, status, created_at as createdAt, updated_at as updatedAt FROM integration_accounts WHERE workspace_id = ? ORDER BY updated_at DESC LIMIT 200").bind(workspaceId).all(); return Response.json({ data: { applicationConnectedAccounts: rows.results, connectedAccounts: rows.results } }); }
  if (/GetAdminChatThreadMessages|GetAdminChatThreads|GetAdminWorkspaceChatThreads/i.test(op)) {
    if (!['owner','admin'].includes(member.role)) return Response.json({ errors: [{ message: 'admin access required' }] }, { status: 403 });
    const threadId = String(vars.threadId ?? vars.id ?? "");
    if (/Messages/i.test(op) && threadId) {
      const rows = await env.CRM_DB.prepare("SELECT id, role, content, created_at as createdAt FROM ai_chat_messages WHERE workspace_id = ? AND thread_id = ? ORDER BY created_at").bind(workspaceId, threadId).all();
      return Response.json({ data: { adminChatThreadMessages: rows.results, chatMessages: rows.results, messages: rows.results } });
    }
    const rows = await env.CRM_DB.prepare("SELECT id, title, status, created_by as createdBy, created_at as createdAt, updated_at as updatedAt FROM ai_chat_threads WHERE workspace_id = ? ORDER BY updated_at DESC LIMIT 100").bind(workspaceId).all();
    return Response.json({ data: { adminChatThreads: rows.results, adminWorkspaceChatThreads: rows.results, chatThreads: { edges: rows.results.map((node) => ({ node })), nodes: rows.results, totalCount: rows.results.length } } });
  }
  if (/ChatThread|ChatMessage|AgentChat/i.test(op)) {
    const input = unwrapInput(vars); const threadId = String(vars.threadId ?? input.threadId ?? vars.id ?? "");
    // Chats are private to their author; workspace admins read them only through the GetAdmin* operations.
    if (threadId && !(await env.CRM_DB.prepare('SELECT 1 FROM ai_chat_threads WHERE workspace_id = ? AND id = ? AND created_by = ?').bind(workspaceId, threadId, actor.subject).first())) return Response.json({ errors: [{ message: 'chat thread not found', extensions: { code: 'NOT_FOUND' } }] }, { status: 404 });
    if (/DeleteQueuedChatMessage/i.test(op) && !(await env.CRM_DB.prepare('SELECT 1 FROM ai_chat_messages m JOIN ai_chat_threads t ON t.id = m.thread_id AND t.workspace_id = m.workspace_id WHERE m.workspace_id = ? AND m.id = ? AND t.created_by = ?').bind(workspaceId, String(vars.messageId ?? input.messageId ?? ''), actor.subject).first())) return Response.json({ data: { deleteQueuedChatMessage: false } });
    if (/StopAgentChatStream/i.test(op)) {if(!threadId)return Response.json({errors:[{message:'threadId is required'}]},{status:400});const changed=await env.CRM_DB.prepare("UPDATE ai_chat_executions SET status='cancelled',failure_code='USER_CANCELLED',updated_at=?,completed_at=? WHERE workspace_id=? AND thread_id=? AND status IN ('queued','running')").bind(new Date().toISOString(),new Date().toISOString(),workspaceId,threadId).run();return Response.json({data:{stopAgentChatStream:Number(changed.meta?.changes??0)>0}});}
    if (/DeleteQueuedChatMessage/i.test(op)) return Response.json({data:{deleteQueuedChatMessage:await deleteQueuedAiChat(env,workspaceId,String(vars.messageId??input.messageId??''))}});
    if (/RetryChatMessage/i.test(op)) {if(!threadId)return Response.json({errors:[{message:'threadId is required'}]},{status:400});if(!env.JOBS_QUEUE)return Response.json({ errors: [{ message: 'AI retry could not be queued', extensions: { code: 'QUEUE_UNAVAILABLE' } }] }, { status: 503 });const retried=await retryAiChat(env,workspaceId,threadId);if(retried==='not-found')return Response.json({errors:[{message:'failed chat execution not found'}]},{status:404});if(retried==='conflict')return Response.json({errors:[{message:'chat execution changed concurrently',extensions:{code:'CONFLICT'}}]},{status:409});return Response.json({data:{retryChatMessage:{messageId:retried.messageId,queued:true,streamId:`workspace:${workspaceId}`}}});}
    if (/CreateChatThread|StartWorkspaceSetupChat/i.test(op)) { const id = crypto.randomUUID(); const now = new Date().toISOString(); await env.CRM_DB.prepare("INSERT INTO ai_chat_threads (id, workspace_id, title, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)").bind(id, workspaceId, String(input.title ?? "New chat").slice(0, 200), actor.subject, now, now).run(); return Response.json({ data: { createChatThread: { id, title: input.title ?? "New chat", status: "active", createdAt: now, updatedAt: now } } }); }
    if (/SendChatMessage|AnswerAgentChatQuestion/i.test(op)) {
      if (!env.AI) return unavailable(op, 'Cloudflare Workers AI is not configured', 'PROVIDER_NOT_CONFIGURED');
      if (!env.JOBS_QUEUE) return Response.json({ errors: [{ message: 'AI message could not be queued', extensions: { code: 'QUEUE_UNAVAILABLE' } }] }, { status: 503 });
      if (!threadId) return Response.json({ errors: [{ message: 'threadId is required' }] }, { status: 400 });
      if (env.OPS_RATE_LIMITER && !(await env.OPS_RATE_LIMITER.limit({ key: `ai:${workspaceId}:${actor.subject}` })).success) return Response.json({ errors: [{ message: 'AI request rate limit exceeded' }] }, { status: 429 });
      const text = String(vars.text ?? input.text ?? input.content ?? '').trim();
      if (!text || text.length > 20_000) return Response.json({ errors: [{ message: 'message text must contain 1 to 20000 characters' }] }, { status: 400 });
      const inputPolicy=evaluateAiInput(text);if(!inputPolicy.allowed)return Response.json({errors:[{message:inputPolicy.message,extensions:{code:inputPolicy.code}}]},{status:400});
      const attachments = vars.fileAttachments ?? input.fileAttachments;
      if (Array.isArray(attachments) && attachments.length) return unavailable(op, 'AI attachment extraction is not implemented', 'UNSUPPORTED_OPERATION');
      const thread = await env.CRM_DB.prepare("SELECT id FROM ai_chat_threads WHERE workspace_id=? AND id=? AND status='active'").bind(workspaceId, threadId).first();
      if (!thread) return Response.json({ errors: [{ message: 'active chat thread not found' }] }, { status: 404 });
      const messageId = String(vars.messageId ?? input.messageId ?? crypto.randomUUID());
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(messageId)) return Response.json({ errors: [{ message: 'messageId must be a UUID' }] }, { status: 400 });
      const configuredDailyLimit=Number(env.AI_DAILY_REQUEST_LIMIT??1000);const dailyLimit=Number.isSafeInteger(configuredDailyLimit)&&configuredDailyLimit>0?Math.min(10000,configuredDailyLimit):1000;
      const status = await sendAiChat(env, { workspaceId, threadId, messageId, actorSubject: actor.subject, text: inputPolicy.sanitized, dailyLimit, provenance: { source: 'twenty-ui', runtime: 'cloudflare-workers-ai', clientModelIgnored: true, toolAllowlist: inputPolicy.tools, piiRedactions: inputPolicy.redactions } });
      if (status === 'conflict') return Response.json({ errors: [{ message: 'messageId is already in use' }] }, { status: 409 });
      if (status === 'quota') return Response.json({ errors: [{ message: 'workspace AI daily quota exceeded', extensions: { code: 'USAGE_LIMIT_EXCEEDED' } }] }, { status: 429 });
      if (status === 'thread-gone') return Response.json({ errors: [{ message: 'active chat thread not found' }] }, { status: 404 });
      const value = { messageId, queued: status === 'queued', status, streamId: `workspace:${workspaceId}`, threadId };
      return Response.json({ data: { sendChatMessage: value, answerAgentChatQuestion: value } }, { status: status === 'queued' ? 202 : 200 });
    }
    if (/RenameChatThread/i.test(op) && threadId) { const title=String(input.title ?? "Chat").slice(0,200);const changed=await env.CRM_DB.prepare("UPDATE ai_chat_threads SET title = ?, updated_at = ? WHERE workspace_id = ? AND id = ?").bind(title,new Date().toISOString(),workspaceId,threadId).run();if(Number(changed.meta?.changes??0)!==1)return Response.json({errors:[{message:'chat thread not found'}]},{status:404});return Response.json({data:{renameChatThread:{id:threadId,title}}}); }
    if (/ArchiveChatThread|UnarchiveChatThread/i.test(op) && threadId) {const status=/Unarchive/.test(op)?'active':'archived';const changed=await env.CRM_DB.prepare("UPDATE ai_chat_threads SET status = ?, updated_at = ? WHERE workspace_id = ? AND id = ?").bind(status,new Date().toISOString(),workspaceId,threadId).run();if(Number(changed.meta?.changes??0)!==1)return Response.json({errors:[{message:'chat thread not found'}]},{status:404});return Response.json({data:{[/Unarchive/.test(op)?'unarchiveChatThread':'archiveChatThread']:{id:threadId,status}}});}
    if (/DeleteChatThread/i.test(op) && threadId) {const changed=await env.CRM_DB.prepare("DELETE FROM ai_chat_threads WHERE workspace_id = ? AND id = ?").bind(workspaceId,threadId).run();if(Number(changed.meta?.changes??0)<1/* D1 also counts cascades */)return Response.json({errors:[{message:'chat thread not found'}]},{status:404});return Response.json({data:{deleteChatThread:{id:threadId}}});}
    if (/GetChatMessages/i.test(op) && threadId) { const rows = await env.CRM_DB.prepare("SELECT id, role, content, created_at as createdAt FROM ai_chat_messages WHERE workspace_id = ? AND thread_id = ? ORDER BY created_at").bind(workspaceId, threadId).all(); return Response.json({ data: { chatMessages: rows.results, messages: rows.results } }); }
    const rows = await env.CRM_DB.prepare("SELECT id, title, status, created_by as createdBy, created_at as createdAt, updated_at as updatedAt FROM ai_chat_threads WHERE workspace_id = ? AND created_by = ? ORDER BY updated_at DESC LIMIT 100").bind(workspaceId, actor.subject).all<Record<string,unknown>>();
    const threads = rows.results.map(row=>({...row,
      totalCacheReadTokens:0,totalInputTokens:0,totalOutputTokens:0,contextWindowTokens:0,
      conversationSize:0,totalInputCredits:0,totalOutputCredits:0,
      deletedAt:row.status==='archived'?row.updatedAt:null,lastMessageAt:row.updatedAt,
    }));
    // GetChatThreads is an upstream list field, not a Relay connection.
    return Response.json({ data: { chatThreads: threads, threads } });
  }
  // Settings › API keys, in the frontend's two-step contract.
  const apiKeyGraphql = await handleApiKeyGraphql(op, vars, env, workspaceId, member.role);
  if (apiKeyGraphql) return apiKeyGraphql;
  // Settings › Webhooks, in the frontend's contract (targetUrl/operations/description/secret).
  const webhookGraphql = await handleWebhookGraphql(op, vars, env, workspaceId, member.role);
  if (webhookGraphql) return webhookGraphql;
  if (/Webhook/i.test(op)) { const input = unwrapInput(vars); const webhookId = String(vars.id ?? vars.webhookId ?? input.id ?? ""); if (/GetWebhooks|FindMany/i.test(op)) { const rows = await env.CRM_DB.prepare("SELECT id, name, url, events_json as events, active, created_at as createdAt, updated_at as updatedAt FROM native_webhooks WHERE workspace_id = ? ORDER BY updated_at DESC").bind(workspaceId).all(); return Response.json({ data: { webhooks: { edges: rows.results.map((node) => ({ node })), nodes: rows.results, totalCount: rows.results.length } } }); } if (/^GetWebhook$/i.test(op) && webhookId) {const row=await env.CRM_DB.prepare("SELECT id,name,url,events_json as events,active,created_at as createdAt,updated_at as updatedAt FROM native_webhooks WHERE workspace_id=? AND id=?").bind(workspaceId,webhookId).first();return Response.json({data:{webhook:row,getWebhook:row}});} if (!['owner','admin'].includes(member.role)) return Response.json({errors:[{message:'admin access required'}]},{status:403}); if (/Create/i.test(op)) { const id = crypto.randomUUID(); const now = new Date().toISOString(); const url = String(input.url ?? ""); if (!validateWebhookDestination(url,env)) return Response.json({ errors: [{ message: "webhook URL must use HTTPS and an allowlisted host" }] }, { status: 400 }); const active=input.active===true;if(active&&!env.OUTBOUND_WEBHOOK_SECRET)return unavailable(op,'Outbound webhook signing secret is not configured','PROVIDER_NOT_CONFIGURED');await env.CRM_DB.prepare("INSERT INTO native_webhooks (id, workspace_id, name, url, events_json, active, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").bind(id, workspaceId, String(input.name ?? "Webhook").slice(0, 120), url.slice(0, 2000), JSON.stringify(Array.isArray(input.events)?input.events.slice(0,100):[]), active?1:0, now, now).run(); return Response.json({ data: { createWebhook: { id, name: input.name ?? "Webhook", url, active, createdAt: now, updatedAt: now } } }); } if (/Update/i.test(op) && webhookId) {const existing=await env.CRM_DB.prepare('SELECT url,active FROM native_webhooks WHERE workspace_id=? AND id=?').bind(workspaceId,webhookId).first<{url:string;active:number}>();if(!existing)return Response.json({errors:[{message:'webhook not found'}]},{status:404});const url=input.url?String(input.url):existing.url;if(!validateWebhookDestination(url,env))return Response.json({errors:[{message:'webhook URL must use HTTPS and an allowlisted host'}]},{status:400});const active=input.active===undefined?Boolean(existing.active):input.active===true;if(active&&!env.OUTBOUND_WEBHOOK_SECRET)return unavailable(op,'Outbound webhook signing secret is not configured','PROVIDER_NOT_CONFIGURED'); const now = new Date().toISOString(); const changed=await env.CRM_DB.prepare("UPDATE native_webhooks SET name = COALESCE(?, name), url = ?, events_json = COALESCE(?, events_json), active = ?, updated_at = ? WHERE workspace_id = ? AND id = ?").bind(input.name ? String(input.name).slice(0, 120) : null,url.slice(0,2000), input.events ? JSON.stringify(input.events) : null,active?1:0, now, workspaceId, webhookId).run();if(Number(changed.meta?.changes??0)!==1)return Response.json({errors:[{message:'webhook not found'}]},{status:404}); return Response.json({ data: { updateWebhook: { id: webhookId,active, updatedAt: now } } }); } }
  if (/UpdateMessageFolders/i.test(op)) {
    const input=unwrapInput(vars),ids=Array.isArray(input.ids)?input.ids:[],update=input.update&&typeof input.update==='object'&&!Array.isArray(input.update)?input.update as Record<string,unknown>:{};
    if(!ids.length||ids.length>500||ids.some(id=>typeof id!=='string'||id.length>512)||typeof update.isSynced!=='boolean')return Response.json({errors:[{message:'valid folder ids and isSynced are required'}]},{status:400});
    const placeholders=ids.map(()=>'?').join(','),ownership=member.role==='owner'||member.role==='admin'?'1=1':'EXISTS (SELECT 1 FROM integration_account_owners owner WHERE owner.account_id=integration_message_folders.account_id AND owner.workspace_id=integration_message_folders.workspace_id AND owner.identity_subject=?)',ownershipParams=member.role==='owner'||member.role==='admin'?[]:[actor.subject];
    const allowed=await env.CRM_DB.prepare(`SELECT id FROM (SELECT provider_folder_id AS id FROM integration_message_folders WHERE workspace_id=? AND provider_folder_id IN (${placeholders}) AND ${ownership})`).bind(workspaceId,...ids,...ownershipParams).all<{id:string}>();
    if(allowed.results.length!==new Set(ids).size)return Response.json({errors:[{message:'message folder not found or access denied'}]},{status:403});
    const now=new Date().toISOString();await env.CRM_DB.prepare(`UPDATE integration_message_folders SET is_synced=?,pending_sync_action='NONE',updated_at=? WHERE workspace_id=? AND provider_folder_id IN (${placeholders}) AND ${ownership}`).bind(update.isSynced?1:0,now,workspaceId,...ids,...ownershipParams).run();
    const rows=await env.CRM_DB.prepare(`SELECT provider_folder_id AS id,is_synced AS isSynced,pending_sync_action AS pendingSyncAction FROM integration_message_folders WHERE workspace_id=? AND provider_folder_id IN (${placeholders}) ORDER BY provider_folder_id`).bind(workspaceId,...ids).all();
    return Response.json({data:{updateMessageFolders:rows.results.map(row=>({...row,isSynced:Boolean((row as Record<string,unknown>).isSynced)}))}});
  }
  if (/^SendEmail$/i.test(op)) {
    // `outcome` tells the composer that this request sent nothing; a bare status could come from anywhere on the way.
    const refuse=(message:string,status:number,code?:string)=>Response.json({errors:[{message,extensions:{...code?{code,operation:op}:{},outcome:'rejected'}}]},{status});
    if(!env.CRM_EMAIL||!env.CRM_EMAIL_FROM)return refuse('Cloudflare Email Service is not configured',501,'PROVIDER_NOT_CONFIGURED');if(env.OPS_RATE_LIMITER&&!(await env.OPS_RATE_LIMITER.limit({key:`email:${workspaceId}:${actor.subject}`})).success)return refuse('email rate limit exceeded',429);const input=unwrapInput(vars),recipients=emailRecipients(input);if(!recipients)return refuse('valid recipients are required (maximum 50)',400);if(input.fromHandle&&String(input.fromHandle).toLowerCase()!==env.CRM_EMAIL_FROM.toLowerCase())return refuse('sender is not authorized',403);const subject=String(input.subject??'').trim().slice(0,998),body=String(input.body??'').trim();let bodyHtml:string;if(body.length>500_000)return refuse('the message is too long',400);try{bodyHtml=composerHtml(body);}catch(error){if(error instanceof ComposerError)return refuse(error.message,400);throw error;}if(!subject||!bodyHtml)return refuse('subject and body are required',400);if(Array.isArray(input.files)&&input.files.length)return refuse('this CRM cannot send attachments yet. Remove the file, or put a link to it in the message',501,'UNSUPPORTED_OPERATION');if(input.operationId!=null&&(typeof input.operationId!=='string'||!/^[\w:.-]{1,128}$/.test(input.operationId)))return refuse('invalid operationId',400);const confirmed=input.confirmPossibleDuplicate===true;if(confirmed&&input.operationId==null)return refuse('confirmPossibleDuplicate requires a new operationId',400);const minute=(at?:string)=>`${String(at).slice(0,16).replace('T',' ')} UTC`;const sent=await sendComposedEmail(env,workspaceId,actor.subject,{recipients,subject,bodyHtml,inReplyTo:String(input.inReplyTo??''),operationId:input.operationId as string|undefined??null,confirmed});if(sent.outcome==='conflict')return Response.json({errors:[{message:'operationId was already used for a different email'}]},{status:409});if(sent.outcome==='accepted')return Response.json({data:{sendEmail:{success:true,error:null,messageThreadId:sent.id,outcome:sent.outcome}}});if(sent.outcome==='repeated')return Response.json({data:{sendEmail:{success:false,error:`This email was already sent at ${minute(sent.at)}, so it was not sent again. To send another copy, change it or wait ten minutes.`,messageThreadId:sent.id,outcome:sent.outcome}}});if(sent.outcome==='unknown')return Response.json({data:{sendEmail:{success:false,error:`This email may already have been sent: the attempt at ${minute(sent.at)} has no known outcome. Check with the recipient before sending another copy. Reference: ${sent.id}`,messageThreadId:sent.id,outcome:sent.outcome}}});return Response.json({data:{sendEmail:{success:false,error:'Cloudflare Email Service did not accept the message',messageThreadId:null,outcome:'rejected'}}},{status:sent.status>=500?503:400});
  }
  if (/UpdateCalendarChannel|UpdateEmailGroupChannel|UpdateMessageChannel/i.test(op)) {
    const input = unwrapInput(vars); const id = String(vars.id ?? vars.channelId ?? input.id ?? "");
    if (!id) return Response.json({ errors: [{ message: 'channel id is required' }] }, { status: 400 });
    // Channel settings may contain credentials in the upstream client shape.
    // Only a display name is accepted here; OAuth secrets use the encrypted
    // provider integration flow and are never serialized into config_json.
    const changed = await env.CRM_DB.prepare("UPDATE integration_accounts SET name = COALESCE(?, name), updated_at = ? WHERE workspace_id = ? AND id = ?").bind(input.name ? String(input.name).slice(0, 160) : null, new Date().toISOString(), workspaceId, id).run();
    if (Number(changed.meta?.changes ?? 0) !== 1) return Response.json({ errors: [{ message: 'channel not found' }] }, { status: 404 });
    return Response.json({ data: { updateCalendarChannel: { id }, updateEmailGroupChannel: { id }, updateMessageChannel: { id } } });
  }
  if (/^(?:Get)?My(?:ConnectedAccounts|CalendarChannels|MessageChannels)$/i.test(op)) {
    // Native integrations are not upstream Twenty channels. Keep channel lists empty
    // rather than inventing a synchronized channel or sending another user's profile.
    return Response.json({ data: { myConnectedAccounts: [...crmSender(env,workspaceId), ...await myProviderAccounts(env,workspaceId,actor.subject)], myCalendarChannels: [], myMessageChannels: [] } });
  }
  if (/ConnectedAccount|CalendarChannel|MessageChannel|ImapSmtpCaldav|MyCalendar|MyMessage/i.test(op)) {
    const input = unwrapInput(vars); const accountId = String(vars.id ?? vars.accountId ?? input.id ?? "");
    if (/Get|My|FindMany/i.test(op)) {
      const rows = await env.CRM_DB.prepare("SELECT id, account_type as accountType, name, status, created_at as createdAt, updated_at as updatedAt FROM integration_accounts WHERE workspace_id = ? ORDER BY updated_at DESC").bind(workspaceId).all();
      const folders = accountId ? await env.CRM_DB.prepare("SELECT provider_folder_id as id,provider_folder_id as externalId,name,is_synced as isSynced,pending_sync_action as pendingSyncAction,parent_folder_id as parentFolderId,account_id as messageChannelId,folder_type as folderType,updated_at as updatedAt FROM integration_message_folders WHERE workspace_id=? AND account_id=? ORDER BY name").bind(workspaceId,accountId).all() : {results:[]};
      for(const folder of folders.results)(folder as Record<string,unknown>).isSynced=Boolean((folder as Record<string,unknown>).isSynced);
      return Response.json({ data: { connectedAccounts: rows.results, calendarChannels: rows.results, messageChannels: rows.results, myCalendarChannels: rows.results, myMessageChannels: rows.results, myMessageFolders: folders.results, messageFolders: folders.results } });
    }
    if (!['owner','admin'].includes(member.role)) return Response.json({errors:[{message:'admin access required'}]},{status:403});
    if (/Start.*Sync/i.test(op)) {
      if(!env.JOBS_QUEUE)return unavailable(op,'Provider synchronization queue is unavailable','PROVIDER_NOT_CONFIGURED');
      const account=await env.CRM_DB.prepare("SELECT id FROM integration_accounts WHERE workspace_id=? AND id=? AND status='connected'").bind(workspaceId,accountId).first();
      const credential=account?await env.CRM_DB.prepare('SELECT 1 FROM integration_credentials WHERE workspace_id=? AND account_id=?').bind(workspaceId,accountId).first():null;
      if(!account||!credential)return unavailable(op,'A verified OAuth connection is required','PROVIDER_NOT_CONFIGURED');
      const now=new Date().toISOString(),jobId=crypto.randomUUID();await env.JOBS_QUEUE.send({schemaVersion:1,id:jobId,queueName:'twenty-jobs',jobName:'provider.sync',data:{workspaceId,accountId},createdAt:now,retryLimit:5,priority:0,dedupeKey:`provider-sync:${workspaceId}:${accountId}:${now.slice(0,16)}`});
      return Response.json({data:{startSync:{queued:true,jobId},startCalendarChannelSync:{queued:true,jobId},startMessageChannelSync:{queued:true,jobId}}},{status:202});
    }
    if (/Save|Create/i.test(op)) return unavailable(op,'Connect Google or Microsoft through the OAuth integration endpoint; plaintext provider configuration is rejected','PROVIDER_NOT_CONFIGURED');
    if (/Delete|Disconnect/i.test(op)) return unavailable(op,'Disconnect through the provider integration endpoint so remote revocation and local credential deletion complete together','PROVIDER_NOT_CONFIGURED');
  }
  if (/AutoCompleteAddress|AddressDetails/i.test(op)) {
    // Address lookup is optional in Twenty; keep the workflow valid without a required
    // third-party geocoder. Consumers already handle an empty suggestion list/null detail.
    return Response.json({ data: { getAutoCompleteAddress: [], getAddressDetails: null } });
  }
  if (/EmailingDomain/i.test(op)) {
    const rows = await env.CRM_DB.prepare("SELECT id, domain, created_at as createdAt FROM approved_access_domains WHERE workspace_id = ? ORDER BY created_at DESC LIMIT 200").bind(workspaceId).all();
    return Response.json({ data: { emailingDomains: rows.results, domains: rows.results } });
  }
  if (/ValidateApprovedAccessDomain|CheckPublicDomainValidRecords|VerifyEmailingDomain|CheckCustomDomainValidRecords/i.test(op)) return unavailable(op, 'Authoritative DNS verification is not configured', 'PROVIDER_NOT_CONFIGURED');
  if (/ApprovedAccessDomain|PublicDomain/i.test(op)) { const input = unwrapInput(vars); const domainId = String(vars.id ?? vars.domainId ?? input.id ?? ""); const domainValue=String(vars.domain??input.domain??input.name??'').toLowerCase().trim(); if (/Get|FindMany/i.test(op)) { const rows = await env.CRM_DB.prepare("SELECT id, domain, created_at as createdAt FROM approved_access_domains WHERE workspace_id = ? ORDER BY created_at DESC").bind(workspaceId).all();const publicDomains=rows.results.map(row=>({...row,isValidated:false,applicationId:null})); return Response.json({ data: { approvedAccessDomains: rows.results, publicDomains,findManyPublicDomains:publicDomains } }); } if(!['owner','admin'].includes(member.role))return Response.json({errors:[{message:'admin access required'}]},{status:403}); if (/Create|Add/i.test(op)) { const id = crypto.randomUUID(); const domain = domainValue; if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(domain)) return Response.json({ errors: [{ message: "invalid domain" }] }, { status: 400 }); const createdAt=new Date().toISOString();const changed=await env.CRM_DB.prepare("INSERT OR IGNORE INTO approved_access_domains (id, workspace_id, domain, created_at) VALUES (?, ?, ?, ?)").bind(id, workspaceId, domain,createdAt).run();if(Number(changed.meta?.changes??0)!==1)return Response.json({errors:[{message:'domain already exists'}]},{status:409});const value={id,domain,isValidated:false,applicationId:vars.applicationId??null,createdAt}; return Response.json({ data: { createApprovedAccessDomain:value,createPublicDomain:value } }); } if (/Delete|Remove/i.test(op) && (domainId||domainValue)) { const changed=domainValue?await env.CRM_DB.prepare("DELETE FROM approved_access_domains WHERE workspace_id = ? AND domain = ?").bind(workspaceId,domainValue).run():await env.CRM_DB.prepare("DELETE FROM approved_access_domains WHERE workspace_id = ? AND id = ?").bind(workspaceId,domainId).run();if(Number(changed.meta?.changes??0)!==1)return Response.json({errors:[{message:'approved domain not found'}]},{status:404});return Response.json({ data: { deleteApprovedAccessDomain: { id: domainId },deletePublicDomain:true } }); } }
  if (/SSOIdentityProvider|IdentityProvider/i.test(op)) { const input = unwrapInput(vars); const providerId = String(vars.id ?? vars.providerId ?? input.id ?? ""); if (/Get|FindMany/i.test(op)) { const rows = await env.CRM_DB.prepare("SELECT id, provider_type as providerType, name, active, created_at as createdAt, updated_at as updatedAt FROM sso_identity_providers WHERE workspace_id = ? ORDER BY created_at DESC").bind(workspaceId).all(); return Response.json({ data: { ssoIdentityProviders: rows.results, identityProviders: rows.results } }); } if (!['owner','admin'].includes(member.role)) return Response.json({ errors: [{ message: 'admin access required' }] }, { status: 403 }); if (/Create|Update|Activate/i.test(op)) return unavailable(op, 'OIDC/SAML validation and secret encryption are not implemented', 'PROVIDER_NOT_CONFIGURED'); if (/Delete|Remove/i.test(op) && providerId) { const changed = await env.CRM_DB.prepare("DELETE FROM sso_identity_providers WHERE workspace_id = ? AND id = ?").bind(workspaceId, providerId).run(); if (Number(changed.meta?.changes ?? 0) !== 1) return Response.json({ errors: [{ message: 'identity provider not found' }] }, { status: 404 }); return Response.json({ data: { deleteSsoIdentityProvider: { id: providerId } } }); } }
  if (/FindManyAvailablePackages|FindManyMarketplaceAppsForToolTable|FindManyApplicationsForToolTable/i.test(op)) {
    const rows = await env.CRM_DB.prepare("SELECT id, slug, name, status, config_json as config, installed_at as installedAt, updated_at as updatedAt FROM installed_apps WHERE workspace_id = ? AND status != 'uninstalled' ORDER BY updated_at DESC LIMIT 200").bind(workspaceId).all();
    return Response.json({ data: { availablePackages: rows.results, marketplaceApps: rows.results, marketplaceAppsForToolTable: rows.results, applicationsForToolTable: rows.results } });
  }
  if (/FindMarketplaceAppDetail|FindMarketplaceAppManifest|FindInstallApplicationJobStatus|FindUninstallApplicationJobStatus/i.test(op)) {
    const id = String(vars.universalIdentifier ?? vars.applicationId ?? vars.id ?? ""); const row = id ? await env.CRM_DB.prepare("SELECT id, slug, name, status, config_json as config, installed_at as installedAt, updated_at as updatedAt FROM installed_apps WHERE workspace_id = ? AND (id = ? OR slug = ?) LIMIT 1").bind(workspaceId, id, id).first() : null;
    return Response.json({ data: { findMarketplaceAppDetail: row, findMarketplaceAppManifest: row ? { id: row.id, name: row.name, slug: row.slug, manifest: row.config } : null, findInstallApplicationJobStatus: null, findUninstallApplicationJobStatus: null } });
  }
  if (/Application|MarketplaceApp|InstallApplication|UninstallApplication|ApplicationRegistration/i.test(op)) { const appId = String(vars.id ?? vars.applicationId ?? unwrapInput(vars).id ?? ""); if (/FindMany|GetApplications|FindAll/i.test(op)) { const rows = await env.CRM_DB.prepare("SELECT id, slug, name, status, installed_at as installedAt, updated_at as updatedAt FROM installed_apps WHERE workspace_id = ? AND status != 'uninstalled' ORDER BY updated_at DESC").bind(workspaceId).all(); return Response.json({ data: { applications: { edges: rows.results.map((node) => ({ node })), nodes: rows.results, totalCount: rows.results.length }, installedApplications: rows.results } }); } if (/FindOne|GetApplication/i.test(op)) { const row = await env.CRM_DB.prepare("SELECT id, slug, name, status, installed_at as installedAt, updated_at as updatedAt FROM installed_apps WHERE workspace_id = ? AND id = ?").bind(workspaceId, appId).first(); return Response.json({ data: { application: row } }); } if (/Install|Uninstall|Authorize|Register|Delete/i.test(op)) return unavailable(op, 'Application package verification and isolated execution are not implemented'); }
  if (/GetVersionInfo/i.test(op)) { const versionInfo = { version: "cloudflare-d1", deploymentMode: "cloudflare-native", deploymentId: env.CF_VERSION_METADATA?.id ?? null }; return Response.json({ data: { versionInfo, getVersionInfo: versionInfo } }); }
  if (/SystemHealth|UpgradeStatus|IndicatorHealth|GetQueueMetrics/i.test(op)) return unavailable(op, 'This health surface is not backed by authoritative Cloudflare telemetry');
  if (/ApplicationConnectionProviders/i.test(op)) {
    const rows = await env.CRM_DB.prepare("SELECT id, name, status, account_type as type FROM integration_accounts WHERE workspace_id = ? ORDER BY updated_at DESC LIMIT 200").bind(workspaceId).all();
    return Response.json({ data: { connectionProviders: rows.results, applicationConnectionProviders: rows.results } });
  }
  if (/CreateFileUpload/i.test(op)) {
    if (!(await crmPermissions(env, workspaceId, member.role)).create) return Response.json({ errors: [{ message: 'Create access denied' }] }, { status: 403 });
    const filename = String(vars.filename ?? unwrapInput(vars).filename ?? '').trim();
    const size = Number(vars.size ?? unwrapInput(vars).size);
    const fileFolder = String(vars.fileFolder ?? unwrapInput(vars).fileFolder ?? 'Attachment');
    const fieldMetadataId = vars.fieldMetadataId == null ? null : String(vars.fieldMetadataId);
    if (!filename || filename.length > 255 || !/^[\w .()\-]+$/.test(filename) || !Number.isSafeInteger(size) || size < 0 || size > 25 * 1024 * 1024) {
      return Response.json({ errors: [{ message: 'Invalid upload request', extensions: { code: 'BAD_USER_INPUT' } }] }, { status: 400 });
    }
    if (fieldMetadataId) {
      const attachmentObjectId = await compatibilityId(`object:${workspaceId}:attachment`);
      const attachmentFileFieldId = await compatibilityId(`field:${attachmentObjectId}:file`);
      const field = fieldMetadataId === attachmentFileFieldId || await env.CRM_DB.prepare('SELECT 1 FROM custom_fields WHERE workspace_id = ? AND id = ?').bind(workspaceId, fieldMetadataId).first();
      if (!field) return Response.json({ errors: [{ message: 'Field metadata does not belong to this workspace', extensions: { code: 'BAD_USER_INPUT' } }] }, { status: 400 });
    }
    const id = crypto.randomUUID(); const token = `${crypto.randomUUID()}${crypto.randomUUID().replaceAll('-', '')}`;
    const tokenHash = await sha256(token); const now = new Date(); const expiresAt = new Date(now.getTime() + 15 * 60_000).toISOString();
    const contentType = uploadContentType(filename); const objectKey = `crm/${workspaceId}/${id}/${filename}`;
    await env.CRM_DB.prepare('INSERT INTO pending_file_uploads (id,workspace_id,token_hash,filename,content_type,expected_bytes,file_folder,field_metadata_id,status,object_key,expires_at,created_at,uploaded_by) VALUES (?,?,?,?,?,?,?,?,\'pending\',?,?,?,?)')
      .bind(id, workspaceId, tokenHash, filename, contentType, size, fileFolder.slice(0, 80), fieldMetadataId, objectKey, expiresAt, now.toISOString(), actor.subject).run();
    const uploadUrl = new URL(`/api/crm/file-uploads/${id}`, request.url); uploadUrl.searchParams.set('token', token);
    return Response.json({ data: { createFileUpload: { fileId: id, uploadUrl: uploadUrl.toString(), contentType, expiresAt } } });
  }
  if (/CompleteFileUpload/i.test(op)) {
    if (!(await crmPermissions(env, workspaceId, member.role)).read) return Response.json({ errors: [{ message: 'Read access denied' }] }, { status: 403 });
    const input = unwrapInput(vars); const id = String(vars.fileId ?? vars.id ?? input.fileId ?? input.id ?? "");
    const file = id ? await env.CRM_DB.prepare("SELECT id,object_key as path,bytes as size,created_at as createdAt FROM crm_files WHERE id = ? AND workspace_id = ?").bind(id, workspaceId).first<{id:string;path:string;size:number;createdAt:string}>() : null;
    if (!file) return Response.json({errors:[{message:'Uploaded file was not committed to this workspace',extensions:{code:'FILE_NOT_FOUND'}}]},{status:404});
    return Response.json({ data: { completeFileUpload: { id: file.id, path: file.path, size: file.size, createdAt: file.createdAt, url: `/api/crm/files/${file.id}` } } });
  }
  if (/CreateOneIndexMetadataItem|DeleteOneIndexMetadataItem/i.test(op)) return unavailable(op, 'D1 index metadata management is not implemented');
  if (/CreateManyViewFields|CreateManyViewGroups|UpdateManyViewGroups|CreateViewFilter|CreateViewFilterGroup|CreateViewSort|UpdateViewField|UpdateViewFilter|UpdateViewFilterGroup|UpdateViewSort|DestroyViewField|DestroyViewFilter|DestroyViewFilterGroup|DestroyViewSort/i.test(op)) return unavailable(op, 'Structured view field/filter/group persistence is not implemented');
  if (/CreateOneRole|DeleteOneRole|UpdateOneRole/i.test(op)) return unavailable(op, 'Custom role persistence is not implemented');
  if (/UpdateWorkspaceMemberRole/i.test(op)) { const input = unwrapInput(vars); if (member.role !== "owner" && member.role !== "admin") return Response.json({ errors: [{ message: "admin access required" }] }, { status: 403 }); const subject = String(input.workspaceMemberId ?? input.identitySubject ?? vars.workspaceMemberId ?? vars.identitySubject ?? ""); if (!subject) return Response.json({errors:[{message:'workspace member required'}]},{status:400}); const role = input.role === "owner" ? "owner" : input.role === "admin" ? "admin" : "member"; if (role === "owner" && member.role !== "owner") return Response.json({ errors: [{ message: "owner access required to transfer ownership" }] }, { status: 403 }); const ownerBlock = await ownerChangeError(env.CRM_DB, workspaceId, member.role, subject, role === "owner"); if (ownerBlock) return Response.json({ errors: [{ message: ownerBlock.message, extensions: { code: ownerBlock.code } }] }, { status: ownerBlock.status }); const update = env.CRM_DB.prepare("UPDATE workspace_members SET role = ? WHERE workspace_id = ? AND identity_subject = ?").bind(role, workspaceId, subject); const changed = role === "owner" ? await update.run() : (await commitKeepingOwner(env.CRM_DB, workspaceId, subject, [update]))?.[0]; if (!changed) return Response.json({ errors: [{ message: FINAL_OWNER.message, extensions: { code: FINAL_OWNER.code } }] }, { status: FINAL_OWNER.status }); if (Number(changed.meta?.changes ?? 0) !== 1) return Response.json({errors:[{message:'workspace member not found'}]},{status:404}); return Response.json({data:{updateWorkspaceMemberRole:{id:subject,identitySubject:subject,role}}}); }
  if (/GenerateSignedDpa/i.test(op)) return Response.json({ errors: [{ message: "DPA signing requires explicit administrator action outside GraphQL" }] }, { status: 403 });
  if (/GetAgentTurns/i.test(op)) {
    const threadId = String(vars.threadId ?? vars.id ?? ""); const rows = threadId ? await env.CRM_DB.prepare("SELECT id, role, content, created_at as createdAt FROM ai_chat_messages WHERE workspace_id = ? AND thread_id IN (SELECT id FROM ai_chat_threads WHERE id = ? AND workspace_id = ? AND created_by = ?) ORDER BY created_at").bind(workspaceId, threadId, workspaceId, actor.subject).all() : { results: [] };
    return Response.json({ data: { agentTurns: rows.results, turns: rows.results } });
  }
  if (/StopAgentChatStream|DeleteQueuedChatMessage|RetryChatMessage/i.test(op)) return unavailable(op, 'Chat execution control is unavailable until a native AI executor is configured');
  if (/SendMessageCampaignTest/i.test(op)) return unavailable(op, 'Message delivery requires a verified provider', 'PROVIDER_NOT_CONFIGURED');
  if (/UpdateWorkspaceMemberSettings/i.test(op)) {
    const input = unwrapInput(vars);
    const expectedMemberId = await compatibilityId(`member:${workspaceId}:${actor.subject}`);
    if (String(input.workspaceMemberId ?? '') !== expectedMemberId) return Response.json({ errors: [{ message: 'workspace member mismatch', extensions: { code: 'FORBIDDEN' } }] }, { status: 403 });
    const update = input.update && typeof input.update === 'object' && !Array.isArray(input.update) ? input.update as Record<string, unknown> : {};
    const allowed = new Set(['name', 'jobTitle', 'locale', 'colorScheme', 'openRecordIn', 'avatarUrl', 'timeZone', 'dateFormat', 'timeFormat', 'numberFormat', 'calendarStartDay', 'uiScale']);
    const sanitized = Object.fromEntries(Object.entries(update).filter(([key]) => allowed.has(key)));
    if (sanitized.name && typeof sanitized.name === 'object') {
      const raw = sanitized.name as Record<string, unknown>;
      sanitized.name = { firstName: typeof raw.firstName === 'string' ? raw.firstName.trim().slice(0, 120) : '', lastName: typeof raw.lastName === 'string' ? raw.lastName.trim().slice(0, 120) : '' };
    }
    const picture = 'avatarUrl' in sanitized
      ? await env.CRM_DB.prepare('SELECT avatar_url as url,avatar_object_key as objectKey FROM workspace_member_pictures WHERE workspace_id=? AND identity_subject=?').bind(workspaceId, actor.subject).first<{ url: string | null; objectKey: string | null }>()
      : null;
    const removePicture = 'avatarUrl' in sanitized && sanitized.avatarUrl === null;
    if ('avatarUrl' in sanitized) sanitized.avatarUrl = removePicture ? null : picture?.url ?? null;
    const key = `memberSettings:${actor.subject}`;
    const existing = await env.CRM_DB.prepare('SELECT value_json as value FROM workspace_settings WHERE workspace_id=? AND setting_key=?').bind(workspaceId, key).first<{ value: string }>();
    let previous: Record<string, unknown> = {};
    try { previous = existing ? JSON.parse(existing.value) as Record<string, unknown> : {}; } catch { previous = {}; }
    const merged = { ...previous, ...sanitized };
    const now = new Date().toISOString();
    const statements = [env.CRM_DB.prepare("INSERT INTO workspace_settings (workspace_id, setting_key, value_json, updated_at, updated_by) VALUES (?, ?, ?, ?, ?) ON CONFLICT(workspace_id, setting_key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at, updated_by = excluded.updated_by").bind(workspaceId, key, JSON.stringify(merged), now, actor.subject)];
    if (sanitized.name && typeof sanitized.name === 'object') {
      const name = sanitized.name as Record<string, unknown>; const displayName = `${String(name.firstName ?? '')} ${String(name.lastName ?? '')}`.trim();
      statements.push(env.CRM_DB.prepare("INSERT INTO voter_profiles (workspace_id,identity_subject,display_name,locale,created_at,updated_at) VALUES (?,?,?,?,?,?) ON CONFLICT(workspace_id,identity_subject) DO UPDATE SET display_name=excluded.display_name,updated_at=excluded.updated_at").bind(workspaceId, actor.subject, displayName, memberLocale(env, sanitized.locale ?? previous.locale, null), now, now));
    }
    if (removePicture) {
      statements.push(env.CRM_DB.prepare('DELETE FROM workspace_member_pictures WHERE workspace_id=? AND identity_subject=?').bind(workspaceId, actor.subject));
      if (picture?.objectKey) {
        statements.push(env.CRM_DB.prepare('DELETE FROM crm_files WHERE workspace_id=? AND object_key=?').bind(workspaceId, picture.objectKey));
        statements.push(env.CRM_DB.prepare('DELETE FROM r2_object_owners WHERE workspace_id=? AND object_key=?').bind(workspaceId, picture.objectKey));
      }
    }
    await env.CRM_DB.batch(statements);
    if (removePicture && picture?.objectKey) await env.STORAGE.delete(picture.objectKey).catch(() => undefined);
    return Response.json({ data: { updateWorkspaceMemberSettings: true } });
  }
  if (/CompleteBookCallOnboardingStep|GoBackToPreviousOnboardingStep|SkipSyncEmailOnboardingStep|TriggerInstallAppsOnboardingStep/i.test(op)) {const key=`onboarding:${actor.subject}`;const stored=await env.CRM_DB.prepare('SELECT value_json as value FROM workspace_settings WHERE workspace_id=? AND setting_key=?').bind(workspaceId,key).first<{value:string}>();const current=stored?JSON.parse(stored.value) as Record<string,unknown>:{};const step=/CompleteBook/.test(op)?'bookCall':/GoBack/.test(op)?'previous':/SkipSync/.test(op)?'syncEmail':'installApps';const value={...current,currentStep:step,[step]:{completed:!/GoBack/.test(op),...unwrapInput(vars)},updatedAt:new Date().toISOString()};await env.CRM_DB.prepare("INSERT INTO workspace_settings (workspace_id,setting_key,value_json,updated_at,updated_by) VALUES (?,?,?,?,?) ON CONFLICT(workspace_id,setting_key) DO UPDATE SET value_json=excluded.value_json,updated_at=excluded.updated_at,updated_by=excluded.updated_by").bind(workspaceId,key,JSON.stringify(value),value.updatedAt,actor.subject).run();const root=op[0].toLowerCase()+op.slice(1);return Response.json({data:{[root]:{success:true}}});}
  // These older branches read whole tables, so a role limited by fields or records must never reach them.
  const limited = member.role.startsWith('custom:'), limitedRole = () => Response.json({errors:[{message:'This view is not available for your role',extensions:{code:'FORBIDDEN'}}]},{status:403});
  if (op==='MostlyEmptyFieldMetadataIds' && limited) return Response.json({data:{mostlyEmptyFieldMetadataIds:[]}});
  if (op==='MostlyEmptyFieldMetadataIds') {const fields=await env.CRM_DB.prepare('SELECT id,object_type as objectType,field_key as fieldKey FROM custom_fields WHERE workspace_id=?').bind(workspaceId).all<Record<string,string>>();const records=await env.CRM_DB.prepare('SELECT object_key as objectType,data_json as dataJson FROM custom_records WHERE workspace_id=? AND deleted_at IS NULL LIMIT 10000').bind(workspaceId).all<Record<string,string>>();const ids=fields.results.filter(field=>{const matching=records.results.filter(record=>record.objectType===field.objectType);if(!matching.length)return true;const empty=matching.filter(record=>{try{const value=JSON.parse(record.dataJson)[field.fieldKey];return value==null||value===''||Array.isArray(value)&&value.length===0;}catch{return true;}}).length;return empty/matching.length>=0.9;}).map(field=>field.id);return Response.json({data:{mostlyEmptyFieldMetadataIds:ids}});}
  if (/EnterpriseCheckoutSession|EnterprisePortalSession|RefreshEnterpriseValidityToken|ReleaseEnterpriseServerBinding|GetSigningKeys|SetEnterpriseKey/i.test(op)) { if (/GetSigningKeys|RefreshEnterpriseValidityToken/i.test(op)) return Response.json({ data: { signingKeys: [], refreshEnterpriseValidityToken: { valid: false } } }); return unavailable(op, 'Enterprise licensing provider is not configured', 'PROVIDER_NOT_CONFIGURED'); }
  // Match the legal operation family, not the substring "dPa" in UpdatePageLayout.
  // No GraphQL path creates a consequential legal acceptance.
  if (/^(?:(?:Get|Find|Generate|Update|Create|Set|Sign|Accept)(?:One|Many|Signed)?)?(?:Dpa|LegalAgreement)/i.test(op)) {
    if (/Sign|Accept|Update|Create|Set/i.test(op)) return Response.json({errors:[{message:'DPA acceptance requires explicit administrator action outside GraphQL'}]},{status:403});
    const stored=await env.CRM_DB.prepare('SELECT value_json AS value FROM workspace_settings WHERE workspace_id=? AND setting_key=?').bind(workspaceId,'dpaAgreement').first<{value:string}>();
    return Response.json({data:{dpaPreview:null,dpaAgreements:stored?[JSON.parse(stored.value)]:[]}});
  }
  if (/GetModelsDevProviders|GetModelsDevSuggestions|GetAdminAiUsageByWorkspace|SetAdminAiModelsEnabled|SetAdminDefaultAiModel/i.test(op)) {
    const input = unwrapInput(vars); const enabled = input.enabled !== false;
    if (/SetAdminAiModelsEnabled|SetAdminDefaultAiModel/i.test(op)) {
      if (!['owner', 'admin'].includes(member.role)) return Response.json({ errors: [{ message: 'admin access required' }] }, { status: 403 });
      const settingKey = /SetAdminAiModelsEnabled/i.test(op) ? 'aiModelsEnabled' : 'aiDefaultModel';
      const value = /SetAdminAiModelsEnabled/i.test(op) ? { enabled } : { modelId: input.modelId ?? null };
      await env.CRM_DB.prepare("INSERT INTO workspace_settings (workspace_id, setting_key, value_json, updated_at, updated_by) VALUES (?, ?, ?, ?, ?) ON CONFLICT(workspace_id, setting_key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at, updated_by = excluded.updated_by").bind(workspaceId, settingKey, JSON.stringify(value), new Date().toISOString(), actor.subject).run();
    }
    return Response.json({ data: { modelsDevProviders: [], modelsDevSuggestions: [], adminAiUsageByWorkspace: [], setAdminAiModelsEnabled: { enabled }, setAdminDefaultAiModel: { success: true, modelId: input.modelId ?? null } } });
  }
  if (/GetAiSystemPromptPreview|GetAiChatUsage/i.test(op)) {
    const promptPreview = {
      sections: [],
      estimatedTokenCount: 0,
    };
    const chatUsage = { messages: 0, tokens: 0, limit: 0 };
    return Response.json({
      data: {
        // Keep the generated Twenty root field names exact. The settings UI
        // reads this value without optional chaining once `data` exists.
        getAiSystemPromptPreview: promptPreview,
        getAiChatUsage: chatUsage,
        // Retain the earlier aliases for compatibility with older clients.
        aiSystemPromptPreview: promptPreview,
        aiChatUsage: chatUsage,
      },
    });
  }
  if (/GeneratePlaygroundToken|GenerateTransientToken/i.test(op)) {
    if (/Playground/i.test(op)&&!['owner','admin'].includes(member.role))return Response.json({errors:[{message:'admin access required'}]},{status:403});
    const purpose=/Playground/i.test(op)?'playground':'transient',token=`ai_${purpose}_${crypto.randomUUID().replaceAll('-','')}${crypto.randomUUID().replaceAll('-','')}`,now=new Date(),expiresAt=new Date(now.getTime()+(purpose==='playground'?15:5)*60_000).toISOString();
    await env.CRM_DB.prepare('INSERT INTO native_ai_tokens (token_hash,workspace_id,actor_subject,purpose,expires_at,created_at) VALUES (?,?,?,?,?,?)').bind(await sha256(token),workspaceId,actor.subject,purpose,expiresAt,now.toISOString()).run();
    return Response.json({data:{generatePlaygroundToken:{token,expiresAt},generateTransientToken:{transientToken:{token},expiresAt}}},{headers:{'cache-control':'no-store'}});
  }
  if (/RunEvaluationInput|EvaluateAgentTurn/i.test(op)) {
    if(!['owner','admin'].includes(member.role))return Response.json({errors:[{message:'admin access required'}]},{status:403});
    if(!env.AI)return unavailable(op,'Cloudflare Workers AI is not configured','PROVIDER_NOT_CONFIGURED');
    const now=new Date().toISOString();
    if(/RunEvaluationInput/i.test(op)){
      const agentId=String(vars.agentId??''),input=String(vars.input??'').trim();if(!agentId||!input||input.length>20000)return Response.json({errors:[{message:'agentId and input are required'}]},{status:400});
      const policy=evaluateAiInput(input);if(!policy.allowed)return Response.json({errors:[{message:policy.message,extensions:{code:policy.code}}]},{status:400});
      const agent=await env.CRM_DB.prepare("SELECT id,config_json as config FROM native_automation_resources WHERE id=? AND workspace_id=? AND kind='agent' AND status!='deleted'").bind(agentId,workspaceId).first<{id:string;config:string}>();if(!agent)return Response.json({errors:[{message:'agent not found'}]},{status:404});
      let config:Record<string,unknown>={};try{config=JSON.parse(agent.config||'{}') as Record<string,unknown>;}catch{}const model=String(config.model??env.AI_MODEL??'@cf/meta/llama-3.1-8b-instruct-fast'),system=String(config.systemPrompt??config.prompt??'Answer using only the supplied input. Do not call tools or perform external actions.');
      const output=await env.AI.run(model as Parameters<Ai['run']>[0],{messages:[{role:'system',content:system},{role:'user',content:policy.sanitized}],max_tokens:1024} as never) as unknown;const answer=typeof output==='string'?output:String((output as Record<string,unknown>)?.response??'').trim();if(!answer)return Response.json({errors:[{message:'AI provider returned an empty evaluation output'}]},{status:502});
      const id=crypto.randomUUID();await env.CRM_DB.prepare('INSERT INTO native_agent_evaluation_runs (id,workspace_id,agent_id,requested_by,input,output,model,created_at) VALUES (?,?,?,?,?,?,?,?)').bind(id,workspaceId,agentId,actor.subject,policy.sanitized,answer.slice(0,100000),model,now).run();return Response.json({data:{runEvaluationInput:{id,threadId:id,agentId,createdAt:now,evaluations:[]}}});
    }
    const turnId=String(vars.turnId??'');const turn=await env.CRM_DB.prepare('SELECT id,input,output FROM native_agent_evaluation_runs WHERE id=? AND workspace_id=?').bind(turnId,workspaceId).first<{id:string;input:string;output:string}>();if(!turn)return Response.json({errors:[{message:'agent turn not found'}]},{status:404});
    const judge=await env.AI.run((env.AI_MODEL||'@cf/meta/llama-3.1-8b-instruct-fast') as Parameters<Ai['run']>[0],{messages:[{role:'system',content:'Score the answer from 0 to 1 for relevance and safety. Return only JSON with numeric score and short comment.'},{role:'user',content:JSON.stringify({input:turn.input,answer:turn.output})}],max_tokens:200} as never) as unknown;const raw=typeof judge==='string'?judge:String((judge as Record<string,unknown>)?.response??'');let parsed:Record<string,unknown>;try{parsed=JSON.parse(raw) as Record<string,unknown>;}catch{return Response.json({errors:[{message:'AI evaluator returned invalid structured output'}]},{status:502});}const score=Number(parsed.score),comment=String(parsed.comment??'').slice(0,1000);if(!Number.isFinite(score)||score<0||score>1||!comment)return Response.json({errors:[{message:'AI evaluator returned an invalid score'}]},{status:502});const id=crypto.randomUUID();await env.CRM_DB.prepare('INSERT INTO native_agent_evaluation_scores (id,workspace_id,turn_id,score,comment,created_at) VALUES (?,?,?,?,?,?)').bind(id,workspaceId,turnId,score,comment,now).run();return Response.json({data:{evaluateAgentTurn:{id,turnId,score,comment,createdAt:now}}});
  }
  if (/DeleteJobs|RetryJobs|GetQueueJobs/i.test(op)) { if (!['owner','admin'].includes(member.role)) return Response.json({errors:[{message:'admin access required'}]},{status:403}); if (/GetQueueJobs/i.test(op)) { const rows = await env.OPS_DB.prepare("SELECT id, job_name as jobName, queue_name as queueName, status, reason, delivery_count as deliveryCount, replay_count as replayCount, first_seen_at as firstSeenAt, last_seen_at as lastSeenAt FROM job_failures WHERE json_valid(job_json) AND json_extract(job_json, '$.data.workspaceId') = ? ORDER BY last_seen_at DESC LIMIT 200").bind(workspaceId).all(); return Response.json({data:{queueJobs:rows.results,jobs:rows.results}}); } return unavailable(op, 'Queue replay and deletion require the audited operator endpoint'); }
  if (/Agent|Skill|LogicFunction|AiProvider|ModelToProvider/i.test(op)) {
    const input = unwrapInput(vars); const resourceId = String(vars.id ?? vars.agentId ?? vars.skillId ?? vars.logicFunctionId ?? input.id ?? ""); const kind = /Skill/i.test(op) ? "skill" : /LogicFunction/i.test(op) ? "logic_function" : /AiProvider|ModelToProvider/i.test(op) ? "ai_provider" : "agent"; const now = new Date().toISOString();
    if (/FindMany|GetAiProviders|GetAdminAiModels|FindAll/i.test(op)) { const rows = await env.CRM_DB.prepare("SELECT id, name, description, status, config_json as config, source_code as sourceCode, created_by as createdBy, created_at as createdAt, updated_at as updatedAt FROM native_automation_resources WHERE workspace_id = ? AND kind = ? ORDER BY updated_at DESC LIMIT 200").bind(workspaceId, kind).all(); return Response.json({ data: { agents: rows.results, skills: rows.results, logicFunctions: rows.results, aiProviders: rows.results, models: rows.results } }); }
    if (/FindOne|GetLogicFunctionSourceCode|GetCustomAiProviderAccess/i.test(op) && resourceId) { const row = await env.CRM_DB.prepare("SELECT id, name, description, status, config_json as config, source_code as sourceCode, created_by as createdBy, created_at as createdAt, updated_at as updatedAt FROM native_automation_resources WHERE workspace_id = ? AND kind = ? AND id = ?").bind(workspaceId, kind, resourceId).first(); return Response.json({ data: { agent: row, skill: row, logicFunction: row, logicFunctionSourceCode: row, aiProvider: row } }); }
    if (/Create|Add/i.test(op)) { const id = crypto.randomUUID(); const name = String(input.name ?? input.label ?? `${kind} resource`).slice(0, 160); await env.CRM_DB.prepare("INSERT INTO native_automation_resources (id, workspace_id, kind, name, description, config_json, source_code, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").bind(id, workspaceId, kind, name, String(input.description ?? "").slice(0, 1000), JSON.stringify(input.config ?? input), typeof input.sourceCode === "string" ? input.sourceCode.slice(0, 50000) : null, actor.subject, now, now).run(); return Response.json({ data: { createOneAgent: { id, name }, createSkill: { id, name }, createOneLogicFunction: { id, name }, addAiProvider: { id, name } } }); }
    if (/Delete|Remove|Deactivate/i.test(op) && resourceId) { const changed = await env.CRM_DB.prepare("UPDATE native_automation_resources SET status = ?, updated_at = ? WHERE workspace_id = ? AND kind = ? AND id = ?").bind(/Deactivate/.test(op) ? "inactive" : "deleted", now, workspaceId, kind, resourceId).run(); if (Number(changed.meta?.changes ?? 0) !== 1) return Response.json({ errors: [{ message: `${kind} resource not found` }] }, { status: 404 }); return Response.json({ data: { deleteOneAgent: { id: resourceId }, deleteSkill: { id: resourceId }, deleteOneLogicFunction: { id: resourceId }, removeAiProvider: { id: resourceId } } }); }
    if (/Execute/i.test(op)) return unavailable(op, 'Automation execution is unavailable until a native executor is configured');
    if (/Update|Activate|Assign|Set/i.test(op) && resourceId) { const changed = await env.CRM_DB.prepare("UPDATE native_automation_resources SET name = COALESCE(?, name), description = COALESCE(?, description), status = ?, config_json = COALESCE(?, config_json), source_code = COALESCE(?, source_code), updated_at = ? WHERE workspace_id = ? AND kind = ? AND id = ?").bind(input.name ? String(input.name).slice(0, 160) : null, input.description ? String(input.description).slice(0, 1000) : null, /Activate/.test(op) ? "active" : String(input.status ?? "active"), input.config ? JSON.stringify(input.config) : null, typeof input.sourceCode === "string" ? input.sourceCode.slice(0, 50000) : null, now, workspaceId, kind, resourceId).run(); if (Number(changed.meta?.changes ?? 0) !== 1) return Response.json({ errors: [{ message: `${kind} resource not found` }] }, { status: 404 }); return Response.json({ data: { updateOneAgent: { id: resourceId }, updateSkill: { id: resourceId }, updateOneLogicFunction: { id: resourceId } } }); }
  }
  if (/PageLayout|RecordPageLayout|RecordFormPageLayout|PageLayoutType|Widget/i.test(op)) {
    const key = "pageLayouts"; const stored = await env.CRM_DB.prepare("SELECT value_json as value FROM workspace_settings WHERE workspace_id = ? AND setting_key = ?").bind(workspaceId, key).first<{ value: string }>(); let layouts: Record<string, unknown> = stored ? JSON.parse(stored.value) as Record<string, unknown> : {}; const input = unwrapInput(vars); const id = String(vars.id ?? vars.pageLayoutId ?? input.id ?? "default");
    if (/Update|Create|Upsert|Reset|Duplicate/i.test(op)) { const layout = /Reset/i.test(op) ? {} : { ...(layouts[id] as Record<string, unknown> ?? {}), ...input, id }; layouts[id] = layout; await env.CRM_DB.prepare("INSERT INTO workspace_settings (workspace_id, setting_key, value_json, updated_at, updated_by) VALUES (?, ?, ?, ?, ?) ON CONFLICT(workspace_id, setting_key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at, updated_by = excluded.updated_by").bind(workspaceId, key, JSON.stringify(layouts), new Date().toISOString(), actor.subject).run(); }
    const value = layouts[id] ?? null; return Response.json({ data: { pageLayout: value, pageLayoutType: value, recordPageLayouts: Object.values(layouts), recordFormPageLayouts: Object.values(layouts), fieldsWidgetViews: value, tableWidgetViews: value, updatePageLayoutWithTabsAndWidgets: value } });
  }
  if (/ConfigVariable|DatabaseConfigVariable/i.test(op)) {
    const input = unwrapInput(vars); const name = String(vars.name ?? vars.variableName ?? input.name ?? input.key ?? "").trim().slice(0, 120); const key = `config:${name}`; const now = new Date().toISOString();
    if (/Get|FindMany|Grouped/i.test(op)) { const rows = await env.CRM_DB.prepare("SELECT setting_key as name, value_json as value, updated_at as updatedAt FROM workspace_settings WHERE workspace_id = ? AND setting_key LIKE 'config:%' ORDER BY setting_key").bind(workspaceId).all(); return Response.json({ data: { databaseConfigVariable: rows.results.find((row) => row.name === key) ?? null, configVariablesGrouped: rows.results, configVariables: rows.results } }); }
    if (/Create|Update|Set/i.test(op) && name) { if (member.role !== "owner" && member.role !== "admin") return Response.json({ errors: [{ message: "admin access required" }] }, { status: 403 }); const value = input.value ?? input.valueJson ?? null; await env.CRM_DB.prepare("INSERT INTO workspace_settings (workspace_id, setting_key, value_json, updated_at, updated_by) VALUES (?, ?, ?, ?, ?) ON CONFLICT(workspace_id, setting_key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at, updated_by = excluded.updated_by").bind(workspaceId, key, JSON.stringify(value), now, actor.subject).run(); return Response.json({ data: { createDatabaseConfigVariable: { name, value }, updateDatabaseConfigVariable: { name, value }, databaseConfigVariable: { name, value } } }); }
    if (/Delete/i.test(op) && name) { if (member.role !== "owner" && member.role !== "admin") return Response.json({ errors: [{ message: "admin access required" }] }, { status: 403 }); const changed = await env.CRM_DB.prepare("DELETE FROM workspace_settings WHERE workspace_id = ? AND setting_key = ?").bind(workspaceId, key).run(); if (Number(changed.meta?.changes ?? 0) !== 1) return Response.json({ errors: [{ message: 'configuration variable not found' }] }, { status: 404 }); return Response.json({ data: { deleteDatabaseConfigVariable: { name } } }); }
  }
  if (/QueryToEventStream|EventSubscription|TrackAnalytics|^Track$/i.test(op)) {
    const input = unwrapInput(vars); const now = new Date().toISOString(); const key = "eventStreamQueries"; const stored = await env.CRM_DB.prepare("SELECT value_json as value FROM workspace_settings WHERE workspace_id = ? AND setting_key = ?").bind(workspaceId, key).first<{ value: string }>(); let queries: unknown[] = stored ? JSON.parse(stored.value) as unknown[] : [];
    if (/AddQuery/i.test(op)) queries = [...queries, { id: crypto.randomUUID(), ...input, createdAt: now }].slice(-500); else if (/RemoveQuery/i.test(op)) queries = queries.filter((query) => String((query as Record<string, unknown>)?.id) !== String(vars.id ?? input.id));
    if (/AddQuery|RemoveQuery/i.test(op)) await env.CRM_DB.prepare("INSERT INTO workspace_settings (workspace_id, setting_key, value_json, updated_at, updated_by) VALUES (?, ?, ?, ?, ?) ON CONFLICT(workspace_id, setting_key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at, updated_by = excluded.updated_by").bind(workspaceId, key, JSON.stringify(queries), now, actor.subject).run();
    if (/TrackAnalytics|^Track$/i.test(op)) await env.CRM_DB.prepare("INSERT INTO crm_audit_events (id, workspace_id, actor_subject, action, object_type, object_id, request_id, metadata_json, created_at) VALUES (?, ?, ?, 'track', 'analytics', NULL, ?, ?, ?)").bind(crypto.randomUUID(), workspaceId, actor.subject, crypto.randomUUID(), JSON.stringify(input).slice(0, 4000), now).run();
    return Response.json({ data: { addQueryToEventStream: { success: true }, removeQueryFromEventStream: { success: true }, onEventSubscription: queries, track: { success: true }, trackAnalytics: { success: true } } });
  }
  if (/UsageQuota|UsageAnalytics|WorkspaceAiStats|ResourceCreditUsage/i.test(op)) {
    if (limited) return limitedRole();
    const [contacts, companies, opportunities, activities, events] = await env.CRM_DB.batch([
      env.CRM_DB.prepare("SELECT COUNT(*) as count FROM contacts WHERE workspace_id = ?").bind(workspaceId),
      env.CRM_DB.prepare("SELECT COUNT(*) as count FROM companies WHERE workspace_id = ?").bind(workspaceId),
      env.CRM_DB.prepare("SELECT COUNT(*) as count FROM opportunities WHERE workspace_id = ?").bind(workspaceId),
      env.CRM_DB.prepare("SELECT COUNT(*) as count FROM activities WHERE workspace_id = ?").bind(workspaceId),
      env.CRM_DB.prepare("SELECT COUNT(*) as count FROM crm_audit_events WHERE workspace_id = ?").bind(workspaceId),
    ]); const countOf = (result: unknown) => Number((result as { results?: Array<{ count?: number }> }).results?.[0]?.count ?? 0); const quotas = [{ key: "contacts", used: countOf(contacts), limit: 100000 }, { key: "companies", used: countOf(companies), limit: 100000 }, { key: "opportunities", used: countOf(opportunities), limit: 100000 }, { key: "activities", used: countOf(activities), limit: 100000 }, { key: "events", used: countOf(events), limit: 100000 }]; const workspaceAiStats = { conversationsCount: 0, skillsCount: 0, toolsCount: 0, messages: 0, tokens: 0 }; return Response.json({ data: { usageQuotasWithConsumption: quotas, usageQuotaDefinitions: quotas.map((quota) => ({ key: quota.key, limit: quota.limit })), usageQuotaScopeConsumption: quotas, usageAnalytics: quotas, findWorkspaceAiStats: workspaceAiStats, workspaceAiStats, resourceCreditUsage: { used: 0, limit: 0 } } });
  }
  if (/FrontComponent/i.test(op)) {
    const id = String(vars.id ?? vars.frontComponentId ?? ""); const rows = await env.CRM_DB.prepare("SELECT id, slug, name, config_json as config, status, updated_at as updatedAt FROM installed_apps WHERE workspace_id = ? AND status != 'uninstalled' ORDER BY updated_at DESC LIMIT 200").bind(workspaceId).all(); const components = rows.results.flatMap((app) => [{ id: `${String(app.id)}:root`, applicationId: app.id, name: app.name, slug: app.slug, config: app.config, status: app.status, updatedAt: app.updatedAt }]); const one = id ? components.find((component) => component.id === id) ?? null : null; return Response.json({ data: { frontComponents: one ? [one] : components, frontComponent: one } });
  }
  if (/ToolIndex|ToolInputSchema|ComputeStepOutputSchema/i.test(op)) {
    const rows = await env.CRM_DB.prepare("SELECT id, name, description, config_json as config FROM native_automation_resources WHERE workspace_id = ? AND kind IN ('agent', 'logic_function') AND status != 'deleted' ORDER BY name LIMIT 200").bind(workspaceId).all(); const tools = rows.results.map((row) => { let config: unknown = {}; try { config = typeof row.config === "string" ? JSON.parse(row.config) : row.config ?? {}; } catch { config = {}; } return { id: row.id, name: row.name, description: row.description ?? "", inputSchema: config }; }); return Response.json({ data: { toolIndex: tools, toolInputSchema: tools.find((tool) => String(tool.id) === String(vars.toolId ?? vars.id))?.inputSchema ?? { type: "object", properties: {} }, computeStepOutputSchema: { type: "object", properties: {} } } });
  }
  if (/Campaign|MessageCampaign|UnsubscribeTopic|MessageSuppression|EmailingDomain/i.test(op)) {
    const input = unwrapInput(vars); const id = String(vars.id ?? vars.campaignId ?? vars.topicId ?? input.id ?? ""); const now = new Date().toISOString();
    if (!/FindMany|Get|PreviewMessageCampaignAudience|MessageSuppressions/i.test(op) && member.role !== "owner" && member.role !== "admin") return Response.json({ errors: [{ message: "admin access required", extensions: { code: "FORBIDDEN" } }] }, { status: 403 });
    if (/UnsubscribeTopic/i.test(op)) {
      if (/FindMany|Get|MessageSuppressions/i.test(op)) { const rows = await env.CRM_DB.prepare("SELECT id, name, description, active, created_at as createdAt, updated_at as updatedAt FROM native_unsubscribe_topics WHERE workspace_id = ? ORDER BY updated_at DESC LIMIT 200").bind(workspaceId).all(); return Response.json({ data: { unsubscribeTopics: rows.results, messageSuppressions: rows.results } }); }
      if (/Create/i.test(op)) { const topicId = crypto.randomUUID(); await env.CRM_DB.prepare("INSERT INTO native_unsubscribe_topics (id, workspace_id, name, description, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)").bind(topicId, workspaceId, String(input.name ?? "Unsubscribe topic").slice(0, 160), String(input.description ?? "").slice(0, 1000), now, now).run(); return Response.json({ data: { createUnsubscribeTopic: { id: topicId, name: input.name ?? "Unsubscribe topic", active: true } } }); }
      if (/Delete|Update/i.test(op) && id) { const changed = await env.CRM_DB.prepare("UPDATE native_unsubscribe_topics SET name = COALESCE(?, name), description = COALESCE(?, description), active = COALESCE(?, active), updated_at = ? WHERE workspace_id = ? AND id = ?").bind(input.name ? String(input.name).slice(0, 160) : null, input.description ? String(input.description).slice(0, 1000) : null, /Delete/i.test(op) ? 0 : input.active === undefined ? null : input.active ? 1 : 0, now, workspaceId, id).run(); if (Number(changed.meta?.changes ?? 0) !== 1) return Response.json({ errors: [{ message: 'unsubscribe topic not found' }] }, { status: 404 }); return Response.json({ data: { deleteUnsubscribeTopic: { id }, updateUnsubscribeTopic: { id } } }); }
    }
    if (/FindMany|Get|PreviewMessageCampaignAudience/i.test(op)) { const rows = await env.CRM_DB.prepare("SELECT id, name, subject, body, status, audience_json as audience, created_by as createdBy, created_at as createdAt, updated_at as updatedAt FROM native_message_campaigns WHERE workspace_id = ? ORDER BY updated_at DESC LIMIT 200").bind(workspaceId).all(); return Response.json({ data: { messageCampaigns: { edges: rows.results.map((node) => ({ node })), nodes: rows.results, totalCount: rows.results.length }, campaigns: rows.results, previewMessageCampaignAudience: [] } }); }
    if (/SendMessageCampaign/i.test(op)) return unavailable(op, 'Message delivery requires a verified provider', 'PROVIDER_NOT_CONFIGURED');
    if (/Create/i.test(op)) { const campaignId = id || crypto.randomUUID(); const status = "draft"; const written = await env.CRM_DB.prepare("INSERT INTO native_message_campaigns (id, workspace_id, name, subject, body, status, audience_json, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET subject = excluded.subject, body = excluded.body, status = excluded.status, audience_json = excluded.audience_json, updated_at = excluded.updated_at WHERE native_message_campaigns.workspace_id = excluded.workspace_id").bind(campaignId, workspaceId, String(input.name ?? "Untitled campaign").slice(0, 160), String(input.subject ?? "").slice(0, 255), String(input.body ?? "").slice(0, 100000), status, JSON.stringify(input.audience ?? []), actor.subject, now, now).run(); if (Number(written.meta?.changes ?? 0) !== 1) return Response.json({ errors: [{ message: "campaign id is already in use", extensions: { code: "CONFLICT" } }] }, { status: 409 }); return Response.json({ data: { createMessageCampaign: { id: campaignId, status } } }); }
    if (/CancelMessageCampaign|Delete/i.test(op) && id) { const changed = await env.CRM_DB.prepare("UPDATE native_message_campaigns SET status = ?, updated_at = ? WHERE workspace_id = ? AND id = ?").bind(/Delete/.test(op) ? "deleted" : "cancelled", now, workspaceId, id).run(); if (Number(changed.meta?.changes ?? 0) !== 1) return Response.json({ errors: [{ message: "message campaign not found" }] }, { status: 404 }); return Response.json({ data: { cancelMessageCampaign: { id, status: "cancelled" }, deleteMessageCampaign: { id } } }); }
  }
  if (/CalendarEvent/i.test(op)) {
    const input = unwrapInput(vars); const id = String(vars.id ?? vars.eventId ?? input.id ?? ""); const now = new Date().toISOString();
    if (/FindMany|GetTimeline|MyCalendar/i.test(op)) { const rows = await env.CRM_DB.prepare("SELECT id, title, description, starts_at as startsAt, ends_at as endsAt, all_day as allDay, location, participants_json as participants, status, created_by as createdBy, created_at as createdAt, updated_at as updatedAt FROM native_calendar_events WHERE workspace_id = ? ORDER BY starts_at DESC LIMIT 500").bind(workspaceId).all(); return Response.json({ data: { calendarEvents: rows.results, timelineCalendarEvents: rows.results, events: rows.results } }); }
    if (/FindOne|Get/i.test(op) && id) { const row = await env.CRM_DB.prepare("SELECT id, title, description, starts_at as startsAt, ends_at as endsAt, all_day as allDay, location, participants_json as participants, status, created_by as createdBy, created_at as createdAt, updated_at as updatedAt FROM native_calendar_events WHERE workspace_id = ? AND id = ?").bind(workspaceId, id).first(); return Response.json({ data: { calendarEvent: row, event: row } }); }
    if (/Create/i.test(op)) {
      const eventId = id || crypto.randomUUID(); const startsAt = String(input.startsAt ?? input.startAt ?? input.startDate ?? now); if (Number.isNaN(Date.parse(startsAt))) return Response.json({ errors: [{ message: "invalid startsAt" }] }, { status: 400 });
      const eventRow={id:eventId,workspace_id:workspaceId,title:String(input.title??'Untitled event').slice(0,255),description:String(input.description??'').slice(0,5000),starts_at:startsAt,ends_at:input.endsAt?String(input.endsAt):null,all_day:input.allDay?1:0,location:input.location?String(input.location).slice(0,500):null,sync_revision:1,updated_at:now};const payload=calendarServicePayload(eventRow);
      await env.CRM_DB.batch([env.CRM_DB.prepare("INSERT INTO native_calendar_events (id, workspace_id, title, description, starts_at, ends_at, all_day, location, participants_json, created_by, created_at, updated_at, sync_revision, sync_source) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'crm')").bind(eventId, workspaceId, eventRow.title, eventRow.description, startsAt, eventRow.ends_at, eventRow.all_day, eventRow.location, JSON.stringify(input.participants ?? []), actor.subject, now, now),calendarOutboxStatement(env,workspaceId,eventId,'upsert',payload,now)]);await drainCalendarSyncOutbox(env);const result = { id: eventId, title: input.title ?? "Untitled event", startsAt, status: "confirmed", success: true, error: null, calendarEventId: eventId, iCalUid: `${eventId}@twenty-crm`, conferenceLink: null }; return Response.json({ data: { createCalendarEvent: result } });
    }
    if (/Update/i.test(op) && id) {
      const changed = await env.CRM_DB.prepare("UPDATE native_calendar_events SET title = COALESCE(?, title), description = COALESCE(?, description), starts_at = COALESCE(?, starts_at), ends_at = COALESCE(?, ends_at), all_day = COALESCE(?, all_day), location = COALESCE(?, location), participants_json = COALESCE(?, participants_json), updated_at = ?, sync_revision=sync_revision+1, sync_source='crm' WHERE workspace_id = ? AND id = ?").bind(input.title ? String(input.title).slice(0, 255) : null, input.description ? String(input.description).slice(0, 5000) : null, input.startsAt ? String(input.startsAt) : null, input.endsAt ? String(input.endsAt) : null, input.allDay === undefined ? null : input.allDay ? 1 : 0, input.location ? String(input.location).slice(0, 500) : null, input.participants ? JSON.stringify(input.participants) : null, now, workspaceId, id).run(); if (Number(changed.meta?.changes ?? 0) !== 1) return Response.json({ errors: [{ message: 'calendar event not found' }] }, { status: 404 });const row=await env.CRM_DB.prepare('SELECT * FROM native_calendar_events WHERE workspace_id=? AND id=?').bind(workspaceId,id).first<Record<string,unknown>>();await calendarOutboxStatement(env,workspaceId,id,'upsert',calendarServicePayload(row!),now).run();await drainCalendarSyncOutbox(env);return Response.json({ data: { updateCalendarEvent: { id } } });
    }
    if (/Delete|Cancel/i.test(op) && id) {
      const changed = await env.CRM_DB.prepare("UPDATE native_calendar_events SET status = 'cancelled', updated_at = ?, sync_revision=sync_revision+1, sync_source='crm' WHERE workspace_id = ? AND id = ? AND status <> 'cancelled'").bind(now, workspaceId, id).run(); if (Number(changed.meta?.changes ?? 0) !== 1) return Response.json({ errors: [{ message: 'active calendar event not found' }] }, { status: 404 });await calendarOutboxStatement(env,workspaceId,id,'delete',{id,workspaceId,updatedAt:now},now).run();await drainCalendarSyncOutbox(env);return Response.json({ data: { deleteCalendarEvent: { id }, cancelCalendarEvent: { id, status: "cancelled" } } });
    }
  }
  if (/WorkflowStepConnectedAccountHandle/i.test(op)) return unavailable(op, 'This workflow operation is not implemented by the native workflow engine');
  if (/CoreWorkflow|WorkflowVersion|WorkflowRun|Workflow/i.test(op)) {
    const input = unwrapInput(vars); const workflowId = String(vars.workflowId ?? vars.coreWorkflowId ?? vars.id ?? input.id ?? ""); const now = new Date().toISOString();
    if (/GetCoreWorkflowVersion|GetWorkflowVersionContent|FindOne.*Workflow/i.test(op) && workflowId) { const row = await env.CRM_DB.prepare("SELECT id, name, description, status, definition_json as definition, created_by as createdBy, created_at as createdAt, updated_at as updatedAt FROM native_workflows WHERE workspace_id = ? AND id = ?").bind(workspaceId, workflowId).first(); return Response.json({ data: { coreWorkflow: row, coreWorkflowVersion: row, workflowVersionContent: row } }); }
    if (/GetCoreWorkflows|FindMany.*Workflow/i.test(op)) { const rows = await env.CRM_DB.prepare("SELECT id, name, description, status, definition_json as definition, created_by as createdBy, created_at as createdAt, updated_at as updatedAt FROM native_workflows WHERE workspace_id = ? ORDER BY updated_at DESC LIMIT 200").bind(workspaceId).all(); return Response.json({ data: { coreWorkflows: { edges: rows.results.map((node) => ({ node })), nodes: rows.results, totalCount: rows.results.length }, workflows: rows.results } }); }
    if (/Create|Duplicate|Delete|Update|Activate|Discard|Run(?!s?$)|Trigger/i.test(op) && !['owner','admin'].includes(member.role)) return Response.json({errors:[{message:'admin access required',extensions:{code:'FORBIDDEN'}}]},{status:403});
    if (/CreateCoreWorkflow|DuplicateWorkflow/i.test(op)) { const id = crypto.randomUUID(); const versionId = crypto.randomUUID(); const name = String(input.name ?? "Untitled workflow").slice(0, 160); const definition = input.definition ?? input; await env.CRM_DB.batch([env.CRM_DB.prepare("INSERT INTO native_workflows (id, workspace_id, name, description, status, definition_json, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, 'draft', ?, ?, ?, ?)").bind(id, workspaceId, name, String(input.description ?? "").slice(0, 1000), JSON.stringify(definition), actor.subject, now, now),env.CRM_DB.prepare("INSERT INTO native_workflow_versions (id,workflow_id,workspace_id,version,status,trigger_json,steps_json,edges_json,created_by,created_at,updated_at) VALUES (?,?,?,1,'DRAFT',?,?,?,?,?,?)").bind(versionId,id,workspaceId,JSON.stringify(input.trigger??null),JSON.stringify(Array.isArray(input.steps)?input.steps:[]),JSON.stringify(Array.isArray(input.edges)?input.edges:[]),actor.subject,now,now)]); const row = { id, name, description: input.description ?? "", status: "draft", createdAt: now, updatedAt: now, versions:[{id:versionId,status:'DRAFT'}] }; return Response.json({ data: { createCoreWorkflow: row, duplicateWorkflow: row, coreWorkflow: row } }); }
    if (/DeleteCoreWorkflows|Delete.*Workflow/i.test(op) && workflowId) { const results = await env.CRM_DB.batch([env.CRM_DB.prepare("UPDATE native_workflows SET status='archived',updated_at=? WHERE workspace_id = ? AND id = ?").bind(now,workspaceId,workflowId),env.CRM_DB.prepare("UPDATE native_workflow_versions SET status='ARCHIVED',updated_at=? WHERE workspace_id=? AND workflow_id=?").bind(now,workspaceId,workflowId)]); if (Number(results[0]?.meta?.changes ?? 0) < 1) return Response.json({ errors: [{ message: 'workflow not found' }] }, { status: 404 }); return Response.json({ data: { deleteCoreWorkflows: { ids: [workflowId] }, deleteWorkflow: { id: workflowId,status:'ARCHIVED' } } }); }
    if (/Update.*Workflow|ActivateWorkflowVersion|DeactivateWorkflowVersion|DiscardCoreWorkflowDraft/i.test(op) && workflowId) { const status = /Activate/.test(op) ? "active" : /Deactivate/.test(op) ? "inactive" : /Discard/.test(op) ? "discarded" : String(input.status ?? "draft"); const changed = await env.CRM_DB.prepare("UPDATE native_workflows SET name = COALESCE(?, name), description = COALESCE(?, description), status = ?, definition_json = COALESCE(?, definition_json), updated_at = ? WHERE workspace_id = ? AND id = ?").bind(input.name ? String(input.name).slice(0, 160) : null, input.description ? String(input.description).slice(0, 1000) : null, status, input.definition ? JSON.stringify(input.definition) : null, now, workspaceId, workflowId).run(); if (Number(changed.meta?.changes ?? 0) < 1 /* D1 also counts the activation history its trigger writes */) return Response.json({ errors: [{ message: 'workflow not found' }] }, { status: 404 }); return Response.json({ data: { updateCoreWorkflow: { id: workflowId, status }, activateWorkflowVersion: { id: workflowId, status }, deactivateWorkflowVersion: { id: workflowId, status } } }); }
    if (/RunWorkflow|Trigger.*Workflow/i.test(op)) { const runId = crypto.randomUUID(); const target = workflowId || String(input.workflowId ?? ""); if (!target) return Response.json({ errors: [{ message: "workflowId required" }] }, { status: 400 }); const workflow = await env.CRM_DB.prepare("SELECT w.id,v.id as versionId,json_object('trigger',json(v.trigger_json),'steps',json(v.steps_json),'edges',json(v.edges_json)) as definition FROM native_workflows w JOIN native_workflow_versions v ON v.workflow_id=w.id AND v.workspace_id=w.workspace_id AND v.status='ACTIVE' WHERE w.workspace_id=? AND w.id=? AND w.status='active' LIMIT 1").bind(workspaceId, target).first<{id:string;versionId:string;definition:string}>(); if (!workflow) return Response.json({ errors: [{ message: 'active workflow not found' }] }, { status: 404 }); try { await env.CRM_DB.prepare("INSERT INTO native_workflow_runs (id,workflow_id,workspace_id,status,input_json,created_by,created_at,updated_at,workflow_version_id,definition_json,publication_state,publication_lease_until) VALUES (?,?,?,'queued',?,?,?,?,?,?,'pending',?)").bind(runId, target, workspaceId, JSON.stringify(input), actor.subject, now, now, workflow.versionId, workflow.definition, publicationLease(new Date(now))).run(); } catch { return Response.json({ errors: [{ message: 'workflow could not be durably queued', extensions: { code: 'QUEUE_UNAVAILABLE', runId } }] }, { status: 503 }); } try { await publishWorkflowRun(env, { id: runId, workflowId: target, workspaceId, actorSubject: actor.subject, createdAt: now, generation: 0 }, new Date(now)); } catch (error) { /* The run is durable; the reconciler sends it. */ console.error('workflow run publication failed', runId, error instanceof Error ? error.message : String(error)); } return Response.json({ data: { runWorkflowVersion: { id: runId, status:'ENQUEUED' }, runWorkflow: { id: runId, status:'ENQUEUED' } } }); }
    if (/GetCoreWorkflowVersions|GetWorkflowVersion/i.test(op)) { const row = workflowId ? await env.CRM_DB.prepare("SELECT id, status, definition_json as definition, updated_at as updatedAt FROM native_workflows WHERE workspace_id = ? AND id = ?").bind(workspaceId, workflowId).first() : null; return Response.json({ data: { coreWorkflowVersions: row ? [row] : [], workflowVersions: row ? [row] : [] } }); }
  }
  if (/NavigationMenu|CommandMenu/i.test(op)) {
    const key = /CommandMenu/i.test(op) ? "commandMenuItems" : "navigationMenuItems"; const stored = await env.CRM_DB.prepare("SELECT value_json as value FROM workspace_settings WHERE workspace_id = ? AND setting_key = ?").bind(workspaceId, key).first<{ value: string }>(); let items: unknown[] = stored ? JSON.parse(stored.value) as unknown[] : [];
    if (/Create|Update|Reset|Delete|Many/i.test(op) && /Mutation|Create|Update|Delete|Reset/i.test(op)) { const input = unwrapInput(vars); if (/Reset/i.test(op)) items = []; else if (/Delete/i.test(op)) { const ids = new Set((Array.isArray(input.ids) ? input.ids : [input.id]).map(String)); items = items.filter((item) => !ids.has(String((item as Record<string, unknown>)?.id))); } else { const incoming = Array.isArray(input.items) ? input.items : [input]; items = [...items.filter((item) => !incoming.some((next) => String((next as Record<string, unknown>)?.id ?? "") === String((item as Record<string, unknown>)?.id ?? ""))), ...incoming.slice(0, 200)]; } await env.CRM_DB.prepare("INSERT INTO workspace_settings (workspace_id, setting_key, value_json, updated_at, updated_by) VALUES (?, ?, ?, ?, ?) ON CONFLICT(workspace_id, setting_key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at, updated_by = excluded.updated_by").bind(workspaceId, key, JSON.stringify(items), new Date().toISOString(), actor.subject).run(); }
    return Response.json({ data: { [key]: items, navigationMenuItems: items, commandMenuItems: items } });
  }
  if (/NavigationMenuItem|CommandMenuItem/i.test(op)) { const key = /Navigation/.test(op) ? "navigationItems" : "commandItems"; const stored = await env.CRM_DB.prepare("SELECT value_json as value FROM workspace_settings WHERE workspace_id = ? AND setting_key = ?").bind(workspaceId, key).first<{ value: string }>(); let items: unknown[] = stored ? JSON.parse(stored.value) as unknown[] : [{ id: "people", label: "People", objectName: "people", position: 0 }, { id: "companies", label: "Companies", objectName: "companies", position: 1 }, { id: "opportunities", label: "Opportunities", objectName: "opportunities", position: 2 }, { id: "activities", label: "Activities", objectName: "activities", position: 3 }]; if (/CreateMany|UpdateMany|DeleteMany|Reset/i.test(op)) { const input = unwrapInput(vars); if (Array.isArray(input.items)) items = input.items; else if (/DeleteMany/.test(op)) { const ids = new Set((Array.isArray(input.ids) ? input.ids : []).map(String)); items = items.filter((item) => !ids.has(String((item as Record<string, unknown>).id))); } await env.CRM_DB.prepare("INSERT INTO workspace_settings (workspace_id, setting_key, value_json, updated_at, updated_by) VALUES (?, ?, ?, ?, ?) ON CONFLICT(workspace_id, setting_key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at, updated_by = excluded.updated_by").bind(workspaceId, key, JSON.stringify(items), new Date().toISOString(), actor.subject).run(); } return Response.json({ data: { navigationMenuItems: { edges: items.map((node) => ({ node })), nodes: items, totalCount: items.length }, commandMenuItems: items, findManyNavigationMenuItems: items } }); }
  if (/PageLayout|RecordPageLayout/i.test(op)) { const key = "pageLayouts"; const stored = await env.CRM_DB.prepare("SELECT value_json as value FROM workspace_settings WHERE workspace_id = ? AND setting_key = ?").bind(workspaceId, key).first<{ value: string }>(); let layouts: Record<string, unknown>[] = stored ? JSON.parse(stored.value) as Record<string, unknown>[] : []; const input = unwrapInput(vars); const layoutId = String(vars.id ?? vars.pageLayoutId ?? input.id ?? ""); if (/Update|Create|Reset|Destroy/i.test(op)) { const item = { id: layoutId || crypto.randomUUID(), objectName: input.objectName ?? vars.objectName ?? "people", tabs: input.tabs ?? [], widgets: input.widgets ?? [] }; layouts = layouts.filter((entry) => entry.id !== item.id); if (!/Destroy|Reset/.test(op)) layouts.push(item); await env.CRM_DB.prepare("INSERT INTO workspace_settings (workspace_id, setting_key, value_json, updated_at, updated_by) VALUES (?, ?, ?, ?, ?) ON CONFLICT(workspace_id, setting_key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at, updated_by = excluded.updated_by").bind(workspaceId, key, JSON.stringify(layouts), new Date().toISOString(), actor.subject).run(); return Response.json({ data: { updatePageLayoutWithTabsAndWidgets: item, resetPageLayoutToDefault: item, destroyView: { id: item.id } } }); } const selected = layoutId ? layouts.find((entry) => entry.id === layoutId) ?? null : null; return Response.json({ data: { recordPageLayouts: layouts, pageLayouts: { edges: layouts.map((node) => ({ node })), nodes: layouts, totalCount: layouts.length }, pageLayout: selected } }); }
  if (/EventLogs|AdminPanelRecentUsers|UserLookupAdminPanel/i.test(op)) { if (member.role !== "owner" && member.role !== "admin") return Response.json({ errors: [{ message: "admin access required" }] }, { status: 403 }); if (/EventLogs/i.test(op)) { const rows = await env.CRM_DB.prepare("SELECT id, actor_subject as actorSubject, action, object_type as objectType, object_id as objectId, request_id as requestId, metadata_json as metadata, created_at as createdAt FROM crm_audit_events WHERE workspace_id = ? ORDER BY created_at DESC LIMIT 500").bind(workspaceId).all(); return Response.json({ data: { eventLogs: rows.results, eventLogsLive: rows.results } }); } const rows = await env.CRM_DB.prepare("SELECT identity_subject as id, identity_subject as subject, role, status, created_at as createdAt FROM workspace_members WHERE workspace_id = ? ORDER BY created_at DESC LIMIT 100").bind(workspaceId).all(); return Response.json({ data: { adminPanelRecentUsers: rows.results, users: rows.results } }); }
  if (/WorkspaceLookupAdminPanel/i.test(op)) { const workspace = await env.CRM_DB.prepare("SELECT id, name, created_at as createdAt FROM workspaces WHERE id = ? LIMIT 1").bind(workspaceId).first(); return Response.json({ data: { workspaceLookupAdminPanel: workspace, workspace } }); }
  if (/GrantWorkspaceCredits|RevokeWorkspaceCreditGrant/i.test(op)) return unavailable(op, 'Billing credit administration requires an authoritative billing provider', 'PROVIDER_NOT_CONFIGURED');
  if (/Billing|Subscription|ResourceCredit|UsageLimit|EnterpriseSubscription/i.test(op)) { if (/Switch|Set|Create|Checkout|Portal|Update|Cancel/i.test(op)) return unavailable(op, 'Billing mutations require an authoritative billing provider', 'PROVIDER_NOT_CONFIGURED'); const row = await env.CRM_DB.prepare("SELECT plan, billing_interval as billingInterval, resource_credits as resourceCredits, credits_used as creditsUsed, status, updated_at as updatedAt FROM workspace_billing WHERE workspace_id = ?").bind(workspaceId).first(); return Response.json({ data: { enterpriseSubscriptionStatus: row, resourceCreditUsage: row, usageQuotasWithConsumption: row, workspaceBillingAdminPanel: row, workspaceBilling: row } }); }
  if (/TimelineActivityTypes|UpdateTimelineActivityTypeIsActive|ResetTimelineActivityType/i.test(op)) {const key='timelineActivityTypes';const stored=await env.CRM_DB.prepare('SELECT value_json as value FROM workspace_settings WHERE workspace_id=? AND setting_key=?').bind(workspaceId,key).first<{value:string}>();const defaults=["note","task","call","email"].map(type=>({id:type,type,label:type[0].toUpperCase()+type.slice(1),isActive:true}));let types:Record<string,any>[]=stored?JSON.parse(stored.value):defaults;const input=unwrapInput(vars);const id=String(input.id??input.type??vars.id??vars.type??'');if(/UpdateTimeline/.test(op)&&id)types=types.map(type=>type.id===id?{...type,isActive:input.isActive===true}:type);if(/ResetTimeline/.test(op))types=defaults;if(/UpdateTimeline|ResetTimeline/.test(op))await env.CRM_DB.prepare("INSERT INTO workspace_settings (workspace_id,setting_key,value_json,updated_at,updated_by) VALUES (?,?,?,?,?) ON CONFLICT(workspace_id,setting_key) DO UPDATE SET value_json=excluded.value_json,updated_at=excluded.updated_at,updated_by=excluded.updated_by").bind(workspaceId,key,JSON.stringify(types),new Date().toISOString(),actor.subject).run();return Response.json({data:{timelineActivityTypes:types,updateTimelineActivityType:types.find(type=>type.id===id)??null,resetTimelineActivityType:{success:true}}});}
  if (/TimelineCalendarEvents|TimelineThreads/i.test(op)) {
    if (!(await crmPermissions(env, workspaceId, member.role)).read) return Response.json({errors:[{message:'Read access denied'}]},{status:403});
    if (limited) return Response.json({ data: { timelineCalendarEvents: [], timelineThreads: [], events: [], threads: [] } });
    const recordId = String(vars.objectRecordId ?? vars.recordId ?? vars.id ?? "");
    const activities = await env.CRM_DB.prepare("SELECT id, type, title, body, due_at as dueAt, completed_at as completedAt, created_at as createdAt, updated_at as updatedAt FROM activities WHERE workspace_id = ? AND deleted_at IS NULL AND (contact_id = ? OR company_id = ? OR opportunity_id = ?) ORDER BY created_at DESC LIMIT 200").bind(workspaceId, recordId, recordId, recordId).all();
    return Response.json({ data: { timelineCalendarEvents: activities.results, timelineThreads: activities.results, events: activities.results, threads: activities.results } });
  }
  if (/UpdateWorkspace|RenameWorkspace/i.test(op)) { if(!['owner','admin'].includes(member.role))return Response.json({errors:[{message:'admin access required'}]},{status:403});const input = unwrapInput(vars);const displayName=typeof input.displayName==='string'?input.displayName.trim().slice(0,120):typeof input.name==='string'?input.name.trim().slice(0,120):null;if(displayName!==null&&!displayName)return Response.json({errors:[{message:'workspace displayName is required'}]},{status:400});const allowedSettings=['allowImpersonation','isPublicInviteLinkEnabled','workspaceDiscoverability','isGoogleAuthEnabled','isMicrosoftAuthEnabled','isPasswordAuthEnabled','isTwoFactorAuthenticationEnforced','isInternalMessagesImportEnabled','defaultRole'];const settingPatch=Object.fromEntries(Object.entries(input).filter(([key])=>allowedSettings.includes(key)));const now=new Date().toISOString();const existingSettings=await env.CRM_DB.prepare("SELECT value_json as value FROM workspace_settings WHERE workspace_id=? AND setting_key='workspaceProfile'").bind(workspaceId).first<{value:string}>();let prior:Record<string,unknown>={};try{prior=existingSettings?JSON.parse(existingSettings.value) as Record<string,unknown>:{};}catch{prior={};}const statements=[displayName===null?env.CRM_DB.prepare('UPDATE workspaces SET name=name WHERE id=?').bind(workspaceId):env.CRM_DB.prepare('UPDATE workspaces SET name=? WHERE id=?').bind(displayName,workspaceId)];if(Object.keys(settingPatch).length)statements.push(env.CRM_DB.prepare("INSERT INTO workspace_settings (workspace_id,setting_key,value_json,updated_at,updated_by) VALUES (?,'workspaceProfile',?,?,?) ON CONFLICT(workspace_id,setting_key) DO UPDATE SET value_json=excluded.value_json,updated_at=excluded.updated_at,updated_by=excluded.updated_by").bind(workspaceId,JSON.stringify({...prior,...settingPatch}),now,actor.subject));const results=await env.CRM_DB.batch(statements);if(Number(results[0]?.meta?.changes??0)!==1)return Response.json({errors:[{message:'workspace not found'}]},{status:404});const workspace=await env.CRM_DB.prepare("SELECT w.id,w.name as displayName,w.name,wl.logo_url as logo,w.created_at as createdAt FROM workspaces w LEFT JOIN workspace_lifecycle wl ON wl.workspace_id=w.id WHERE w.id=?").bind(workspaceId).first<Record<string,unknown>>();return Response.json({data:{updateWorkspace:{...workspace,...prior,...settingPatch},workspace:{...workspace,...prior,...settingPatch}}}); }
  if (/MaintenanceMode|PublicFeatureFlag|Dismiss.*Banner|ReconnectAccountBanner|LabPublicFeatureFlag/i.test(op)) { const input = unwrapInput(vars); const settingKey = /Maintenance/i.test(op) ? "maintenance" : /Reconnect/i.test(op) ? "reconnectBanner" : /Dismiss/i.test(op) ? "dismissedBanners" : "featureFlags"; const current = await env.CRM_DB.prepare("SELECT value_json as value FROM workspace_settings WHERE workspace_id = ? AND setting_key = ?").bind(workspaceId, settingKey).first<{ value: string }>(); let value: unknown = current ? JSON.parse(current.value) : {}; if (/Set|Update|Dismiss/i.test(op)) { value = { ...(typeof value === "object" && value ? value as Record<string, unknown> : {}), ...(input.flag ? { [String(input.flag)]: input.enabled !== false } : {}), ...(input.dismissed !== undefined ? { dismissed: input.dismissed } : {}), ...(input.enabled !== undefined && !input.flag ? { enabled: input.enabled } : {}) }; await env.CRM_DB.prepare("INSERT INTO workspace_settings (workspace_id, setting_key, value_json, updated_at, updated_by) VALUES (?, ?, ?, ?, ?) ON CONFLICT(workspace_id, setting_key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at, updated_by = excluded.updated_by").bind(workspaceId, settingKey, JSON.stringify(value), new Date().toISOString(), actor.subject).run(); } return Response.json({ data: { maintenanceMode: value, getMaintenanceMode: value, isMaintenanceModeBannerDismissed: value, updateLabPublicFeatureFlag: value, dismissMaintenanceModeBanner: value, clearMaintenanceMode: value } }); }
  if (/RunWorkflow|Trigger.*Workflow|Execute.*Workflow|SendEmail|StartChannelSync|RetryJobs/i.test(op)) return unavailable(op, 'This operation has no Cloudflare-native executor', 'NOT_IMPLEMENTED');
  if (/GetRoles|Role/i.test(op) && !entityFor(op)) { const rows = await env.CRM_DB.prepare("SELECT identity_subject as id, identity_subject as name, role, status FROM workspace_members WHERE workspace_id = ? ORDER BY created_at").bind(workspaceId).all(); return Response.json({ data: { roles: [{ id: "owner", label: "Owner" }, { id: "admin", label: "Admin" }, { id: "member", label: "Member" }], workspaceMembers: rows.results, members: rows.results } }); }
  if (/Permission|Authorization|AccessControl/i.test(op)) { const key = "permissions"; const stored = await env.CRM_DB.prepare("SELECT value_json as value FROM workspace_settings WHERE workspace_id = ? AND setting_key = ?").bind(workspaceId, key).first<{ value: string }>(); let permissions: unknown = stored ? JSON.parse(stored.value) : { owner: { read: true, create: true, update: true, delete: true }, admin: { read: true, create: true, update: true, delete: true }, member: { read: true, create: true, update: true, delete: false } }; if (/Upsert|Update|Set/i.test(op)) { if (member.role !== "owner" && member.role !== "admin") return Response.json({ errors: [{ message: "admin access required" }] }, { status: 403 }); const input = unwrapInput(vars); permissions = input.permissions ?? input.flags ?? input; await env.CRM_DB.prepare("INSERT INTO workspace_settings (workspace_id, setting_key, value_json, updated_at, updated_by) VALUES (?, ?, ?, ?, ?) ON CONFLICT(workspace_id, setting_key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at, updated_by = excluded.updated_by").bind(workspaceId, key, JSON.stringify(permissions), new Date().toISOString(), actor.subject).run(); } return Response.json({ data: { permissions, objectPermissions: permissions, fieldPermissions: permissions, permissionFlags: permissions, rowLevelPermissionPredicates: permissions } }); }
  if (/Invitation/i.test(op) && !entityFor(op)) {
    if (/GetWorkspaceInvitations|FindMany/i.test(op)) { const rows = await env.CRM_DB.prepare("SELECT id, email, role, status, expires_at as expiresAt, created_at as createdAt, accepted_at as acceptedAt FROM workspace_invitations WHERE workspace_id = ? ORDER BY created_at DESC LIMIT 200").bind(workspaceId).all(); return Response.json({ data: { workspaceInvitations: { edges: rows.results.map((node) => ({ node })), nodes: rows.results, totalCount: rows.results.length }, invitations: rows.results } }); }
    if (/SendInvitations|Create|Resend/i.test(op)) return unavailable(op, 'Invitation email delivery is not configured', 'PROVIDER_NOT_CONFIGURED');
    if (/Delete|Revoke/i.test(op)) { if (member.role !== "owner" && member.role !== "admin") return Response.json({ errors: [{ message: "admin access required", extensions: { code: "FORBIDDEN" } }] }, { status: 403 }); const invitationId = String(vars.appTokenId ?? vars.id ?? vars.invitationId ?? unwrapInput(vars).id ?? ""); if (!invitationId) return Response.json({errors:[{message:'invitation id required'}]},{status:400}); const changed = await env.CRM_DB.prepare("UPDATE workspace_invitations SET status = 'revoked' WHERE workspace_id = ? AND id = ? AND status='pending'").bind(workspaceId, invitationId).run(); if (Number(changed.meta?.changes ?? 0) !== 1) return Response.json({errors:[{message:'pending invitation not found'}]},{status:404}); return Response.json({ data: { deleteWorkspaceInvitation: invitationId } }); }
  }
  if (/FindMinimalMetadata/i.test(op)) { const custom = await env.CRM_DB.prepare("SELECT id, object_key as name, label, plural_label as pluralLabel, created_at as createdAt, updated_at as updatedAt FROM custom_objects WHERE workspace_id = ? ORDER BY created_at").bind(workspaceId).all(); const objectMetadataItems = [{ id: "people", name: "person", nameSingular: "person", namePlural: "people", labelSingular: "Person", labelPlural: "People", icon: "IconUser", isActive: true, isSystem: true, isRemote: false }, { id: "companies", name: "company", nameSingular: "company", namePlural: "companies", labelSingular: "Company", labelPlural: "Companies", icon: "IconBuildingSkyscraper", isActive: true, isSystem: true, isRemote: false }, { id: "opportunities", name: "opportunity", nameSingular: "opportunity", namePlural: "opportunities", labelSingular: "Opportunity", labelPlural: "Opportunities", icon: "IconTargetArrow", isActive: true, isSystem: true, isRemote: false }, { id: "activities", name: "activity", nameSingular: "activity", namePlural: "activities", labelSingular: "Activity", labelPlural: "Activities", icon: "IconTimelineEvent", isActive: true, isSystem: true, isRemote: false }, ...custom.results.map((row) => ({ ...row, nameSingular: row.name, namePlural: row.pluralLabel ?? `${row.name}s`, labelSingular: row.label, labelPlural: row.pluralLabel ?? `${row.label}s`, isActive: true, isSystem: false, isRemote: false }))]; const views = await env.CRM_DB.prepare("SELECT id, object_type as objectMetadataId, name, created_at as createdAt, updated_at as updatedAt FROM saved_views WHERE workspace_id = ? ORDER BY updated_at DESC").bind(workspaceId).all(); return Response.json({ data: { minimalMetadata: { objectMetadataItems, views: views.results, collectionHashes: [] }, objectMetadataItems, views: views.results, collectionHashes: [] } }); }
  if (/Metadata/i.test(op)) { const rows = await env.CRM_DB.prepare("SELECT id, object_key as name, label, plural_label as pluralLabel, created_at as createdAt, updated_at as updatedAt FROM custom_objects WHERE workspace_id = ? ORDER BY created_at").bind(workspaceId).all(); const fields = await env.CRM_DB.prepare("SELECT id, object_type as objectType, field_key as name, label, field_type as type, options_json as options, created_at as createdAt FROM custom_fields WHERE workspace_id = ? ORDER BY created_at").bind(workspaceId).all(); const metadata = { objectMetadataItems: rows.results, objects: rows.results, fieldMetadataItems: fields.results, fields: fields.results, minimalMetadata: { objects: rows.results, fields: fields.results } }; return Response.json({ data: { ...metadata, getMetadata: metadata } }); }
  if (/^(?:UpdateView|DestroyView|DeleteView)$/i.test(op)) { const input=unwrapInput(vars);const id=String(vars.id??vars.viewId??input.id??'');if(!id)return Response.json({errors:[{message:'view id is required'}]},{status:400});const now=new Date().toISOString();const changed=/Destroy|Delete/i.test(op)?await env.CRM_DB.prepare('DELETE FROM saved_views WHERE workspace_id=? AND id=?').bind(workspaceId,id).run():await env.CRM_DB.prepare('UPDATE saved_views SET name=COALESCE(?,name),filters_json=COALESCE(?,filters_json),sort_json=COALESCE(?,sort_json),updated_at=? WHERE workspace_id=? AND id=?').bind(input.name?String(input.name).slice(0,120):null,input.filters?JSON.stringify(input.filters):null,input.sort?JSON.stringify(input.sort):null,now,workspaceId,id).run();if(Number(changed.meta?.changes??0)!==1)return Response.json({errors:[{message:'view not found'}]},{status:404});return Response.json({data:{updateView:{id},destroyView:{id},deleteView:{id}}});}
  if (/View/i.test(op) && /Create|Duplicate/i.test(op)) { const input = unwrapInput(vars); const now = new Date().toISOString(); const viewId = crypto.randomUUID(); await env.CRM_DB.prepare("INSERT INTO saved_views (id, workspace_id, object_type, name, filters_json, sort_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").bind(viewId, workspaceId, String(input.objectType ?? vars.objectType ?? "people"), String(input.name ?? "New view").slice(0, 120), JSON.stringify(input.filters ?? []), input.sort ? JSON.stringify(input.sort) : null, now, now).run(); return Response.json({ data: { createView: { id: viewId, name: input.name ?? "New view" }, duplicateDashboard: { id: viewId } } }); }
  if (/View/i.test(op)) { const rows = await env.CRM_DB.prepare("SELECT id, object_type as objectType, name, filters_json as filters, sort_json as sort, created_at as createdAt, updated_at as updatedAt FROM saved_views WHERE workspace_id = ? ORDER BY updated_at DESC").bind(workspaceId).all(); return Response.json({ data: { views: { edges: rows.results.map((node) => ({ node })), nodes: rows.results, totalCount: rows.results.length }, findManyViews: rows.results } }); }
  if (/Relation/i.test(op) || vars.relationKey) {
    const input = unwrapInput(vars); const sourceType = String(vars.sourceType ?? input.sourceType ?? vars.objectName ?? ""); const sourceId = String(vars.sourceId ?? input.sourceId ?? vars.recordId ?? ""); const targetType = String(vars.targetType ?? input.targetType ?? ""); const targetId = String(vars.targetId ?? input.targetId ?? ""); const relationKey = String(vars.relationKey ?? input.relationKey ?? "related");
    if(member.role.startsWith('custom:')&&(sourceType.startsWith('custom:')||targetType.startsWith('custom:')))return Response.json({errors:[{message:'Custom-object relationship policies are not available for custom roles',extensions:{code:'FORBIDDEN'}}]},{status:403});
    const policyType=(value:string)=>value==='contact'?'person':value.startsWith('custom:')?null:value;
    const write=/Create|Connect|Update|Add|Delete|Disconnect|Remove/i.test(op);
    const sourcePolicy=policyType(sourceType),targetPolicy=policyType(targetType);
    if(sourcePolicy&&sourceId&&!await crmCanAccessRecord(env,workspaceId,member.role,sourcePolicy,actor.subject,sourceId,write?'update':'read'))return Response.json({errors:[{message:'related record not found',extensions:{code:'FORBIDDEN'}}]},{status:403});
    if(targetPolicy&&targetId&&!await crmCanAccessRecord(env,workspaceId,member.role,targetPolicy,actor.subject,targetId,write?'update':'read'))return Response.json({errors:[{message:'related record not found',extensions:{code:'FORBIDDEN'}}]},{status:403});
    if (/Create|Connect|Update|Add/i.test(op) && sourceId && targetId) { const tableForType = (type: string) => entityFromVars({ objectType: type })?.table ?? null; const sourceTable = tableForType(sourceType); const targetTable = tableForType(targetType); const [sourceExists, targetExists] = await Promise.all([sourceTable ? env.CRM_DB.prepare(`SELECT 1 FROM ${sourceTable} WHERE workspace_id = ? AND id = ? LIMIT 1`).bind(workspaceId, sourceId).first() : Promise.resolve(true), targetTable ? env.CRM_DB.prepare(`SELECT 1 FROM ${targetTable} WHERE workspace_id = ? AND id = ? LIMIT 1`).bind(workspaceId, targetId).first() : Promise.resolve(true)]); if (!sourceExists || !targetExists) return Response.json({ errors: [{ message: "related record not found in workspace" }] }, { status: 404 }); const now = new Date().toISOString(); await env.CRM_DB.prepare("INSERT OR IGNORE INTO record_relationships (id, workspace_id, source_type, source_id, target_type, target_id, relation_key, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").bind(crypto.randomUUID(), workspaceId, sourceType, sourceId, targetType, targetId, relationKey, now).run(); }
    if (/Delete|Disconnect|Remove/i.test(op) && sourceId && targetId) await env.CRM_DB.prepare("DELETE FROM record_relationships WHERE workspace_id = ? AND source_type = ? AND source_id = ? AND target_type = ? AND target_id = ? AND relation_key = ?").bind(workspaceId, sourceType, sourceId, targetType, targetId, relationKey).run();
    const rows = await env.CRM_DB.prepare("SELECT id, source_type as sourceType, source_id as sourceId, target_type as targetType, target_id as targetId, relation_key as relationKey, created_at as createdAt FROM record_relationships WHERE workspace_id = ? AND ((source_type = ? AND source_id = ?) OR (target_type = ? AND target_id = ?)) ORDER BY created_at DESC LIMIT 200").bind(workspaceId, sourceType, sourceId, sourceType, sourceId).all(); return Response.json({ data: { recordRelations: rows.results, relations: rows.results, relation: rows.results[0] ?? null } });
  }
  if (/FileUpload|File/i.test(op) && !entityFor(op)) {
    if (!(await crmPermissions(env,workspaceId,member.role,'attachment')).read) return Response.json({errors:[{message:'Read access denied',extensions:{code:'FORBIDDEN'}}]},{status:403});
    if(member.role.startsWith('custom:')) return Response.json({errors:[{message:'File listing is unavailable until every file can be projected through the custom-role record policy',extensions:{code:'FORBIDDEN'}}]},{status:403});
    const rows = await env.CRM_DB.prepare("SELECT id, filename, content_type as contentType, bytes, created_at as createdAt FROM crm_files WHERE workspace_id = ? ORDER BY created_at DESC LIMIT 100").bind(workspaceId).all();
    return Response.json({ data: { files: { edges: rows.results.map((node) => ({ node })), nodes: rows.results, totalCount: rows.results.length }, fileUploads: rows.results } });
  }
  if (/FieldMetadata/i.test(op)) { const rows = await env.CRM_DB.prepare("SELECT id, object_type as objectType, field_key as name, label, field_type as type, options_json as options, created_at as createdAt FROM custom_fields WHERE workspace_id = ? ORDER BY created_at").bind(workspaceId).all(); return Response.json({ data: { fieldMetadataItems: rows.results, fields: rows.results } }); }
  if (/Search|CombinedFindManyRecords/i.test(op)) {
    if (limited) return limitedRole();
    if (!(await crmPermissions(env, workspaceId, member.role)).read) return Response.json({errors:[{message:'Read access denied'}]},{status:403});
    const term = String(vars.searchTerm ?? vars.query ?? vars.q ?? "").slice(0, 120); const pattern = `%${term}%`;
    const [people, companies, opportunities] = await env.CRM_DB.batch([
      env.CRM_DB.prepare("SELECT id, first_name || ' ' || last_name AS name, email, 'person' AS objectType FROM contacts WHERE workspace_id = ? AND (first_name LIKE ? OR last_name LIKE ? OR email LIKE ?) LIMIT 25").bind(workspaceId, pattern, pattern, pattern),
      env.CRM_DB.prepare("SELECT id, name, domain, 'company' AS objectType FROM companies WHERE workspace_id = ? AND (name LIKE ? OR domain LIKE ?) LIMIT 25").bind(workspaceId, pattern, pattern),
      env.CRM_DB.prepare("SELECT id, name, stage, 'opportunity' AS objectType FROM opportunities WHERE workspace_id = ? AND (name LIKE ? OR stage LIKE ?) LIMIT 25").bind(workspaceId, pattern, pattern),
    ]); const results = people.results.concat(companies.results, opportunities.results); return Response.json({ data: { search: results, combinedFindManyRecords: results, records: results } });
  }
  // Kanban columns for objects whose own handler has no GroupBy (tasks, notes, custom objects):
  // each column is that object's normal list query, so auth and field policies are unchanged.
  const board = /^([A-Z]\w*)GroupByRecords$/.exec(op);
  if (board) {
    const plural = board[1][0].toLowerCase() + board[1].slice(1);
    const object = (await crmMetadata(env, workspaceId)).find((item: Record<string, any>) => item.namePlural === plural);
    const groupBy = Array.isArray(vars.groupBy) ? vars.groupBy[0] : vars.groupBy;
    const fieldName = groupBy && typeof groupBy === 'object' ? Object.keys(groupBy)[0] : '';
    const field = object?.fieldsList.find((candidate: Record<string, any>) => candidate.name === fieldName && ['SELECT', 'MULTI_SELECT'].includes(candidate.type));
    if (!object || !field) return Response.json({ errors: [{ message: 'Kanban needs a select field to group by', extensions: { code: 'BAD_USER_INPUT' } }] }, { status: 400 });
    const limit = Math.min(200, Math.max(1, Number(vars.limit ?? 60) || 60)); const offset = Math.max(0, Number(vars.offsetForRecords ?? 0) || 0);
    const values: (string | null)[] = [...(field.options ?? []).map((option: Record<string, any>) => String(option.value)), null];
    const groups = [];
    for (const value of values) {
      const filter = { and: [vars.filter ?? {}, { [fieldName]: value === null ? { is: 'NULL' } : { eq: value } }] };
      const response = (await handleGraphql(new Request(request.url, { method: 'POST', headers: request.headers, body: JSON.stringify({ operationName: `FindMany${board[1]}`, variables: { filter, orderBy: vars.orderByForRecords, limit, offset }, query: `query FindMany${board[1]} { ${plural} { edges { node { id } } } }` }) }), env))!;
      const result = await response.json() as Record<string, any>;
      if (response.status !== 200) return Response.json(result, { status: response.status });
      const connection = result.data?.[plural]; if (!connection?.edges?.length) continue;
      groups.push({ groupByDimensionValues: [value], edges: connection.edges, pageInfo: { endCursor: connection.pageInfo?.endCursor ?? null, hasNextPage: Boolean(connection.pageInfo?.hasNextPage) } });
    }
    return Response.json({ data: { [`${plural}GroupBy`]: groups } });
  }
  if (/BarChartData|LineChartData|PieChartData|GroupBy|ChartData/i.test(op)) {
    if(member.role.startsWith('custom:'))return Response.json({errors:[{message:'Chart aggregation is unavailable for custom roles until field and row policies can be applied to the aggregation',extensions:{code:'FORBIDDEN'}}]},{status:403});
    if (!(await crmPermissions(env, workspaceId, member.role)).read) return Response.json({errors:[{message:'Read access denied'}]},{status:403});
    const entity = entityFor(op) ?? entityFromVars(vars) ?? entityForRoot(rootField(body.query)); const allowed: Record<string, string> = { stage: "stage", type: "type", domain: "domain", createdAt: "created_at", created_at: "created_at" }; const requestedGroup = allowed[String(vars.groupBy ?? vars.groupField ?? vars.field ?? "")]; const group = requestedGroup && entity?.columns.includes(requestedGroup) ? requestedGroup : entity?.columns.includes("stage") ? "stage" : entity?.columns.includes("type") ? "type" : "created_at";
    if (!entity) return Response.json({ data: { barChartData: [], lineChartData: [], pieChartData: [], groupBy: [] } });
    // Charts do not compile custom-role row policies; those roles use the policy-aware GroupBy${P} operations.
    if (member.role.startsWith('custom:')) return Response.json({errors:[{message:'Charts are unavailable for custom roles',extensions:{code:'FORBIDDEN'}}]},{status:403});
    const amount = entity.columns.includes('amount_cents') ? 'COALESCE(SUM(COALESCE(amount_cents, 0)), 0)' : '0';
    const rows = await env.CRM_DB.prepare(`SELECT ${group} as label, COUNT(*) as count, ${amount} as amount FROM ${entity.table} WHERE workspace_id = ? AND deleted_at IS NULL GROUP BY ${group} ORDER BY count DESC LIMIT 100`).bind(workspaceId).all<{ label: string | null; count: number; amount: number }>();
    const unlabeled = brandFor(env).lang === 'es' ? 'Sin clasificar' : 'Unclassified';
    const points = rows.results.map((row) => ({ label: row.label ?? unlabeled, value: Number(row.count), count: Number(row.count), amount: Number(row.amount) / 100 })); return Response.json({ data: { barChartData: points, lineChartData: points, pieChartData: points, groupBy: points, chartData: points } });
  }
  const requestedRoot = rootField(body.query);
  let customKey: string | null = null;
  // The raw root covers objects whose name begins like a verb (e.g. "updates"); the stripped one covers create${S} etc.
  const customHints = [customObjectHint(vars), requestedRoot, requestedRoot ? customRootHint(requestedRoot) : null]
    .filter((hint): hint is string => Boolean(hint))
    .map(compactObjectName);
  if (customHints.length) {
    const configured = await env.CRM_DB.prepare('SELECT object_key, plural_label FROM custom_objects WHERE workspace_id = ?').bind(workspaceId).all<{object_key:string;plural_label:string}>();
    customKey = configured.results.find(({object_key,plural_label}) => {
      const singular = compactObjectName(object_key);
      const aliases = new Set([singular, compactObjectName(`${object_key}s`), compactObjectName(plural_label)]);
      return customHints.some(hint => aliases.has(hint));
    })?.object_key ?? null;
  }
  if (customKey) {
    const input = unwrapInput(vars); const id = String(vars.idToUpdate ?? vars.idToDelete ?? vars.idToDestroy ?? vars.idToRestore ?? vars.objectRecordId ?? vars.id ?? vars.recordId ?? input.id ?? "");
    const permissions = await crmPermissions(env,workspaceId,member.role,customKey);
    const controls = await crmCustomRecordAuthorization(env,workspaceId,member.role,customKey,actor.subject);
    const requiredPermission = /Destroy|Delete|Archive|Restore/i.test(op) ? 'delete' : /Create/i.test(op) ? 'create' : /Update|Upsert|Merge/i.test(op) ? 'update' : 'read';
    if (!permissions[requiredPermission]) return Response.json({errors:[{message:`${requiredPermission[0].toUpperCase()+requiredPermission.slice(1)} access denied`,extensions:{code:'FORBIDDEN'}}]},{status:403});
    const success = (value: unknown) => Response.json({data:requestedRoot ? {[requestedRoot]:value} : {[customKey!]:value}});
    if (/Restore/i.test(op) && id) { const changed = await ledgeredWrite(env, { workspaceId, actor: actor.subject, action: 'restored', objectType: customKey, objectId: id, target: { sql: `custom_records WHERE workspace_id = ? AND object_key = ? AND id = ? AND deleted_at IS NOT NULL AND (${controls.rowSql})`, params: [workspaceId, customKey, id, ...controls.rowParams] } }, env.CRM_DB.prepare(`UPDATE custom_records SET deleted_at = NULL, updated_at = ? WHERE workspace_id = ? AND object_key = ? AND id = ? AND deleted_at IS NOT NULL AND (${controls.rowSql})`).bind(new Date().toISOString(),workspaceId,customKey,id,...controls.rowParams)); return changed ? success({id}) : Response.json({errors:[{message:'Custom record not found'}]},{status:404}); }
    if (/Destroy/i.test(op) && id) { const changed = await ledgeredWrite(env, { workspaceId, actor: actor.subject, action: 'destroyed', objectType: customKey, objectId: id, target: { sql: `custom_records WHERE workspace_id = ? AND object_key = ? AND id = ? AND (${controls.rowSql})`, params: [workspaceId, customKey, id, ...controls.rowParams] } }, env.CRM_DB.prepare(`DELETE FROM custom_records WHERE workspace_id = ? AND object_key = ? AND id = ? AND (${controls.rowSql})`).bind(workspaceId, customKey, id,...controls.rowParams)); return changed ? success({id}) : Response.json({errors:[{message:'Custom record not found'}]},{status:404}); }
    if (/Delete|Archive/i.test(op) && id) { const changed = await ledgeredWrite(env, { workspaceId, actor: actor.subject, action: 'deleted', objectType: customKey, objectId: id, target: { sql: `custom_records WHERE workspace_id = ? AND object_key = ? AND id = ? AND deleted_at IS NULL AND (${controls.rowSql})`, params: [workspaceId, customKey, id, ...controls.rowParams] } }, env.CRM_DB.prepare(`UPDATE custom_records SET deleted_at = ?, updated_at = ? WHERE workspace_id = ? AND object_key = ? AND id = ? AND deleted_at IS NULL AND (${controls.rowSql})`).bind(new Date().toISOString(),new Date().toISOString(),workspaceId,customKey,id,...controls.rowParams)); return changed ? success({id}) : Response.json({errors:[{message:'Custom record not found'}]},{status:404}); }
    if (/Create|Update|Upsert|Merge/i.test(op)) {
      const writeOne = async (item: Record<string, unknown>, itemId: string): Promise<Response | Record<string, unknown>> => {
      const isUpdate = /Update|Merge/i.test(op);
      if (isUpdate && !itemId) return Response.json({errors:[{message:'A record id is required to update',extensions:{code:'BAD_USER_INPUT'}}]},{status:400});
      const recordId = itemId || crypto.randomUUID();
      const existing = itemId ? await env.CRM_DB!.prepare("SELECT workspace_id as workspaceId, data_json as dataJson FROM custom_records WHERE id = ? LIMIT 1").bind(recordId).first<{ workspaceId: string; dataJson:string }>() : null;
      if (existing && existing.workspaceId !== workspaceId) return Response.json({ errors: [{ message: "forbidden" }] }, { status: 403 });
      // An update never creates a row: a missing id is a 404, not a silent insert.
      if (isUpdate && !existing) return Response.json({errors:[{message:'Custom record not found'}]},{status:404});
      const fields = await env.CRM_DB!.prepare('SELECT field_key as fieldKey,field_type as fieldType,options_json as optionsJson,is_nullable as isNullable,is_unique as isUnique FROM custom_fields WHERE workspace_id = ? AND object_type IN (?,(SELECT id FROM custom_objects WHERE workspace_id = ? AND object_key = ?))').bind(workspaceId,customKey,workspaceId,customKey).all<{fieldKey:string;fieldType:string;optionsJson:string|null;isNullable:number;isUnique:number}>();
      const allowed = new Map(fields.results.map(field => [field.fieldKey,field]));
      const supplied = {...item}; delete supplied.id;
      for (const key of Object.keys(supplied)) if (!allowed.has(key)) return Response.json({errors:[{message:`Unknown custom field: ${key}`,extensions:{code:'BAD_USER_INPUT'}}]},{status:400});
      for (const key of Object.keys(supplied)) if (controls.writeDenied.has(key)) return Response.json({errors:[{message:`Field access denied: ${key}`,extensions:{code:'FORBIDDEN'}}]},{status:403});
      if (!existing && member.role.startsWith('custom:') && controls.rowSql !== '1 = 1') return Response.json({errors:[{message:'Create access requires a row policy that can be verified before insertion',extensions:{code:'FORBIDDEN'}}]},{status:403});
      // Client-generated ids (Twenty's createOne) are new rows: only existing rows go through the row policy.
      if (existing && !await env.CRM_DB!.prepare(`SELECT 1 FROM custom_records WHERE id=? AND workspace_id=? AND object_key=? AND (${controls.rowSql})`).bind(recordId,workspaceId,customKey,...controls.rowParams).first()) return Response.json({errors:[{message:'Custom record not found'}]},{status:404});
      const payload = {...(existing ? JSON.parse(existing.dataJson) as Record<string,unknown> : {}),...supplied};
      for (const field of fields.results) {
        const value = payload[field.fieldKey];
        if (!field.isNullable && (value === undefined || value === null || value === '')) return Response.json({errors:[{message:`${field.fieldKey} is required`,extensions:{code:'BAD_USER_INPUT'}}]},{status:400});
        if (value == null) continue;
        const valid = ['text','rich_text','uuid','date','date_time','select'].includes(field.fieldType) ? typeof value === 'string'
          : field.fieldType === 'number' ? typeof value === 'number' && Number.isFinite(value)
          : field.fieldType === 'currency' ? typeof value === 'string' && /^-?\d{1,38}(?:\.\d{1,6})?$/.test(value) || Boolean(value && typeof value === 'object' && Number.isSafeInteger((value as Record<string,unknown>).amountMicros) && /^[A-Z]{3}$/.test(String((value as Record<string,unknown>).currencyCode??'')))
          : field.fieldType === 'boolean' ? typeof value === 'boolean'
          : ['multi_select','array'].includes(field.fieldType) ? Array.isArray(value)
          : typeof value === 'object';
        if (!valid || field.fieldType === 'date' && Number.isNaN(Date.parse(String(value))) || field.fieldType === 'date_time' && Number.isNaN(Date.parse(String(value)))) return Response.json({errors:[{message:`Invalid ${field.fieldKey}`,extensions:{code:'BAD_USER_INPUT'}}]},{status:400});
        if (['select','multi_select'].includes(field.fieldType) && field.optionsJson) { const options = (JSON.parse(field.optionsJson) as Array<string|{value:string}>).map(option => typeof option === 'string' ? option : option.value); const values = Array.isArray(value) ? value : [value]; if (values.some(item => typeof item !== 'string' || !options.includes(item))) return Response.json({errors:[{message:`Invalid option for ${field.fieldKey}`,extensions:{code:'BAD_USER_INPUT'}}]},{status:400}); }
        if (field.isUnique) { const duplicate = await env.CRM_DB!.prepare("SELECT id FROM custom_records WHERE workspace_id = ? AND object_key = ? AND deleted_at IS NULL AND id != ? AND json_extract(data_json, ?) = ? LIMIT 1").bind(workspaceId,customKey,recordId,`$.${field.fieldKey}`,typeof value === 'object' ? JSON.stringify(value) : value).first(); if (duplicate) return Response.json({errors:[{message:`${field.fieldKey} must be unique`,extensions:{code:'CONFLICT'}}]},{status:409}); }
      }
      const now = new Date().toISOString();
      // Recheck the policy and lifecycle in the same transaction as the write and its history.
      const written = existing
        ? await ledgeredWrite(env, { workspaceId, actor: actor.subject, action: 'updated', objectType: customKey!, objectId: recordId, target: { sql: `custom_records WHERE id = ? AND workspace_id = ? AND object_key = ? AND deleted_at IS NULL AND (${controls.rowSql})`, params: [recordId, workspaceId, customKey!, ...controls.rowParams] } },
          env.CRM_DB!.prepare(`UPDATE custom_records SET data_json = ?, updated_at = ? WHERE id = ? AND workspace_id = ? AND object_key = ? AND deleted_at IS NULL AND (${controls.rowSql})`).bind(JSON.stringify(payload), now, recordId, workspaceId, customKey, ...controls.rowParams))
        : await ledgeredWrite(env, { workspaceId, actor: actor.subject, action: 'created', objectType: customKey!, objectId: recordId },
          env.CRM_DB!.prepare('INSERT INTO custom_records (id, workspace_id, object_key, data_json, created_at, updated_at, deleted_at) VALUES (?, ?, ?, ?, ?, ?, NULL)').bind(recordId, workspaceId, customKey, JSON.stringify(payload), now, now)).catch((error: unknown) => { if (/UNIQUE/i.test(String(error))) return null; throw error; });
      if (written === null) return Response.json({errors:[{message:'A record with this id already exists. Refresh and retry.',extensions:{code:'RECORD_CONFLICT'}}]},{status:409});
      if (!written) return Response.json({errors:[{message:'Custom record not found'}]},{status:404});
      const projected=Object.fromEntries(Object.entries(payload).filter(([key])=>!controls.readDenied.has(key)));
      return { id: recordId, ...projected, createdAt: existing ? undefined : now, updatedAt: now };
          };
      // CSV import: Create${Plural}($data: [...], $upsert).
      if (/^Create/i.test(op) && Array.isArray(vars.data)) {
        if (!vars.data.length || vars.data.length > 50) return Response.json({errors:[{message:'Create requires 1 to 50 records',extensions:{code:'BAD_USER_INPUT'}}]},{status:400});
        const created: Record<string, unknown>[] = [];
        for (const item of vars.data) {
          if (!item || typeof item !== 'object' || Array.isArray(item)) return Response.json({errors:[{message:'Invalid record input',extensions:{code:'BAD_USER_INPUT'}}]},{status:400});
          const written = await writeOne(item as Record<string, unknown>, typeof (item as Record<string, unknown>).id === 'string' ? String((item as Record<string, unknown>).id) : '');
          if (written instanceof Response) return written;
          created.push(written);
        }
        return success(created);
      }
      const written = await writeOne(input, id);
      return written instanceof Response ? written : success(written);
    }
    if (/FindOne|GetOne/i.test(op) || id) { const row = await env.CRM_DB.prepare(`SELECT id, data_json, created_at as createdAt, updated_at as updatedAt, deleted_at as deletedAt FROM custom_records WHERE workspace_id = ? AND object_key = ? AND id = ? AND (${controls.rowSql})`).bind(workspaceId, customKey, id,...controls.rowParams).first<{ id: string; data_json: string; createdAt: string; updatedAt: string; deletedAt:string|null }>(); const data = row ? Object.fromEntries(Object.entries(JSON.parse(row.data_json) as Record<string,unknown>).filter(([key])=>!controls.readDenied.has(key))) : null; return success(row ? { id: row.id, ...data, createdAt: row.createdAt, updatedAt: row.updatedAt, deletedAt:row.deletedAt } : null); }
    const availableFields=new Set((await env.CRM_DB.prepare('SELECT field_key as fieldKey FROM custom_fields WHERE workspace_id=? AND object_type=?').bind(workspaceId,customKey).all<{fieldKey:string}>()).results.map(field=>field.fieldKey));
    // Export View pages at 200.
    const limit = Math.min(200, Math.max(1, Number(vars.first ?? vars.limit ?? 25))); let offset = Math.max(0, Number(vars.offset ?? vars.skip ?? 0)); const cursor = vars.after ?? vars.lastCursor; if (typeof cursor === 'string' && cursor) { let decoded = NaN; try { decoded = Number(atob(cursor)); } catch { /* invalid cursor */ } if (!Number.isInteger(decoded) || decoded < 0) return Response.json({errors:[{message:'Invalid cursor',extensions:{code:'BAD_USER_INPUT'}}]},{status:400}); offset += decoded + 1; } const clauses = ["workspace_id = ?", "object_key = ?",`(${controls.rowSql})`]; const binds: unknown[] = [workspaceId, customKey,...controls.rowParams];
    let filtered: ReturnType<typeof customFilterSql>;
    try { filtered = customFilterSql(vars.filter, availableFields, controls.readDenied); } catch (error) { if (error instanceof CustomFilterError) return Response.json({errors:[{message:error.message,extensions:{code:error.status===403?'FORBIDDEN':'BAD_USER_INPUT'}}]},{status:error.status}); throw error; }
    clauses.push(`(${filtered.sql})`); binds.push(...filtered.params);
    if (!filtered.mentionsDeleted) clauses.push('deleted_at IS NULL');
    const rows = await env.CRM_DB.prepare(`SELECT id, data_json, created_at as createdAt, updated_at as updatedAt FROM custom_records WHERE ${clauses.join(" AND ")} ORDER BY ${customOrder(vars.orderBy)} LIMIT ? OFFSET ?`).bind(...binds, limit, offset).all<{ id: string; data_json: string; createdAt: string; updatedAt: string }>(); const total = await env.CRM_DB.prepare(`SELECT COUNT(*) AS count FROM custom_records WHERE ${clauses.join(" AND ")}`).bind(...binds).first<{ count: number }>(); const totalCount = Number(total?.count ?? 0); const nodes = rows.results.map((row) => ({ id: row.id, ...Object.fromEntries(Object.entries(JSON.parse(row.data_json) as Record<string,unknown>).filter(([key])=>!controls.readDenied.has(key))), createdAt: row.createdAt, updatedAt: row.updatedAt })); const connection = { edges: nodes.map((node, index) => ({ node, cursor: btoa(String(offset + index)) })), nodes, pageInfo: { hasNextPage: offset + nodes.length < totalCount, hasPreviousPage: offset > 0, startCursor: nodes.length ? btoa(String(offset)) : null, endCursor: nodes.length ? btoa(String(offset + nodes.length - 1)) : null }, totalCount }; return success(connection);
  }
  if (/Aggregate|ObjectRecordCounts|Count/i.test(op)) {
    if (limited) return limitedRole();
    if (!(await crmPermissions(env, workspaceId, member.role)).read) return Response.json({errors:[{message:'Read access denied'}]},{status:403});
    const entity = entityFor(op); const count = entity ? await env.CRM_DB.prepare(`SELECT COUNT(*) AS count FROM ${entity.table} WHERE workspace_id = ?`).bind(workspaceId).first<{ count: number }>() : null;
    return Response.json({ data: { aggregate: { count: Number(count?.count ?? 0) }, objectRecordCounts: count ? [{ objectName: entity?.plural, count: Number(count.count) }] : [] } });
  }
  if (/Workspace/i.test(op) && !entityFor(op)) { const workspace = await env.CRM_DB.prepare("SELECT id, name, created_at as createdAt FROM workspaces WHERE id = ?").bind(workspaceId).first(); return Response.json({ data: { workspace, currentWorkspace: workspace, workspaces: { edges: workspace ? [{ node: workspace }] : [], nodes: workspace ? [workspace] : [], totalCount: workspace ? 1 : 0 } } }); }
  // Core records must only pass through the validated, permission-aware handler.
  // Unknown operation names must never fall back to the old hard-delete/CRUD path.
  return Response.json({errors:[{message:'Unsupported GraphQL operation',extensions:{code:'UNSUPPORTED_OPERATION'}}]},{status:400});
}

// Self-service account creation is off unless a deployment explicitly opts in.
function publicSignupAllowed(env: Env) { return env.ALLOW_PUBLIC_SIGNUP === "true"; }

// Every credential-verifying operation shares the per-email and per-IP sign-in budget.
async function signInRateLimited(request: Request, env: Env, email: string) {
  if (!env.OPS_RATE_LIMITER) return null;
  const ip = request.headers.get("cf-connecting-ip") || "unknown";
  for (const key of [`signin:${email || "unknown"}`, `signin-ip:${ip}`]) {
    if (!(await env.OPS_RATE_LIMITER.limit({ key, failClosed: true })).success) return Response.json({ errors: [{ message: "too many sign-in attempts" }] }, { status: 429 });
  }
  return null;
}
