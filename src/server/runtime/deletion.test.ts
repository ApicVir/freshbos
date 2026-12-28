/**
 * A deleted business's own Durable Object (./deletion.ts): its alarm does nothing, a delete or a
 * restore that breaks off halfway puts itself right, a charge under way is never half recorded, and
 * nothing is billed for the time it was deleted. A fake Stripe; fictional data only.
 */
import DatabaseFile from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { createWorkerSqliteDatabase } from "../../db/client";
import * as schema from "../../db/schema";
import { fakeDurableObjectStorage } from "../../db/test-durable-object-storage";
import { createTypedResource, deleteTypedResource } from "../repositories/resources";
import { configureEmailBinding } from "../services/email-service";
import type { EmailBinding } from "../services/email-service";
import { writeSettingsSection } from "../settings-store";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

vi.mock("cloudflare:sockets", () => ({ connect: () => null }));
const { FreshbosDatabaseDO } = await import("./database-do");

const DAY = 86_400_000;
const closers: Array<() => void> = [];
afterEach(() => {
  for (const close of closers.splice(0)) close();
  configureEmailBinding(null);
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

type Row = Record<string, any>;

/** A signed-in owner's business, its Durable Object, and a directory the test can break. */
async function business() {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2027-01-05T15:00:00Z") });
  const charges: Row[] = [];
  /** `slow`: Stripe takes the charge, but its answer waits. `looking`: so does reading a charge. */
  const stripe = {
    charges,
    slow: null as Promise<void> | null,
    looking: null as Promise<void> | null,
  };
  vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
    const { pathname } = new URL(String(url));
    if (init?.method === "POST" && pathname === "/v1/payment_intents") {
      const q = new URLSearchParams(String(init.body));
      const amount = Number(q.get("amount"));
      charges.push({
        id: `pi_${charges.length + 1}`,
        status: "succeeded",
        amount,
        amount_received: amount,
        currency: q.get("currency"),
        customer: q.get("customer"),
        metadata: Object.fromEntries(
          [...q].flatMap(([k, v]) => (k.startsWith("metadata[") ? [[k.slice(9, -1), v]] : [])),
        ),
      });
      const made = charges.at(-1);
      await stripe.slow;
      return Response.json(made);
    }
    if (pathname === "/v1/payment_intents/pi_declined") {
      await stripe.looking;
      return Response.json({ id: "pi_declined", status: "canceled" });
    }
    const found = charges.find((c) => pathname === `/v1/payment_intents/${c.id}`);
    if (found) return Response.json(found);
    return Response.json({ object: "list", has_more: false, data: [] });
  });

  const file = new DatabaseFile(":memory:");
  const base = fakeDurableObjectStorage(file);
  /** Every statement the business runs, with what it's asked for. */
  const statements: string[] = [];
  const exec = base.sql.exec.bind(base.sql);
  base.sql.exec = ((query: string, ...bindings: never[]) => {
    statements.push(`${query} ${JSON.stringify(bindings)}`);
    return exec(query, ...bindings);
  }) as typeof exec;
  let alarm: number | null = null;
  let alarmBroken = false;
  const t = createTestApp(
    { stripeSecretKey: "sk_test_x", stripePublishableKey: "pk_test_x", stripeWebhookSecret: "w" },
    { database: createWorkerSqliteDatabase(base) },
  );
  closers.push(() => {
    t.close();
    file.close();
  });
  await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
  writeSettingsSection(t.db, "payments", { stripe: true });
  writeSettingsSection(t.db, "emails", { provider: "cloudflare", smtpFrom: "billing@example.com" });
  const mail: string[] = [];
  const EMAIL: EmailBinding = {
    send: async (m) => {
      mail.push(m.to.join(","));
      return { messageId: `<m${mail.length}@example.com>` };
    },
  };
  const client = createTypedResource(t.db, "clients", {
    organization: "Globex",
    email: "ap@example.com",
  }) as Row;
  t.db
    .insert(schema.clientPaymentMethods)
    .values({
      clientSourceId: client.sourceId,
      provider: "stripe",
      customerId: "cus_1",
      paymentMethodId: "pm_card",
      methodType: "card",
      brand: "visa",
      last4: "4242",
      createdAt: "2027-01-01T00:00:00.000Z",
      updatedAt: "2027-01-01T00:00:00.000Z",
    })
    .run();

  const directory = { deleted: false, restoredAt: null as string | null, down: false, asked: 0 };
  const ask = () => {
    directory.asked++;
    if (directory.down) throw new Error("The directory can't be reached");
  };
  class TestDatabaseDO extends FreshbosDatabaseDO {
    protected override directory() {
      return {
        ...t.directory.client,
        deletionOf: async () => {
          ask();
          return { deleted: directory.deleted, restoredAt: directory.restoredAt };
        },
        businessOpened: async () => {
          ask();
          directory.deleted = false;
        },
      };
    }
  }
  const kv = new Map<string, unknown>();
  const start = async () => {
    const work: Array<Promise<unknown>> = [];
    const object = new TestDatabaseDO(
      {
        storage: Object.assign(Object.create(base), {
          get: async (key: string) => kv.get(key),
          put: async (key: string, value: unknown) => void kv.set(key, value),
          delete: async (key: string) => kv.delete(key),
          getAlarm: async () => alarm,
          setAlarm: async (at: number) => {
            if (alarmBroken) throw new Error("Storage failed");
            alarm = at;
          },
        }),
        id: { toString: () => "primary", name: "primary" },
        waitUntil: (task: Promise<unknown>) => void work.push(task),
        blockConcurrencyWhile: (fn: () => Promise<unknown>) => void work.push(fn()),
      } as never,
      {
        ENVIRONMENT: "production",
        EMAIL,
        APP_URL: "https://books.example.com",
        STRIPE_SECRET_KEY: "sk_test_x",
        STRIPE_PUBLISHABLE_KEY: "pk_test_x",
        STRIPE_WEBHOOK_SECRET: "w",
      } as never,
    );
    while (work.length) await work.shift();
    return object;
  };
  let object = await start();
  const rows = (table: "invoices" | "payments" | "expenses") =>
    t.db.select().from(schema[table]).all() as Row[];

  return {
    t,
    client,
    stripe,
    directory,
    mail,
    kv,
    rows,
    statements,
    alarmAt: () => alarm,
    breakAlarm: (broken: boolean) => void (alarmBroken = broken),
    call: (method: string, op: string, input: unknown = {}) =>
      object.call(op, input, {
        method,
        url: "https://books.example.com/api/x",
        cookie: t.getCookie(),
        authorization: null,
        userAgent: null,
        forwardedProto: null,
        clientIp: "203.0.113.9",
      }),
    async restart() {
      object = await start();
    },
    /** Delete, as the op does it: the directory is told while the object is closed. */
    remove: (
      tell = async () => {
        Object.assign(directory, { deleted: true, restoredAt: null });
      },
    ) => (object as unknown as Row).closeBusiness(tell) as Promise<void>,
    /** Restore, as the op does it: the directory keeps when, then the object is told. */
    async restore() {
      directory.restoredAt = new Date().toISOString();
      await object.reopen();
    },
    fire: () => object.alarm(),
    /** Time passes: the alarm fires whenever it's due. */
    async pass(days: number) {
      const end = Date.now() + days * DAY;
      for (let runs = 0; alarm !== null && alarm <= end; runs++) {
        expect(runs, "alarm runs").toBeLessThan(200);
        vi.setSystemTime(Math.max(alarm, Date.now()));
        alarm = null;
        await object.alarm();
      }
      vi.setSystemTime(end);
    },
    /** Later that day: whatever is due then runs. */
    async on(day: string) {
      vi.setSystemTime(new Date(`${day}T15:00:00Z`));
      await object.alarm();
      await this.pass(1);
    },
    /** A monthly template that charges the saved card and emails the invoice. */
    template: (nextDate: string) =>
      createTypedResource(t.db, "recurringProfiles", {
        clientSourceId: client.sourceId,
        frequency: "m",
        lines: [{ name: "Hosting", qty: 1, unitCost: 100 }],
        sendEmail: true,
        autoBill: true,
        nextDate,
        status: "Active",
      }) as Row,
    invoice: (body: Row = {}) =>
      createTypedResource(t.db, "invoices", {
        clientSourceId: client.sourceId,
        status: "sent",
        createDate: "2027-01-01",
        dueDate: "2027-01-31",
        lines: [{ name: "Consulting", qty: 1, unitCost: 100 }],
        ...body,
      }) as Row,
    /** An invoice whose automatic charge was declined, to be retried at `dueAt`. */
    declined(dueAt: number | null) {
      const { sourceId } = this.invoice();
      t.db
        .update(schema.invoices)
        .set({
          rawJson: { autobill: { status: "failed", attempt: 1, paymentIntentId: "pi_declined" } },
        })
        .run();
      const at = new Date().toISOString();
      if (dueAt !== null)
        t.db
          .insert(schema.autobillRetries)
          .values({
            invoiceSourceId: sourceId,
            attempt: 2,
            trigger: "schedule",
            status: "scheduled",
            dueAt: new Date(dueAt).toISOString(),
            createdAt: at,
            updatedAt: at,
            clientSourceId: client.sourceId,
            amountMinor: 10000,
            currency: "USD",
          })
          .run();
      return sourceId as string;
    },
    retry: () => t.db.select().from(schema.autobillRetries).get()!,
    /** An agreement out for signature, whose signer is reminded every three days. */
    agreement(reminderDays: number | null = 3) {
      const at = "2027-01-04T15:00:00.000Z";
      const dates = { sentAt: at, createdAt: at, updatedAt: at };
      t.db
        .insert(schema.agreements)
        .values({
          sourceId: "agr-1",
          agreementNumber: "A-1",
          title: "Services",
          bodyHtml: "<p>Terms</p>",
          status: "sent",
          reminderDays,
          ...dates,
        })
        .run();
      t.db
        .insert(schema.agreementSigners)
        .values({
          sourceId: "sig-1",
          agreementSourceId: "agr-1",
          position: 0,
          name: "Sam Lee",
          email: "sam@example.com",
          status: "sent",
          sentAt: at,
        })
        .run();
    },
  };
}

