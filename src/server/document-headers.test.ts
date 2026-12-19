import { describe, expect, it } from "vite-plus/test";
import { APP_CSP, HSTS, withDocumentHeaders } from "./document-headers";

const html = () =>
  new Response("<!doctype html>", { headers: { "content-type": "text/html; charset=utf-8" } });

describe("document headers", () => {
  it("stop other sites from framing HTML pages and block <base> injection", () => {
    const res = withDocumentHeaders(html());
    expect(res.headers.get("x-frame-options")).toBe("SAMEORIGIN");
    expect(res.headers.get("content-security-policy")).toBe(APP_CSP);
    expect(APP_CSP).toContain("frame-ancestors 'self'");
    expect(APP_CSP).toContain("base-uri 'self'");
    expect(res.headers.get("referrer-policy")).toBe("same-origin");
  });

  it("keep a page's own CSP (printable documents)", () => {
    const res = withDocumentHeaders(
      new Response("<!doctype html>", {
        headers: { "content-type": "text/html", "content-security-policy": "default-src 'none'" },
      }),
    );
    expect(res.headers.get("content-security-policy")).toBe("default-src 'none'");
  });

  it("send HSTS over HTTPS only", () => {
    const secure = withDocumentHeaders(html(), new Request("https://books.example.com/"));
    expect(secure.headers.get("strict-transport-security")).toBe(HSTS);
    const proxied = withDocumentHeaders(
      html(),
      new Request("http://books.example.com/", { headers: { "x-forwarded-proto": "https" } }),
    );
    expect(proxied.headers.get("strict-transport-security")).toBe(HSTS);
    const local = withDocumentHeaders(html(), new Request("http://localhost:5173/"));
    expect(local.headers.get("strict-transport-security")).toBeNull();
  });

  it("leave other responses alone", () => {
    const res = withDocumentHeaders(
      new Response("{}", { headers: { "content-type": "application/json" } }),
    );
    expect(res.headers.get("x-frame-options")).toBeNull();
  });
});
