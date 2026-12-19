/**
 * Agreements clients e-sign (#361): templates and merge fields, signing in order with typed and
 * drawn signatures, the countersignature, the signed PDF and its audit trail, the tamper checks
 * (SHA-256 of the signed text and of the stored PDF), decline, void, expiry, reminders, the "when
 * signed" actions and permissions.
 */
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import * as schema from "../../db/schema";
import { agreementHashInput, sha256Hex } from "../../shared/agreements";
import { checkApiEndpointPermission } from "../../shared/api-permissions";
import { ROLE_DEFINITIONS } from "../../shared/roles";
import { createTypedResource } from "../repositories/resources";
import { createSession, resetRateLimit } from "../services/auth-store";
import { createTeamMemberRecord } from "../services/auth-service";
import { configureEmailBinding } from "../services/email-service";
import type { EmailBinding } from "../services/email-service";
import { writeSettingsSection } from "../settings-store";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { agreementsPendingAt, runAgreementsStep } from "./agreements";
import type { AgreementDeps } from "./agreements";
import { readablePdf } from "../pdf-test-text";

/** A 1×1 PNG, as the signature pad sends a drawing. */
const PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

type App = ReturnType<typeof createTestApp>;
let t: App;
let owner = "";
let sends: Array<{ to: string[]; subject: string; text: string; attachments: string[] }>;
let clientId = "";

const any = (v: unknown) => v as Record<string, any>;

beforeEach(async () => {
  t = createTestApp();
  resetRateLimit("setup-ip:unknown");
  for (const bucket of ["agreement", "agreement-viewed", "agreement-sign", "pdf"])
    resetRateLimit(`public:${bucket}:unknown`);
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  owner = t.getCookie();
  sends = [];
  const binding: EmailBinding = {
    send: vi.fn(async (m) => {
      sends.push({
        to: m.to,
        subject: m.subject,
        text: String(m.text ?? ""),
        attachments: (m.attachments ?? []).map((a: { filename: string }) => a.filename),
      });
      return { messageId: `<m${sends.length}@example.com>` };
    }),
  };
  configureEmailBinding(binding);
  writeSettingsSection(t.db, "emails", { provider: "cloudflare", smtpFrom: "billing@example.com" });
  clientId = any(
    createTypedResource(t.db, "clients", {
      organization: "Globex Corp",
      firstName: "Sam",
      lastName: "Client",
      email: "sam@example.com",
    }),
  ).sourceId;
});

afterEach(() => {
  configureEmailBinding(null);
  t.close();
});

function as(cookie: string) {
  t.setCookie(cookie);
  return t;
}

/** The signing link token from the last email sent to `email`. */
function tokenFor(email: string): string {
  const mail = [...sends].reverse().find((s) => s.to.includes(email) && s.text.includes("/sign/"));
  const m = mail ? /\/sign\/([A-Za-z0-9_-]+)/.exec(mail.text) : null;
  if (!m) throw new Error(`No signing link sent to ${email}`);
  return m[1];
}

async function draft(body: Record<string, unknown> = {}) {
  const res = await as(owner).request("POST", "/api/agreements", {
    title: "Services agreement with {{client.name}}",
    bodyHtml:
      "<p>{{client.name}} hires {{business.name}} for {{agreement.amount}}, from {{agreement.effective_date}}.</p>",
    clientSourceId: clientId,
    amount: "1500",
    currencyCode: "USD",
    effectiveDate: "2027-01-04",
    signers: [
      { name: "Sam Client", email: "sam@example.com" },
      { name: "Pat Partner", email: "pat@example.com" },
    ],
    ...body,
  });
  expect(res.status, JSON.stringify(res.json)).toBe(201);
  return res.json.data as Record<string, any>;
}

const sign = (
  token: string,
  signature: Record<string, unknown>,
  extra: Record<string, unknown> = {},
) =>
  t.request("POST", `/api/public/agreements/${token}/sign`, {
    signature,
    consent: true,
    ...extra,
  });

