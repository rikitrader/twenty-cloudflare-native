import { describe, expect, it } from 'vitest';
import { frontendClientConfig } from '../src/frontend-config';

describe('frontend client configuration', () => {
  it('identifies the deployed application as a production instance', () => {
    const config = frontendClientConfig(new URL('https://twenty-crm.example.workers.dev/client-config'));

    expect(config.enterpriseInstanceType).toBe('production');
  });
});

it('exposes import capability only for configured providers without enabling provider login', () => {
  const url = new URL('https://crm.acme.example/client-config');
  const config = frontendClientConfig(url, { GOOGLE_OAUTH_CLIENT_ID: 'client', GOOGLE_OAUTH_CLIENT_SECRET: 'secret', INTEGRATION_ENCRYPTION_KEY: 'configured-key' });
  expect(config.isGoogleMessagingEnabled).toBe(true);expect(config.isGoogleCalendarEnabled).toBe(true);
  expect(config.isMicrosoftMessagingEnabled).toBe(false);expect(config.authProviders.google).toBe(false);
  expect(frontendClientConfig(url, { GOOGLE_OAUTH_CLIENT_ID: 'client' }).isGoogleMessagingEnabled).toBe(false);
  expect(JSON.stringify(config)).not.toContain('configured-key');expect(JSON.stringify(config)).not.toContain('secret');
});
