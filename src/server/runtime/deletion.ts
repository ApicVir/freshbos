/**
 * A deleted business, as its own Durable Object keeps it (docs/multiple-businesses.md). The mark in
 * the object's storage is what refuses requests and background work, so an active business asks the
 * directory nothing. Only a marked object asks it, and opens itself when a restore was asked for or
 * the directory never heard of the delete. The directory lists it as deleted until it's open.
 */
import { APP_NAME } from "../../shared/app-info";
import { UNKNOWN_BUSINESS } from "../ops/types";
import type { OpResult } from "../ops/types";

/** In the object's own storage, not its SQL tables, so a backup file never carries it. */
export const DELETED_AT_KEY = "bosbooks:deletedAt";

/** Money that arrives while a business is deleted is still written to its books. */
const STILL_RECORDED = new Set(["stripe.webhook", "paypal.webhook"]);

export class Deletion {
  /** When the business was deleted (ISO), or null. */
  since: string | null = null;
  /** A delete or a check under way: whoever asks meanwhile gets its answer. */
  private busy: Promise<boolean> | null = null;

  constructor(
    private readonly deps: {
      storage: Pick<DurableObjectStorage, "get" | "put" | "delete">;
      /** What the directory says: `restoredAt` is when the last restore was asked for. */
      ask: () => Promise<{ deleted: boolean; restoredAt: string | null }>;
      /** Tells the directory that the business is open. */
      tellOpen: () => Promise<void>;
      /** Skips what came due while it was deleted, if it was. */
      resume: (deleted: { since: Date; at: Date }) => void;
      armAlarm: () => Promise<void>;
      /** Has the alarm ask again, when it couldn't be settled now: nobody may ever visit. */
      askLater: () => Promise<void>;
    },
  ) {}

  async load(): Promise<void> {
    this.since = (await this.deps.storage.get<string>(DELETED_AT_KEY)) ?? null;
  }

  /** Whether the business is deleted. Opens it when a restore was asked for. */
  async closed(): Promise<boolean> {
    if (!this.busy && !this.since) return false;
    this.busy ??= this.check().finally(() => (this.busy = null));
    return this.busy;
  }

  /** The answer for an op while the business is deleted, or null to run it. */
  async refuses(op: string): Promise<OpResult | null> {
    return (await this.closed()) && !STILL_RECORDED.has(op) ? UNKNOWN_BUSINESS : null;
  }

  /** Marks the object, then tells the directory. When that fails, the object asks what holds. */
  async close(tellDirectory: () => Promise<void>): Promise<void> {
    this.since = new Date().toISOString();
    const told = this.deps.storage.put(DELETED_AT_KEY, this.since).then(tellDirectory);
    const settled = told
      .then(
        () => true,
        () => this.check(),
      )
      .finally(() => (this.busy = null));
    this.busy = settled;
    await settled;
    await told;
  }

  /** Opens it after a restore was asked for. Throws when it isn't open yet. */
  async open(): Promise<void> {
    // A restore point from before the delete has no mark.
    if (!this.since) return this.deps.tellOpen();
    if (await this.closed()) throw new Error("The business is still closed");
  }

  private async check(): Promise<boolean> {
    try {
      const { deleted, restoredAt } = await this.deps.ask();
      if (deleted && !restoredAt) return true;
      // An older restore: this delete never reached the directory, so there's nothing to skip.
      if (restoredAt && restoredAt > this.since!)
        this.deps.resume({ since: new Date(this.since!), at: new Date(restoredAt) });
      // The mark goes last: until then, all of this can run again.
      await this.deps.armAlarm();
      if (deleted) await this.deps.tellOpen();
      await this.deps.storage.delete(DELETED_AT_KEY);
      this.since = null;
      return false;
    } catch (err) {
      console.error(`[${APP_NAME}] A deleted business stays closed`, err);
      await this.deps.askLater().catch(() => {});
      return true;
    }
  }
}