describe("agreements", () => {
  it("fills merge fields when sent, signs in order (typed then drawn), countersigns and stores a signed PDF with its audit trail", async () => {
    const a = await draft({ signingOrder: true, requiresCountersign: true });
    expect(a.status).toBe("draft");
    expect(a.preview.html).toContain("Globex Corp hires Acme Inc. for $1,500.00");
    expect(a.agreementNumber).toBe("AGR-0001");

    const sent = await as(owner).request("POST", `/api/agreements/${a.sourceId}/send`, {});
    expect(sent.status, JSON.stringify(sent.json)).toBe(200);
    expect(sent.json.data.title).toBe("Services agreement with Globex Corp");
    expect(sent.json.data.contentHtml).toContain("January 4, 2027");
    const hash = sent.json.data.contentHash as string;
    expect(hash).toBe(
      await sha256Hex(agreementHashInput(sent.json.data.title, sent.json.data.contentHtml)),
    );
    // In order: only the first signer is emailed, and the link isn't kept in the email history.
    expect(sends.map((s) => s.to[0])).toEqual(["sam@example.com"]);
    expect(sends[0].subject).toBe("Please sign: Services agreement with Globex Corp");
    const stored = t.db.select().from(schema.sentEmails).all();
    expect(stored.every((e) => !String(e.body).includes("/sign/"))).toBe(true);

    // The second signer's link doesn't work before it's their turn: there isn't one yet.
    expect(() => tokenFor("pat@example.com")).toThrow();
    const sam = tokenFor("sam@example.com");
    t.setCookie("");
    const page = await t.request("GET", `/api/public/agreements/${sam}`);
    expect(page.status).toBe(200);
    expect(page.json.data.you).toMatchObject({ canSign: true, name: "Sam Client" });
    expect(page.json.data.agreement).toMatchObject({ intact: true, contentHash: hash });
    expect(JSON.stringify(page.json)).not.toContain("pat@example.com");
    await t.request("POST", `/api/public/agreements/${sam}/viewed`, {});

    // Consent and a name are required.
    expect(
      (await sign(sam, { type: "typed", text: "Sam Client" }, { consent: false })).status,
    ).toBe(400);
    expect(
      (await sign(sam, { type: "drawn", text: "Sam Client", image: "data:image/gif;base64,R0lG" }))
        .status,
    ).toBe(400);
    const s1 = await sign(sam, { type: "typed", text: "Sam Client" }, { contentHash: hash });
    expect(s1.status, JSON.stringify(s1.json)).toBe(200);
    expect((await sign(sam, { type: "typed", text: "Sam Client" })).status).toBe(409);

    // The next signer is emailed now.
    const pat = tokenFor("pat@example.com");
    const s2 = await sign(
      pat,
      { type: "drawn", text: "Pat Partner", image: PNG },
      { contentHash: hash },
    );
    expect(s2.status, JSON.stringify(s2.json)).toBe(200);

    let detail = (await as(owner).request("GET", `/api/agreements/${a.sourceId}`)).json.data;
    expect(detail.status).toBe("awaiting_countersign");
    expect(detail.signers.map((s: any) => [s.status, s.signature.type])).toEqual([
      ["signed", "typed"],
      ["signed", "drawn"],
    ]);

    const cs = await as(owner).request("POST", `/api/agreements/${a.sourceId}/countersign`, {
      signature: { type: "typed", text: "Jane Doe" },
      consent: true,
      contentHash: hash,
    });
    expect(cs.status, JSON.stringify(cs.json)).toBe(200);
    detail = cs.json.data;
    expect(detail.status).toBe("completed");
    expect(detail.signedPdfHash).toMatch(/^[0-9a-f]{64}$/);
    expect(detail.trail.map((e: any) => e.text)).toEqual([
      "Created by Jane Doe",
      "Sent to Sam Client <sam@example.com>",
      "Opened by Sam Client",
      "Signed by Sam Client (typed signature)",
      "Sent to Pat Partner <pat@example.com>",
      "Signed by Pat Partner (drawn signature)",
      "Countersigned by Jane Doe (typed signature)",
      "Completed: everyone signed",
    ]);

    // The signed PDF: stored in R2 with its SHA-256, emailed to both signers, downloadable by both sides.
    const key = `agreements/${a.sourceId}/signed.pdf`;
    const bytes = t.storage.objects.get(key)!;
    expect(new TextDecoder().decode(bytes.slice(0, 5))).toBe("%PDF-");
    expect(await sha256Hex(bytes)).toBe(detail.signedPdfHash);
    const pdfText = readablePdf(bytes);
    expect(pdfText).toContain(hash);
    expect(pdfText).toContain("AUDIT TRAIL");
    const completedMails = sends.filter((s) => s.subject.startsWith("Signed:"));
    expect(completedMails.map((s) => s.to[0]).sort()).toEqual([
      "pat@example.com",
      "sam@example.com",
    ]);
    expect(completedMails[0].attachments).toEqual(["Agreement-AGR-0001-signed.pdf"]);
    const own = await t.app.request(`https://books.example.com/api/agreements/${a.sourceId}/pdf`, {
      headers: { Cookie: owner },
    });
    expect(own.status).toBe(200);
    expect(await sha256Hex(new Uint8Array(await own.arrayBuffer()))).toBe(detail.signedPdfHash);
    const theirs = await t.app.request(
      `https://books.example.com/api/public/agreements/${pat}/pdf`,
    );
    expect(theirs.status).toBe(200);
    expect(theirs.headers.get("content-disposition")).toContain("Agreement-AGR-0001-signed.pdf");

    // Every step is in the audit log (app events).
    const types = t.db
      .select()
      .from(schema.appEvents)
      .all()
      .map((e) => e.type)
      .filter((x) => x.startsWith("agreements."));
    expect(types).toEqual(
      expect.arrayContaining([
        "agreements.create",
        "agreements.sent",
        "agreements.viewed",
        "agreements.signed",
        "agreements.awaiting_countersign",
        "agreements.countersigned",
        "agreements.completed",
      ]),
    );
  });

  it("refuses to sign text that changed after it was sent, and a stored PDF that changed", async () => {
    const a = await draft({ signers: [{ name: "Sam Client", email: "sam@example.com" }] });
    const sent = (await as(owner).request("POST", `/api/agreements/${a.sourceId}/send`, {})).json
      .data;
    const token = tokenFor("sam@example.com");
    t.setCookie("");

    // The page shows one text, the signer posts the fingerprint of another: refused.
    const wrong = await sign(
      token,
      { type: "typed", text: "Sam Client" },
      { contentHash: "0".repeat(64) },
    );
    expect(wrong.status).toBe(409);
    expect(wrong.json.code).toBe("content_changed");

    // The stored text is changed behind the fingerprint's back.
    t.sqlite
      .prepare("UPDATE agreements SET content_html = ? WHERE source_id = ?")
      .run("<p>Globex Corp owes everything.</p>", a.sourceId);
    const page = await t.request("GET", `/api/public/agreements/${token}`);
    expect(page.json.data.agreement.intact).toBe(false);
    expect(page.json.data.you.canSign).toBe(false);
    const tampered = await sign(
      token,
      { type: "typed", text: "Sam Client" },
      { contentHash: sent.contentHash },
    );
    expect(tampered.status).toBe(409);
    expect(tampered.json.code).toBe("content_changed");
    expect((await as(owner).request("GET", `/api/agreements/${a.sourceId}`)).json.data.intact).toBe(
      false,
    );

    // Put the text back: it signs, completes, and the stored PDF is checked when downloaded.
    t.sqlite
      .prepare("UPDATE agreements SET content_html = ? WHERE source_id = ?")
      .run(sent.contentHtml, a.sourceId);
    t.setCookie("");
    expect((await sign(token, { type: "typed", text: "Sam Client" })).status).toBe(200);
    const key = `agreements/${a.sourceId}/signed.pdf`;
    const pdf = t.storage.objects.get(key)!;
    t.storage.objects.set(key, new Uint8Array([...pdf.slice(0, -10), 1, 2, 3]));
    const res = await t.app.request(`https://books.example.com/api/public/agreements/${token}/pdf`);
    expect(res.status).toBe(409);
  });

  it("won't send with an unknown merge field, and a sent agreement can't be edited", async () => {
    const a = await draft({ bodyHtml: "<p>Hello {{client.nmae}}</p>" });
    const res = await as(owner).request("POST", `/api/agreements/${a.sourceId}/send`, {});
    expect(res.status).toBe(400);
    expect(res.json.error).toContain("{{client.nmae}}");
    await as(owner).request("PUT", `/api/agreements/${a.sourceId}`, { bodyHtml: "<p>Hello</p>" });
    expect((await as(owner).request("POST", `/api/agreements/${a.sourceId}/send`, {})).status).toBe(
      200,
    );
    const edit = await as(owner).request("PUT", `/api/agreements/${a.sourceId}`, {
      title: "Other",
    });
    expect(edit.status).toBe(409);
  });

  it("creates from a template, and lists templates", async () => {
    const tpl = await as(owner).request("POST", "/api/agreements/templates", {
      name: "Retainer",
      title: "Retainer for {{client.name}}",
      bodyHtml: "<p>Monthly {{recurring.amount}}</p><script>alert(1)</script>",
    });
    expect(tpl.status).toBe(201);
    expect(tpl.json.data.bodyHtml).not.toContain("script");
    const a = await as(owner).request("POST", "/api/agreements", {
      templateSourceId: tpl.json.data.sourceId,
      clientSourceId: clientId,
    });
    expect(a.json.data.title).toBe("Retainer for {{client.name}}");
    expect(a.json.data.preview.title).toBe("Retainer for Globex Corp");
    expect((await t.request("GET", "/api/agreements/templates")).json.data).toHaveLength(1);
  });

  it("a signer can decline with a reason; the business can void; drafts and voided ones can be deleted", async () => {
    const a = await draft();
    await as(owner).request("POST", `/api/agreements/${a.sourceId}/send`, {});
    t.setCookie("");
    const declined = await t.request(
      "POST",
      `/api/public/agreements/${tokenFor("pat@example.com")}/decline`,
      {
        reason: "Wrong amount",
      },
    );
    expect(declined.status).toBe(200);
    const d = (await as(owner).request("GET", `/api/agreements/${a.sourceId}`)).json.data;
    expect(d.status).toBe("declined");
    expect(d.signers[1]).toMatchObject({ status: "declined", declineReason: "Wrong amount" });
    t.setCookie("");
    expect(
      (await sign(tokenFor("sam@example.com"), { type: "typed", text: "Sam Client" })).status,
    ).toBe(409);

    const b = await draft();
    await as(owner).request("POST", `/api/agreements/${b.sourceId}/send`, {});
    const before = sends.length;
    const voided = await as(owner).request("POST", `/api/agreements/${b.sourceId}/void`, {
      reason: "Sent by mistake",
    });
    expect(voided.json.data.status).toBe("voided");
    expect(sends.slice(before).map((s) => s.subject)).toEqual([
      "Cancelled: Services agreement with Globex Corp",
      "Cancelled: Services agreement with Globex Corp",
    ]);
    t.setCookie("");
    const page = await t.request("GET", `/api/public/agreements/${tokenFor("sam@example.com")}`);
    expect(page.json.data.agreement.status).toBe("voided");
    expect((await as(owner).request("DELETE", `/api/agreements/${b.sourceId}`)).status).toBe(200);
    t.setCookie("");
    expect(
      (await t.request("GET", `/api/public/agreements/${tokenFor("sam@example.com")}`)).status,
    ).toBe(404);
  });

  it("expires after the sign-by date and reminds signers who haven't signed", async () => {
    const a = await draft({ reminderDays: 2, expiresOn: "2099-01-31" });
    await as(owner).request("POST", `/api/agreements/${a.sourceId}/send`, {});
    const deps: AgreementDeps = {
      db: t.db,
      sqlite: t.sqlite,
      storage: t.storage,
      recordEvent: t.services.recordEvent,
      linkBase: "https://books.example.com",
    };
    const due = agreementsPendingAt(t.db)!;
    expect(due - Date.now()).toBeGreaterThan(1.9 * 86_400_000);
    const before = sends.length;
    await runAgreementsStep(deps, new Date(due + 1000));
    const reminders = sends.slice(before);
    expect(reminders.map((s) => s.subject)).toEqual([
      "Reminder: Services agreement with Globex Corp is waiting for your signature",
      "Reminder: Services agreement with Globex Corp is waiting for your signature",
    ]);
    expect(reminders[0].text).toContain("/sign/");
    // Not again until another two days have passed.
    await runAgreementsStep(deps, new Date(due + 2000));
    expect(sends.length).toBe(before + 2);

    t.db
      .update(schema.agreements)
      .set({ expiresOn: "2020-01-01" })
      .where(eq(schema.agreements.sourceId, a.sourceId))
      .run();
    await runAgreementsStep(deps);
    const row = t.db
      .select()
      .from(schema.agreements)
      .where(eq(schema.agreements.sourceId, a.sourceId))
      .get()!;
    expect(row.status).toBe("expired");
    t.setCookie("");
    expect(
      (await sign(tokenFor("sam@example.com"), { type: "typed", text: "Sam Client" })).status,
    ).toBe(409);
  });

  it("when signed, sends the linked draft invoice and activates the linked recurring template", async () => {
    const invoice = any(
      createTypedResource(t.db, "invoices", {
        clientSourceId: clientId,
        lines: [{ name: "First month", qty: 1, unitCost: 1500 }],
      }),
    );
    const template = any(
      createTypedResource(t.db, "recurringProfiles", {
        clientSourceId: clientId,
        frequency: "m",
        status: "paused",
        lines: [{ name: "Retainer", qty: 1, unitCost: 1500 }],
      }),
    );
    const a = await draft({
      signers: [{ name: "Sam Client", email: "sam@example.com" }],
      invoiceSourceId: invoice.sourceId,
      onSignedSendInvoice: true,
      recurringProfileSourceId: template.sourceId,
      onSignedActivateRecurring: true,
    });
    await as(owner).request("POST", `/api/agreements/${a.sourceId}/send`, {});
    t.setCookie("");
    expect(
      (await sign(tokenFor("sam@example.com"), { type: "typed", text: "Sam Client" })).status,
    ).toBe(200);
    const d = (await as(owner).request("GET", `/api/agreements/${a.sourceId}`)).json.data;
    expect(d.onSignedResult).toMatchObject({ invoice: { ok: true }, recurring: { ok: true } });
    const inv = t.db
      .select()
      .from(schema.invoices)
      .where(eq(schema.invoices.sourceId, invoice.sourceId))
      .get()!;
    expect(String(inv.status).toLowerCase()).not.toBe("draft");
    const rec = t.db
      .select()
      .from(schema.recurringProfiles)
      .where(eq(schema.recurringProfiles.sourceId, template.sourceId))
      .get()!;
    expect(rec.status).toBe("active");
    expect(sends.some((s) => s.to.includes("sam@example.com") && /invoice/i.test(s.subject))).toBe(
      true,
    );
  });
});

