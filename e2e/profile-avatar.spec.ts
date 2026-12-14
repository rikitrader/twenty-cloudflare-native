import { expect, test, type Page, type TestInfo } from '@playwright/test';

const appURL = process.env.PLAYWRIGHT_BASE_URL ?? 'http://127.0.0.1:8788';

async function graphql(page: Page, body: Record<string, unknown>) {
  const response = await page.request.post('/metadata', { data: body });
  const payload = await response.json();
  expect(response.status(), JSON.stringify(payload)).toBe(200);
  expect(payload.errors, JSON.stringify(payload)).toBeUndefined();
  return { response, payload };
}

async function disposableWorkspace(page: Page, testInfo: TestInfo) {
  const suffix = `${testInfo.project.name}-${crypto.randomUUID()}`.replace(/[^a-z0-9-]/gi, '-');
  const email = `avatar-${suffix}@example.invalid`;
  const password = `Local-${crypto.randomUUID()}!`;
  const signup = await graphql(page, {
    operationName: 'SignUpInNewWorkspace',
    query: 'mutation SignUpInNewWorkspace { signUpInNewWorkspace { id } }',
    variables: { email, password },
  });
  const cookie = signup.response.headers()['set-cookie']?.match(/twenty_session=([^;]+)/)?.[1];
  expect(cookie).toBeTruthy();
  await page.context().addCookies([{
    name: 'twenty_session',
    value: cookie!,
    domain: '127.0.0.1',
    path: '/',
    httpOnly: true,
    secure: false,
    sameSite: 'Lax',
  }]);
  await page.addInitScript(() => window.localStorage.setItem('isCookieAuthActiveState', 'true'));
}

test('profile avatar upload renders the canonical R2-backed image', async ({ page }, testInfo) => {
  await disposableWorkspace(page, testInfo);
  await page.goto('/settings/profile');
  await expect(page.getByRole('heading', { name: /Foto|Photo/i })).toBeVisible();

  const uploadMutation = page.waitForResponse(response =>
    response.request().method() === 'POST' &&
    new URL(response.url()).pathname === '/metadata' &&
    (response.request().headers()['content-type'] ?? '').startsWith('multipart/form-data'),
  );
  const imageResponse = page.waitForResponse(response =>
    new URL(response.url()).pathname.startsWith('/file/core-picture/') &&
    response.request().resourceType() === 'image',
  );
  const fileChooser = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: /Subir|Upload/i }).first().click();
  await (await fileChooser).setFiles({
    name: 'profile.png',
    mimeType: 'image/png',
    buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64'),
  });

  const uploadResponse = await uploadMutation;
  const uploadPayload = await uploadResponse.json();
  expect(uploadResponse.status(), JSON.stringify(uploadPayload)).toBe(200);
  expect(uploadPayload.errors, JSON.stringify(uploadPayload)).toBeUndefined();
  expect(uploadPayload.data?.uploadWorkspaceMemberProfilePicture?.id, JSON.stringify(uploadPayload)).toBeTruthy();

  const renderedImageResponse = await imageResponse;
  expect(renderedImageResponse.status()).toBe(200);
  expect(renderedImageResponse.headers()['content-type']).toBe('image/png');
  const profileImage = page.locator('img[alt="profile"]').first();
  await expect(profileImage).toBeVisible();
  await expect(profileImage).toHaveAttribute('src', /^http:\/\/127\.0\.0\.1:8788\/file\/core-picture\//);

  await page.reload();
  await expect(page.locator('img[alt="profile"]').first()).toBeVisible();
  await expect(page.locator('img[alt="profile"]').first()).toHaveAttribute('src', /\/file\/core-picture\//);
});
