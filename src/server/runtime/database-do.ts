/**
 * FreshbosDatabaseDO: the single SQLite-backed Durable Object that holds the Freshbos database.
 *
 * - `call(op, input, meta)` is the Workers RPC entry point used by every Start server route
 *   (through `callDb()` in src/server/rpc.ts). Session checks, RBAC and the operation all run here,
 *   in one round trip, against the synchronous SQLite API.
 * - The object has no `fetch` handler: HTTP is only ever served by the Start routes in the Worker.
 */
import { connect } from "cloudflare:sockets";
import { DurableObject } from "cloudflare:workers";
import { type DatabaseClient, type SqliteDatabase, createWorkerSqliteDatabase, ensureWorkerSchema } from "../../db/d1-adapter";
import { APP_NAME } from "../../shared/app-info";
import { type AppServices, createServices, prepareDatabase } from "../app-context";
import { executeOp } from "../ops/execute";
import { prepareSetupCode } from "../ops/setup";
import type { OpResult, RequestMeta } from "../ops/types";
import { configureSecretKey, isEncryptionEnabled } from "../security/secret-box";
import { configureEmailRuntime, configureSmtpConnector, type SmtpConnector } from "../services/email-service";
import { createR2FileStorage } from "../storage/r2-file-storage";
import { loadRuntimeConfig, type RuntimeConfig, type WorkerEnv } from "./env";

export class FreshbosDatabaseDO extends DurableObject<WorkerEnv> {
  private readonly db: DatabaseClient;
  private readonly sqlite: SqliteDatabase;
  private readonly config: RuntimeConfig;
  private readonly services: AppServices;

  constructor(ctx: DurableObjectState, env: WorkerEnv) {
    super(ctx, env);
    this.config = loadRuntimeConfig(env);

    // Process-wide runtime settings (this isolate only ever hosts this one object).
    configureSecretKey(this.config.settingsEncryptionKey);
    configureEmailRuntime({ runtime: "worker", env: this.config.vars });
    configureSmtpConnector(connect as unknown as SmtpConnector);

    const database = createWorkerSqliteDatabase(ctx.storage);
    this.db = database.db;
    this.sqlite = database.sqlite;
    ensureWorkerSchema(this.sqlite);
    prepareDatabase({ db: this.db, sqlite: this.sqlite, env: this.config.runtimeEnv });
    if (!isEncryptionEnabled() && this.config.runtimeEnv.production) {
      console.warn(
        `[${APP_NAME}] SETTINGS_ENCRYPTION_KEY is not set: secrets saved in Settings (SMTP password, API keys) are stored unencrypted.`,
      );
    }
    if (this.config.runtimeEnv.production && !this.config.runtimeEnv.appUrl) {
      console.warn(`[${APP_NAME}] APP_URL is not set. Password-reset and invite emails, share links and Stripe redirects need it.`);
    }

    this.services = createServices({
      db: this.db,
      sqlite: this.sqlite,
      storage: createR2FileStorage(env.FILES),
      env: this.config.runtimeEnv,
    });
    prepareSetupCode(this.services);
  }

  /** Workers RPC: run one registered op. Never throws; errors come back as `{ ok: false, status }`. */
  async call(op: string, input: unknown, meta: RequestMeta): Promise<OpResult> {
    return executeOp(
      {
        services: this.services,
        adminToken: this.config.adminSeedToken,
        databaseSize: () => this.ctx.storage.sql.databaseSize,
      },
      op,
      input,
      meta,
    );
  }
}
