import { expectNoSeriousViolations } from "./axe-helpers";
import { expect, test } from "./helpers";
import type { Page } from "@playwright/test";
import type { PluginInfo, PluginReport } from "../src/shared/plugins";

/**
 * Settings → Plugins (src/client/pages/plugins-settings.tsx): how a sync the person starts shows its
 * result. The API is faked: plugins need Cloudflare's sandbox and an account in the other app.
 */
const nothingNew: PluginReport = {
  added: 0,
  changed: 0,
  removed: 0,
  refused: 0,
  reasons: [],
  notes: [],
};

async function openToggl(page: Page, result: { report?: PluginReport; error?: string }) {
  const toggl: PluginInfo = {
    id: "toggl",
    name: "Toggl",
    version: "0.1.0",
    description:
      "Sends your clients and projects to Toggl, and brings the time you track there back.",
    hosts: ["focus.toggl.com"],
    permissions: ["projects:read", "time:write"],
    key: { label: "Toggl API key", help: "Make one in Toggl. It starts with toggl_sk_." },
    settings: [],
    connection: {
      settings: {},
      lastRunAt: new Date(Date.now() - 3_600_000).toISOString(),
      lastError: null,
      lastReport: nothingNew,
    },
  };
  let finish = () => {};
  const finished = new Promise<void>((resolve) => (finish = resolve));
  await page.route("**/api/plugins", (route) =>
    route.fulfill({ json: { available: true, data: [toggl] } }),
  );
  await page.route("**/api/plugins/toggl/sync", async (route) => {
    await finished;
    toggl.connection = {
      settings: {},
      lastRunAt: new Date().toISOString(),
      lastError: result.error ?? null,
      lastReport: result.report ?? null,
    };
    await route.fulfill({ json: { data: toggl } });
  });
  await page.goto("/settings/plugins");
  await page.getByRole("button", { name: "Manage Toggl" }).click();
  await page.getByRole("button", { name: "Sync now" }).click();
  return { card: page.getByRole("region", { name: "Toggl" }), finish };
}

test("a sync shows that it's working, then says what came over", async ({ page }, testInfo) => {
  // The contrast check would otherwise sometimes read the toast's colors while it fades in.
  await page.emulateMedia({ reducedMotion: "reduce" });
  const { card, finish } = await openToggl(page, { report: nothingNew });
  const syncing = card.getByRole("button", { name: "Syncing…" });
  await expect(syncing.locator("svg")).toHaveClass(/\bspin\b/);

  finish();
  await expect(page.locator(".toast.success")).toHaveText("Toggl synced. Nothing new.");
  await expect(card.locator("svg.lucide-circle-check")).toBeVisible();
  await expectNoSeriousViolations(page, "plugins after a sync", testInfo);
});

test("time that wasn't accepted gets no green check", async ({ page }) => {
  const reason = "This month is locked.";
  const { card, finish } = await openToggl(page, {
    report: { ...nothingNew, added: 1, refused: 2, reasons: [reason] },
  });
  finish();
  await expect(page.locator(".toast")).toHaveText(
    "Toggl synced. Time entries: 1 added, 2 not accepted.",
  );
  await expect(page.locator(".toast.success")).toHaveCount(0);
  await expect(card.getByText(reason)).toBeVisible();
  await expect(card.locator("svg.lucide-circle-check")).toHaveCount(0);
});

test("a sync that failed says why, and never that it worked", async ({ page }) => {
  const { card, finish } = await openToggl(page, { error: "Toggl refused the key." });
  finish();
  await expect(card.getByRole("alert")).toContainText("Toggl refused the key.");
  await expect(page.locator(".toast")).toHaveCount(0);
});
