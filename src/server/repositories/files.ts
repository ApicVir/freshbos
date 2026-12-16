import { and, eq } from "drizzle-orm";
import type { DatabaseClient } from "../../db/client";
import { bills, clients, estimates, expenseAttachments, expenses, fileLinks, files, invoices, projects } from "../../db/schema";

/** Entity types an uploaded file can be attached to. */
export const FILE_ENTITY_TYPES = ["expense", "invoice", "estimate", "client", "bill", "business", "logo", "project"] as const;
export type FileEntityType = (typeof FILE_ENTITY_TYPES)[number];

export function isFileEntityType(value: string): value is FileEntityType {
  return (FILE_ENTITY_TYPES as readonly string[]).includes(value);
}

/** Normalizes a link relation name ("receipt", "attachment", ...). */
export function cleanRelation(relation: string | null | undefined): string {
  return String(relation ?? "").replace(/[^a-z0-9_-]/gi, "").slice(0, 40) || "attachment";
}

/** True when the entity exists (entity types without a table of their own always pass). */
export function fileEntityExists(db: DatabaseClient, entityType: FileEntityType, entitySourceId: string): boolean {
  const table =
    entityType === "expense"
      ? expenses
      : entityType === "invoice"
        ? invoices
        : entityType === "estimate"
          ? estimates
          : entityType === "client"
            ? clients
            : entityType === "bill"
              ? bills
              : entityType === "project"
                ? projects
                : null;
  if (!table) return true;
  return Boolean(db.select({ id: table.id }).from(table).where(eq(table.sourceId, entitySourceId)).get());
}

/**
 * Links a stored file to an entity. For expenses it also records the receipt attachment and
 * flags the expense as having a receipt. Linking the same file to the same entity twice is a no-op.
 */
export function linkFileToEntity(
  db: DatabaseClient,
  input: { fileSourceId: string; entityType: FileEntityType; entitySourceId: string; relation?: string | null },
): { created: boolean } {
  const file = db.select().from(files).where(eq(files.sourceId, input.fileSourceId)).get();
  if (!file) throw Object.assign(new Error("File not found"), { status: 404 });
  const relation = cleanRelation(input.relation);
  const existing = db
    .select({ id: fileLinks.id })
    .from(fileLinks)
    .where(
      and(
        eq(fileLinks.fileSourceId, input.fileSourceId),
        eq(fileLinks.entityType, input.entityType),
        eq(fileLinks.entitySourceId, input.entitySourceId),
      ),
    )
    .get();
  if (existing) return { created: false };

  db.insert(fileLinks)
    .values({ fileSourceId: input.fileSourceId, entityType: input.entityType, entitySourceId: input.entitySourceId, relation })
    .run();
  if (input.entityType === "expense") {
    const id = crypto.randomUUID();
    db.insert(expenseAttachments)
      .values({
        sourceId: id,
        expenseSourceId: input.entitySourceId,
        jwt: null,
        mediaType: file.mediaType,
        fileSourceId: input.fileSourceId,
        rawJson: { id, media_type: file.mediaType, jwt: null, localPath: file.localPath },
      })
      .run();
    db.update(expenses)
      .set({ hasReceipt: true, updatedAt: new Date().toISOString() })
      .where(eq(expenses.sourceId, input.entitySourceId))
      .run();
  }
  return { created: true };
}
