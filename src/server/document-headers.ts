/**
 * Headers for HTML documents (the app, login and the public portal). API responses get theirs in
 * apiHandlers (src/server/rpc.ts). Pages may only be framed by this origin (the app previews its
 * own files in iframes), which stops clickjacking of the login, settings and estimate-accept pages.
 * `base-uri 'self'` stops an injected <base> tag from redirecting the app's relative script and
 * API URLs. Over HTTPS, browsers are told to keep using HTTPS (HSTS, this host only).
 */
export const APP_CSP = "frame-ancestors 'self'; base-uri 'self'";
export const HSTS = "max-age=31536000";

export function withDocumentHeaders(response: Response, request?: Request): Response {
  const type = response.headers.get("content-type") ?? "";
  if (!type.includes("text/html")) return response;
  const res = new Response(response.body, response);
  res.headers.set("X-Frame-Options", "SAMEORIGIN");
  if (!res.headers.has("Content-Security-Policy"))
    res.headers.set("Content-Security-Policy", APP_CSP);
  res.headers.set("X-Content-Type-Options", "nosniff");
  if (!res.headers.has("Referrer-Policy")) res.headers.set("Referrer-Policy", "same-origin");
  if (request && isHttps(request)) res.headers.set("Strict-Transport-Security", HSTS);
  return res;
}

function isHttps(request: Request): boolean {
  try {
    if (new URL(request.url).protocol === "https:") return true;
  } catch {
    // ignore
  }
  return request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim() === "https";
}
