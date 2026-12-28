// Clients and projects go to Toggl; finished time comes back. See docs/plugins.md for what sync() gets and returns.
// The API key isn't here: BosBooks adds it to each request on the way out.
// shortcut: a name is sent once, so a later rename stays where it was made; send renames when someone asks for it.
const API = "https://focus.toggl.com/api";

async function call(method, path, body) {
  const res = await fetch(API + path, {
    method,
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    body: body && JSON.stringify(body),
  });
  if (res.ok) return res.json();
  if (res.status === 401 || res.status === 403)
    throw new Error("Toggl didn't accept the API key. Check it, or make a new one in Toggl.");
  const wait = Number(res.headers.get("x-toggl-quota-resets-in"));
  if (wait)
    throw new Error(
      `Toggl's hourly limit is used up. It resets in ${Math.ceil(wait / 60)} minutes, and the next sync carries on from here.`,
    );
  throw new Error(`Toggl answered ${res.status} to ${method} ${path.split("?")[0]}.`);
}

async function all(path) {
  const rows = [];
  for (let page = 1; ; page++) {
    const { data } = await call(
      "GET",
      `${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`,
    );
    // Anything but a list is an error, never "no time": BosBooks removes what a sync leaves out.
    if (!Array.isArray(data)) throw new Error("Toggl's answer wasn't a list.");
    rows.push(...data);
    if (data.length < 100) return rows;
  }
}

const same = (a, b) => a.trim().toLowerCase() === b.trim().toLowerCase();

async function findWorkspace(name) {
  const list = await call("GET", "/workspaces");
  const found = name ? list.filter((w) => same(w.name, name)) : list;
  if (found.length === 1) return { id: found[0].id, organization: found[0].organization_id };
  const names = list.map((w) => w.name).join(", ");
  throw new Error(
    name
      ? `Toggl has no single workspace named "${name}". It has: ${names}.`
      : `Your key opens ${list.length} Toggl workspaces (${names}). Fill in the one to use.`,
  );
}

/** Links each new project to the Toggl project of the same name and client, or makes one. */
async function linkProjects(projects, links, clientLinks, clientsPath, projectsPath) {
  const fresh = projects.filter((p) => !links[p.id]);
  if (!fresh.length) return;
  const theirClients = await all(clientsPath);
  const theirProjects = await all(projectsPath);
  for (const { id, name, client } of fresh) {
    let theirs = null;
    if (client) {
      // Toggl allows names that differ only in case. Prefer the exact spelling.
      theirs =
        theirClients.find((c) => c.id === clientLinks[client.id]) ??
        theirClients.find((c) => c.name.trim() === client.name.trim()) ??
        theirClients.find((c) => same(c.name, client.name));
      if (!theirs) {
        theirs = await call("POST", clientsPath, { name: client.name });
        theirClients.push(theirs);
      }
      clientLinks[client.id] = theirs.id;
    }
    const taken = new Set(Object.values(links));
    const project =
      theirProjects.find(
        (p) =>
          !taken.has(p.id) && (p.client_id ?? null) === (theirs?.id ?? null) && same(p.name, name),
      ) ?? (await call("POST", projectsPath, { name, client_id: theirs?.id, billable: true }));
    links[id] = project.id;
  }
}

export async function sync({ projects, from, to, state, settings }) {
  const workspace = state?.workspace ?? (await findWorkspace(settings.workspace));
  const links = { ...state?.projects };
  const clientLinks = { ...state?.clients };
  const inWorkspace = `/organizations/${workspace.organization}/workspaces/${workspace.id}`;
  await linkProjects(
    projects,
    links,
    clientLinks,
    `/workspaces/${workspace.id}/clients`,
    `${inWorkspace}/projects`,
  );

  const ours = new Map(Object.entries(links).map(([id, theirs]) => [theirs, id]));
  const tracked = await all(
    `${inWorkspace}/time-entries?date_from=${from}&date_to=${to}&include_taskless=true&tracked_only=true`,
  );
  // A running timer has no duration yet, and a draft isn't saved: both come over once they're done.
  const finished = tracked.filter(
    (e) => e.type === "activity" && !e.draft && e.start && e.duration,
  );
  const entries = finished.flatMap((e) => {
    const projectSourceId = ours.get(e.project_id ?? e.task?.project_id);
    if (!projectSourceId) return [];
    return {
      externalId: String(e.id),
      startedAt: e.start,
      duration: e.duration,
      note: e.description ?? "",
      billable: Boolean(e.billable),
      projectSourceId,
    };
  });
  const without = finished.length - entries.length;
  return {
    entries,
    state: { workspace, projects: links, clients: clientLinks },
    notes: without
      ? [
          `Left in Toggl, because no BosBooks project is on it: ${without === 1 ? "1 entry" : `${without} entries`}.`,
        ]
      : [],
  };
}
