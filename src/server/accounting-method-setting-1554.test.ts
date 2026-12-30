/**
 * Settings → Accounting → Accounting method (#1554): the business's method, which every report that
 * differs by method uses unless one asks for the other one for a single viewing.
 */
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { createTestApp, TEST_OWNER } from "./test-utils";

let app: ReturnType<typeof createTestApp>;
beforeEach(async () => {
  app = createTestApp();
  await api("POST", "setup", {
    business: {
      name: "Acme Inc.",
      country: "US",
      currency: "USD",
      timezone: "America/New_York",
      locale: "en-US",
    },
    owner: TEST_OWNER,
  });
});
afterEach(() => app.close());

async function request(method: string, path: string, body?: unknown) {
  const r = await app.request(method, `/api/${path}`, body);
  if (r.status < 200 || r.status >= 300)
    throw Object.assign(new Error(String(r.json.error)), { status: r.status });
  return r.json;
}
const api = async (method: string, path: string, body?: unknown) =>
  (await request(method, path, body)).data;
const failure = (p: Promise<unknown>) =>
  p.then(
    () => "",
    (e: Error & { status?: number }) => `${e.status} ${e.message}`,
  );
const method = async (report: string, extra = "") =>
  (await request("GET", `reports/${report}?start=2026-01-01&end=2026-12-31${extra}`))
    .accountingMethod as string;
const profile = async () => {
  const body = await request("GET", "business-profile");
  return (body.data ?? body).accountingMethod as string;
};

describe("the business's accounting method (#1554)", () => {
  it("is accrual until changed, as in FreshBooks", async () => {
    expect(await profile()).toBe("accrual");
    expect((await request("GET", "settings/accounting")).accountingMethod).toBe("accrual");
    expect(await method("profit-loss")).toBe("accrual");
  });

  it("is what every report uses when none is asked for, and one viewing can still switch", async () => {
    await api("PUT", "settings/accounting", { financialLockDate: "2025-12-31" });
    await api("PUT", "settings/accounting", { accountingMethod: "cash" });
    // Saving the method keeps the rest of the section.
    expect(await request("GET", "settings/accounting")).toMatchObject({
      accountingMethod: "cash",
      financialLockDate: "2025-12-31",
    });
    expect(await profile()).toBe("cash");
    for (const report of ["profit-loss", "tax-summary", "tax-payments", "revenue-by-client"])
      expect([report, await method(report)]).toEqual([report, "cash"]);

    // Asked for: that method, for this request only.
    expect(await method("profit-loss", "&method=accrual")).toBe("accrual");
    expect(await method("profit-loss")).toBe("cash");
    expect(await profile()).toBe("cash");

    await api("PUT", "settings/accounting", { accountingMethod: "accrual" });
    expect(await method("profit-loss")).toBe("accrual");
    expect(await method("profit-loss", "&method=cash")).toBe("cash");
  });

  it("refuses anything but accrual or cash", async () => {
    expect(await failure(api("PUT", "settings/accounting", { accountingMethod: "modified" }))).toBe(
      "400 Accounting method must be accrual or cash",
    );
    expect(await profile()).toBe("accrual");
  });
});
