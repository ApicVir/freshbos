import AxeBuilder from "@axe-core/playwright";
import type { Page, TestInfo } from "@playwright/test";
import {
  api,
  create,
  createClient,
  createInvoice,
  expect,
  simulatedEmailsSince,
  test,
  uniq,
} from "./helpers";

/**
 * Automated accessibility checks (issue #414): axe-core on the key pages, open dialogs and menus,
 * and the signed-out pages. Any `serious` or `critical` WCAG 2.2 A/AA violation fails the test;
 * `moderate` and `minor` ones are logged and attached to the report.
 */
const TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];
const FAILING_IMPACTS = new Set(["serious", "critical"]);

async function expectNoSeriousViolations(page: Page, label: string, testInfo: TestInfo) {
  // Let data and fonts settle so axe sees the finished page, not a loading state.
  await page.waitForLoadState("networkidle").catch(() => {});
  const results = await new AxeBuilder({ page }).withTags(TAGS).analyze();
  const describe = (v: (typeof results.violations)[number]) =>
    `${v.impact} ${v.id}: ${v.help}\n${v.nodes
      .slice(0, 5)
      .map((n) => `    ${n.target.join(" ")}  ${n.failureSummary?.split("\n").join(" ") ?? ""}`)
      .join("\n")}`;
  const failing = results.violations.filter((v) => FAILING_IMPACTS.has(v.impact ?? ""));
  const other = results.violations.filter((v) => !FAILING_IMPACTS.has(v.impact ?? ""));
  if (other.length) {
    const text = other.map(describe).join("\n");
    console.log(`[a11y] ${label}: ${other.length} moderate/minor\n${text}`);
    await testInfo.attach(`axe ${label} (moderate)`, { body: text, contentType: "text/plain" });
  }
  expect.soft(failing.map(describe), `${label} (${page.url()})`).toEqual([]);
}

/** Opens `path` and waits for its main heading (pages render client-side after the shell). */
async function visit(page: Page, path: string) {
  await page.goto(path);
  await expect(page.getByRole("heading", { level: 1 }).first(), path).toBeVisible();
}

test("owner pages have no serious accessibility violations", async ({ page }, testInfo) => {
  test.setTimeout(240_000);
  const client = await createClient(page);
  const invoice = await createInvoice(page, client.sourceId, 450);
  const project = await create(page, "projects", {
    title: uniq("Website redesign"),
    clientSourceId: client.sourceId,
    projectType: "hourly_rate",
    billingMethod: "project_rate",
    rateAmount: 90,
  });

  const pages = [
    "/",
    "/invoices",
    "/invoices/new",
    `/invoices/${invoice.sourceId}`,
    `/invoices/${invoice.sourceId}/edit`,
    "/estimates",
    "/clients",
    `/clients/${client.sourceId}`,
    "/clients/new",
    "/expenses",
    "/expenses/new",
    "/payments",
    "/reports",
    "/reports/profit-loss",
    `/projects/${project.sourceId ?? project.id}`,
    "/time-tracking",
    "/accounting",
    "/settings",
    "/settings/business",
    "/settings/payments",
    "/items",
    "/bills",
    "/vendors",
    "/mileage",
    "/banking",
    "/team-members",
  ];
  for (const path of pages) {
    await visit(page, path);
    await expectNoSeriousViolations(page, path, testInfo);
  }
});

test("open dialogs and menus have no serious accessibility violations", async ({
  page,
}, testInfo) => {
  const client = await createClient(page);
  const invoice = await createInvoice(page, client.sourceId, 120);
  await visit(page, `/invoices/${invoice.sourceId}`);

  await page.getByRole("button", { name: "More Actions" }).first().click();
  await expect(page.getByRole("button", { name: "More Actions" }).first()).toHaveAttribute(
    "aria-expanded",
    "true",
  );
  await expectNoSeriousViolations(page, "More Actions menu", testInfo);
  await page.keyboard.press("Escape");

  await page.getByRole("button", { name: "Send..." }).click();
  const send = page.getByRole("dialog", { name: /^Send Invoice/ });
  await expect(send).toBeVisible();
  await expectNoSeriousViolations(page, "Send email dialog", testInfo);
  await page.keyboard.press("Escape");
  await expect(send).toBeHidden();

  await page.getByRole("button", { name: "Apply Credit" }).click();
  const apply = page.getByRole("dialog", { name: /^Apply Credit to Invoice/ });
  await expect(apply).toBeVisible();
  await expectNoSeriousViolations(page, "Apply Credit dialog", testInfo);
});

test("a dialog opens with Enter, keeps Tab inside, and Escape returns focus", async ({ page }) => {
  const client = await createClient(page);
  const invoice = await createInvoice(page, client.sourceId, 75);
  await visit(page, `/invoices/${invoice.sourceId}`);

  const opener = page.getByRole("button", { name: "Send..." });
  await opener.focus();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: /^Send Invoice/ });
  await expect(dialog).toBeVisible();
  await expect(dialog).toHaveAttribute("aria-modal", "true");

  // Focus moved into the dialog and stays there through more Tabs than it has controls.
  const insideDialog = () =>
    page.evaluate(() => Boolean(document.activeElement?.closest('[role="dialog"]')));
  await expect.poll(insideDialog).toBe(true);
  for (let i = 0; i < 30; i++) {
    await page.keyboard.press("Tab");
    expect(await insideDialog(), `focus left the dialog after ${i + 1} Tabs`).toBe(true);
  }
  await page.keyboard.press("Shift+Tab");
  expect(await insideDialog()).toBe(true);

  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(opener).toBeFocused();
});

test("signed-out pages have no serious accessibility violations", async ({
  page,
  browser,
}, testInfo) => {
  test.setTimeout(120_000);
  const client = await createClient(page);
  const invoice = await createInvoice(page, client.sourceId, 210);
  const { url } = await api(page, "GET", `/api/invoices/${invoice.sourceId}/share-link`);

  const context = await browser.newContext({ storageState: { cookies: [], origins: [] } });
  const anon = await context.newPage();

  for (const path of ["/login", "/recovery"]) {
    await anon.goto(path);
    await expect(anon.getByRole("heading").first()).toBeVisible();
    await expectNoSeriousViolations(anon, path, testInfo);
  }

  await anon.goto(url);
  await expect(anon.getByRole("main")).toContainText("$210.00");
  await expectNoSeriousViolations(anon, "client invoice view", testInfo);

  // The client portal: sign-in page, then signed in through the emailed one-time link.
  await anon.goto("/portal");
  await expect(anon.getByLabel("Email")).toBeVisible();
  await expectNoSeriousViolations(anon, "portal sign-in", testInfo);

  const since = Date.now() - 1000;
  await anon.getByLabel("Email").fill(client.email);
  await anon.getByRole("button", { name: "Email me a sign-in link" }).click();
  await expect(anon.getByRole("main")).toContainText(/emailed a sign-in link/);
  let signIn: string | undefined;
  await expect
    .poll(() => {
      signIn = simulatedEmailsSince(since)
        .map((text) => /https?:\/\/\S+\/portal#token=\S+/.exec(text)?.[0])
        .find(Boolean);
      return signIn;
    })
    .toBeTruthy();
  await anon.goto(signIn!);
  await anon.getByRole("button", { name: "Continue" }).click();
  await expect(anon.getByRole("main")).toContainText(client.organization);
  await expectNoSeriousViolations(anon, "signed-in portal", testInfo);
  await context.close();
});
