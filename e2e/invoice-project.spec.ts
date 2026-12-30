// The invoice editor's Project setting (#1575) and a blank invoice from a project (#1576).
import { api, create, createClient, expect, pickClient, test, uniq } from "./helpers";

test("pick a project for a new invoice, change it when editing, and clear it with the client (#1575)", async ({
  page,
}) => {
  const client = await create(page, "clients", {
    organization: uniq("Acme Projects"),
    email: "jane@example.com",
    poNumber: "PO-CLIENT",
  });
  const other = await createClient(page, uniq("Globex Projects"));
  const website = await create(page, "projects", {
    title: uniq("Website"),
    clientSourceId: client.sourceId,
    projectType: "hourly_rate",
    rate: "100",
    poNumber: "PO-WEB",
  });
  const logo = await create(page, "projects", {
    title: uniq("Logo"),
    clientSourceId: client.sourceId,
    projectType: "hourly_rate",
    rate: "100",
  });
  const globexProject = await create(page, "projects", {
    title: uniq("Globex site"),
    clientSourceId: other.sourceId,
    projectType: "hourly_rate",
    rate: "100",
  });

  await page.goto("/invoices/new");
  const projectSelect = page.getByRole("combobox", { name: "Project", exact: true });
  await expect(projectSelect).toBeDisabled();
  await pickClient(page, client.organization);
  const po = page.getByRole("textbox", { name: "PO Number" });
  await expect(po).toHaveValue("PO-CLIENT");
  // Only this client's projects are offered.
  await expect(projectSelect.locator("option", { hasText: globexProject.title })).toHaveCount(0);
  await projectSelect.selectOption({ label: website.title });
  // The project's PO number replaces the client's suggestion.
  await expect(po).toHaveValue("PO-WEB");
  await page.getByRole("combobox", { name: "Item name" }).nth(0).fill("Design work");
  await page.getByRole("textbox", { name: "Rate" }).nth(0).fill("100");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page).toHaveURL(/\/invoices\/\d+$/);
  const id = page.url().split("/").pop();
  let saved = await api(page, "GET", `/api/resources/invoices/${id}`);
  expect(saved.data.rawJson.projectSourceId).toBe(String(website.sourceId));
  expect(saved.data.poNumber).toBe("PO-WEB");

  // Editing shows the current project and changes it.
  await page.goto(`/invoices/${id}/edit`);
  await expect(projectSelect).toHaveValue(String(website.sourceId));
  await projectSelect.selectOption({ label: logo.title });
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/invoices/${id}$`));
  saved = await api(page, "GET", `/api/resources/invoices/${id}`);
  expect(saved.data.rawJson.projectSourceId).toBe(String(logo.sourceId));

  // Switching to another client clears a project that isn't theirs.
  await page.goto(`/invoices/${id}/edit`);
  await expect(projectSelect).toHaveValue(String(logo.sourceId));
  await page.getByRole("button", { name: "Change Client" }).click();
  await page.getByPlaceholder("Search clients...").fill(other.organization);
  await page.getByRole("button", { name: other.organization }).click();
  await expect(projectSelect).toHaveValue("");
});

test("a project with nothing unbilled offers a blank invoice, linked to it (#1576)", async ({
  page,
}) => {
  const client = await createClient(page, uniq("Acme Blank"));
  const project = await create(page, "projects", {
    title: uniq("Blank project"),
    clientSourceId: client.sourceId,
    projectType: "hourly_rate",
    rate: "100",
  });
  await page.goto(`/projects/${project.sourceId}`);
  await page.getByRole("button", { name: "More Actions", exact: true }).click();
  await page.getByRole("menu").getByRole("menuitem", { name: "Generate Invoice" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("note")).toContainText("Nothing on");
  await expect(dialog.getByRole("button", { name: "Create Draft Invoice" })).toHaveCount(0);
  await dialog.getByRole("button", { name: "Create a Blank Invoice" }).click();
  await expect(page).toHaveURL(/\/invoices\/new/);
  await expect(page.getByRole("main")).toContainText(client.organization);
  await expect(page.getByRole("combobox", { name: "Project", exact: true })).toHaveValue(
    String(project.sourceId),
  );
  await page.getByRole("combobox", { name: "Item name" }).nth(0).fill("Kickoff");
  await page.getByRole("textbox", { name: "Rate" }).nth(0).fill("50");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page).toHaveURL(/\/invoices\/\d+$/);
  const id = page.url().split("/").pop();
  const saved = await api(page, "GET", `/api/resources/invoices/${id}`);
  expect(saved.data.clientSourceId).toBe(String(client.sourceId));
  expect(saved.data.rawJson.projectSourceId).toBe(String(project.sourceId));
});
