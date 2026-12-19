/**
 * Recurring template options matching FreshBooks (#244): the unbilled time and expenses line, the
 * template's own recipients and email, "View invoices from this template", and archive / delete /
 * restore.
 */
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import * as schema from "../../db/schema";
import {
  createTypedResource,
  listResources,
  updateTypedResource,
  deleteTypedResource,
} from "../repositories/resources";
import { writeSettingsSection } from "../settings-store";
import { configureEmailBinding } from "../services/email-service";
import type { EmailBinding } from "../services/email-service";
import { createTestApp } from "../test-utils";
import { dueProfiles, runProfile, templateEmail } from "./recurring";

let apps: Array<ReturnType<typeof createTestApp>> = [];
afterEach(() => {
  for (const a of apps) a.close();
  apps = [];
  configureEmailBinding(null);
});

type Rec = Record<string, any>;
const any = (v: unknown) => v as Rec;

function setup() {
  const t = createTestApp();
  apps.push(t);
  t.db
    .insert(schema.businesses)
    .values({
      sourceId: "b1",
      name: "Acme Inc.",
      defaultCurrencyCode: "USD",
      timezone: "UTC",
      rawJson: {},
    })
    .run();
  t.db
    .insert(schema.businessSettings)
    .values({
      businessSourceId: "b1",
      companyName: "Acme Inc.",
      baseCurrency: "USD",
      rawJson: { timezone: "UTC" },
    })
    .run();
  const sends: Array<{ to: string[]; cc?: string[]; subject: string; text: string }> = [];
  const binding: EmailBinding = {
    send: vi.fn(async (m) => {
      sends.push({ to: m.to, cc: m.cc, subject: m.subject, text: m.text });
      return { messageId: `<m${sends.length}@example.com>` };
    }),
  };
  configureEmailBinding(binding);
  writeSettingsSection(t.db, "emails", { provider: "cloudflare", smtpFrom: "billing@example.com" });
  t.db
    .insert(schema.clients)
    .values({
      sourceId: "c-acme",
      organization: "Globex",
      email: "ap@example.com",
      currencyCode: "USD",
      rawJson: {},
    })
    .run();
  t.db
    .insert(schema.projects)
    .values({
      sourceId: "p-web",
      title: "Website",
      clientSourceId: "c-acme",
      projectType: "hourly_rate",
      billingMethod: "project_rate",
      rateAmount: "100",
      rawJson: {},
    })
    .run();
  const deps = { db: t.db, sqlite: t.sqlite };
  const template = (body: Rec) =>
    any(
      createTypedResource(t.db, "recurringProfiles", {
        clientSourceId: "c-acme",
        frequency: "m",
        nextDate: "2027-01-31",
        sendEmail: false,
        ...body,
      }),
    );
  const profile = (id: string) =>
    t.db
      .select()
      .from(schema.recurringProfiles)
      .where(eq(schema.recurringProfiles.sourceId, id))
      .get()!;
  const invoice = (id: string) =>
    any(listResources(t.db, "invoices").find((i: Rec) => i.sourceId === id));
  const time = (sourceId: string, startedAt: string, hours: number) =>
    t.db
      .insert(schema.timeEntries)
      .values({
        sourceId,
        projectSourceId: "p-web",
        clientSourceId: "c-acme",
        duration: hours * 3600,
        startedAt,
        isLogged: true,
        billable: true,
        rawJson: {},
      })
      .run();
  const expense = (sourceId: string, date: string, amount: string) =>
    t.db
      .insert(schema.expenses)
      .values({
        sourceId,
        vendor: `Vendor ${sourceId}`,
        clientSourceId: "c-acme",
        currencyCode: "USD",
        date,
        amount,
        billable: true,
        status: 1,
        visibilityState: 0,
        rawJson: {},
      })
      .run();
  return { t, deps, template, profile, invoice, time, expense, sends };
}