describe("agreement permissions", () => {
  const perms = (role: keyof typeof ROLE_DEFINITIONS) => ROLE_DEFINITIONS[role];

  it("reads with Estimates, changes with Create Invoices, countersigns as owner or admin", () => {
    const check = (role: keyof typeof ROLE_DEFINITIONS, method: string, path: string) =>
      checkApiEndpointPermission(method, path, perms(role)).allowed;
    expect(check("manager", "GET", "/api/agreements")).toBe(true);
    expect(check("manager", "POST", "/api/agreements")).toBe(true);
    expect(check("manager", "POST", "/api/agreements/agr-1/send")).toBe(true);
    expect(check("manager", "POST", "/api/agreements/agr-1/countersign")).toBe(false);
    expect(check("admin", "POST", "/api/agreements/agr-1/countersign")).toBe(true);
    for (const role of ["accountant", "employee", "contractor"] as const) {
      expect(check(role, "GET", "/api/agreements")).toBe(false);
      expect(check(role, "POST", "/api/agreements")).toBe(false);
    }
  });

  it("is enforced on the API", async () => {
    const member = (email: string, role: "manager" | "employee") => {
      const m = createTeamMemberRecord(
        t.db,
        { email, firstName: "Sam", role },
        { status: "Active" },
      );
      return `freshbos_session=${createSession(t.sqlite as never, m.userSourceId).token}`;
    };
    const manager = member("manager@example.com", "manager");
    const employee = member("employee@example.com", "employee");
    const a = await draft({
      requiresCountersign: true,
      signers: [{ name: "Sam Client", email: "sam@example.com" }],
    });
    expect((await as(employee).request("GET", "/api/agreements")).status).toBe(403);
    expect((await as(employee).request("POST", "/api/agreements", { title: "x" })).status).toBe(
      403,
    );
    expect((await as(manager).request("GET", "/api/agreements")).status).toBe(200);
    expect(
      (await as(manager).request("POST", `/api/agreements/${a.sourceId}/send`, {})).status,
    ).toBe(200);
    t.setCookie("");
    expect(
      (await sign(tokenFor("sam@example.com"), { type: "typed", text: "Sam Client" })).status,
    ).toBe(200);
    const cs = await as(manager).request("POST", `/api/agreements/${a.sourceId}/countersign`, {
      signature: { type: "typed", text: "Sam Manager" },
      consent: true,
    });
    expect(cs.status).toBe(403);
    // Signing links can't be used to read anything in the app.
    t.setCookie("");
    expect((await t.request("GET", `/api/agreements/${a.sourceId}`)).status).toBe(401);
  });
});
