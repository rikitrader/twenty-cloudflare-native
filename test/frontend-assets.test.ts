import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { shouldServeSpaShell, withFrontendCachePolicy } from '../src/frontend-assets';

describe('frontend cache policy', () => {
  it.each(['/assets/index-D6X3OEUa.js', '/assets/SignInUp-CinvB_D3-v3.js'])('does not cache patched %s', async (path) => {
    const response = withFrontendCachePolicy(new Response('module', {
      headers: { 'content-type': 'application/javascript', 'cache-control': 'public, max-age=31536000', etag: 'test' },
    }), path);
    expect(response.headers.get('cache-control')).toBe('no-store, max-age=0');
    expect(response.headers.get('etag')).toBe('test');
    expect(await response.text()).toBe('module');
  });

  it('does not cache navigation HTML', () => {
    expect(withFrontendCachePolicy(new Response('<html></html>', { headers: { 'content-type': 'text/html' } }), '/welcome')
      .headers.get('cache-control')).toBe('no-store, max-age=0');
  });

  it('preserves caching for unchanged hashed assets', () => {
    const response = new Response('asset', { headers: { 'cache-control': 'public, max-age=31536000' } });
    expect(withFrontendCachePolicy(response, '/assets/react-M6yZRsSc.js')).toBe(response);
  });

  it('hard-resets expired sessions to welcome instead of racing into not-found', () => {
    const bundle = readFileSync(new URL('../frontend/assets/index-D6X3OEUa.js', import.meta.url), 'utf8');
    expect(bundle).toContain('b!==be.NotFound&&i2(b)&&f(b),window.location.replace(be.SignInUp)');
    expect(bundle).not.toContain('i2(b)&&f(b),n(be.SignInUp)');
  });

  it('makes the advanced switch reveal infrastructure settings for authorized admins', () => {
    const bundle = readFileSync(new URL('../frontend/assets/index-D6X3OEUa.js', import.meta.url), 'utf8');
    expect(bundle).toContain('path:Fe.ApiWebhooks,Icon:ife,isHidden:!c[rn.API_KEYS_AND_WEBHOOKS],isAdvanced:!0}');
    expect(bundle).toContain('path:Fe.Applications,Icon:W2,isHidden:!c[rn.APPLICATIONS],isAdvanced:!0}');
    expect(bundle).toContain('path:Fe.AI,Icon:Gg,isHidden:!c[rn.AI_SETTINGS],isAdvanced:!0}');
  });

  it('offers workspace creation without enabling multi-subdomain routing', () => {
    const bundle = readFileSync(new URL('../frontend/assets/index-D6X3OEUa.js', import.meta.url), 'utf8');
    expect(bundle).toContain('(0,i.jsx)(et,{LeftIcon:yn,text:n._({id:"kdLGki"}),onClick:A})');
    expect(bundle).not.toContain('t&&(0,i.jsx)(et,{LeftIcon:yn,text:n._({id:"kdLGki"}),onClick:A})');
    expect(bundle).toContain('return e?new URLSearchParams(window.location.search).get("action")==="create-new-workspace"?(0,i.jsx)(xnt,{})');
    expect(bundle).toContain('A=()=>{window.location.assign("/welcome?action=create-new-workspace")}');
    const signInBundle = readFileSync(new URL('../frontend/assets/SignInUp-CinvB_D3-v3.js', import.meta.url), 'utf8');
    expect(signInBundle).toContain('await t(g),window.location.assign("/objects/people"),!0');
  });

  it('crosses a hard tenant-cache boundary when switching workspaces', () => {
    const bundle = readFileSync(new URL('../frontend/assets/index-D6X3OEUa.js', import.meta.url), 'utf8');
    const switchEndpoint = '/api/auth/switch-workspace?loginToken=';
    expect(bundle).toContain(`window.location.assign("${switchEndpoint}"+encodeURIComponent(W.loginToken))`);
    expect(bundle).toContain(`to:"${switchEndpoint}"+encodeURIComponent(Het(T).searchParams.loginToken)`);
    expect(bundle).not.toContain('k=async T=>{}');
    expect(bundle).not.toContain('to:l(wg(T.workspaceUrls),Het(T).pathname,Het(T).searchParams)');
  });

  it.each(['/welcome', '/reset-password/token', '/objects/people'])('serves the SPA shell for redirected navigation route %s', (path) => {
    const request = new Request(`https://crm.example.test${path}`);
    const redirect = new Response(null, { status: 307, headers: { location: '/' } });
    expect(shouldServeSpaShell(request, redirect)).toBe(true);
  });

  it('preserves redirects and not-found responses for real asset paths', () => {
    expect(shouldServeSpaShell(new Request('https://crm.example.test/assets/app.js'), new Response(null, { status: 307 }))).toBe(false);
    expect(shouldServeSpaShell(new Request('https://crm.example.test/favicon.ico'), new Response(null, { status: 404 }))).toBe(false);
  });
});