describe("unbilled time and expenses line", () => {
  it("pulls the client's unbilled time and expenses onto each invoice, once", async () => {
    const { deps, template, profile, invoice, time, expense, t } = setup();
    const tpl = template({
      lines: [{ name: "Retainer for ::month::", qty: 1, unitCost: 500 }],
      unbilled: { time: true, expenses: true, format: "detailed" },
    });
    expect(profile(tpl.sourceId).rawJson).toMatchObject({
      unbilled: { time: true, expenses: true, format: "detailed" },
    });
    time("te-1", "2027-01-10T10:00:00", 2);
    expense("e-1", "2027-01-12", "40.00");
    // After the issue date: left for the next invoice.
    time("te-later", "2027-02-10T10:00:00", 1);

    const [first] = await runProfile(deps, profile(tpl.sourceId), { today: "2027-01-31" });
    const inv = invoice(first.invoiceSourceId!);
    expect(inv.lines.map((l: Rec) => [l.name, Number(l.amount)])).toEqual([
      ["Retainer for January", 500],
      [expect.any(String), 200],
      ["Vendor e-1", 40],
    ]);
    expect(Number(inv.amount)).toBe(740);
    const te = (id: string) =>
      t.db.select().from(schema.timeEntries).where(eq(schema.timeEntries.sourceId, id)).get()!;
    expect(te("te-1").billed).toBeTruthy();
    expect(te("te-later").billed).toBeFalsy();
    expect(
      t.db.select().from(schema.expenses).where(eq(schema.expenses.sourceId, "e-1")).get(),
    ).toMatchObject({ status: 2, invoiceSourceId: first.invoiceSourceId });

    // The next invoice bills only what is new: the later hour, not the January time again.
    const [second] = await runProfile(deps, profile(tpl.sourceId), { today: "2027-02-28" });
    const next = invoice(second.invoiceSourceId!);
    expect(next.lines.map((l: Rec) => Number(l.amount))).toEqual([500, 100]);
  });

  it("makes a $0 invoice already paid, not emailed or charged, when nothing is unbilled", async () => {
    const { deps, template, profile, invoice, sends, time } = setup();
    const tpl = template({
      sendEmail: true,
      autoBill: true,
      unbilled: { time: true, expenses: false },
    });
    const [run] = await runProfile(deps, profile(tpl.sourceId), { today: "2027-01-31" });
    const inv = invoice(run.invoiceSourceId!);
    expect(Number(inv.amount)).toBe(0);
    expect(inv.v3Status).toBe("paid");
    expect(run).toMatchObject({ sent: false, settledAtZero: true });
    expect(run.autoBill).toBeUndefined();
    expect(sends).toHaveLength(0);
    // With time to bill, the next one is emailed as usual.
    time("te-1", "2027-02-10T10:00:00", 1);
    const [next] = await runProfile(deps, profile(tpl.sourceId), { today: "2027-02-28" });
    expect(next.settledAtZero).toBeUndefined();
    expect(Number(invoice(next.invoiceSourceId!).amount)).toBe(100);
  });

  it("can be turned off, and needs time or expenses", () => {
    const { t, template, profile } = setup();
    const tpl = template({ unbilled: { time: false, expenses: false } });
    expect(profile(tpl.sourceId).rawJson).toMatchObject({ unbilled: null });
    updateTypedResource(t.db, "recurringProfiles", tpl.sourceId, {
      unbilled: { expenses: true, format: "simple" },
    });
    expect(profile(tpl.sourceId).rawJson).toMatchObject({
      unbilled: { time: false, expenses: true, format: "simple" },
    });
    updateTypedResource(t.db, "recurringProfiles", tpl.sourceId, { status: "paused" });
    expect(any(profile(tpl.sourceId).rawJson).unbilled).toBeTruthy();
    updateTypedResource(t.db, "recurringProfiles", tpl.sourceId, { unbilled: null });
    expect(any(profile(tpl.sourceId).rawJson).unbilled).toBeNull();
  });
});

