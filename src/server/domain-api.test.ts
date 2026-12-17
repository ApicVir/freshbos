import { afterEach, describe, expect, it } from "vite-plus/test";
import { invoices } from "../db/schema";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "./test-utils";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

async function setupOwner() {
  t = createTestApp();
  const res = await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
  expect(res.status).toBe(200);
  return t;
}

describe("documents", () => {
  it("sends a CSP header on document HTML", async () => {
    await setupOwner();
    t!.db
      .insert(invoices)
      .values({
        sourceId: "1001",
        invoiceNumber: "0001",
        status: "sent",
        amount: "100.00",
        outstanding: "100.00",
        currencyCode: "USD",
        rawJson: {},
      })
      .run();

    const html = await t!.app.request("https://books.example.com/api/invoices/1001/pdf", {
      headers: { Cookie: t!.getCookie() },
    });
    expect(html.status).toBe(200);
    expect(html.headers.get("content-security-policy")).toMatch(/default-src 'none'/);

    // The public portal (token-scoped PDFs, accept) is tested against the ops in src/server/ops/public.test.ts.
  });
});

describe("business settings", () => {
  it("seeds expense categories at setup, persists fiscal year and timezone, and allows the expenseDuplicates section", async () => {
    await setupOwner();
    const cats = t!.sqlite.prepare("SELECT COUNT(*) AS n FROM expense_categories").get() as {
      n: number;
    };
    expect(cats.n).toBeGreaterThan(5);

    expect(
      (await t!.request("PUT", "/api/settings/finance", { fiscalYearStart: "July" })).status,
    ).toBe(200);
    const row = t!.sqlite
      .prepare("SELECT fiscal_year_end, raw_json FROM business_settings")
      .get() as { fiscal_year_end: string; raw_json: string };
    expect(row.fiscal_year_end).toBe("06");
    expect(JSON.parse(row.raw_json).timezone).toBe("America/New_York");
    // Saving other finance fields keeps the fiscal year end.
    await t!.request("PUT", "/api/settings/finance", { taxName: "VAT" });
    expect(
      (
        t!.sqlite.prepare("SELECT fiscal_year_end FROM business_settings").get() as {
          fiscal_year_end: string;
        }
      ).fiscal_year_end,
    ).toBe("06");

    const dup = await t!.request("PUT", "/api/settings/expenseDuplicates", {
      ignoredGroups: ["a|1|USD"],
    });
    expect(dup.status).toBe(200);
    expect((await t!.request("GET", "/api/settings/expenseDuplicates")).json).toEqual({
      ignoredGroups: ["a|1|USD"],
    });
    expect((await t!.request("PUT", "/api/settings/auth", { x: 1 })).status).toBe(400);
  });
});

describe("team and banking guards", () => {
  it("refuses to archive your own account", async () => {
    await setupOwner();
    const me = await t!.request("GET", "/api/auth/session");
    const id = me.json.user.sourceId ?? me.json.user.id;
    const res = await t!.request("PUT", `/api/team-members/${id}`, { status: "Archived" });
    expect(res.status).toBe(403);
    expect(res.json.error).toMatch(/your own account/);
  });
});
