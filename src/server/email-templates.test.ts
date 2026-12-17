import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { clients, invoices } from "../db/schema";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "./test-utils";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
  vi.unstubAllGlobals();
});

async function setupWithEmail() {
  t = createTestApp({
    vars: { EMAIL_PROVIDER: "resend", EMAIL_API_KEY: "re_test", EMAIL_FROM: "billing@example.com" },
  });
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  const sent: Array<Record<string, any>> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init: RequestInit) => {
      sent.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify({ id: `msg_${sent.length}` }), { status: 200 });
    }),
  );
  t.db
    .insert(clients)
    .values({
      sourceId: "c1",
      organization: "Client Co",
      firstName: "Jane",
      email: "jane@example.com",
      rawJson: {},
    })
    .run();
  t.db
    .insert(invoices)
    .values({
      sourceId: "i1",
      invoiceNumber: "0042",
      clientSourceId: "c1",
      status: "draft",
      amount: "10.00",
      rawJson: {},
    })
    .run();
  return { t, sent };
}

describe("email templates", () => {
  it("serves the Settings templates to the send dialog and fills variables on send", async () => {
    const { t, sent } = await setupWithEmail();
    expect(
      (
        await t.request("PUT", "/api/settings/emails", {
          defaultSubject: "Invoice {{invoice_number}} for {{client_first_name}}",
          defaultEstimateSubject: "Estimate {{estimate_number}}",
          emailSignature: "— Acme",
          attachPdf: false,
        })
      ).status,
    ).toBe(200);
    const templates = await t.request("GET", "/api/emails/templates");
    expect(templates.json.data).toMatchObject({
      invoiceSubject: "Invoice {{invoice_number}} for {{client_first_name}}",
      estimateSubject: "Estimate {{estimate_number}}",
      signature: "— Acme",
      attachPdf: false,
      ccSelf: false,
    });

    const res = await t.request("POST", "/api/emails/send", {
      entityType: "invoice",
      entitySourceId: "i1",
      toEmail: "jane@example.com",
      subject: "Invoice {{invoice_number}} for {{client_first_name}}",
      body: "Hi {{client_first_name}}, see {{invoice_number}} from {{company_name}}.",
      attachPdf: false,
    });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(sent[0].subject).toBe("Invoice 0042 for Jane");
    expect(sent[0].text).toBe(`Hi Jane, see 0042 from ${TEST_BUSINESS.name}.`);
  });

  it("attaches the client statement for the chosen period, and refuses to send without a requested PDF", async () => {
    const { t, sent } = await setupWithEmail();
    const ok = await t.request("POST", "/api/emails/send", {
      entityType: "client_statement",
      clientSourceId: "c1",
      entitySourceId: "c1",
      toEmail: "jane@example.com",
      subject: "Your statement",
      body: "Attached.",
      attachPdf: true,
      periodStart: "2026-01-01",
      periodEnd: "2026-06-30",
    });
    expect(ok.status, JSON.stringify(ok.json)).toBe(200);
    expect(ok.json.data.clientSourceId).toBe("c1");
    expect(sent[0].attachments[0].filename).toBe("Statement-2026-06-30.pdf");

    const missing = await t.request("POST", "/api/emails/send", {
      entityType: "client_statement",
      clientSourceId: "nope",
      toEmail: "jane@example.com",
      subject: "Your statement",
      body: "Attached.",
      attachPdf: true,
    });
    expect(missing.status).toBe(400);
    expect(sent).toHaveLength(1);
  });
});
