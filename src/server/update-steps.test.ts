import { afterEach, describe, expect, it } from "vite-plus/test";
import steps from "../../update-steps.json";
import { checkApiEndpointPermission } from "../shared/api-permissions";
import { resolveMemberPermissions } from "./services/auth-service";
import type { RoleName } from "./services/auth-service";
import { APP_VERSION } from "../shared/version";
import { resetReleaseCache } from "./ops/system";
import { writeSettingsSection } from "./settings-store";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "./test-utils";
import { parseUpdateSteps } from "./update-steps";

afterEach(() => resetReleaseCache());

type App = ReturnType<typeof createTestApp>;
const offline = async () => {
  throw new Error("offline");
};
const useStripe = (t: App) =>
  writeSettingsSection(t.services.db, "payments", {
    stripe: true,
    stripeSecretKey: "sk_test_steps",
    stripeWebhookSecret: "whsec_steps",
  });
const pending = async (t: App) =>
  (await t.request("GET", "/api/system/update")).json.steps.map(
    (s: { version: string }) => s.version,
  );

async function business(fetchImpl: (url: string) => Promise<Response> = offline) {
  const t = createTestApp({}, { fetch: fetchImpl });
  const setup = { business: TEST_BUSINESS, owner: TEST_OWNER };
  expect((await t.request("POST", "/api/setup", setup)).status).toBe(200);
  return t;
}

/** The next start of this business's database, on a version that lists steps for the first time. */
function updateFromBeforeSteps(t: App) {
  t.sqlite.exec("DELETE FROM app_meta WHERE key IN ('update-steps-done', 'cleaned-up')");
  createTestApp({}, { database: { db: t.services.db, sqlite: t.sqlite } });
}

describe("steps to do by hand after an update", () => {
  it("reads every step in update-steps.json", () => {
    expect(steps.steps.length).toBeGreaterThan(0);
    expect(parseUpdateSteps(steps)).toHaveLength(steps.steps.length);
  });

  it("lists the step of a skipped release until someone clicks Done", async () => {
    const t = await business();
    useStripe(t);
    updateFromBeforeSteps(t);
    expect(await pending(t)).toEqual(["0.8.54"]); // PayPal's isn't for this business
    const res = await t.request("POST", "/api/system/update", { stepsDone: APP_VERSION });
    expect(res.status).toBe(200);
    expect(await pending(t)).toEqual([]);
    t.close();
  });

  it("keeps a step of a newer release when an older page says Done", async () => {
    const t = await business();
    useStripe(t);
    updateFromBeforeSteps(t);
    await t.request("POST", "/api/system/update", { stepsDone: "0.8.53" });
    expect(await pending(t)).toEqual(["0.8.54"]);
    // A version that isn't installed is never marked as done.
    await t.request("POST", "/api/system/update", { stepsDone: "999.0.0" });
    const row = t.sqlite
      .prepare("SELECT value FROM app_meta WHERE key = 'update-steps-done'")
      .get() as { value: string };
    expect(row.value).toBe(APP_VERSION);
    t.close();
  });

  it("has none for a new business, or for one that starts using Stripe after the update", async () => {
    const t = await business();
    useStripe(t);
    expect(await pending(t)).toEqual([]);
    t.close();

    const later = await business();
    updateFromBeforeSteps(later);
    useStripe(later);
    expect(await pending(later)).toEqual([]);
    later.close();
  });

  it("adds the steps of every release up to the new one, and leaves out what it can't read", async () => {
    const step = (version: string, more: object = {}) => ({
      version,
      title: "Do a thing",
      text: "Like this.",
      ...more,
    });
    const t = await business(async (url) =>
      url.endsWith("/update-steps.json")
        ? Response.json({
            steps: [
              step("999.0.1"), // not released yet
              step("999.0.0", { for: "something-new" }),
              step("998.0.0"),
              step("998.0.0", { for: "paypal" }),
              step("0.0.1"),
              step("997.0.0", { doc: "https://example.com/" }),
              step("soon"),
              null,
            ],
          })
        : Response.json({ tag_name: "v999.0.0" }),
    );
    useStripe(t);
    updateFromBeforeSteps(t);
    expect(await pending(t)).toEqual(["0.8.54", "998.0.0", "999.0.0"]);
    // Done is for what's installed: the coming ones stay.
    await t.request("POST", "/api/system/update", { stepsDone: APP_VERSION });
    expect(await pending(t)).toEqual(["998.0.0", "999.0.0"]);
    t.close();
  });

  it("still lists them with UPDATE_CHECK=off, without asking GitHub", async () => {
    const asked: string[] = [];
    const t = createTestApp(
      { vars: { UPDATE_CHECK: "off" } },
      {
        fetch: async (url) => {
          asked.push(url);
          return offline();
        },
      },
    );
    await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
    useStripe(t);
    updateFromBeforeSteps(t);
    expect(await pending(t)).toEqual(["0.8.54"]);
    expect(asked.filter((url) => url.includes("github"))).toEqual([]);
    t.close();
  });

  it("is for owners and admins only", () => {
    const allowed = (role: RoleName) =>
      checkApiEndpointPermission("POST", "/api/system/update", {
        ...resolveMemberPermissions(role, undefined),
        role,
      }).allowed;
    expect(allowed("admin")).toBe(true);
    for (const role of ["manager", "accountant", "employee", "contractor"] as RoleName[])
      expect(allowed(role), role).toBe(false);
  });
});
