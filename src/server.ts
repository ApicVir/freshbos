/**
 * Worker entry (`entrypoint` in cloudflare.config.ts). TanStack Start serves the app shell and every API route
 * (src/routes/api/**). This module also exports the database Durable Object, which rpc.ts reaches through `exports`.
 */
import handler from "@tanstack/react-start/server-entry";

import { withDocumentHeaders } from "./server/document-headers";

export { FreshbosDatabaseDO } from "./server/runtime/database-do";

export default {
  async fetch(request: Request, ...rest: unknown[]): Promise<Response> {
    const response = await (
      handler.fetch as (req: Request, ...args: unknown[]) => Promise<Response>
    )(request, ...rest);
    return withDocumentHeaders(response);
  },
};
