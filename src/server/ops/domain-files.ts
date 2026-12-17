/** Files and uploads: /api/files, /api/files/upload, /api/files/:sourceId[/content|/links]. */
import { eq } from "drizzle-orm";
import { z } from "zod";
import { files } from "../../db/schema";
import {
  ALLOWED_UPLOAD_TYPES,
  MAX_UPLOAD_BYTES,
  safeFilename,
  sniffMediaType,
} from "../file-storage";
import {
  cleanRelation,
  deleteFileRecord,
  fileEntityExists,
  isFileEntityType,
  linkFileToEntity,
} from "../repositories/files";
import { asClientError, PathId, stringOrNull } from "./domain-shared";
import { defineOp, OpError } from "./types";
import type { OpContext } from "./types";

export const TOO_LARGE_ERROR = "File is too large (max 10 MB)";

function inferMediaType(filename: string): string {
  const ext = (filename.match(/\.[a-z0-9]+$/i)?.[0] ?? "").toLowerCase();
  if (ext === ".pdf") return "application/pdf";
  if (ext === ".png") return "image/png";
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  if (ext === ".gif") return "image/gif";
  if (ext === ".webp") return "image/webp";
  if (ext === ".heic") return "image/heic";
  return "application/octet-stream";
}

/**
 * Stores bytes whose type was already sniffed (an allowed upload type) in file storage and adds the
 * `files` row. Returns the new file's source ID. Used by uploads and by receipts emailed in.
 */
export async function storeFile(
  deps: { db: OpContext["db"]; storage: OpContext["storage"] },
  input: {
    bytes: Uint8Array;
    filename: string;
    mediaType: string;
    rawJson?: Record<string, unknown>;
  },
): Promise<string> {
  const { db, storage } = deps;
  const id = crypto.randomUUID();
  const safeName = safeFilename(input.filename);
  const key = `uploads/${id}${ALLOWED_UPLOAD_TYPES[input.mediaType] ?? ""}`;
  await storage.put(key, input.bytes, input.mediaType);
  const digest = await crypto.subtle.digest("SHA-256", input.bytes as unknown as ArrayBuffer);
  const sha256 = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join(
    "",
  );
  const fileSourceId = `local-file:${id}`;
  const now = new Date().toISOString();
  db.insert(files)
    .values({
      sourceId: fileSourceId,
      originalFilename: safeName,
      sourceFilename: safeName,
      mediaType: input.mediaType,
      localPath: key,
      byteLength: input.bytes.byteLength,
      sha256,
      storageStatus: "stored",
      downloadedAt: now,
      rawJson: { uploadedAt: now, ...input.rawJson },
    })
    .run();
  return fileSourceId;
}

export const list = defineOp({
  access: "session",
  run: ({ sqlite }) => ({
    data: sqlite
      .prepare(
        `SELECT f.*, fl.entity_type, fl.entity_source_id, fl.relation
         FROM files f
         LEFT JOIN file_links fl ON fl.file_source_id = f.source_id
         ORDER BY f.storage_status, f.original_filename, f.source_id`,
      )
      .all(),
  }),
});

/** An upload, already read from the multipart form or the JSON (base64) body by the route. */
export const UploadInput = z.object({
  filename: z.string().max(500),
  bytes: z.instanceof(Uint8Array),
  entityType: z.string().max(40),
  entitySourceId: z.string().max(300).nullable(),
  relation: z.string().max(100),
});

export const upload = defineOp({
  access: "session",
  input: UploadInput,
  run: async (ctx, input) => {
    const { db } = ctx;
    const { bytes, entityType, entitySourceId } = input;
    if (bytes.byteLength === 0) throw new OpError(400, "No file payload provided");
    if (bytes.byteLength > MAX_UPLOAD_BYTES) throw new OpError(413, TOO_LARGE_ERROR);

    // Trust the bytes, not the client's declared type.
    const mediaType = sniffMediaType(bytes);
    if (!mediaType)
      throw new OpError(
        415,
        "Unsupported file type. Upload a PDF, PNG, JPEG, GIF, WebP or HEIC file.",
      );
    if (!isFileEntityType(entityType)) throw new OpError(400, "Unknown entityType");
    const relation = cleanRelation(input.relation);
    if (entitySourceId && !fileEntityExists(db, entityType, entitySourceId))
      throw new OpError(404, `${entityType} not found`);

    const fileSourceId = await storeFile(ctx, {
      bytes,
      filename: input.filename,
      mediaType,
      rawJson: { origin: "upload", entityType, entitySourceId },
    });
    if (entitySourceId)
      linkFileToEntity(db, { fileSourceId, entityType, entitySourceId, relation });

    ctx.services.recordEvent("files.upload", "domain-api", {
      fileSourceId,
      entityType,
      entitySourceId,
    });
    ctx.setStatus(201);
    return {
      ok: true as const,
      data: db.select().from(files).where(eq(files.sourceId, fileSourceId)).get(),
    };
  },
});

