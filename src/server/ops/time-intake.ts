/**
 * Time from another app (#1017): a time tracker sends everything one person logged on a day, and
 * their time from that app on that day is made to match. Sending a day again is always safe.
 *
 * This module only keeps which entry came from where (time_intake_links). The entries themselves go
 * through the same create, update and delete as everyone's, so permissions, billed time, history
 * and webhooks work as they do for time logged by hand. See docs/time-intake.md.
 */
import { eq } from "drizzle-orm";
import { z } from "zod";
import type { SqliteDatabase } from "../../db/d1-adapter";
import { invoices, timeEntries } from "../../db/schema";
import { isRealIsoDay } from "../../shared/iso-date";
import { oneAtATime } from "../payments/charge-lock";
import { isRetainerTime, lockedRetainerExcessInvoice } from "../repositories/retainer-usage";
import { isOwnTimeEntry } from "../services/record-scope";
import { createResource, remove, update } from "./domain-resources";
import { scopeOf } from "./record-scope";
import { defineOp, OpError } from "./types";
import type { OpContext } from "./types";

const Id = z.string().trim().min(1).max(200);

export const TimeIntakeInput = z.object({
  source: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/, "Use a short name such as acme-timer"),
  day: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "The day must be YYYY-MM-DD")
    .refine(isRealIsoDay, "That day doesn't exist"),
  entries: z
    .array(
      // Strict: a misspelled `billable` must not bill time that isn't.
      z.strictObject({
        externalId: Id,
        startedAt: z.string().trim().min(1).max(40),
        duration: z.number().int().positive(),
        note: z.string().max(10_000).optional(),
        billable: z.boolean().optional(),
        projectSourceId: Id.nullable().optional(),
        clientSourceId: Id.nullable().optional(),
        serviceSourceId: Id.nullable().optional(),
      }),
    )
    .max(500)
    .refine(
      (entries) => new Set(entries.map((e) => e.externalId)).size === entries.length,
      "Each externalId can be in a day once",
    ),
});

type Outcome = {
  status: "added" | "changed" | "unchanged" | "removed" | "deleted_here" | "refused";
  timeEntrySourceId?: string;
  error?: string;
};
type Link = { external_id: string; day: string; time_entry_source_id: string; sent_json: string };

/** What one person has from `source` between two days, both included: each entry and its day. */
export function linkedEntries(
  sqlite: SqliteDatabase,
  user: string,
  source: string,
  first: string,
  last: string,
): Array<{ externalId: string; day: string }> {
  return sqlite
    .prepare(
      `SELECT external_id AS externalId, day FROM time_intake_links
       WHERE user_source_id = ? AND source = ? AND day BETWEEN ? AND ?`,
    )
    .all(user, source, first, last) as Array<{ externalId: string; day: string }>;
}

/** One entry BosBooks won't take (billed, archived project, ...) doesn't stop the rest of the day. */
async function orRefused(link: Link | undefined, fn: () => Promise<Outcome>): Promise<Outcome> {
  try {
    return await fn();
  } catch (err) {
    // A delete refuses with the repository's own error, which has a status but is not an OpError.
    const { status, message } = err as { status?: unknown; message: string };
    if (typeof status !== "number" || status >= 500) throw err;
    return { status: "refused", timeEntrySourceId: link?.time_entry_source_id, error: message };
  }
}

