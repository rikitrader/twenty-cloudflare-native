import { describe, expect, it } from "vitest";
import { stripHubCookieValue, stripHubCookies, withoutHubCookies } from "../src/hub-cookies";

const T = "a".repeat(43);

describe("stripHubCookieValue", () => {
  it("returns the header untouched when there is no hub cookie", () => {
    const raw = "n8n-auth=eyJ.x.y;  theme=dark ;a=b=c";
    expect(stripHubCookieValue(raw)).toBe(raw);
  });
  it("returns null for a missing header", () => {
    expect(stripHubCookieValue(null)).toBeNull();
  });
  it("removes __Secure-hub_session and keeps the others byte-for-byte", () => {
    expect(stripHubCookieValue(`n8n-auth=eyJ.x-y_z; __Secure-hub_session=${T}; theme=dark`)).toBe("n8n-auth=eyJ.x-y_z; theme=dark");
  });
  it("removes the legacy hub_session name", () => {
    expect(stripHubCookieValue(`hub_session=${T}; a=1`)).toBe("a=1");
  });
  it("handles no spaces, extra spaces and the cookie first, middle or last", () => {
    expect(stripHubCookieValue(`__Secure-hub_session=${T};a=1;b=2`)).toBe("a=1; b=2");
    expect(stripHubCookieValue(`a=1;   __Secure-hub_session=${T}   ;b=2`)).toBe("a=1; b=2");
    expect(stripHubCookieValue(`a=1; b=2; hub_session=${T}`)).toBe("a=1; b=2");
  });
  it("removes duplicates and both names together", () => {
    expect(stripHubCookieValue(`__Secure-hub_session=${T}; a=1; __Secure-hub_session=${"b".repeat(43)}; hub_session=${T}`)).toBe("a=1");
  });
  it("returns null when only hub cookies were present", () => {
    expect(stripHubCookieValue(`__Secure-hub_session=${T}; hub_session=${T}`)).toBeNull();
  });
  it("does not touch look-alike names or values containing the name", () => {
    const raw = `my_hub_session=1; hub_session_x=2; __secure-hub_session=3; note=hub_session=${T}`;
    expect(stripHubCookieValue(raw)).toBe(raw);
  });
  it("keeps quoted and empty values intact", () => {
    expect(stripHubCookieValue(`q="a b; c"x; hub_session=${T}; e=`)).toBe(`q="a b; c"x; e=`);
  });
});

describe("stripHubCookies / withoutHubCookies", () => {
  it("drops the Cookie header when nothing is left and keeps other headers", () => {
    const h = stripHubCookies(new Headers({ cookie: `__Secure-hub_session=${T}`, "x-forwarded-for": "1.2.3.4" }));
    expect(h.has("cookie")).toBe(false);
    expect(h.get("x-forwarded-for")).toBe("1.2.3.4");
  });
  it("returns the same request object when no hub cookie is present", () => {
    const r = new Request("https://app.example/x", { headers: { cookie: "a=1" } });
    expect(withoutHubCookies(r)).toBe(r);
    const bare = new Request("https://app.example/x");
    expect(withoutHubCookies(bare)).toBe(bare);
  });
  it("copies method, url and body without the hub cookie", async () => {
    const r = new Request("https://app.example/webhook/abc?x=1", { method: "POST", body: "payload", headers: { cookie: `a=1; __Secure-hub_session=${T}`, "content-type": "text/plain" } });
    const out = withoutHubCookies(r);
    expect(out.headers.get("cookie")).toBe("a=1");
    expect(out.method).toBe("POST");
    expect(out.url).toBe("https://app.example/webhook/abc?x=1");
    expect(out.headers.get("content-type")).toBe("text/plain");
    expect(await out.text()).toBe("payload");
  });
});
