import { createFileRoute } from "@tanstack/react-router";
import { MCP_PROTOCOL_VERSION } from "../../server/mcp/server";
import { ApiError, apiHandlers, callOp, jsonResponse, readJson } from "../../server/rpc";

/**
 * POST /api/mcp — Freshbos MCP (Model Context Protocol) Streamable HTTP endpoint.
 *
 * Authenticates via `Authorization: Bearer <fbos_...>` (personal access token) or a Freshbos
 * session cookie/bearer token, and dispatches JSON-RPC 2.0 messages inside the Durable Object.
 */
export const Route = createFileRoute("/api/mcp")({
  server: {
    handlers: apiHandlers({
      POST: async ({ request }) => {
        let payload: unknown;
        try {
          payload = await readJson(request);
        } catch (err) {
          if (err instanceof ApiError && err.status === 400) {
            return jsonResponse(
              {
                jsonrpc: "2.0",
                id: null,
                error: { code: -32700, message: "Parse error: request body must be valid JSON" },
              },
              { status: 400 },
            );
          }
          throw err;
        }

        const result = await callOp(request, "mcp.handle", { payload });
        const headers = new Headers();
        for (const [name, value] of result.headers) headers.append(name, value);
        headers.set("MCP-Protocol-Version", MCP_PROTOCOL_VERSION);

        if (!result.ok) {
          if (result.status === 401) {
            headers.set("WWW-Authenticate", 'Bearer realm="freshbos"');
          }
          return jsonResponse(
            { ...(result.details ?? {}), ok: false, error: result.error },
            { status: result.status, headers },
          );
        }

        if (result.data.kind === "accepted") {
          return new Response(null, { status: 202, headers });
        }
        return jsonResponse(result.data.body, { status: 200, headers });
      },
    }),
  },
});
