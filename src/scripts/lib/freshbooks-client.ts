import crypto from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import type { AppConfig } from "./config";
import type { EndpointDefinition, FreshBooksBase } from "../../shared/types";

type FetchOptions = {
  endpoint?: EndpointDefinition;
  path: string;
  query?: Record<string, string | number | boolean | Array<string | number | boolean> | undefined>;
  method?: "GET" | "POST" | "PUT" | "DELETE";
  body?: unknown;
};

export type FreshBooksPage = {
  data: unknown[];
  raw: unknown;
  page: number;
  pages: number;
  total: number;
  perPage: number;
};

const apiBase = "https://api.freshbooks.com";

const MAX_ATTEMPTS = 6;
const REQUEST_TIMEOUT_MS = 60_000;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Minimal FreshBooks API client for the CLI export. Retries 429/5xx and network
 * errors with exponential backoff (respecting Retry-After), times out stalled
 * requests, and refreshes an expired access token once (using the refresh token
 * in FRESHBOOKS_TOKEN_PATH and the client id/secret) so long exports survive the
 * 12-hour token lifetime.
 */
export class FreshBooksClient {
  private accessToken: string;
  private refreshed = false;

  constructor(private readonly config: AppConfig & { freshBooksAccessToken: string }) {
    this.accessToken = config.freshBooksAccessToken;
  }

  async requestJson<T = unknown>({ endpoint, path, query, method = "GET", body }: FetchOptions): Promise<T> {
    const url = this.buildUrl(endpoint?.base ?? "accounting", path, query);

    let lastError: unknown;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
      let response: Response;
      try {
        const headers: Record<string, string> = { Authorization: `Bearer ${this.accessToken}` };
        if (body) headers["Content-Type"] = "application/json";
        response = await fetch(url, {
          method,
          headers,
          body: body ? JSON.stringify(body) : undefined,
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
      } catch (error) {
        lastError = error;
        await sleep(backoffMs(attempt));
        continue;
      }

      if (response.status === 401 && !this.refreshed && (await this.refreshAccessToken())) {
        continue;
      }

      if (response.status === 429 || response.status >= 500) {
        const text = await response.text().catch(() => "");
        lastError = new Error(`FreshBooks ${method} ${url} failed: ${response.status} ${response.statusText}\n${text}`);
        const retryAfter = Number(response.headers.get("retry-after"));
        await sleep(Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : backoffMs(attempt));
        continue;
      }

      const text = await response.text();
      if (!response.ok) {
        throw new Error(`FreshBooks ${method} ${url} failed: ${response.status} ${response.statusText}\n${text}`);
      }
      return text ? (JSON.parse(text) as T) : ({} as T);
    }

    throw lastError instanceof Error ? lastError : new Error(`FreshBooks ${method} ${url} failed`);
  }

  /** Exchange the saved refresh token for a new access token and save it. */
  private async refreshAccessToken(): Promise<boolean> {
    this.refreshed = true;
    const { freshBooksClientId: clientId, freshBooksClientSecret: clientSecret, freshBooksTokenPath: tokenPath } =
      this.config;
    if (!clientId || !clientSecret) return false;

    let saved: { refresh_token?: string } = {};
    try {
      saved = JSON.parse(await readFile(tokenPath, "utf8")) as { refresh_token?: string };
    } catch {
      return false;
    }
    if (!saved.refresh_token) return false;

    const response = await fetch("https://api.freshbooks.com/auth/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        grant_type: "refresh_token",
        client_id: clientId,
        client_secret: clientSecret,
        refresh_token: saved.refresh_token,
        redirect_uri: this.config.freshBooksRedirectUri,
      }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) return false;
    const token = (await response.json()) as { access_token?: string };
    if (!token.access_token) return false;

    this.accessToken = token.access_token;
    this.refreshed = false;
    await writeFile(tokenPath, `${JSON.stringify(token, null, 2)}\n`, { mode: 0o600 });
    console.log("Refreshed the FreshBooks access token.");
    return true;
  }

  async fetchPage(endpoint: EndpointDefinition, page = 1, perPage = 100): Promise<FreshBooksPage> {
    return this.fetchPageWithOptions(endpoint, page, perPage, true);
  }

  async fetchPageWithoutIncludes(endpoint: EndpointDefinition, page = 1, perPage = 100): Promise<FreshBooksPage> {
    return this.fetchPageWithOptions(endpoint, page, perPage, false);
  }

