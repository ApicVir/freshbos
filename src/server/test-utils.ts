/** Helpers for running the API in-process against an in-memory SQLite database (tests only). */
import { createDatabase, WORKER_SCHEMA_DDL } from "../db/client";
import { createServices, prepareDatabase, type RuntimeEnv } from "./app-context";
import type { FileStorage } from "./file-storage";
import { configureSecretKey } from "./security/secret-box";
import { configureEmailRuntime } from "./services/email-service";
import { startFetch } from "./start-test-harness";

export function createMemoryStorage(): FileStorage & { objects: Map<string, Uint8Array> } {
  const objects = new Map<string, Uint8Array>();
  return {
    objects,
    async put(key, bytes) {
      objects.set(key, bytes);
    },
    async get(key) {
      const b = objects.get(key);
      return b ? { body: b, size: b.byteLength } : null;
    },
    async delete(key) {
      objects.delete(key);
    },
  };
}

/**
 * The API as the Worker serves it: every request goes through the TanStack Start route handlers
 * (src/routes/api/**) and the ops, run in-process (see ./start-test-harness.ts), with the same
 * startup steps as the Durable Object constructor (src/server/runtime/database-do.ts).
 */
export function createTestApp(envOverrides: Partial<RuntimeEnv> = {}, options: { adminToken?: string | null } = {}) {
  const database = createDatabase(":memory:");
  database.sqlite.exec(WORKER_SCHEMA_DDL);
  const storage = createMemoryStorage();
  const env: RuntimeEnv = {
    runtime: "worker",
    appUrl: "https://books.example.com",
    production: true,
    allowedOrigins: [],
    stripeSecretKey: null,
    stripeWebhookSecret: null,
    ...envOverrides,
  };
  const deps = { db: database.db, sqlite: database.sqlite, storage, env };
  configureEmailRuntime({ runtime: env.runtime, env: env.vars });
  if (env.vars && typeof env.vars.SETTINGS_ENCRYPTION_KEY === "string") configureSecretKey(env.vars.SETTINGS_ENCRYPTION_KEY);
  prepareDatabase(deps);
  const services = createServices(deps);
  const vars: Record<string, string> = { ...(env.production ? {} : { ENVIRONMENT: "development" }) };
  if (env.appUrl) vars.APP_URL = env.appUrl;
  if (env.allowedOrigins.length) vars.ALLOWED_ORIGINS = env.allowedOrigins.join(",");
  const backend = { services, adminToken: options.adminToken ?? null, vars };
  /** `app.request(url, init)` for raw requests (non-JSON bodies, binary responses). */
  const app = { request: (url: string, init?: RequestInit) => startFetch(backend, new Request(url, init)) };

  let cookie = "";
  async function request(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
    const res = await startFetch(
      backend,
      new Request(`https://books.example.com${path}`, {
        method,
        headers: {
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
          ...(cookie ? { Cookie: cookie } : {}),
          ...headers,
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      }),
    );
    const setCookie = res.headers.get("set-cookie");
    if (setCookie) {
      const m = setCookie.match(/freshbos_session=([^;]*)/);
      if (m) cookie = m[1] ? `freshbos_session=${m[1]}` : "";
    }
    const json = (await res.json().catch(() => ({}))) as any;
    return { status: res.status, json, headers: res.headers };
  }

  return {
    app,
    ...database,
    storage,
    request,
    setCookie(value: string) {
      cookie = value;
    },
    getCookie() {
      return cookie;
    },
    close() {
      database.sqlite.close();
    },
  };
}

export const TEST_OWNER = {
  firstName: "Jane",
  lastName: "Doe",
  email: "jane@example.com",
  password: "correct-horse-battery",
};

export const TEST_BUSINESS = {
  name: "Acme Inc.",
  country: "US",
  currency: "USD",
  timezone: "America/New_York",
};
