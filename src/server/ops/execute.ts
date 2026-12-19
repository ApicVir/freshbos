/**
 * Runs one op inside the Durable Object: resolves the session, enforces access/RBAC, validates the
 * input, runs the op and turns the outcome (or any thrown error) into a plain `OpResult` that can be
 * returned over Workers RPC. Runtime-agnostic, so it is unit-tested against in-memory SQLite.
 */
import { booksChanged } from "../repositories/request-cache";
import { ZodError } from "zod";
import type { AppServices, AuthInfo } from "../app-context";
import { safeEqual } from "../security/passwords";
import {
  checkApiEndpointPermission,
  getTeamMemberByUserId,
  parseSessionTokenFromHeaders,
  touchLastLogin,
} from "../services/auth-service";
import {
  API_TOKEN_PREFIX,
  SESSION_COOKIE_NAME,
  SESSION_TTL_MS,
  createSession,
  durableRateLimit,
  getApiToken,
  getSession,
} from "../services/auth-store";
import { rememberRequestOrigin } from "../services/document-assets";
import { authSecret } from "../auth/handler";
import { looksLikeJwt, verifyMcpAccessToken } from "../auth/mcp-token";
import { readSessionToken, signSessionToken } from "../auth/session-cookie";
import { MCP_PATH, originOf } from "../auth/mcp-http";
import { ops } from "./index";
import type { OpName } from "./index";
import { OpError } from "./types";
import type { OpContext, OpResult, RequestMeta } from "./types";

const INACTIVE_STATUSES = new Set(["Suspended", "Archived", "Deleted"]);

/**
 * Requests to /api/mcp with no token or a bad one, per IP address per window. Only failed sign-ins
 * count, so a member's own traffic (limited per member in ops/mcp.ts) never uses this up, and a
 * valid token still works from an address that is over it. Past it, a failed request gets 429 with
 * `Retry-After` instead of 401. Kept in the database, so restarting the Durable Object doesn't
 * reset it.
 */
export const MCP_UNAUTHENTICATED_LIMIT = 30;
export const MCP_UNAUTHENTICATED_WINDOW_MS = 60 * 1000;

export type ExecuteDeps = {
  services: AppServices;
  /** ADMIN_SEED_TOKEN, if configured. */
  adminToken: string | null;
  databaseSize?: () => number;
};

function isHttps(meta: RequestMeta, appUrl: string | null): boolean {
  if (appUrl?.startsWith("https://")) return true;
  try {
    if (new URL(meta.url).protocol === "https:") return true;
  } catch {
    // ignore
  }
  return meta.forwardedProto === "https";
}

function zodMessage(err: ZodError): string {
  const issue = err.issues[0];
  if (!issue) return "Invalid input";
  return issue.path.length ? `${issue.path.join(".")}: ${issue.message}` : issue.message;
}

/** Maps any thrown error to a status + message (internal details hidden in production). */
export function errorToResult(
  err: unknown,
  production: boolean,
): { status: number; error: string; details?: Record<string, unknown> } {
  if (err instanceof OpError)
    return { status: err.status, error: err.message, details: err.details };
  if (err instanceof ZodError) return { status: 400, error: zodMessage(err) };
  if (err instanceof SyntaxError) return { status: 400, error: err.message || "Invalid input" };
  const status =
    typeof (err as { status?: unknown })?.status === "number"
      ? Number((err as { status: number }).status)
      : 500;
  const expected = status < 500 || status === 501 || status === 502 || status === 503;
  if (!expected) console.error(err);
  const message = err instanceof Error ? err.message : String(err);
  if (status === 401) return { status, error: "unauthorized" };
  return { status, error: !expected && production ? "Internal server error" : message || "Error" };
}

/**
 * How a request was authenticated, for the audit log: an API token (by name), an AI assistant
 * over MCP (the connected app's name, or the token's), or null for the browser session.
 */
