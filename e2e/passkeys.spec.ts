import { expect, test, uniq } from "./helpers";
import { newLogin } from "./business-helpers";

/**
 * Passkeys (#1495, docs/two-factor-and-passkeys.md): add one in My Account, sign in with it, rename
 * and remove it. Chrome's virtual authenticator (DevTools protocol) plays the phone or laptop.
 */
test("a passkey added in My Account signs in without the password", async ({ page, browser }) => {
  const person = await newLogin(page, browser, { role: "employee", businessId: "primary" });
  try {
    const me = person.page;
    const cdp = await person.context.newCDPSession(me);
    await cdp.send("WebAuthn.enable");
    await cdp.send("WebAuthn.addVirtualAuthenticator", {
      options: {
        protocol: "ctap2",
        transport: "internal",
        hasResidentKey: true,
        hasUserVerification: true,
        isUserVerified: true,
        automaticPresenceSimulation: true,
      },
    });

    await me.goto("/account");
    const section = me.locator("section").filter({ hasText: "Passkeys" });
    await expect(section).toContainText("No passkeys yet.");
    const name = uniq("Work laptop");
    await section.getByLabel("New passkey name").fill(name);
    await section.getByRole("button", { name: "Add a passkey" }).click();
    const confirm = me.getByRole("dialog", { name: "Add a passkey" });
    await confirm.getByLabel("Your password").fill(person.password);
    await confirm.getByRole("button", { name: "Continue" }).click();
    await expect(me.getByText("Passkey added")).toBeVisible();
    await expect(section).toContainText(name);

    // Signed out, the passkey signs in with no password and no code.
    await person.context.clearCookies();
    await me.goto("/login");
    const menu = me.getByRole("button", { name: "Account menu" });
    await expect(me.getByRole("heading", { name: "Sign in" }).or(menu)).toBeVisible();
    // The browser may already have offered it in the email field's autofill.
    if (!(await menu.isVisible()))
      await me
        .getByRole("button", { name: "Sign in with a passkey" })
        .click({ timeout: 5_000 })
        .catch(() => {});
    await expect(menu).toBeVisible();

    // Rename it, then remove it (the confirmation is accepted by newLogin's dialog handler).
    await me.goto("/account");
    const renamed = uniq("Phone");
    await section.getByRole("button", { name: "Rename" }).click();
    await section.getByLabel("Passkey name", { exact: true }).fill(renamed);
    await section.getByRole("button", { name: "Save" }).click();
    await expect(section).toContainText(renamed);
    await section.getByRole("button", { name: "Remove" }).click();
    await expect(me.getByText("Passkey removed")).toBeVisible();
    await expect(section).toContainText("No passkeys yet.");
  } finally {
    await person.context.close();
  }
});
