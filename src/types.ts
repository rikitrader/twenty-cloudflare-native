import type { TwentyState } from "./cloudflare-state/state-do";
import type { TwentyScheduler } from "./schedule-do";
import type { TwentyPubSub } from "./pubsub-do";
import type { JobExecutionFailureCode } from "./cloudflare-state/contracts";

export interface Env {
  // Production is Cloudflare-native; historical container namespaces remain
  // unbound and are retained only for migration compatibility.
  TWENTY_SERVER?: DurableObjectNamespace;
  TWENTY_WORKER?: DurableObjectNamespace;
  BACKUP_CONTAINER?: DurableObjectNamespace;
  // Redis-free state, schedule, and pub/sub Durable Objects.
  STATE_DO: DurableObjectNamespace<TwentyState>;
  SCHEDULER_DO: DurableObjectNamespace<TwentyScheduler>;
  PUBSUB_DO: DurableObjectNamespace<TwentyPubSub>;
  CF_VERSION_METADATA?: {
    id: string;
    tag?: string;
    timestamp?: string;
  };
  STATUS_KV: KVNamespace;
  ASSETS?: Fetcher;
  STORAGE: R2Bucket;
  OPS_DB: D1Database;
  /** D1 database containing Cloudflare-native CRM records. */
  CRM_DB?: D1Database;
  OPS_RATE_LIMITER?: import('./rate-limit').OpsRateLimiter;
  /** Per-key OPS_RATE_LIMITER budget per minute (default 60). */
  OPS_RATE_LIMIT_PER_MINUTE?: string;
  OPS_ALERT_EMAIL?: SendEmail;
  CRM_EMAIL?: SendEmail;
  EVENTS_QUEUE: Queue<WebhookMessage>;
  JOBS_QUEUE: Queue<CloudflareTwentyJob>;
  CANARY_QUEUE?: Queue<CloudflareTwentyJob>;
  JOBS_DLQ: Queue<CloudflareJobFailure>;
  /** Cloudflare Workers AI; optional in local tests, required for native AI jobs. */
  AI?: Ai;
  BACKUP_WF: Workflow;
  CRM_EXPORT_WF?: Workflow;
  CRM_IMPORT_WF?: Workflow;
  /** Signed service binding to this deployment's own calendar Worker. */
  CALENDAR_SERVICE?: Fetcher;
  /** Public URL of this deployment's calendar, e.g. https://calendar.acme.example/. */
  CALENDAR_PUBLIC_URL?: string;
  /** Service binding to this project's own hub (project-hub HubRpc entrypoint). */
  HUB?: import('./hub-sso').HubBinding;
  /** Project key the hub must report (acme | globex | initech); sessions from any other hub are refused. */
  HUB_PROJECT?: string;
  /** The single CRM workspace hub users are placed in. */
  HUB_WORKSPACE_ID?: string;
  /** Hub sign-in URL, e.g. https://hub.acme.example/login?next=/go/crm. */
  HUB_LOGIN_URL?: string;
  /** "true" = password sign-in is closed and every browser session must come from the hub. API keys are unaffected. */
  HUB_REQUIRED?: string;
  /** Workspace that website leads land in (LeadIntake RPC entrypoint). Unset = intake refuses every call. */
  LEAD_INTAKE_WORKSPACE_ID?: string;
  /** Workspace that FormIntake (forms-site submissions over RPC) writes into; unset refuses every call. */
  FORM_INTAKE_WORKSPACE_ID?: string;
  /** Optional identity_subject of the active member who gets "call new website lead" tasks; defaults to the workspace owner. */
  LEAD_INTAKE_ASSIGNEE?: string;
  /** Workers for Platforms namespace for isolated tenant logic functions. */
  LOGIC_DISPATCH?: DispatchNamespace;
  SERVER_URL: string;
  // Secrets. ENCRYPTION_KEY is Twenty's primary secret; APP_SECRET is legacy.
  ENCRYPTION_KEY?: string;
  FALLBACK_ENCRYPTION_KEY?: string;
  APP_SECRET?: string;
  BACKUP_TOKEN?: string;
  WEBHOOK_TOKEN?: string;
  OUTBOUND_WEBHOOK_SECRET?: string;
  WEBHOOK_ALLOWED_HOSTS?: string;
  INTERNAL_SERVICE_TOKEN?: string;
  // Compatibility flag consumed by the upstream adapter patch. Cloudflare is
  // the only supported value; Redis is not a deployment or rollback option.
  REDIS_BACKEND?: "cloudflare";
  CLOUDFLARE_PUBSUB_TRANSPORT?: "websocket" | "poll";
  CLOUDFLARE_QUEUE_DRAIN?: string;
  // Isolated validation mode: never restore production R2 backups.
  CANARY_MODE?: string;
  CANARY_TOKEN?: string;
  OPS_TOKEN?: string;
  ACCESS_REQUIRED?: string;
  ACCESS_TEAM_DOMAIN?: string;
  ACCESS_AUD?: string;
  ACCESS_ALLOWED_GROUPS?: string;
  /** Comma-separated providers the operational-continuity gate requires; defaults to ai,email,access,webhooks. */
  CONTINUITY_REQUIRED_PROVIDERS?: string;
  /** Per-deployment identity (see src/branding.ts); unset keeps Twenty's stock identity. */
  BRAND_ID?: string;
  BRAND_NAME?: string;
  BRAND_ORGANIZATION?: string;
  BRAND_DESCRIPTION?: string;
  BRAND_LANG?: string;
  BRAND_THEME_COLOR?: string;
  /** "true" when frontend/brand/<BRAND_ID>/brand/ holds a vendored shared brand kit (ACME's acme-brand). */
  BRAND_KIT?: string;
  /** Default UI locale for new members, e.g. en-US or es-ES. */
  BRAND_LOCALE?: string;
  /** Serves the Initech /d1-dashboard page; every other deployment 404s it. */
  D1_DASHBOARD_ENABLED?: string;
  OPS_ALERT_FROM?: string;
  OPS_ALERT_TO?: string;
  CRM_EMAIL_FROM?: string;
  /** Optional parent domain for native session cookies shared with an isolated first-party app. */
  SESSION_COOKIE_DOMAIN?: string;
  ALLOW_PUBLIC_SIGNUP?: string;
  JOB_QUEUE_NAME?: string;
  JOB_DLQ_NAME?: string;
  CANARY_QUEUE_NAME?: string;
  SERVER_REPLICAS?: string;
  WORKER_REPLICAS?: string;
  /** Enables the native D1 CRM runtime. */
  D1_NATIVE_MODE?: string;
  /** Explicit opt-in for first-login Access member provisioning. */
  AUTO_PROVISION_ACCESS_MEMBERS?: string;
  /** Server-controlled Workers AI model. Client-supplied model identifiers are ignored. */
  AI_MODEL?: string;
  AI_DAILY_REQUEST_LIMIT?: string;
  /** 32-byte base64 key used only for provider OAuth token encryption. */
  INTEGRATION_ENCRYPTION_KEY?: string;
  /** Shared HMAC secret for CRM/calendar service calls and webhooks. */
  CALENDAR_SYNC_SECRET?: string;
  GOOGLE_OAUTH_CLIENT_ID?: string;
  GOOGLE_OAUTH_CLIENT_SECRET?: string;
  MICROSOFT_OAUTH_CLIENT_ID?: string;
  MICROSOFT_OAUTH_CLIENT_SECRET?: string;
  MICROSOFT_OAUTH_TENANT_ID?: string;
  BILLING_PROVIDER_ENABLED?: string;
  STRIPE_SECRET_KEY?: string;
  STRIPE_WEBHOOK_SECRET?: string;
  STRIPE_PRO_MONTH_PRICE_ID?: string;
  STRIPE_PRO_YEAR_PRICE_ID?: string;
  STRIPE_ENTERPRISE_MONTH_PRICE_ID?: string;
  STRIPE_ENTERPRISE_YEAR_PRICE_ID?: string;
  // R2 via Twenty's native S3 driver. Upstream names take precedence;
  // AWS_* kept as aliases for older credential chains.
  STORAGE_S3_ENDPOINT?: string; // https://<account_id>.r2.cloudflarestorage.com
  STORAGE_S3_NAME?: string;
  STORAGE_S3_REGION?: string;
  STORAGE_S3_ACCESS_KEY_ID?: string;
  STORAGE_S3_SECRET_ACCESS_KEY?: string;
  AWS_ACCESS_KEY_ID?: string;
  AWS_SECRET_ACCESS_KEY?: string;
}