  private async fetchPageWithOptions(endpoint: EndpointDefinition, page: number, perPage: number, withIncludes: boolean): Promise<FreshBooksPage> {
    const query: Record<string, string | number | boolean | Array<string | number | boolean>> = {};

    if (endpoint.supportsPagination) {
      query.page = page;
      query.per_page = Math.min(perPage, 100);
    }

    for (const include of withIncludes ? (endpoint.includes ?? []) : []) {
      query["include[]"] = [...normalizeArray(query["include[]"]), include];
    }

    const raw = await this.requestJson({ endpoint, path: endpoint.path, query });
    const result = unwrapResult(raw);
    const collection = endpoint.collectionKey ? getNested(result, endpoint.collectionKey) : undefined;
    const data = Array.isArray(collection) ? collection : endpoint.collectionKey ? [] : [result].filter(Boolean);
    const pagination = getPagination(result);

    return {
      data,
      raw,
      page: pagination.page ?? page,
      pages: pagination.pages ?? 1,
      total: pagination.total ?? data.length,
      perPage: pagination.perPage ?? data.length,
    };
  }

  buildUrl(base: FreshBooksBase, resourcePath: string, query: FetchOptions["query"] = {}): string {
    const prefix = getBasePath(base, this.config);
    const url = new URL(`${apiBase}${prefix}${resourcePath}`);

    for (const [key, value] of Object.entries(query)) {
      if (value === undefined) continue;
      for (const item of normalizeArray(value)) {
        url.searchParams.append(key, String(item));
      }
    }

    return url.toString();
  }
}

function backoffMs(attempt: number): number {
  return Math.min(60_000, 1000 * 2 ** (attempt - 1)) + Math.floor(Math.random() * 500);
}

export function createChecksum(value: unknown): string {
  return crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function getBasePath(base: FreshBooksBase, config: AppConfig): string {
  switch (base) {
    case "accounting":
      if (!config.freshBooksAccountId) throw new Error("FreshBooks account id is required.");
      return `/accounting/account/${config.freshBooksAccountId}`;
    case "accountingBusiness":
      if (!config.freshBooksBusinessUuid) throw new Error("FreshBooks business UUID is required.");
      return `/accounting/businesses/${config.freshBooksBusinessUuid}`;
    case "projects":
      if (!config.freshBooksBusinessId) throw new Error("FreshBooks business id is required for projects.");
      return `/projects/business/${config.freshBooksBusinessId}`;
    case "timetracking":
      if (!config.freshBooksBusinessId) throw new Error("FreshBooks business id is required for time tracking.");
      return `/timetracking/business/${config.freshBooksBusinessId}`;
    case "events":
      if (!config.freshBooksAccountId) throw new Error("FreshBooks account id is required.");
      return `/events/account/${config.freshBooksAccountId}`;
    case "payments":
      if (!config.freshBooksAccountId) throw new Error("FreshBooks account id is required.");
      return `/payments/account/${config.freshBooksAccountId}`;
    case "comments":
      if (!config.freshBooksBusinessId) throw new Error("FreshBooks business id is required for services.");
      return `/comments/business/${config.freshBooksBusinessId}`;
    case "auth":
      return "";
  }
}

function unwrapResult(raw: unknown): unknown {
  if (!isRecord(raw)) return raw;
  const response = raw.response;
  if (isRecord(response) && "result" in response) return response.result;
  return raw;
}

function getNested(value: unknown, key: string): unknown {
  if (!isRecord(value)) return undefined;
  if (key in value) return value[key];

  for (const child of Object.values(value)) {
    const found = getNested(child, key);
    if (found !== undefined) return found;
  }

  return undefined;
}

function getPagination(value: unknown): { page?: number; pages?: number; total?: number; perPage?: number } {
  if (!isRecord(value)) return {};
  const pages = isRecord(value.pages) ? value.pages : isRecord(value.meta) ? value.meta : value;

  return {
    page: toNumber(pages.page),
    pages: toNumber(pages.pages),
    total: toNumber(pages.total),
    perPage: toNumber(pages.per_page ?? pages.size),
  };
}

function normalizeArray<T>(value: T | T[] | undefined): T[] {
  if (value === undefined) return [];
  return Array.isArray(value) ? value : [value];
}

function toNumber(value: unknown): number | undefined {
  if (typeof value === "number") return value;
  if (typeof value === "string" && value.trim()) return Number(value);
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