const open = { ok: true };
const gone = { ok: false, status: 404, error: "Unknown business" };

describe("the object of a deleted business", { timeout: 60_000 }, () => {
  it("asks the directory nothing while the business is active", async () => {
    const b = await business();
    await b.restart();
    expect(await b.call("GET", "invoices.nextNumber")).toMatchObject(open);
    await b.fire();
    expect(b.directory.asked).toBe(0);
  });

  it("reads nothing about deletion in an active business's background work", async () => {
    const b = await business();
    b.agreement(null);
    b.statements.length = 0;
    await b.fire();
    expect(b.statements.length).toBeGreaterThan(0);
    expect(b.statements.filter((s) => s.includes("reopened"))).toEqual([]);
  });

  it("does nothing for as long as it's deleted, also after a restart", async () => {
    const b = await business();
    b.template("2027-01-10");
    b.invoice({ dueDate: "2027-01-08" });
    await b.remove();
    await b.restart();
    expect(await b.call("GET", "invoices.nextNumber")).toMatchObject(gone);
    // An alarm set before the delete still rings.
    await b.on("2027-01-11");
    await b.on("2027-02-11");
    expect(b.rows("invoices")).toHaveLength(1);
    expect(b.stripe.charges).toEqual([]);
    expect(b.mail).toEqual([]);
  });

  it("opens again when a delete marked it but never reached the directory", async () => {
    const b = await business();
    const failed = b.remove(async () => {
      throw new Error("The directory can't be reached");
    });
    // A request that arrives meanwhile waits for how it ends.
    const meanwhile = b.call("GET", "invoices.nextNumber");
    await expect(failed).rejects.toThrow(/can't be reached/);
    expect(await meanwhile).toMatchObject(open);
    expect(b.kv.has("bosbooks:deletedAt")).toBe(false);

    // The object stopped between the two steps.
    b.kv.set("bosbooks:deletedAt", new Date().toISOString());
    await b.restart();
    expect(await b.call("GET", "invoices.nextNumber")).toMatchObject(open);
    expect(b.kv.has("bosbooks:deletedAt")).toBe(false);
  });

  it("opens itself when a restore only reached the directory, as of when it was asked", async () => {
    const b = await business();
    const { sourceId } = b.template("2027-01-10");
    await b.remove();
    // Restored on 14 February, but the object was never told; first reached on 20 March.
    b.directory.restoredAt = "2027-02-14T15:00:00.000Z";
    vi.setSystemTime(new Date("2027-03-20T15:00:00Z"));
    const both = await Promise.all([
      b.call("GET", "invoices.nextNumber"),
      b.call("GET", "invoices.nextNumber"),
    ]);
    // Signed out by now (401), but no longer refused as deleted.
    expect(both.map((r) => r.status)).toEqual([401, 401]);
    const { asked } = b.directory;
    const next = b.t.db.select().from(schema.recurringProfiles).get()!;
    expect(next).toMatchObject({ sourceId, nextDate: "2027-03-10" });
    expect(b.alarmAt()).not.toBeNull();
    await b.call("GET", "invoices.nextNumber");
    expect(b.directory).toMatchObject({ asked, deleted: false });
  });

  it("stays closed while the directory can't say, and a restore says so", async () => {
    const b = await business();
    b.template("2027-01-10");
    await b.remove();
    // The alarm set before the delete is used up meanwhile.
    vi.setSystemTime(new Date("2027-01-11T15:00:00Z"));
    await b.pass(1);
    expect(b.alarmAt()).toBeNull();
    b.directory.down = true;
    expect(await b.call("GET", "invoices.nextNumber")).toMatchObject(gone);
    await expect(b.restore()).rejects.toThrow();
    expect(b.directory.deleted).toBe(true);
    b.directory.down = false;
    // Pressed again. Nobody visits after that.
    await b.restore();
    expect(b.directory.deleted).toBe(false);
    vi.setSystemTime(new Date("2027-02-10T10:00:00Z"));
    await b.pass(1);
    expect(b.stripe.charges).toHaveLength(1);
    expect(b.rows("invoices").map((i) => i.createDate)).toEqual(["2027-02-10"]);
  });

  it("asks again by itself when the directory opened it but the answer was lost", async () => {
    const b = await business();
    b.template("2027-01-10");
    await b.remove();
    vi.setSystemTime(new Date("2027-01-11T15:00:00Z"));
    await b.pass(1);
    Object.assign(b.directory, {
      deleted: false,
      restoredAt: new Date().toISOString(),
      down: true,
    });
    expect(await b.call("GET", "invoices.nextNumber")).toMatchObject(gone);
    await b.pass(1);
    b.directory.down = false;
    // Nobody visits.
    await b.pass(1);
    vi.setSystemTime(new Date("2027-02-10T10:00:00Z"));
    await b.pass(1);
    expect(b.rows("invoices").map((i) => i.createDate)).toEqual(["2027-02-10"]);
    expect(b.stripe.charges).toHaveLength(1);
  });

  it("isn't open until its alarm is set", async () => {
    const b = await business();
    b.template("2027-01-10");
    await b.remove();
    vi.setSystemTime(new Date("2027-01-11T15:00:00Z"));
    await b.pass(1);
    b.breakAlarm(true);
    await expect(b.restore()).rejects.toThrow();
    expect(b.directory.deleted).toBe(true);
    b.breakAlarm(false);
    await b.restore();
    expect(b.directory.deleted).toBe(false);
    expect(b.alarmAt()).not.toBeNull();
  });
});

describe("a charge under way when Delete is pressed", { timeout: 60_000 }, () => {
  it("is waited for when the alarm is making it, and recorded once after a restore", async () => {
    const b = await business();
    b.template("2027-01-05");
    let answer!: () => void;
    b.stripe.slow = new Promise((resolve) => (answer = resolve));
    const alarm = b.fire();
    await vi.waitFor(() => expect(b.stripe.charges).toHaveLength(1));
    const order: string[] = [];
    void alarm.then(() => order.push("charged"));
    const removed = b.remove().then(() => order.push("deleted"));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(b.kv.has("bosbooks:deletedAt")).toBe(false);
    answer();
    await Promise.all([alarm, removed]);
    expect(order).toEqual(["charged", "deleted"]);
    await b.pass(3);
    await b.restore();
    await b.pass(2);
    expect(b.stripe.charges).toHaveLength(1);
    expect(b.rows("invoices")).toHaveLength(1);
    expect(b.rows("payments").map((p) => p.amount)).toEqual(["100.00"]);
  });

  it("finishes when a request is making it, and is recorded once", async () => {
    const b = await business();
    const sourceId = b.declined(null);
    let answer!: () => void;
    b.stripe.slow = new Promise((resolve) => (answer = resolve));
    const charging = b.call("POST", "invoices.retryAutoPay", { sourceId });
    await vi.waitFor(() => expect(b.stripe.charges).toHaveLength(1));
    await b.remove();
    answer();
    expect(await charging).toMatchObject({ ok: true });
    await b.pass(3);
    await b.restore();
    await b.pass(2);
    expect(b.stripe.charges).toHaveLength(1);
    expect(b.rows("payments").map((p) => p.amount)).toEqual(["100.00"]);
    expect(b.rows("invoices")[0].outstanding).toBe("0.00");
  });

  it("never starts when Delete finished while Stripe was asked about the last one", async () => {
    const b = await business();
    const sourceId = b.declined(null);
    let answer!: () => void;
    let asked = false;
    b.stripe.looking = new Promise((resolve) => (answer = resolve));
    const { looking } = b.stripe;
    Object.defineProperty(b.stripe, "looking", { get: () => ((asked = true), looking) });
    const charging = b.call("POST", "invoices.retryAutoPay", { sourceId });
    await vi.waitFor(() => expect(asked).toBe(true));
    await b.remove();
    answer();
    await charging;
    await b.pass(3);
    await b.restore();
    await b.pass(2);
    expect(b.stripe.charges).toEqual([]);
    expect(b.mail.filter((to) => to === "ap@example.com")).toEqual([]);
    expect(b.rows("invoices")[0]).toMatchObject({
      outstanding: "100.00",
      rawJson: { autobill: { status: "failed" } },
    });
  });
});

describe("what fell due while a business was deleted", { timeout: 60_000 }, () => {
  it("isn't billed, charged or mailed; the next one is", async () => {
    const b = await business();
    b.template("2027-01-10");
    const reminder = { enabled: true, days: 1, subject: "Reminder", message: "Please pay" };
    // Its reminder and late fee fall just before the restore: recent enough to run late otherwise.
    b.invoice({
      dueDate: "2027-02-10",
      lateReminders: [reminder],
      lateFee: { enabled: true, type: "flat", value: "15", days: 2 },
    });
    await b.remove();
    await b.pass(40); // 14 February: 10 January and 10 February have passed.
    await b.restore();
    await b.pass(3);
    expect(b.rows("invoices")).toHaveLength(1);
    expect(b.stripe.charges).toEqual([]);
    expect(b.mail.filter((to) => to === "ap@example.com")).toEqual([]);
    expect(b.rows("invoices")[0].amount).toBe("100.00");
    await b.on("2027-03-10");
    const [, made, ...more] = b.rows("invoices");
    expect(made.createDate).toBe("2027-03-10");
    expect(more).toEqual([]);
    expect(b.stripe.charges).toHaveLength(1);
    expect(b.mail).toContain("ap@example.com");
  });

  it("still goes out when it's restored the same day", async () => {
    const b = await business();
    b.template("2027-01-05");
    await b.remove();
    await b.restore();
    await b.pass(1);
    expect(b.rows("invoices")).toHaveLength(1);
    expect(b.stripe.charges).toHaveLength(1);
  });

  it("goes by the minute: only what came due in between is skipped", async () => {
    const b = await business();
    b.template("2027-01-06"); // Issued at 06:00 (11:00 UTC).
    vi.setSystemTime(new Date("2027-01-06T08:00:00Z"));
    await b.remove();
    vi.setSystemTime(new Date("2027-01-06T10:00:00Z"));
    await b.restore();
    await b.pass(0.5);
    expect(b.rows("invoices").map((i) => i.createDate)).toEqual(["2027-01-06"]);

    // Deleted again an hour before the next one, and restored an hour after.
    vi.setSystemTime(new Date("2027-02-06T10:00:00Z"));
    await b.remove();
    vi.setSystemTime(new Date("2027-02-06T12:00:00Z"));
    await b.restore();
    await b.pass(1);
    expect(b.rows("invoices")).toHaveLength(1);
    vi.setSystemTime(new Date("2027-03-06T10:00:00Z"));
    await b.pass(1);
    expect(b.rows("invoices").map((i) => i.createDate)).toEqual(["2027-01-06", "2027-03-06"]);
  });

  it("isn't billed by a retainer: the first period is the first to start after the restore", async () => {
    const b = await business();
    createTypedResource(b.t.db, "retainers", {
      clientSourceId: b.client.sourceId,
      title: "Monthly support",
      startDate: "2027-02-01",
      frequency: "Monthly",
      amount: 1500,
      sendEmail: true,
    });
    // One deleted by itself doesn't bill it either, when it's restored later.
    const old = createTypedResource(b.t.db, "retainers", {
      clientSourceId: b.client.sourceId,
      title: "Old support",
      startDate: "2027-02-01",
      frequency: "Monthly",
      amount: 900,
    }) as Row;
    deleteTypedResource(b.t.db, "retainers", old.sourceId);
    vi.setSystemTime(new Date("2027-01-20T15:00:00Z"));
    await b.remove();
    vi.setSystemTime(new Date("2027-02-14T15:00:00Z"));
    await b.restore();
    await b.pass(1);
    expect(b.rows("invoices")).toEqual([]);
    expect(
      b.t.db
        .select()
        .from(schema.retainers)
        .all()
        .map((r) => [r.title, r.visibilityState, r.nextIssueDate]),
    ).toEqual([
      ["Monthly support", 0, "2027-03-01"],
      ["Old support", 1, "2027-03-01"],
    ]);
    vi.setSystemTime(new Date("2027-03-01T10:00:00Z"));
    await b.pass(1);
    expect(b.rows("invoices").map((i) => i.createDate)).toEqual(["2027-03-01"]);
  });

  it("isn't a reminder to a signer, and the next one goes on its own day", async () => {
    const b = await business();
    b.agreement(); // Sent 4 January: reminders on the 7th and the 10th at 15:00 UTC.
    vi.setSystemTime(new Date("2027-01-06T15:00:00Z"));
    await b.remove();
    vi.setSystemTime(new Date("2027-01-08T15:00:00Z"));
    await b.restore();
    await b.pass(1.9);
    expect(b.mail).toEqual([]);
    await b.pass(0.2);
    expect(b.mail).toEqual(["sam@example.com"]);
  });

  it("isn't mail to a client that was waiting to go out", async () => {
    const b = await business();
    const queue = (dedupeKey: string, nextAttemptAt: string) =>
      b.t.db
        .insert(schema.notificationEmails)
        .values({
          dedupeKey,
          kind: "payment_received",
          recipient: "client",
          toEmail: "ap@example.com",
          subject: dedupeKey,
          body: "Thanks",
          status: "pending",
          nextAttemptAt,
          createdAt: "2027-01-05T14:00:00.000Z",
          updatedAt: "2027-01-05T14:00:00.000Z",
        })
        .run();
    queue("meanwhile", "2027-01-05T16:00:00.000Z");
    queue("later", "2027-01-05T18:00:00.000Z");
    await b.remove();
    vi.setSystemTime(new Date("2027-01-05T17:00:00Z"));
    await b.restore();
    const states = b.t.db.select().from(schema.notificationEmails).all();
    expect(Object.fromEntries(states.map((m) => [m.dedupeKey, m.status]))).toEqual({
      meanwhile: "skipped",
      later: "pending",
    });
  });

  it("leaves a paused or ended template as it was", async () => {
    const b = await business();
    const { sourceId } = b.template("2027-01-10");
    b.t.db.update(schema.recurringProfiles).set({ status: "Paused" }).run();
    const before = b.t.db.select().from(schema.recurringProfiles).get();
    await b.remove();
    await b.pass(40);
    await b.restore();
    expect(b.t.db.select().from(schema.recurringProfiles).get()).toEqual(before);
    expect(before!.sourceId).toBe(sourceId);
  });

  const expenseUntil = async (endDate: string | null) => {
    const b = await business();
    const at = new Date().toISOString();
    b.t.db
      .insert(schema.recurringExpenses)
      .values({
        sourceId: "rexp-1",
        status: "active",
        frequency: "m",
        nextDate: "2027-01-10",
        endDate,
        vendor: "Hosting Co",
        amount: "20.00",
        currencyCode: "USD",
        templateJson: { vendor: "Hosting Co", amount: "20.00", currencyCode: "USD" },
        createdAt: at,
        updatedAt: at,
      })
      .run();
    await b.remove();
    await b.pass(40);
    await b.restore();
    return b;
  };

  it("isn't logged as an expense, and the next one is", async () => {
    const b = await expenseUntil(null);
    await b.pass(1);
    await b.on("2027-03-10");
    expect(b.rows("expenses").map((e) => e.date)).toEqual(["2027-03-10"]);
  });

  it("completes a recurring expense that ended meanwhile", async () => {
    const b = await expenseUntil("2027-02-20");
    expect(b.t.db.select().from(schema.recurringExpenses).get()).toMatchObject({
      status: "completed",
      nextDate: null,
    });
  });

  it("stops a retry of a declined payment, and says so", async () => {
    const b = await business();
    b.declined(Date.now() + 3_600_000);
    await b.remove();
    vi.setSystemTime(Date.now() + 2 * 3_600_000); // The same day.
    await b.restore();
    await b.pass(2);
    expect(b.stripe.charges).toEqual([]);
    expect(b.retry().status).toBe("skipped");
    expect(JSON.stringify(b.rows("invoices")[0].rawJson)).toContain("business was deleted");
  });

  it("leaves a retry due after the restore as it was", async () => {
    const b = await business();
    b.declined(Date.now() + 3 * 3_600_000);
    await b.remove();
    vi.setSystemTime(Date.now() + 2 * 3_600_000);
    await b.restore();
    await b.pass(1);
    expect(b.stripe.charges).toHaveLength(1);
  });

  it("says nothing about a retry of an invoice the client paid meanwhile", async () => {
    const b = await business();
    const invoiceSourceId = b.declined(Date.now() + 3_600_000);
    await b.remove();
    createTypedResource(b.t.db, "payments", { invoiceSourceId, amount: "100.00", type: "PayPal" });
    vi.setSystemTime(Date.now() + 2 * 3_600_000);
    await b.restore();
    const events = b.t.db.select().from(schema.appEvents).all();
    expect(events.filter((e) => e.type === "invoice.autobill_failed")).toEqual([]);
    expect(b.retry().status).toBe("skipped");
  });
});
