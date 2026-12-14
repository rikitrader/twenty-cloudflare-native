import type { Env } from './types';
import { frontendDomain } from './frontend-domain';

export function frontendClientConfig(url: URL, env: Partial<Env> = {}) {
  const google = Boolean(env.GOOGLE_OAUTH_CLIENT_ID && env.GOOGLE_OAUTH_CLIENT_SECRET && env.INTEGRATION_ENCRYPTION_KEY);
  const microsoft = Boolean(env.MICROSOFT_OAUTH_CLIENT_ID && env.MICROSOFT_OAUTH_CLIENT_SECRET && env.INTEGRATION_ENCRYPTION_KEY);
  return {
    appVersion: "cloudflare-native",
    authProviders: { google: false, magicLink: false, password: true, microsoft: false, sso: [] },
    billing: { isBillingEnabled: false, billingUrl: null, stripePublishableKey: null, trialPeriods: [] },
    aiModels: [{ modelId: "@cf/meta/llama-3.1-8b-instruct-fast", label: "Cloudflare Llama 3.1 8B Fast", providerName: "cloudflare", providerLabel: "Cloudflare Workers AI", dataResidency: "Cloudflare", isDeprecated: false, maxOutputTokens: 1024 }],
    aiModelTiers: [{ tier: "fast", modelId: "@cf/meta/llama-3.1-8b-instruct-fast" }], signInPrefilled: false,
    ...frontendDomain(url.hostname), isEmailVerificationRequired: false,
    publicFunctionDomain: null,
    analyticsEnabled: false, support: { supportDriver: "NONE", supportFrontChatId: null },
    isAttachmentPreviewEnabled: true, sentry: { environment: null, release: null, dsn: null, tracesSampleRate: 0 },
    captcha: { provider: null, siteKey: null }, api: { mutationMaximumAffectedRecords: 1000 },
    onboarding: null, canManageFeatureFlags: false, publicFeatureFlags: [],
    isCookieSessionEnabled: true, isMicrosoftMessagingEnabled: microsoft,
    isMicrosoftCalendarEnabled: microsoft, isGoogleMessagingEnabled: google,
    isGoogleCalendarEnabled: google, isConfigVariablesInDbEnabled: true,
    isImapSmtpCaldavEnabled: false, isEmailingDomainInDemoMode: false,
    allowRequestsToTwentyIcons: false, calendarBookingPageId: null,
    isBookCallOnboardingStepEnabled: false, isCompanyEnrichmentEnabled: false,
    isCloudflareIntegrationEnabled: true, isClickHouseConfigured: false,
    isWorkspaceSchemaDDLLocked: false, isOnboardingAiChatEnabled: true,
    // Twenty's EnterpriseInstanceType enum is serialized as the lowercase
    // string "production". The uppercase enum key is not a valid wire value
    // and causes the client to render the non-production warning.
    enterpriseInstanceType: "production", maintenance: null,
  };
}