export interface WebhookMessage {
  /** Stable delivery key. Queue retries and concurrent outbox drains are deduplicated by this value. */
  eventId: string;
  type: string;
  payload: string;
  receivedAt: string;
}

/** Lets an executor tell the job's receipt that a request it cannot take back is about to leave. */
export interface ExternalEffects {
  /** Call immediately before the request; throws, and nothing may be sent, if the job lost its lease. */
  begin(): Promise<void>;
  /** The result is stored: what follows is safe to repeat until the next begin(). */
  settled(): Promise<void>;
}

export interface CloudflareTwentyJob {
  schemaVersion: 1;
  id: string;
  queueName: string;
  jobName: string;
  data: unknown;
  createdAt: string;
  retryLimit: number;
  priority: number;
  notBefore?: number;
  dedupeKey?: string;
  dedupeClaimed?: boolean;
  retainDedupe?: boolean;
  replayOfFailureId?: string;
}

export interface CloudflareJobFailure {
  schemaVersion: 1;
  failureId: string;
  job: unknown;
  reason:
    | JobExecutionFailureCode
    | "invalid-queue-envelope"
    | "platform-retry-exhausted";
  failedAt: string;
  source: "application" | "platform";
}

/** Retired compatibility predicate; external databases are unsupported. */
export const externalMode = (_env: Env): boolean => false;

export const nativeD1Mode = (env: Env): boolean =>
  env.D1_NATIVE_MODE === "true" && Boolean(env.CRM_DB);

/** Compatibility status field: Cloudflare is the sole coordination backend. */
export const redisBackend = (_env: Env): "cloudflare" => "cloudflare";

/** Production has exactly one supported runtime topology. */
export const deploymentMode = (env: Env): string =>
  nativeD1Mode(env) ? "cloudflare-d1" : "misconfigured";

/** Production fails closed instead of silently starting a Redis fallback. */
export const cloudflareBackendMisconfigured = (env: Env): boolean =>
  env.CANARY_MODE !== "true" && !nativeD1Mode(env);
