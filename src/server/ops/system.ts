import { defineOp, OpError } from "./types";

/** GET /api/health. Never returns secrets, paths or counts. */
export const health = defineOp({
  access: "public",
  run: () => ({ ok: true as const, runtime: "worker" as const }),
});

/**
 * Unknown /api paths (src/routes/api/$.ts). Runs the session and RBAC checks first, so a caller
 * without a session gets 401 as on every other private path, and a signed-in one gets 404.
 */
export const notFound = defineOp({
  access: "session",
  run: () => {
    throw new OpError(404, "Not found");
  },
});
