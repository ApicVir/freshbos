/**
 * The database Durable Object's start-up, with its storage faked on better-sqlite3: a restore
 * point before pending migrations, recovery mode when a migration throws, and the hold a restore
 * from /recovery leaves so this version doesn't migrate the restored data again.
 */
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { createDatabase, WORKER_SCHEMA_DDL } from "../../db/client";
import { MIGRATIONS, migrateDatabase } from "../../db/migrations";
import { APP_COMMIT, APP_VERSION } from "../../shared/version";
import { MIGRATION_HOLD_KEY } from "../backups/recovery";
import { configurePitr, listRestorePoints } from "../backups/restore-points";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    ctx: unknown;
    env: unknown;
    constructor(ctx: unknown, env: unknown) {
      this.ctx = ctx;
      this.env = env;
    }
  },
  env: {},
  exports: {},
}));
vi.mock("cloudflare:sockets", () => ({ connect: () => null }));

const { FreshbosDatabaseDO } = await import("./database-do");

type Database = ReturnType<typeof createDatabase>;

/** `ctx.storage` on better-sqlite3: the SQL API, transactionSync, alarms and PITR. */
function fakeStorage(database: Database) {
  const sqlite = database.sqlite;
  let n = 0;
  return {
    sql: {
      get databaseSize() {
        return 0;
      },
      exec(query: string, ...bindings: unknown[]) {
        const stmt = sqlite.prepare(query);
        const rows = stmt.reader
          ? (stmt.all(...bindings) as Array<Record<string, unknown>>)
          : (stmt.run(...bindings), []);
        return {
          toArray: () => rows,
          one: () => rows[0],
          raw: () => rows.map((r) => Object.values(r))[Symbol.iterator](),
          next: () => ({ done: true, value: undefined }),
          [Symbol.iterator]: () => rows[Symbol.iterator](),
          columnNames: stmt.reader ? stmt.columns().map((c) => c.name) : [],
          rowsRead: rows.length,
          rowsWritten: 0,
        };
      },
    },
    transactionSync: <T>(fn: () => T): T => sqlite.transaction(fn)(),
    getAlarm: async () => null,
    setAlarm: async () => {},
    getCurrentBookmark: vi.fn(async () => `bookmark-${++n}`),
    onNextSessionRestoreBookmark: vi.fn(async () => `undo-${++n}`),
  };
}

function fakeBucket() {
  const objects = new Map<string, string>();
  return {
    objects,
    get: async (key: string) =>
      objects.has(key) ? { json: async () => JSON.parse(objects.get(key)!) } : null,
    put: async (key: string, value: string) => {
      objects.set(key, value);
    },
    delete: async (key: string) => {
      objects.delete(key);
    },
  };
}

/** Starts the object and waits for start-up (blockConcurrencyWhile). */
async function start(database: Database, env: Record<string, unknown> = {}) {
  const storage = fakeStorage(database);
  let ready: Promise<unknown> = Promise.resolve();
  const ctx = {
    storage,
    id: { toString: () => "primary" },
    waitUntil: () => {},
    blockConcurrencyWhile: (fn: () => Promise<unknown>) => (ready = fn()),
    abort: vi.fn(),
  };
  const object = new FreshbosDatabaseDO(
    ctx as never,
    {
      ENVIRONMENT: "production",
      SETUP_TOKEN: "a-setup-token-123",
      ...env,
    } as never,
  );
  await ready;
  return { object, storage, ctx };
}

/** A database one version behind (an update brings the newest migration). */
function oldDatabase(): Database {
  const database = createDatabase(":memory:");
  database.sqlite.exec(WORKER_SCHEMA_DDL);
  migrateDatabase(database.sqlite);
  const latest = Math.max(...MIGRATIONS.map((m) => m.id));
  database.sqlite.prepare("DELETE FROM schema_migrations WHERE id = ?").run(latest);
  return database;
}

const meta = {
  method: "GET",
  url: "https://books.example.com/api/health",
  cookie: null,
  authorization: null,
  userAgent: null,
  forwardedProto: null,
  clientIp: "203.0.113.9",
};

