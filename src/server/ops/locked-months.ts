/** Locked months whose figures changed anyway (src/server/repositories/locked-months.ts). */
import { z } from "zod";
import { describeEventPayload } from "../../shared/audit-changes";
import type { AuditFieldChange } from "../../shared/audit-changes";
import { keepChangedMonths, lockedMonthChanges } from "../repositories/locked-months";
import { booksCached } from "../repositories/request-cache";
import { inTransaction } from "../repositories/resources";
import { requirePermission, sessionOf } from "./domain-shared";
import { clientFilterOf } from "./record-scope";
import { defineOp, OpError } from "./types";
import type { OpContext } from "./types";

function requireAllClients(ctx: OpContext): void {
  if (clientFilterOf(ctx))
    throw new OpError(403, "This covers every client, and your client access is limited");
}

export const changes = defineOp({
  access: "session",
  input: z.object({}),
  run: (ctx) => {
    requireAllClients(ctx);
    const load = () => {
      const { changes: data, version } = lockedMonthChanges(ctx.db);
      return { data, version };
    };
    return booksCached(ctx.db, "locked-months", load, ({ data }) => data.length <= 24);
  },
});

export const KeepInput = z.object({ version: z.string() });

export const keep = defineOp({
  access: "session",
  input: KeepInput,
  run: (ctx, { version }) => {
    requirePermission(ctx, "PUT", "/api/settings/accounting");
    requireAllClients(ctx);
    // The old figures are replaced and written to the Audit Log together, or neither.
    inTransaction(ctx.db, () => {
      const kept = keepChangedMonths(ctx.db, version);
      if (!kept)
        throw new OpError(409, "The figures changed again. Check them once more, then keep them.");
      const event = (lines: AuditFieldChange[]) => ({
        userSourceId: sessionOf(ctx).userSourceId,
        section: "accounting",
        changes: lines,
      });
      // As many figures in one event as the Audit Log shows in full: it cuts a long one off.
      const events: AuditFieldChange[][] = [];
      for (const { month, currency, figures } of kept)
        for (const { label, before, after } of figures) {
          const line = {
            field: `${month} ${label.slice(0, 200)}`,
            from: `${before} ${currency}`,
            to: `${after} ${currency}`,
          };
          const last = events.at(-1);
          if (last && !describeEventPayload(event([...last, line])).endsWith("…")) last.push(line);
          else events.push([line]);
        }
      for (const lines of events)
        ctx.services.recordEvent("settings.accounting.update", "settings-api", event(lines));
    });
    return { ok: true as const };
  },
});