function viaLabel(
  services: AppServices,
  session: AuthInfo | null,
  pathname: string,
): string | null {
  if (!session) return null;
  const mcp = pathname === MCP_PATH;
  if (session.oauthGrantId) {
    const row = services.sqlite
      .prepare("SELECT name FROM oauth_client WHERE client_id = ?")
      .get(session.oauthGrantId) as { name?: string | null } | undefined;
    return `MCP: ${row?.name || "connected app"}`;
  }
  if (session.apiTokenId) {
    const row = services.sqlite
      .prepare("SELECT name FROM auth_api_tokens WHERE id = ?")
      .get(session.apiTokenId) as { name?: string | null } | undefined;
    const name = row?.name ? ` "${row.name}"` : "";
    return mcp ? `MCP, API token${name}` : `API token${name}`;
  }
  return mcp ? "MCP" : null;
}

export async function executeOp(
  deps: ExecuteDeps,
  name: string,
  rawInput: unknown,
  meta: RequestMeta,
): Promise<OpResult> {
  const { services } = deps;
  const headers: Array<[string, string]> = [];
  const fail = (status: number, error: string, details?: Record<string, unknown>): OpResult => ({
    ok: false,
    status,
    error,
    details,
    headers,
  });

  const found = Object.hasOwn(ops, name) ? ops[name as OpName] : undefined;
  if (!found) return fail(404, "Not found");
  const op = found;
  // A change may be on its way: reports kept between requests are dropped before and after it.
  const writes = meta.method !== "GET" && meta.method !== "HEAD";
  if (writes) booksChanged(services.db);
  try {
    return await runOp();
  } finally {
    if (writes) booksChanged(services.db);
  }

  async function runOp(): Promise<OpResult> {
    try {
      const pathname = new URL(meta.url).pathname;
      const cookieFor = (value: string, maxAgeSeconds: number) =>
        `${SESSION_COOKIE_NAME}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${isHttps(meta, services.env.appUrl) ? "; Secure" : ""}`;
      // Better Auth's session cookie: the token signed with its secret.
      const setSessionCookie = (token: string) =>
        headers.push([
          "Set-Cookie",
          cookieFor(
            encodeURIComponent(signSessionToken(token, authSecret(services))),
            Math.floor(SESSION_TTL_MS / 1000),
          ),
        ]);
      const viaBearer = (meta.authorization ?? "").toLowerCase().startsWith("bearer ");

      // Admin ops authenticate with the seed token only; they never look at sessions.
      let session: AuthInfo | null = null;
      if (op.access === "admin") {
        if (!deps.adminToken) return fail(404, "Not found");
        if (!safeEqual(meta.authorization ?? "", `Bearer ${deps.adminToken}`))
          return fail(401, "Unauthorized");
      } else {
        // A Better Auth session (cookie or bearer), a personal access token (`fbos_...`), or on
        // /api/mcp an OAuth access token of a connected app, of an active member. Sliding expiry
        // re-sends the cookie.
        const raw = parseSessionTokenFromHeaders({
          authorization: meta.authorization ?? undefined,
          cookie: meta.cookie ?? undefined,
        });
        const isApiToken = Boolean(raw && raw.startsWith(API_TOKEN_PREFIX));
        const isOAuthToken = Boolean(raw && viaBearer && looksLikeJwt(raw));
        const token =
          raw && !isApiToken && !isOAuthToken ? readSessionToken(raw, authSecret(services)) : raw;
        const apiToken = isApiToken ? getApiToken(services.sqlite, token) : null;
        // OAuth access tokens only work on the MCP endpoint of the host they were issued for
        // (RFC 8707 audience): anywhere else they authenticate nobody.
        const oauth =
          isOAuthToken && raw && pathname === MCP_PATH
            ? await verifyMcpAccessToken(services, originOf(meta.url, meta.forwardedProto), raw)
            : null;
        const found =
          !isApiToken && !isOAuthToken && token ? getSession(services.sqlite, token) : null;
        const userSourceId =
          apiToken?.userSourceId ?? oauth?.userSourceId ?? found?.userSourceId ?? null;
        const member = userSourceId ? getTeamMemberByUserId(services.db, userSourceId) : null;
        const active = member && !INACTIVE_STATUSES.has(member.status) ? member : null;
        session =
          active && token
            ? {
                userSourceId: active.userSourceId,
                member: active,
                token,
                ...(apiToken ? { readOnly: apiToken.readOnly, apiTokenId: apiToken.id } : {}),
                ...(oauth ? { readOnly: oauth.readOnly, oauthGrantId: oauth.clientId } : {}),
              }
            : null;
        if (found?.refreshed && session && !viaBearer) setSessionCookie(session.token);

        if (op.access === "session") {
          if ((!found && !apiToken && !oauth) || !member) {
            if (pathname === MCP_PATH) {
              const limit = durableRateLimit(
                services.sqlite,
                `mcp-unauthenticated-ip:${meta.clientIp}`,
                MCP_UNAUTHENTICATED_LIMIT,
                MCP_UNAUTHENTICATED_WINDOW_MS,
              );
              if (!limit.allowed) {
                const retryAfterSeconds = Math.max(1, Math.ceil(limit.retryAfterMs / 1000));
                return fail(
                  429,
                  `Too many unauthorized MCP requests. Try again in ${retryAfterSeconds} seconds.`,
                  { retryAfterSeconds },
                );
              }
            }
            return fail(401, "unauthorized");
          }
          if (!active)
            return fail(403, `This account is ${member.status.toLowerCase()}.`, {
              status: member.status,
            });
          // Read-only API tokens cannot call mutating REST endpoints.
          // (/api/mcp uses POST for JSON-RPC and enforces readOnly per tool inside the MCP handler.)
          if (
            apiToken?.readOnly &&
            pathname !== "/api/mcp" &&
            (meta.method === "POST" ||
              meta.method === "PUT" ||
              meta.method === "PATCH" ||
              meta.method === "DELETE")
          ) {
            return fail(403, "This API token is read-only");
          }
          const perm = checkApiEndpointPermission(meta.method, pathname, active.permissions);
          if (!perm.allowed) {
            return fail(403, perm.reason || "Access denied for your role", {
              role: active.role,
              requiredModule: perm.requiredModule ?? null,
              requiredCapability: perm.requiredCapability ?? null,
            });
          }
        }
      }

      let status = 200;
      // Portal links in document emails need a base URL when APP_URL isn't configured.
      rememberRequestOrigin(services.db, meta.url);
      // Changes made through an API token or an AI assistant (MCP) are marked as such in the audit
      // log: "Jane Doe (via MCP: Claude)".
      const via = viaLabel(services, session, pathname);
      const opServices: AppServices = via
        ? {
            ...services,
            recordEvent: (type, source, payload) =>
              services.recordEvent(type, source, { ...payload, via }),
          }
        : services;
      const ctx: OpContext = {
        db: services.db,
        sqlite: services.sqlite,
        storage: services.storage,
        env: services.env,
        services: opServices,
        session,
        request: meta,
        databaseSize: () => deps.databaseSize?.() ?? 0,
        setStatus: (s) => {
          status = s;
        },
        appendHeader: (n, v) => headers.push([n, v]),
        startSession: (member) => {
          const { token } = createSession(services.sqlite, member.userSourceId, meta.userAgent);
          touchLastLogin(services.db, member.userSourceId);
          setSessionCookie(token);
          return token;
        },
        setSessionCookie,
        clearSessionCookie: () => headers.push(["Set-Cookie", cookieFor("", 0)]),
      };

      const input = op.input ? op.input.parse(rawInput ?? {}) : undefined;
      const data = await (op.run as (c: OpContext, i: unknown) => unknown)(ctx, input);
      return { ok: true, status, data, headers };
    } catch (err) {
      const mapped = errorToResult(err, services.env.production);
      return fail(mapped.status, mapped.error, mapped.details);
    }
  }
}
