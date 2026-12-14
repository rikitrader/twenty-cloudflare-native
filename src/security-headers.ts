/** Response hardening applied to every CRM response. The compiled Twenty UI
 * needs 'unsafe-eval' (its schema compilers use `new Function`), inline styles
 * (CSS-in-JS) and blob: workers (the code editor). Inline scripts are allowed
 * only by hash, so the shell's one config script keeps working while injected
 * markup cannot run. Cloudflare Web Analytics injects its beacon at the edge,
 * so its script and report origins are allowed explicitly. */

const HSTS = "max-age=31536000; includeSubDomains";

export function contentSecurityPolicy(scriptHashes: readonly string[] = []): string {
  return [
    "default-src 'self'",
    `script-src 'self' 'unsafe-eval' https://static.cloudflareinsights.com${scriptHashes.map((hash) => ` '${hash}'`).join("")}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: https:",
    "font-src 'self' data:",
    "connect-src 'self' https://cloudflareinsights.com",
    "media-src 'self' data: blob:",
    "worker-src 'self' blob:",
    "frame-src 'self' data: blob:",
    "frame-ancestors 'self'",
    "manifest-src 'self'",
    "base-uri 'self'",
    "form-action 'self'",
    "object-src 'none'",
  ].join("; ");
}

/** SHA-256 CSP sources for every inline (src-less) script in an HTML document. */
export async function inlineScriptHashes(html: string): Promise<string[]> {
  const hashes: string[] = [];
  for (const match of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    if (/\bsrc\s*=/i.test(match[1]) || !match[2]) continue;
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(match[2]));
    hashes.push(`sha256-${btoa(String.fromCharCode(...new Uint8Array(digest)))}`);
  }
  return hashes;
}

/** Re-issues an HTML document with a CSP that admits exactly its own inline scripts. */
export async function withDocumentPolicy(response: Response, html: string): Promise<Response> {
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  headers.set("content-security-policy", contentSecurityPolicy(await inlineScriptHashes(html)));
  return new Response(html, { status: response.status, statusText: response.statusText, headers });
}

/** Plain-HTTP requests are redirected before any application code runs. */
export function httpsRedirect(url: URL): Response | null {
  if (url.protocol !== "http:") return null;
  const target = new URL(url);
  target.protocol = "https:";
  return new Response(null, { status: 301, headers: { location: target.toString(), "cache-control": "no-store" } });
}

export function withSecurityHeaders(response: Response): Response {
  // Upgraded WebSocket responses must be returned untouched.
  if (response.status === 101 || response.webSocket) return response;
  const headers = new Headers(response.headers);
  headers.set("strict-transport-security", HSTS);
  headers.set("x-content-type-options", "nosniff");
  headers.set("x-frame-options", "SAMEORIGIN");
  headers.set("referrer-policy", "strict-origin-when-cross-origin");
  headers.set("permissions-policy", "camera=(), microphone=(), geolocation=(), payment=()");
  // Pages that ship their own (stricter, nonce-based) policy keep it.
  if (!headers.has("content-security-policy")) headers.set("content-security-policy", contentSecurityPolicy());
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}
