// Project-hub session cookies are scoped to the parent domain (Domain=.acme.example / .globex.example /
// .initech.example), so the browser sends them to every subdomain. They are opaque bearer tokens the
// hub's verify RPC accepts from any caller, so they must never reach code that is not ours (a
// third-party app, a container, user-built workflows or webhooks). Strip them AFTER any hub
// verification this Worker does itself, and BEFORE the request goes anywhere else.
// Every other cookie passes through unchanged.

export const HUB_COOKIE_NAMES: readonly string[] = ["__Secure-hub_session", "hub_session"];

const isHubPair = (pair: string) => {
  const eq = pair.indexOf("=");
  return HUB_COOKIE_NAMES.includes((eq < 0 ? pair : pair.slice(0, eq)).trim());
};

/** Cookie header value without the hub cookies; null when nothing is left. Unchanged input is returned as-is. */
export function stripHubCookieValue(value: string | null): string | null {
  if (value === null) return null;
  const pairs = value.split(";");
  const kept = pairs.filter((pair) => !isHubPair(pair));
  if (kept.length === pairs.length) return value;
  const joined = kept.map((pair) => pair.trim()).filter(Boolean).join("; ");
  return joined || null;
}

/** Copy of `headers` with the hub cookies removed from Cookie (the header is dropped if it ends up empty). */
export function stripHubCookies(headers: Headers): Headers {
  const out = new Headers(headers);
  const value = stripHubCookieValue(headers.get("cookie"));
  if (value === null) out.delete("cookie");
  else out.set("cookie", value);
  return out;
}

/** The same request when it carries no hub cookie; otherwise a copy without it. */
export function withoutHubCookies(request: Request): Request {
  const cookie = request.headers.get("cookie");
  if (cookie === null || stripHubCookieValue(cookie) === cookie) return request;
  return new Request(request, { headers: stripHubCookies(request.headers) });
}
