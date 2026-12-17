/**
 * Actions that other features rely on must get through the action op's allowlist and record checks
 * over HTTP (as the UI calls them), not only when called on the repository directly.
 */
import { afterEach, describe, expect, it } from "vitest";
import { resetRateLimit } from "../services/auth-store";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

async function owner() {
  t = createTestApp();
  resetRateLimit("setup-ip:unknown");
  expect((await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status).toBe(200);
  const client = (await t.request("POST", "/api/resources/clients", { organization: "Acme Inc.", email: "jane@example.com" })).json.data;
  return { t, client };
}

describe("actions over HTTP", () => {
  it("Generate Invoice Now on a recurring template", async () => {
    const { t, client } = await owner();
    const tpl = (await t.request("POST", "/api/resources/recurringProfiles", { clientSourceId: client.sourceId, nextDate: "2999-01-01", amount: 100 })).json.data;
    const res = await t.request("POST", `/api/resources/recurringProfiles/${tpl.sourceId}/actions/generate_now`, {});
    expect(res.status).toBe(200);
    expect(res.json.invoiceSourceId).toBeTruthy();
  });

  it("invoicing a client's unbilled time through timeEntries/all", async () => {
    const { t, client } = await owner();
    await t.request("POST", "/api/resources/timeEntries", { clientSourceId: client.sourceId, duration: 3600 });
    const res = await t.request("POST", "/api/resources/timeEntries/all/actions/generate_invoice", { clientSourceId: client.sourceId, rate: 100 });
    expect(res.status).toBe(200);
    expect(res.json.ok).toBe(true);
  });

  it("still refuses actions nobody implements", async () => {
    const { t, client } = await owner();
    expect((await t.request("POST", `/api/resources/clients/${client.sourceId}/actions/launch_rockets`, {})).status).toBe(400);
  });
});
