import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { contentSecurityPolicy, httpsRedirect, inlineScriptHashes, withDocumentPolicy, withSecurityHeaders } from '../src/security-headers';

describe('security headers', () => {
  it('redirects plain HTTP to the same HTTPS URL and leaves HTTPS alone', () => {
    const redirect = httpsRedirect(new URL('http://crm.acme.example/objects/people?x=1'));
    expect(redirect?.status).toBe(301);
    expect(redirect?.headers.get('location')).toBe('https://crm.acme.example/objects/people?x=1');
    expect(httpsRedirect(new URL('https://crm.acme.example/'))).toBeNull();
  });

  it('adds HSTS, framing, sniffing and referrer protection plus a default CSP', () => {
    const response = withSecurityHeaders(Response.json({ ok: true }));
    expect(response.headers.get('strict-transport-security')).toBe('max-age=31536000; includeSubDomains');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(response.headers.get('x-frame-options')).toBe('SAMEORIGIN');
    expect(response.headers.get('referrer-policy')).toBe('strict-origin-when-cross-origin');
    expect(response.headers.get('content-security-policy')).toContain("frame-ancestors 'self'");
    expect(response.headers.get('content-security-policy')).not.toContain("script-src 'self' 'unsafe-inline'");
  });

  it("keeps a page's own stricter policy and works on immutable redirect responses", () => {
    const own = withSecurityHeaders(new Response('x', { headers: { 'content-security-policy': "default-src 'none'" } }));
    expect(own.headers.get('content-security-policy')).toBe("default-src 'none'");
    const redirect = withSecurityHeaders(Response.redirect('https://crm.acme.example/', 302));
    expect(redirect.status).toBe(302);
    expect(redirect.headers.get('strict-transport-security')).toBeTruthy();
  });

  it("admits exactly the compiled shell's inline config script by hash", async () => {
    const html = readFileSync(new URL('../frontend/index.html', import.meta.url), 'utf8');
    const inline = [...html.matchAll(/<script\b(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]);
    expect(inline).toHaveLength(1);
    const expected = `sha256-${createHash('sha256').update(inline[0]).digest('base64')}`;
    expect(await inlineScriptHashes(html)).toEqual([expected]);
    const served = await withDocumentPolicy(new Response('', { headers: { 'content-type': 'text/html', 'content-length': '1' } }), html);
    expect(served.headers.get('content-security-policy')).toBe(contentSecurityPolicy([expected]));
    expect(served.headers.get('content-length')).toBeNull();
    expect(await served.text()).toBe(html);
  });
});
