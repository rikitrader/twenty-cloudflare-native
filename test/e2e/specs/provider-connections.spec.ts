import { test, expect } from '../support/fixtures';
import { providerConnectionsPage } from '../../../src/provider-connections-page';

test('provider connections: settings navigation and unconfigured state', async ({ page, shot }) => {
  await page.goto('/settings/profile');
  await page.getByRole('link', { name: 'Accounts', exact: true }).click();
  await expect(page).toHaveURL(/\/settings\/provider-connections$/);
  await expect(page.getByRole('heading', { name: 'Email and calendar connections' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Connect Google' })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Connect Microsoft' })).toBeDisabled();
  await expect(page.getByText('No accounts connected yet.')).toBeVisible();
  await shot('provider-connections-unconfigured');
});

test('provider connections: configured UI handles provider setup errors without redirecting', async ({ page, shot }) => {
  // Local UI fixture: actual renderer, synthetic configuration. No OAuth consent or external fetch.
  const response = await providerConnectionsPage({ google: true, microsoft: false });
  const html = await response.text();
  await page.route('**/settings/provider-connections', route => route.fulfill({ status: 200, headers: Object.fromEntries(response.headers), body: html }));
  await page.route('**/api/integrations/oauth/google/start', route => route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'Google connection is temporarily unavailable' }) }));
  await page.goto('/settings/profile');
  await page.getByRole('link', { name: 'Accounts', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Connect Google' })).toBeEnabled();
  await expect(page.getByRole('button', { name: 'Connect Microsoft' })).toBeDisabled();
  await page.getByRole('button', { name: 'Connect Google' }).click();
  await expect(page.getByRole('status')).toHaveText('Google connection is temporarily unavailable');
  await expect(page).toHaveURL(/\/settings\/provider-connections$/);
  await expect(page.getByRole('button', { name: 'Connect Google' })).toBeEnabled();
  await shot('provider-connections-error');
});

test('provider connections: unavailable account status is reported without false success', async ({ page }) => {
  await page.route('**/api/integrations', route => route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'Connection status is temporarily unavailable' }) }));
  await page.goto('/settings/provider-connections');
  await expect(page.getByRole('status')).toHaveText('Connection status is temporarily unavailable');
  await expect(page.getByText('Account status is unavailable.')).toBeVisible();
});

 test('provider connections: legacy nested settings links reach native setup', async ({ page }) => {
  for (const path of ['/settings/accounts/emails', '/settings/accounts/calendars', '/settings/accounts/new']) {
    await page.goto(path);
    await expect(page).toHaveURL(/\/settings\/provider-connections$/);
    await expect(page.getByRole('heading', { name: 'Email and calendar connections' })).toBeVisible();
  }
});
