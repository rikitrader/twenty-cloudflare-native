import { readFileSync, existsSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { brandAssetResponse, brandedShell, brandFor, brandLogoUrl, memberLocale, passwordResetEmail } from '../src/branding';
import { notificationEmailHtml } from '../src/crm-notifications';
import { handleD1Dashboard } from '../src/d1-dashboard';
import type { Env } from '../src/types';

const shell = readFileSync(new URL('../frontend/index.html', import.meta.url), 'utf8');
const acme = { BRAND_ID: 'acme', BRAND_NAME: 'ACME CRM', BRAND_ORGANIZATION: 'Acme Inc.', BRAND_DESCRIPTION: 'Acme Inc. CRM', BRAND_LANG: 'en', BRAND_THEME_COLOR: '#c8102e', BRAND_KIT: 'true' } as unknown as Env;
const initech = { BRAND_ID: 'initech', BRAND_NAME: 'Initech CRM', BRAND_LANG: 'es' } as unknown as Env;

describe('per-deployment branding', () => {
  it('rewrites every identity surface of the compiled shell and leaves no Twenty branding behind', () => {
    const html = brandedShell(shell, brandFor(acme), 'https://crm.acme.example');
    expect(html).toContain('<title>ACME CRM</title>');
    expect(html).toContain('<html lang="en"');
    expect(html).toContain('href="/brand/acme/brand/app-icons/favicon.ico"');
    expect(html).toContain('<link rel="apple-touch-icon" href="/brand/acme/brand/app-icons/apple-touch-icon.png"');
    expect(html).toContain('content="https://crm.acme.example/brand/acme/og.png"');
    expect(html).toContain('<meta name="theme-color" content="#c8102e"');
    // The shared kit's tokens load before Twenty's own styles, with the SVG favicon.
    expect(html.indexOf('<link rel="stylesheet" href="/brand/tokens.css" />')).toBeGreaterThan(html.indexOf('<head>'));
    expect(html.indexOf('/brand/tokens.css')).toBeLessThan(html.indexOf('/assets/'));
    expect(html).toContain('<link rel="icon" href="/brand/app-icons/favicon.svg" type="image/svg+xml" />');
    expect(html).toContain('<meta name="application-name" content="ACME CRM" />');
    expect(html).toContain('<script src="/brand/title.js" defer></script>');
    expect(html).not.toMatch(/content="Twenty"|<title>Twenty|twentyhq|A modern open-source CRM|android-launchericon-48/);
  });

  it('serves the Spanish document language for Initech and leaves unbranded deployments untouched', () => {
    const es = brandedShell(shell, brandFor(initech), 'https://crm.initech.example');
    expect(es).toContain('<html lang="es"');
    expect(es).toContain('href="/brand/initech/favicon.ico"');
    expect(es).not.toMatch(/tokens\.css|acme/);
    expect(brandedShell(shell, brandFor({} as Env), 'https://example.test')).toBe(shell);
  });

  it('ships every icon the shell and manifest reference for each deployment', () => {
    for (const id of ['globex', 'initech'])
      for (const file of ['favicon.ico', 'apple-touch-icon.png', 'icon-192.png', 'icon-512.png', 'og.png', 'mark.svg'])
        expect(existsSync(new URL(`../frontend/brand/${id}/${file}`, import.meta.url)), `${id}/${file}`).toBe(true);
    for (const file of ['og.png', 'brand/tokens.css', 'brand/icons.svg', 'brand/logo/acme-logo-black.svg', 'brand/app-icons/favicon.svg', 'brand/app-icons/favicon.ico', 'brand/app-icons/apple-touch-icon.png', 'brand/app-icons/icon-192.png', 'brand/app-icons/icon-512.png', 'brand/app-icons/icon-maskable-512.png'])
      expect(existsSync(new URL(`../frontend/brand/acme/${file}`, import.meta.url)), `acme/${file}`).toBe(true);
    expect(existsSync(new URL('../frontend/brand/title.js', import.meta.url))).toBe(true);
  });

  it("serves a branded manifest and favicon, and never another deployment's marks", async () => {
    const fetched: string[] = [];
    const env = { ...acme, ASSETS: { fetch: async (request: Request) => { fetched.push(new URL(request.url).pathname); return new Response('ico'); } } } as unknown as Env;
    const manifest = await (await brandAssetResponse(new Request('https://crm.acme.example/manifest.json'), env))!.json() as any;
    expect(manifest).toMatchObject({ short_name: 'ACME CRM', name: 'ACME CRM · Acme Inc.', theme_color: '#c8102e' });
    expect(manifest.icons.map((icon: any) => icon.src)).toEqual(['/brand/acme/brand/app-icons/icon-192.png', '/brand/acme/brand/app-icons/icon-512.png', '/brand/acme/brand/app-icons/icon-maskable-512.png']);
    expect(manifest.icons[2].purpose).toBe('maskable');
    await brandAssetResponse(new Request('https://crm.acme.example/favicon.ico'), env);
    await brandAssetResponse(new Request('https://crm.acme.example/images/icons/android/android-launchericon-192-192.png'), env);
    for (const path of ['/brand/tokens.css', '/brand/icons.svg', '/brand/logo/acme-logo-white.svg', '/brand/app-icons/favicon.svg'])
      await brandAssetResponse(new Request(`https://crm.acme.example${path}`), env);
    expect(fetched).toEqual(['/brand/acme/brand/app-icons/favicon.ico', '/brand/acme/brand/app-icons/icon-192.png', '/brand/acme/brand/tokens.css', '/brand/acme/brand/icons.svg', '/brand/acme/brand/logo/acme-logo-white.svg', '/brand/acme/brand/app-icons/favicon.svg']);
    // Other deployments never resolve the ACME kit's URLs.
    const globex = { BRAND_ID: 'globex', ASSETS: { fetch: async () => new Response('x') } } as unknown as Env;
    expect((await brandAssetResponse(new Request('https://crm.globex.example/brand/acme/brand/tokens.css'), globex))?.status).toBe(404);
    expect((await brandAssetResponse(new Request('https://crm.globex.example/brand/logo/acme-logo-black.svg'), globex))?.status).toBe(404);
    expect((await brandAssetResponse(new Request('https://crm.acme.example/brand/globex/og.png'), env))?.status).toBe(404);
    expect(await brandAssetResponse(new Request('https://crm.acme.example/brand/acme/og.png'), env)).toBeNull();
  });

  it('names the product in password-reset mail, in Spanish where the deployment is Spanish', () => {
    expect(passwordResetEmail(brandFor(acme), 'https://x/reset')).toMatchObject({ subject: 'Reset your ACME CRM password' });
    const es = passwordResetEmail(brandFor(initech), 'https://x/reset');
    expect(es.subject).toBe('Restablece tu contraseña de Initech CRM');
    expect(es.html).toContain('href="https://x/reset"');
    expect(passwordResetEmail(brandFor({} as Env), 'https://x').subject).toBe('Reset your Twenty CRM password');
    expect(brandLogoUrl(brandFor(acme), 'https://crm.acme.example')).toBe('https://crm.acme.example/brand/acme/brand/app-icons/icon-192.png');
    expect(brandLogoUrl(brandFor(initech), 'https://crm.initech.example')).toBe('https://crm.initech.example/brand/initech/icon-192.png');
    expect(brandLogoUrl(brandFor({} as Env), 'https://x')).toBeNull();
  });
});

describe('ACME system emails use the shared kit layout', () => {
  const LOGO = 'https://acme.example/brand/logo/acme-logo-black-480w.png';
  const CSLB = 'Your licence line';
  it('wraps password reset mail and keeps the link and text part', () => {
    const mail = passwordResetEmail(brandFor(acme), 'https://crm.acme.example/reset-password/abc');
    expect(mail.subject).toBe('Reset your ACME CRM password');
    expect(mail.html).toContain(LOGO);
    expect(mail.html).toContain(CSLB);
    expect(mail.html).toContain('href="https://crm.acme.example/reset-password/abc"');
    expect(mail.text).toContain('https://crm.acme.example/reset-password/abc');
    expect(mail.text).toContain(CSLB);
  });
  it('wraps notification mail with escaped content', () => {
    const html = notificationEmailHtml({ ...acme, SERVER_URL: 'https://crm.acme.example' } as unknown as Env, { title: 'Task due', body: 'Call <Ron>' });
    expect(html).toContain(LOGO);
    expect(html).toContain(CSLB);
    expect(html).toContain('Call &lt;Ron&gt;');
    expect(html).toContain('href="https://crm.acme.example/"');
  });
  it('leaves other deployments on their existing markup', () => {
    expect(passwordResetEmail(brandFor(initech), 'https://x').html).not.toContain(LOGO);
    expect(notificationEmailHtml({ BRAND_ID: 'globex', SERVER_URL: 'https://x' } as unknown as Env, { title: 'T', body: 'B' })).toBe('<p>B</p>');
  });
});

describe('per-deployment default locale', () => {
  const en = { BRAND_ID: 'acme', BRAND_LOCALE: 'en-US' } as unknown as Env;
  it('prefers the saved choice, then the profile, then the deployment default', () => {
    expect(memberLocale(en, 'fr-FR', 'es-ES')).toBe('fr-FR');
    expect(memberLocale(en, null, 'es-VE')).toBe('es-ES');
    expect(memberLocale(en, null, null)).toBe('en');
    expect(memberLocale(en, 'not a locale!', undefined)).toBe('en');
  });
  it('keeps es-ES for Initech and for unbranded deployments', () => {
    expect(brandFor({ BRAND_LOCALE: 'es-ES' } as unknown as Env).locale).toBe('es-ES');
    expect(brandFor({} as Env).locale).toBe('es-ES');
  });
  it('configures en-US for ACME and Globex, es-ES for Initech', () => {
    const read = (file: string) => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
    expect(read('wrangler.acme.jsonc')).toContain('"BRAND_LOCALE": "en-US"');
    expect(read('wrangler.globex.jsonc')).toContain('"BRAND_LOCALE": "en-US"');
    expect(read('wrangler.jsonc')).toContain('"BRAND_LOCALE": "es-ES"');
    expect(read('wrangler.jsonc')).toContain('"D1_DASHBOARD_ENABLED": "true"');
    for (const file of ['wrangler.acme.jsonc', 'wrangler.globex.jsonc']) expect(read(file)).not.toContain('D1_DASHBOARD_ENABLED');
  });
});

describe('Initech /d1-dashboard', () => {
  it('404s on deployments without the flag and requires a signed-in member where enabled', async () => {
    const request = () => new Request('https://crm.acme.example/d1-dashboard');
    expect((await handleD1Dashboard(request(), { ACCESS_REQUIRED: 'true' } as unknown as Env)).status).toBe(404);
    const anonymous = await handleD1Dashboard(new Request('https://crm.initech.example/d1-dashboard'), { D1_DASHBOARD_ENABLED: 'true', ACCESS_REQUIRED: 'true' } as unknown as Env);
    expect(anonymous.status).toBe(302);
    expect(anonymous.headers.get('location')).toBe('https://crm.initech.example/welcome');
  });
});
