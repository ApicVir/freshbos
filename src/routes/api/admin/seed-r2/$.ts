import { createFileRoute } from "@tanstack/react-router";
import { env } from "cloudflare:workers";
import { inferMediaType } from "../../../../server/app-helpers";
import { MAX_UPLOAD_BYTES } from "../../../../server/file-storage";
import { ApiError, apiHandlers, jsonResponse, requireAdminToken } from "../../../../server/rpc";

/**
 * PUT /api/admin/seed-r2/<key>: uploads one file into the FILES R2 bucket (used by
 * `npm run cf:export-seed`). Talks to R2 directly; the database Durable Object isn't involved.
 * Needs the ADMIN_SEED_TOKEN bearer token.
 */
export const Route = createFileRoute("/api/admin/seed-r2/$")({
  server: {
    handlers: apiHandlers({
      PUT: async ({ request, params }) => {
        requireAdminToken(request);
        if (!env.FILES) throw new ApiError(500, "The FILES R2 bucket binding is not configured");
        const key = decodeURIComponent(params._splat ?? "");
        if (!key || key.includes("..") || key.startsWith("/")) throw new ApiError(400, "Invalid key");
        const bytes = await request.arrayBuffer();
        if (bytes.byteLength > MAX_UPLOAD_BYTES * 5) throw new ApiError(413, "File is too large");
        const contentType = request.headers.get("content-type") || inferMediaType(key);
        await env.FILES.put(key, bytes, { httpMetadata: { contentType, cacheControl: "private, max-age=300" } });
        return jsonResponse({ ok: true, key, byteLength: bytes.byteLength, contentType });
      },
    }),
  },
});
