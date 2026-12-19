/**
 * Worker entry (`entrypoint` in cloudflare.config.ts). TanStack Start serves the app shell and every API route
 * (src/routes/api/**). This module also exports the database Durable Object, which rpc.ts reaches through `exports`,
 * and handles receipts emailed in through Cloudflare Email Routing (docs/receipts.md).
 *
 * Both are wrapped with Sentry only when the operator set SENTRY_DSN (src/server/observability/sentry.ts).
 */
import handler from "@tanstack/react-start/server-entry";
import { env } from "cloudflare:workers";

import { withDocumentHeaders } from "./server/document-headers";
import { handleWellKnown } from "./server/auth/forward";
import { instrumentDurableObject, withErrorTracking } from "./server/observability/sentry";
import { withErrorTrackingMeta } from "./server/observability/browser-config";
import { handleReceiptEmail } from "./server/receipts/email-handler";
import type { IncomingEmail } from "./server/receipts/email-handler";
import { databaseStub } from "./server/rpc";
import { FreshbosDatabaseDO as DatabaseDO } from "./server/runtime/database-do";

const workerEnv = env as unknown as Record<string, unknown>;

export const FreshbosDatabaseDO = instrumentDurableObject(workerEnv, DatabaseDO);

export default withErrorTracking(workerEnv, {
  async fetch(request: Request, ...rest: unknown[]): Promise<Response> {
    // OAuth discovery for the MCP endpoint lives at the site root, outside the /api routes.
    const wellKnown = handleWellKnown(request);
    if (wellKnown) return wellKnown;
    const response = await (
      handler.fetch as (req: Request, ...args: unknown[]) => Promise<Response>
    )(request, ...rest);
    return withErrorTrackingMeta(withDocumentHeaders(response, request), workerEnv);
  },

  /** Cloudflare Email Routing: a receipt sent to the inbox address becomes a draft expense. */
  async email(message: IncomingEmail, env: Cloudflare.Env): Promise<void> {
    await handleReceiptEmail(message, {
      deliver: (email) => databaseStub().receiveReceiptEmail(email),
      inboxAddress: env.RECEIPTS_EMAIL ?? null,
      // `cf dev` simulates incoming mail without Email Routing's Authentication-Results header.
      skipDmarc: env.ENVIRONMENT === "development",
    });
  },
});