export const FileRefInput = z.object({ sourceId: PathId });

async function readAll(body: Uint8Array | ReadableStream): Promise<Uint8Array> {
  if (body instanceof Uint8Array) return body;
  return new Uint8Array(await new Response(body).arrayBuffer());
}

/**
 * The stored bytes of a file (or of an expense's first attachment, by attachment or expense ID),
 * with the media type and name to serve it with. The route sends it with `fileResponseHeaders`.
 */
export const content = defineOp({
  access: "session",
  input: FileRefInput,
  run: async ({ sqlite, storage }, { sourceId }) => {
    let fileRow = sqlite.prepare("SELECT * FROM files WHERE source_id = ?").get(sourceId) as
      | Record<string, unknown>
      | undefined;
    if (!fileRow) {
      fileRow = sqlite
        .prepare(
          `SELECT f.* FROM expense_attachments ea
           JOIN files f ON f.source_id = ea.file_source_id
           WHERE ea.source_id = ? OR ea.expense_source_id = ?
           LIMIT 1`,
        )
        .get(sourceId, sourceId) as Record<string, unknown> | undefined;
    }
    if (!fileRow) throw new OpError(404, "File not found");

    // Only keys recorded in the database are ever looked up in storage.
    const candidateKeys = [
      stringOrNull(fileRow.local_path),
      stringOrNull(fileRow.source_id),
    ].filter((k): k is string => Boolean(k));
    for (const key of candidateKeys) {
      const obj = await storage.get(key);
      if (!obj) continue;
      const storedType = String(
        fileRow.media_type || inferMediaType(String(fileRow.local_path ?? "")),
      );
      return {
        bytes: await readAll(obj.body),
        mediaType: storedType === "image/jpg" ? "image/jpeg" : storedType,
        filename: String(fileRow.original_filename || "file"),
      };
    }
    throw new OpError(404, "File content is missing from storage");
  },
});

export const LinkFileInput = z.object({
  sourceId: PathId,
  entityType: z.unknown().optional(),
  entitySourceId: z.unknown().optional(),
  relation: z.unknown().optional(),
});

/**
 * Links an existing upload to another entity (e.g. turn a stored document into an expense receipt)
 * without downloading and uploading the file again.
 */
export const link = defineOp({
  access: "session",
  input: LinkFileInput,
  run: (ctx, input) => {
    const { db } = ctx;
    const fileSourceId = input.sourceId;
    const entityType = String(input.entityType ?? "");
    const entitySourceId = stringOrNull(input.entitySourceId);
    if (!isFileEntityType(entityType)) throw new OpError(400, "Unknown entityType");
    if (!entitySourceId) throw new OpError(400, "entitySourceId is required");
    if (!db.select({ id: files.id }).from(files).where(eq(files.sourceId, fileSourceId)).get()) {
      throw new OpError(404, "File not found");
    }
    if (!fileEntityExists(db, entityType, entitySourceId))
      throw new OpError(404, `${entityType} not found`);
    const result = linkFileToEntity(db, {
      fileSourceId,
      entityType,
      entitySourceId,
      relation: stringOrNull(input.relation),
    });
    ctx.services.recordEvent("files.link", "domain-api", {
      fileSourceId,
      entityType,
      entitySourceId,
    });
    ctx.setStatus(result.created ? 201 : 200);
    return { ok: true as const, created: result.created };
  },
});

export const get = defineOp({
  access: "session",
  input: FileRefInput,
  run: ({ sqlite }, { sourceId }) => {
    const file = sqlite.prepare("SELECT * FROM files WHERE source_id = ?").get(sourceId);
    if (!file) throw new OpError(404, "File not found");
    const links = sqlite.prepare("SELECT * FROM file_links WHERE file_source_id = ?").all(sourceId);
    return { data: { file, links } };
  },
});

/**
 * Deletes an uploaded file: its rows, its links (an expense it was the receipt of no longer has a
 * receipt) and the stored bytes. Business logo files are refused.
 */
export const remove = defineOp({
  access: "session",
  input: FileRefInput,
  run: async (ctx, { sourceId }) => {
    const { storageKey } = await asClientError(() => deleteFileRecord(ctx.db, sourceId));
    // The rows are gone; a storage failure only leaves an orphaned object behind.
    if (storageKey && ctx.storage.delete)
      await ctx.storage.delete(storageKey).catch(() => undefined);
    ctx.services.recordEvent("files.delete", "domain-api", { fileSourceId: sourceId });
    return { ok: true as const };
  },
});