const restoreMigration = { ...MIGRATIONS[MIGRATIONS.length - 1]! };
afterEach(() => {
  Object.assign(MIGRATIONS[MIGRATIONS.length - 1]!, restoreMigration);
  configurePitr(null);
  vi.restoreAllMocks();
});

describe("FreshbosDatabaseDO start-up", () => {
  it("saves a restore point, then migrates", async () => {
    const database = oldDatabase();
    const { object, storage } = await start(database);
    expect(storage.getCurrentBookmark).toHaveBeenCalledTimes(1);
    const points = listRestorePoints(database.sqlite);
    expect(points).toHaveLength(1);
    expect(points[0]).toMatchObject({ bookmark: "bookmark-1", kind: "update" });
    const health = await object.call("system.health", undefined, meta);
    expect(health.ok).toBe(true);
  });

  it("saves no restore point when nothing is pending", async () => {
    const database = createDatabase(":memory:");
    database.sqlite.exec(WORKER_SCHEMA_DDL);
    migrateDatabase(database.sqlite);
    const { storage } = await start(database);
    expect(storage.getCurrentBookmark).not.toHaveBeenCalled();
  });

  it("enters recovery mode when a migration throws, and the token is required", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const database = oldDatabase();
    MIGRATIONS[MIGRATIONS.length - 1]!.up = () => {
      throw new Error("no such column: widgets.colour");
    };
    const { object, storage, ctx } = await start(database, { FILES: fakeBucket() });

    const health = await object.call("system.health", undefined, meta);
    expect(health).toMatchObject({ ok: false, status: 503, details: { recovery: true } });
    const auth = await object.auth({
      method: "GET",
      url: "https://books.example.com/api/auth/get-session",
      headers: [],
      body: null,
    });
    expect(auth.status).toBe(503);

    expect((await object.recoveryRequest(null, meta)).body).toMatchObject({ recovery: true });
    const denied = await object.recoveryRequest({ action: "status", code: "nope" }, meta);
    expect(denied.status).toBe(403);
    expect(JSON.stringify(denied.body)).not.toContain("widgets");
    const status = await object.recoveryRequest(
      { action: "status", code: "a-setup-token-123" },
      meta,
    );
    expect(status.status).toBe(200);
    expect(status.body.error).toContain("no such column: widgets.colour");
    expect(status.body.restorePoint).toMatchObject({ id: 1 });

    const restored = await object.recoveryRequest(
      { action: "restore", code: "a-setup-token-123" },
      meta,
    );
    expect(restored.status).toBe(200);
    expect(restored.restart).toBe(true);
    expect(storage.onNextSessionRestoreBookmark).toHaveBeenCalledWith("bookmark-1");
    await object.restart();
    expect(ctx.abort).toHaveBeenCalled();
  });

  it("doesn't migrate again while a restore holds this version back", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const database = oldDatabase();
    const bucket = fakeBucket();
    bucket.objects.set(
      MIGRATION_HOLD_KEY,
      JSON.stringify({ appVersion: APP_VERSION, commit: APP_COMMIT, schemaVersion: 16, at: "" }),
    );
    const { object, storage } = await start(database, { FILES: bucket });
    expect(storage.getCurrentBookmark).not.toHaveBeenCalled();
    expect((await object.call("system.health", undefined, meta)).status).toBe(503);
    const latest = Math.max(...MIGRATIONS.map((m) => m.id));
    const applied = database.sqlite
      .prepare("SELECT id FROM schema_migrations WHERE id = ?")
      .all(latest);
    expect(applied).toEqual([]);

    // "Try the update again" drops the hold.
    const retry = await object.recoveryRequest(
      { action: "retry", code: "a-setup-token-123" },
      meta,
    );
    expect(retry.restart).toBe(true);
    expect(bucket.objects.has(MIGRATION_HOLD_KEY)).toBe(false);

    // Another version (the rollback, or a fixed release) ignores a hold.
    bucket.objects.set(
      MIGRATION_HOLD_KEY,
      JSON.stringify({ appVersion: "0.0.1-other", commit: "abc", schemaVersion: 16, at: "" }),
    );
    const other = await start(database, { FILES: bucket });
    expect((await other.object.call("system.health", undefined, meta)).ok).toBe(true);
  });
});
