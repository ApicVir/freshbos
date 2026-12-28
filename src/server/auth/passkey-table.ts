/**
 * Better Auth's `passkey` model (`@better-auth/passkey`): one row per WebAuthn credential a member
 * registered in My Account. Only in the directory's database (directory migration 12,
 * src/server/directory/schema.ts): passkeys are sign-in data, which lives there, so this table isn't
 * part of a business database's Drizzle schema (src/db/schema.ts).
 */
import { index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { baUser } from "../../db/schema";

export const baPasskey = sqliteTable(
  "auth_passkey",
  {
    id: text("id").primaryKey(),
    name: text("name"),
    publicKey: text("public_key").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => baUser.id, { onDelete: "cascade" }),
    credentialID: text("credential_id").notNull(),
    counter: integer("counter").notNull(),
    deviceType: text("device_type").notNull(),
    backedUp: integer("backed_up", { mode: "boolean" }).notNull(),
    transports: text("transports"),
    createdAt: integer("created_at", { mode: "timestamp_ms" }),
    aaguid: text("aaguid"),
  },
  (t) => [
    index("auth_passkey_user_idx").on(t.userId),
    uniqueIndex("auth_passkey_credential_idx").on(t.credentialID),
  ],
);

/** The directory migration that creates `auth_passkey`. */
export const PASSKEY_TABLE_SQL = [
  `CREATE TABLE IF NOT EXISTS auth_passkey (
    id TEXT PRIMARY KEY,
    name TEXT,
    public_key TEXT NOT NULL,
    user_id TEXT NOT NULL REFERENCES auth_user(id) ON DELETE CASCADE,
    credential_id TEXT NOT NULL,
    counter INTEGER NOT NULL,
    device_type TEXT NOT NULL,
    backed_up INTEGER NOT NULL,
    transports TEXT,
    created_at INTEGER,
    aaguid TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS auth_passkey_user_idx ON auth_passkey (user_id)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS auth_passkey_credential_idx ON auth_passkey (credential_id)`,
];
