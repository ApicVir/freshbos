/**
 * Runs Better Auth requests inside the database Durable Object. The Worker route
 * (src/routes/api/auth/$.ts) serialises the request, the Durable Object's `auth()` RPC method calls
 * `handleAuthRequest`, and the response comes back as plain data. Runtime-agnostic, so tests run it
 * against in-memory SQLite.
 */
import type { AppServices } from "../app-context";
import { randomToken } from "../security/passwords";
import { getMeta, setMeta } from "../services/auth-store";
import { originOf } from "../auth/mcp-http";
import { createFreshbosAuth } from "./better-auth";

export type SerializedRequest = {
  method: string;
  url: string;
  headers: Array<[string, string]>;
  body: string | null;
};

export type SerializedResponse = {
  status: number;
  headers: Array<[string, string]>;
  body: string;
};

const SECRET_KEY = "better_auth_secret";

/** Better Auth's signing/encryption secret: generated once and kept in the database. */
export function authSecret(services: Pick<AppServices, "sqlite">): string {
  const existing = getMeta(services.sqlite, SECRET_KEY);
  if (existing) return existing;
  const secret = randomToken(32);
  setMeta(services.sqlite, SECRET_KEY, secret);
  return secret;
}

type FreshbosAuth = ReturnType<typeof createFreshbosAuth>;
const instances = new WeakMap<AppServices, Map<string, FreshbosAuth>>();

/** One Better Auth instance per services object and public origin. */
export function authFor(services: AppServices, origin: string): FreshbosAuth {
  let byOrigin = instances.get(services);
  if (!byOrigin) {
    byOrigin = new Map();
    instances.set(services, byOrigin);
  }
  let auth = byOrigin.get(origin);
  if (!auth) {
    auth = createFreshbosAuth({
      db: services.db,
      sqlite: services.sqlite,
      origin,
      secret: authSecret(services),
      fetch: services.fetch,
    });
    byOrigin.set(origin, auth);
  }
  return auth;
}

/**
 * Drops the cached Better Auth instances, which hold the `better_auth_secret` they were made with.
 * Called after a restore replaces the database (and with it the secret): otherwise sign-in signs
 * with the old secret and every later request is 401 until the object restarts (#116).
 */
export function forgetAuthInstances(services: AppServices): void {
  instances.delete(services);
}

export function deserializeRequest(req: SerializedRequest): Request {
  const hasBody = req.body !== null && req.method !== "GET" && req.method !== "HEAD";
  return new Request(req.url, {
    method: req.method,
    headers: new Headers(req.headers),
    body: hasBody ? req.body : undefined,
  });
}

export async function serializeResponse(res: Response): Promise<SerializedResponse> {
  const headers: Array<[string, string]> = [];
  res.headers.forEach((value, key) => {
    if (key !== "set-cookie") headers.push([key, value]);
  });
  for (const cookie of res.headers.getSetCookie()) headers.push(["set-cookie", cookie]);
  return { status: res.status, headers, body: await res.text() };
}

/**
 * Discovery documents live at the site root. RFC 8414 puts the metadata of the issuer
 * `<origin>/api/auth` at `/.well-known/oauth-authorization-server/api/auth`; Better Auth serves it
 * under its base path, so those requests are rewritten. Protected resource metadata
 * (`/.well-known/oauth-protected-resource[/api/mcp]`) is answered by the MCP plugin as-is.
 */
function rewriteWellKnown(url: string): string {
  const parsed = new URL(url);
  const match =
    /^\/\.well-known\/(oauth-authorization-server|openid-configuration)(\/api\/auth)?\/?$/.exec(
      parsed.pathname,
    );
  if (match) parsed.pathname = `/api/auth/.well-known/${match[1]}`;
  return parsed.toString();
}

/** Better Auth endpoints that change a member's sign-in security, recorded in the audit log. */
const AUDITED_AUTH_PATHS = new Set([
  "/api/auth/two-factor/verify-totp",
  "/api/auth/two-factor/disable",
  "/api/auth/two-factor/generate-backup-codes",
  "/api/auth/oauth2/consent",
]);

function twoFactorOn(services: AppServices, userId: string): boolean {
  const row = services.sqlite
    .prepare("SELECT two_factor_enabled AS on_ FROM auth_user WHERE id = ?")
    .get(userId) as { on_?: unknown } | undefined;
  return Boolean(row?.on_);
}

/**
 * Runs a Better Auth request, and records the security changes it makes in the audit log (Reports
 * → Audit Log), like the rest of the account's changes: turning two-factor sign-in on or off, new
 * backup codes, and connecting an app (OAuth consent; disconnecting is `auth.oauth.revoke`).
 */
async function runAudited(
  services: AppServices,
  auth: FreshbosAuth,
  request: Request,
): Promise<Response> {
  const path = new URL(request.url).pathname;
  if (request.method !== "POST" || !AUDITED_AUTH_PATHS.has(path)) return auth.handler(request);
  const body = (await request
    .clone()
    .json()
    .catch(() => ({}))) as Record<string, unknown>;
  // Signing in with a code has no session yet: only a signed-in member's changes are recorded.
  const session = await auth.api.getSession({ headers: request.headers }).catch(() => null);
  const userId = session?.user?.id;
  const wasOn = userId ? twoFactorOn(services, userId) : false;
  const response = await auth.handler(request);
  if (!userId || !response.ok) return response;
  const record = (type: string, extra: Record<string, unknown> = {}) =>
    services.recordEvent(type, "auth-api", { userSourceId: userId, ...extra });
  if (path.endsWith("/verify-totp")) {
    if (!wasOn && twoFactorOn(services, userId)) record("auth.two_factor.enable");
  } else if (path.endsWith("/disable")) {
    record("auth.two_factor.disable");
  } else if (path.endsWith("/generate-backup-codes")) {
    record("auth.two_factor.backup_codes");
  } else if (body.accept === true) {
    const query = new URLSearchParams(typeof body.oauth_query === "string" ? body.oauth_query : "");
    record("auth.oauth.consent", {
      clientId: query.get("client_id"),
      scope: typeof body.scope === "string" ? body.scope : query.get("scope"),
    });
  }
  return response;
}

export async function handleAuthRequest(
  services: AppServices,
  req: SerializedRequest,
): Promise<SerializedResponse> {
  const request = deserializeRequest({ ...req, url: rewriteWellKnown(req.url) });
  const forwarded = request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim();
  const auth = authFor(services, originOf(request.url, forwarded));
  return serializeResponse(await runAudited(services, auth, request));
}
