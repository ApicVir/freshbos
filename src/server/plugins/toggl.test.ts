/** The Toggl plugin's own code (plugins/toggl/index.js), as it ships, against a Toggl that keeps its rules. */
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { findPlugin } from "./catalog";

type Project = { id: string; name: string; client: { id: string; name: string } | null };

const { sync } = (await import(
  /* @vite-ignore */ `data:text/javascript,${encodeURIComponent(findPlugin("toggl")!.code)}`
)) as { sync(input: unknown): Promise<{ state: unknown }> };

let clients: Array<{ id: number; name: string }>;
let projects: Array<{ id: number; name: string; client_id?: number }>;

const run = (list: Project[], state: unknown = null) =>
  sync({ projects: list, from: "", to: "", state, settings: { workspace: "" } });
const project = (id: string, name: string, clientId: string, client: string): Project => ({
  id,
  name,
  client: { id: clientId, name: client },
});
/** Each project in Toggl with the client it's under. */
const filed = () =>
  projects.map((p) => `${clients.find((c) => c.id === p.client_id)?.name}: ${p.name}`);

beforeEach(() => {
  clients = [];
  projects = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname;
    if (path.endsWith("/workspaces")) return Response.json([{ id: 1, name: "Main" }]);
    const rows: Array<{ id: number; name: string }> | null = path.endsWith("/clients")
      ? clients
      : path.endsWith("/projects")
        ? projects
        : null;
    if (init.method === "GET") return Response.json({ data: rows ?? [] });
    const body = JSON.parse(String(init.body));
    // Toggl refuses a second client of the same name, but takes projects of the same name.
    if (rows === clients && clients.some((c) => c.name === body.name.trim()))
      return Response.json({ error: "client_name_duplicate" }, { status: 400 });
    const made = { id: clients.length + projects.length + 1, ...body };
    rows!.push(made);
    return Response.json(made, { status: 201 });
  });
});
afterEach(() => vi.unstubAllGlobals());

it("keeps two businesses in one workspace apart, though both count their clients from 1", async () => {
  await run([project("1", "Menu website", "1", "Harbor Light Cafe")]);
  await run([project("1", "Online shop", "1", "Pinecrest Pottery")]);
  expect(filed()).toEqual(["Harbor Light Cafe: Menu website", "Pinecrest Pottery: Online shop"]);
});

it("files clients of the same name under one Toggl client, which allows only one", async () => {
  await run([
    project("1", "Menu website", "1", "Harbor Light Cafe"),
    project("2", "Photos", "2", "Harbor Light Cafe"),
  ]);
  await run([project("1", "Signage", "7", "Harbor Light Cafe")]);
  expect(clients).toHaveLength(1);
  expect(projects).toHaveLength(3);
});

it("prefers the exact client name when older notes have only project links", async () => {
  clients = [
    { id: 1, name: "MOSS" },
    { id: 2, name: "Moss" },
  ];
  projects = [
    { id: 3, name: "Labels", client_id: 2 },
    { id: 4, name: "Catalog", client_id: 1 },
    { id: 5, name: "Catalog", client_id: 2 },
  ];
  const old = { workspace: { id: 1, organization: 7 }, projects: { "1": 3 } };
  const { state } = await run(
    [project("1", "Labels", "1", "Moss"), project("2", "Catalog", "1", "Moss")],
    old,
  );
  expect(state).toEqual({ ...old, projects: { "1": 3, "2": 5 }, clients: { "1": 2 } });
});

it("puts a renamed client's next project under the client it already has in Toggl", async () => {
  const site = project("1", "Menu website", "1", "Harbor Light Cafe");
  const { state } = await run([site]);
  await run([site, project("2", "Photos", "1", "Harbor Light Bistro")], state);
  expect(filed()).toEqual(["Harbor Light Cafe: Menu website", "Harbor Light Cafe: Photos"]);
});

it("makes a client again when it was deleted in Toggl", async () => {
  const site = project("1", "Menu website", "1", "Harbor Light Cafe");
  const { state } = await run([site]);
  clients = [];
  await run([site, project("2", "Photos", "1", "Harbor Light Cafe")], state);
  expect(clients).toMatchObject([{ name: "Harbor Light Cafe" }]);
});
