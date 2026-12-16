import { createFileRoute } from "@tanstack/react-router";
import { apiHandlers, callOp } from "../../../../server/rpc";

const IMPORT_PAGE = "/settings/import";

/**
 * The OAuth redirect URI registered in the FreshBooks app. FreshBooks sends the browser here with
 * `code` and `state`; the op checks the state, exchanges the code and discovers the businesses. The
 * browser always ends up back on the import page, with the outcome in the query string.
 */
export const Route = createFileRoute("/api/import/freshbooks/callback")({
  server: {
    handlers: apiHandlers({
      GET: async ({ request }) => {
        const params = new URL(request.url).searchParams;
        const pick = (name: string) => params.get(name)?.slice(0, 2000) || undefined;
        const result = await callOp(request, "import.freshbooks.callback", {
          code: pick("code"),
          state: pick("state"),
          error: pick("error"),
          error_description: pick("error_description"),
        });
        const target = new URL(IMPORT_PAGE, request.url);
        if (result.ok) target.searchParams.set("connected", "1");
        else target.searchParams.set("error", result.status === 401 ? "Sign in to Freshbos, then connect FreshBooks again." : result.error);
        const headers = new Headers({ Location: `${target.pathname}${target.search}` });
        for (const [name, value] of result.headers) headers.append(name, value);
        return new Response(null, { status: 303, headers });
      },
    }),
  },
});