describe("the template's own recipients and email", () => {
  it("emails each invoice to the template's To and Cc with its subject and message", async () => {
    const { deps, template, profile, sends } = setup();
    const tpl = template({
      sendEmail: true,
      lines: [{ name: "Hosting", qty: 1, unitCost: 100 }],
      email: {
        to: "billing@example.com, jane@example.com",
        cc: "accounts@example.com",
        subject: "Hosting for ::month:: ({{invoice_number}})",
        message: "Hi, here is your ::month:: invoice.",
      },
    });
    await runProfile(deps, profile(tpl.sourceId), { today: "2027-01-31" });
    expect(sends).toHaveLength(1);
    expect(sends[0].to).toEqual(["billing@example.com", "jane@example.com"]);
    expect(sends[0].cc).toEqual(["accounts@example.com"]);
    expect(sends[0].subject).toMatch(/^Hosting for January \(\d+\)$/);
    expect(sends[0].text).toContain("Hi, here is your January invoice.");
  });

  it("uses the client's email and the invoice email template when the template sets none", async () => {
    const { deps, template, profile, sends } = setup();
    const tpl = template({ sendEmail: true, lines: [{ name: "Hosting", qty: 1, unitCost: 100 }] });
    await runProfile(deps, profile(tpl.sourceId), { today: "2027-01-31" });
    expect(sends[0].to).toEqual(["ap@example.com"]);
    expect(templateEmail({}, "2027-01-31", "en-US")).toEqual({
      toEmail: undefined,
      ccEmail: undefined,
      subject: undefined,
      body: undefined,
    });
  });

  it("refuses an address that isn't an email", () => {
    const { template } = setup();
    expect(() => template({ email: { to: "not-an-email" } })).toThrow(/isn't an email address/);
  });
});

describe("invoices from a template, and archive / delete / restore", () => {
  it("lists which template made each invoice, older invoices included", async () => {
    const { deps, template, profile, invoice, t } = setup();
    const tpl = template({ lines: [{ name: "Hosting", qty: 1, unitCost: 100 }] });
    const [run] = await runProfile(deps, profile(tpl.sourceId), { today: "2027-01-31" });
    const id = run.invoiceSourceId!;
    expect(invoice(id).recurringProfileSourceId).toBe(tpl.sourceId);
    expect(invoice(id).rawJson.recurring_profile_source_id).toBe(tpl.sourceId);
    // An invoice made before the id was stored on invoices: found through recurring_runs.
    t.sqlite
      .prepare(
        "UPDATE invoices SET raw_json = json_remove(raw_json, '$.recurring_profile_source_id')",
      )
      .run();
    expect(invoice(id).recurringProfileSourceId).toBe(tpl.sourceId);
    const other = any(
      createTypedResource(t.db, "invoices", {
        clientSourceId: "c-acme",
        lines: [{ name: "One-off", qty: 1, unitCost: 5 }],
      }),
    );
    expect(invoice(other.sourceId).recurringProfileSourceId).toBeNull();
  });

  it("archives, deletes and restores a template; archived ones still bill, deleted ones don't", () => {
    const { t, template } = setup();
    const tpl = template({
      status: "active",
      nextDate: "2027-01-01",
      lines: [{ name: "Hosting", qty: 1, unitCost: 100 }],
    });
    const listed = (opts: Rec = {}) =>
      listResources(t.db, "recurringProfiles", undefined, opts).map((r: Rec) => r.sourceId);
    const due = () => dueProfiles(t.db, "2027-01-02").map((p) => p.sourceId);

    updateTypedResource(t.db, "recurringProfiles", tpl.sourceId, { visibilityState: 2 });
    expect(listed()).not.toContain(tpl.sourceId);
    expect(listed({ visibilityState: "archived" })).toContain(tpl.sourceId);
    expect(due()).toContain(tpl.sourceId);

    deleteTypedResource(t.db, "recurringProfiles", tpl.sourceId);
    expect(listed({ visibilityState: "deleted" })).toContain(tpl.sourceId);
    expect(due()).not.toContain(tpl.sourceId);

    updateTypedResource(t.db, "recurringProfiles", tpl.sourceId, { visibilityState: 0 });
    expect(listed()).toContain(tpl.sourceId);
    expect(due()).toContain(tpl.sourceId);
  });
});