export const timeIntake = {
  /** `gone`: the only entries to remove. Without it, all the day had that `entries` leaves out. */
  run: (
    ctx: OpContext,
    { source, day, entries }: z.infer<typeof TimeIntakeInput>,
    gone?: ReadonlySet<string>,
  ) => {
    const user = ctx.session!.userSourceId;
    const { sqlite } = ctx;
    const linkOf = sqlite.prepare(
      "SELECT * FROM time_intake_links WHERE user_source_id = ? AND source = ? AND external_id = ?",
    );
    const saveLink = sqlite.prepare(
      `INSERT OR REPLACE INTO time_intake_links
         (user_source_id, source, external_id, day, time_entry_source_id, sent_json)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    const forget = sqlite.prepare(
      "DELETE FROM time_intake_links WHERE user_source_id = ? AND source = ? AND external_id = ?",
    );
    const entryOf = (sourceId: string) =>
      ctx.db.select().from(timeEntries).where(eq(timeEntries.sourceId, sourceId)).get();
    type Entry = NonNullable<ReturnType<typeof entryOf>>;
    const assertOwn = (entry: Entry) => {
      if (!isOwnTimeEntry(scopeOf(ctx), entry))
        throw new OpError(409, "This time now belongs to another team member.");
    };
    /** Stricter than an edit by hand, which may still change the note of billed time. */
    const assertUnbilled = (entry: Entry) => {
      const invoiceId = entry.invoiceSourceId ?? lockedRetainerExcessInvoice(ctx.db, entry);
      // Time on a retainer is marked billed as it's logged, and stays editable until then.
      if (!entry.billed || (!invoiceId && isRetainerTime(entry))) return;
      const invoice =
        invoiceId &&
        ctx.db
          .select({ number: invoices.invoiceNumber })
          .from(invoices)
          .where(eq(invoices.sourceId, invoiceId))
          .get();
      throw new OpError(
        409,
        invoice
          ? `This time is billed on invoice ${invoice.number || invoiceId}, so it can't change. Remove it from the invoice (or delete the invoice) first.`
          : "This time is marked billed, so it can't change. Mark it unbilled first.",
      );
    };

    const put = async (
      externalId: string,
      body: Record<string, unknown>,
      link: Link | undefined,
    ): Promise<Outcome> => {
      const sent = JSON.stringify(body);
      if (!link) {
        let sourceId = "";
        await createResource(ctx, { resource: "timeEntries", body }, (saved) => {
          // In the entry's own transaction: one is never saved without the other.
          ({ sourceId } = saved as { sourceId: string });
          saveLink.run(user, source, externalId, day, sourceId, sent);
        });
        return { status: "added", timeEntrySourceId: sourceId };
      }
      const sourceId = link.time_entry_source_id;
      const entry = entryOf(sourceId);
      // Deleted in BosBooks by someone: the app doesn't bring it back.
      if (!entry) return { status: "deleted_here" };
      const changed = link.sent_json !== sent;
      if (changed) {
        assertOwn(entry);
        assertUnbilled(entry);
        await update.run(ctx, { resource: "timeEntries", sourceId, body });
      }
      // After the entry: if this fails, the next send makes the same change again.
      if (changed || link.day !== day) saveLink.run(user, source, externalId, day, sourceId, sent);
      return { status: changed ? "changed" : "unchanged", timeEntrySourceId: sourceId };
    };

    const takeOut = async (link: Link): Promise<Outcome> => {
      const sourceId = link.time_entry_source_id;
      const entry = entryOf(sourceId);
      if (entry) {
        assertOwn(entry);
        await remove.run(ctx, { resource: "timeEntries", sourceId });
      }
      forget.run(user, source, link.external_id);
      return { status: "removed", timeEntrySourceId: sourceId };
    };

    return oneAtATime(ctx.db, `time-intake:${user}:${source}`, async () => {
      const data: Array<Outcome & { externalId: string }> = [];
      for (const { externalId, ...body } of entries) {
        const link = linkOf.get(user, source, externalId) as Link | undefined;
        data.push({ externalId, ...(await orRefused(link, () => put(externalId, body, link))) });
      }
      const sent = new Set(entries.map((e) => e.externalId));
      const before = sqlite
        .prepare(
          "SELECT * FROM time_intake_links WHERE user_source_id = ? AND source = ? AND day = ?",
        )
        .all(user, source, day) as Link[];
      for (const link of before.filter(({ external_id: id }) => gone?.has(id) ?? !sent.has(id)))
        data.push({
          externalId: link.external_id,
          ...(await orRefused(link, () => takeOut(link))),
        });
      ctx.setStatus(200);
      return { ok: true as const, data };
    });
  },
};

/** PUT /api/time-intake/:source/:day: `{ entries: [{ externalId, startedAt, duration, ... }] }`. */
export const putDay = defineOp({
  access: "session",
  input: TimeIntakeInput,
  run: timeIntake.run,
});
