/**
 * Deleting a business and restoring it: only its state changes. While it's deleted, nobody and
 * nothing reaches it, whichever way they come in; afterwards everything works as it did. The
 * Durable Object's side (the alarm, halfway failures) is in runtime/deletion.test.ts.
 */
import { createHash, createHmac, randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { forgetAuthInstances } from "./auth/handler";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "./test-utils";

const { forwardToAuth, handleWellKnown } = await import("./auth/forward");

type App = ReturnType<typeof createTestApp>;
type Rec = Record<string, any>;
const ORIGIN = "https://books.example.com";
const NAME = "Copper Heron Studio";
const PASSWORD = TEST_OWNER.password;
let app: App;
afterEach(() => {
  app.close();
  vi.useRealTimers();
});

let ips = 0;
const ip = () => ({ "cf-connecting-ip": `198.51.100.${(ips++ % 250) + 1}` });

/** Acme (business #1) and Copper Heron, both Jane's; Jane is signed in. */
async function setUp() {
  app = createTestApp();
  await app.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER }, ip());
  app.verifySignInEmail(TEST_OWNER.email);
  const { name: _, ...rest } = TEST_BUSINESS;
  const made = await app.request("POST", "/api/businesses", { name: NAME, ...rest }, ip());
  expect(made.status, JSON.stringify(made.json)).toBe(201);
  const id = made.json.businessId as string;
  const backend = app.world.backends.get(`business:${id}`)!;
  const here = { "x-bosbooks-business": id };
  const there = (method: string, path: string, body?: unknown, headers: Rec = {}) =>
    app.request(method, path, body, { ...here, ...headers });
  const remove = (input: Rec = {}) =>
    app.request(
      "POST",
      `/api/businesses/${id}/delete`,
      { name: NAME, password: PASSWORD, ...input },
      ip(),
    );
  const restore = () => app.request("POST", `/api/businesses/${id}/restore`, {});
  const list = async () => (await app.request("GET", "/api/businesses")).json as Rec;
  return { id, backend, there, remove, restore, list };
}

/** An invited member of the business, who has accepted. */
async function addMember(b: Awaited<ReturnType<typeof setUp>>, role: string, email: string) {
  const added = await b.there("POST", "/api/team-members", {
    firstName: "Sam",
    email,
    role,
    password: PASSWORD,
  });
  expect(added.status, JSON.stringify(added.json)).toBe(201);
  const { userSourceId } = added.json.data;
  b.backend.services.sqlite
    .prepare(
      "UPDATE users SET raw_json = json_set(raw_json, '$.status', 'Active') WHERE source_id = ?",
    )
    .run(userSourceId);
  const { service } = app.directory;
  service.setPassword(
    b.id,
    userSourceId,
    { name: "Sam", email, roleLabel: role === "owner" ? "Owner" : "Admin" },
    PASSWORD,
    { revokeSessions: false, join: true },
  );
  return userSourceId as string;
}

async function invoiceIn(b: Awaited<ReturnType<typeof setUp>>) {
  const client = (await b.there("POST", "/api/resources/clients", { organization: "Initech" })).json
    .data;
  const invoice = (
    await b.there("POST", "/api/resources/invoices", {
      clientSourceId: client.sourceId,
      status: "sent",
      lines: [{ name: "Work", qty: 2, unitCost: 125.5 }],
    })
  ).json.data;
  const { token } = (await b.there("GET", `/api/invoices/${invoice.sourceId}/share-link`)).json;
  return { invoice: invoice as Rec, link: `/api/public/invoices/${encodeURIComponent(token)}` };
}

describe("who may delete a business", { timeout: 60_000 }, () => {
  it("asks an owner for its name and their password, in the browser", async () => {
    const b = await setUp();
    const pat = (await b.there("POST", "/api/auth/tokens", { name: "Script" })).json.token;
    const byToken = await app.request(
      "POST",
      `/api/businesses/${b.id}/delete`,
      { name: NAME, password: PASSWORD },
      { ...ip(), Authorization: `Bearer ${pat}`, Cookie: "" },
    );
    expect(byToken.status).toBe(403);
    expect((await b.remove({ name: "Copper Heron" })).status).toBe(400);
    expect((await b.remove({ password: "not it" })).status).toBe(403);
    expect((await b.list()).data).toHaveLength(2);

    const jane = app.getCookie();
    app.setCookie("");
    const admin = await addMemberAs(b, jane, "admin");
    app.setCookie(admin);
    expect((await b.remove()).status).toBe(403);
    expect(b.backend.deletion!.since).toBeNull();
  });

  it("refuses the first business and someone's only one, and says why", async () => {
    const b = await setUp();
    const first = (await b.list()).data.find((x: Rec) => x.primary).businessId;
    const res = await app.request(
      "POST",
      `/api/businesses/${first}/delete`,
      { name: TEST_BUSINESS.name, password: PASSWORD },
      ip(),
    );
    expect(res.status).toBe(409);
    expect(res.json.error).toMatch(/first business/);

    const jane = app.getCookie();
    app.setCookie(await addMemberAs(b, jane, "owner"));
    const only = await b.remove();
    expect(only.status).toBe(409);
    expect(only.json.error).toMatch(/only active business/);
  });

  /** A second person in the business, signed in: their cookie. Jane adds them. */
  async function addMemberAs(b: Awaited<ReturnType<typeof setUp>>, jane: string, role: string) {
    app.setCookie(jane);
    const userId = await addMember(b, role, `${role}@example.com`);
    const { signed } = app.directory.service.startSession(
      b.id,
      userId,
      {
        name: "Sam",
        email: `${role}@example.com`,
        roleLabel: role === "owner" ? "Owner" : "Admin",
      },
      null,
    );
    return `bosbooks_session=${encodeURIComponent(signed)}`;
  }
});

describe("a deleted business", { timeout: 60_000 }, () => {
  it("is gone whichever way it's reached, and works again after a restore", async () => {
    const b = await setUp();
    const { link } = await invoiceIn(b);
    const pat = (await b.there("POST", "/api/auth/tokens", { name: "Script" })).json.token;
    const doors: Record<string, () => Promise<{ status: number; json: Rec }>> = {
      app: () => b.there("GET", "/api/resources/invoices"),
      token: () =>
        b.there("GET", "/api/resources/clients", undefined, {
          Authorization: `Bearer ${pat}`,
          Cookie: "",
        }),
      "client link": () => app.request("GET", link, undefined, { Cookie: "" }),
      portal: () =>
        app.request("GET", `/api/portal/session?business=${b.id}`, undefined, { Cookie: "" }),
      "bank webhook": () => app.request("POST", `/api/webhooks/plaid/${b.id}`, {}, { Cookie: "" }),
    };
    const before: Record<string, number> = {};
    for (const [door, open] of Object.entries(doors)) {
      before[door] = (await open()).status;
      expect(before[door], door).not.toBe(404);
    }

    const removed = await b.remove();
    expect(removed.status, JSON.stringify(removed.json)).toBe(200);
    const listed = await b.list();
    expect(listed.data.map((x: Rec) => x.name)).toEqual([TEST_BUSINESS.name]);
    expect(removed.json.nextBusinessId).toBe(listed.data[0].businessId);
    expect(listed.deleted).toMatchObject([{ businessId: b.id, name: NAME }]);
    for (const [door, open] of Object.entries(doors)) {
      const res = await open();
      expect(res.status, door).toBe(404);
      expect(JSON.stringify(res.json), door).not.toContain("Copper");
    }
    const { databaseStub } = await import("./rpc");
    const mail = await databaseStub(`business:${b.id}`).receiveReceiptEmail({} as never);
    expect(mail).toEqual({ ok: false, reason: "Unknown recipient." });

    expect((await b.restore()).status).toBe(200);
    for (const [door, open] of Object.entries(doors))
      expect((await open()).status, door).toBe(before[door]);
    expect((await b.list()).deleted).toEqual([]);
  });

  it("moves a tab or a remembered business to one the person still has", async () => {
    const b = await setUp();
    await b.remove();
    const session = await b.there("GET", "/api/auth/session");
    expect(session.json.authenticated).toBe(true);
    expect(session.headers.get("x-bosbooks-business-switched")).not.toBeNull();
    const byCookie = await app.request("GET", "/api/resources/clients", undefined, {
      Cookie: `${app.getCookie()}; bosbooks_business=${b.id}`,
    });
    expect(byCookie.status).toBe(200);
    // What was meant for it is never saved in another business.
    const saved = await app.request(
      "POST",
      "/api/resources/clients",
      { organization: "Initech" },
      { Cookie: `${app.getCookie()}; bosbooks_business=${b.id}` },
    );
    expect(saved.status).toBe(404);
    expect(JSON.stringify((await app.request("GET", "/api/resources/clients")).json)).not.toContain(
      "Initech",
    );
    const auth = await forwardToAuth(
      new Request(`${ORIGIN}/api/auth/get-session`, {
        headers: { cookie: app.getCookie(), "x-bosbooks-business": b.id },
      }),
    );
    expect(auth.status).toBe(200);
  });

  it("keeps every record as it was, and its reports", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2027-01-05T15:00:00Z") });
    const b = await setUp();
    await invoiceIn(b);
    const { sqlite } = b.backend.services;
    const tables = (
      sqlite
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
        .all() as Array<{ name: string }>
    ).map((t) => t.name);
    const snapshot = () =>
      Object.fromEntries(
        tables.map((t) => [t, JSON.stringify(sqlite.prepare(`SELECT * FROM "${t}"`).all())]),
      );
    const reports = async () =>
      Promise.all(
        ["profit-loss", "balance-sheet", "invoice-details", "accounts-aging"].map(async (r) => {
          const res = await b.there("GET", `/api/reports/${r}?start=2027-01-01&end=2027-12-31`);
          expect(res.status, r).toBe(200);
          return { ...res.json, generatedAt: null };
        }),
      );
    const figures = await reports();
    const before = snapshot();

    await b.remove();
    vi.setSystemTime(Date.now() + 2 * 3_600_000);
    await b.restore();

    const after = snapshot();
    // Only the activity log grew, by one line for each (and the password check was counted, and when
    // it was restored was kept).
    expect(tables.filter((t) => before[t] !== after[t])).toEqual([
      "app_events",
      "app_meta",
      "auth_rate_limits",
      "sqlite_sequence",
    ]);
    const log = (rows: string) => JSON.parse(rows) as Rec[];
    const [was, is] = [log(before.app_events), log(after.app_events)];
    expect(is.slice(0, was.length)).toEqual(was);
    expect(is.slice(was.length).map((e) => e.type)).toEqual([
      "business.deleted",
      "business.restored",
    ]);
    expect(await reports()).toEqual(figures);
  });

  it("stays listed, to be restored again, when it couldn't be opened", async () => {
    const b = await setUp();
    await b.remove();
    const { services } = app.backend;
    const { reopenIn } = services;
    services.reopenIn = async () => {
      throw new Error("The object can't be reached");
    };
    const failed = await b.restore();
    expect(failed.status).toBe(503);
    expect(failed.json.error).toMatch(/still under Deleted businesses/);
    expect(await b.list()).toMatchObject({ deleted: [{ businessId: b.id }] });
    services.reopenIn = reopenIn;
    // Pressed again days later, it still counts from the first time.
    const { sqlite } = app.directory;
    const first = "2026-01-09T15:00:00.000Z";
    sqlite.prepare("UPDATE businesses SET restored_at = ? WHERE id = ?").run(first, b.id);
    expect((await b.restore()).status).toBe(200);
    expect(sqlite.prepare("SELECT restored_at FROM businesses WHERE id = ?").get(b.id)).toEqual({
      restored_at: first,
    });
    expect((await b.list()).deleted).toEqual([]);
    expect((await b.there("GET", "/api/resources/clients")).status).toBe(200);
  });

  it("gets no save made in another business instead, when a browser still remembers it", async () => {
    const b = await setUp();
    await b.remove();
    const Cookie = `${app.getCookie()}; bosbooks_business=${b.id}`;
    const saved = await app.request(
      "POST",
      "/api/resources/clients",
      { organization: "Initech" },
      { Cookie },
    );
    expect(saved.status).toBe(404);
    const read = await app.request("GET", "/api/resources/clients", undefined, { Cookie });
    expect(read.status).toBe(200);
    expect(JSON.stringify(read.json)).not.toContain("Initech");
  });

  it("is restored by another of its owners, and only by an owner", async () => {
    const b = await setUp();
    const sam = await addMember(b, "owner", "sam@example.com");
    const alex = await addMember(b, "admin", "alex@example.com");
    const acme = app.directory.service.registerBusiness("primary", "").businessId;
    // Both also belong to Acme, so they have somewhere to restore it from.
    const cookieIn = async (userId: string, email: string) => {
      const added = await app.request("POST", "/api/team-members", {
        firstName: "Sam",
        email,
        role: "admin",
      });
      expect(added.json.data?.userSourceId, JSON.stringify(added.json)).toBe(userId);
      app.sqlite
        .prepare(
          "UPDATE users SET raw_json = json_set(raw_json, '$.status', 'Active') WHERE source_id = ?",
        )
        .run(userId);
      const profile = { name: "Sam", email, roleLabel: "Admin" };
      app.directory.service.ensureMember(acme, userId, profile);
      const { signed } = app.directory.service.startSession(acme, userId, profile, null);
      return `bosbooks_session=${encodeURIComponent(signed)}`;
    };
    const samCookie = await cookieIn(sam, "sam@example.com");
    const alexCookie = await cookieIn(alex, "alex@example.com");
    expect((await b.remove()).status).toBe(200);

    app.setCookie(alexCookie);
    expect((await b.list()).deleted).toEqual([]);
    expect((await b.restore()).status).toBe(404);
    app.setCookie(samCookie);
    expect((await b.list()).deleted).toMatchObject([{ businessId: b.id }]);
    expect((await b.restore()).status).toBe(200);
    expect((await b.there("GET", "/api/resources/clients")).status).toBe(200);
  });

  it("tells someone who has no other business, once their password is right", async () => {
    const b = await setUp();
    await addMember(b, "owner", "sam@example.com");
    await b.remove();
    app.setCookie("");
    const signIn = (password: string) =>
      app.request("POST", "/api/auth/login", { email: "sam@example.com", password }, ip());
    expect((await signIn("not the password")).status).toBe(401);
    const res = await signIn(PASSWORD);
    expect(res.status).toBe(403);
    expect(res.json.error).toMatch(/was deleted\. An owner of it can restore it/);
  });

  it("hides an invitation to it, and keeps it for a restore", async () => {
    const b = await setUp();
    const added = await app.request("POST", "/api/team-members", {
      firstName: "Sam",
      email: "sam@example.com",
      role: "admin",
    });
    const sam = added.json.data.userSourceId as string;
    app.directory.service.inviteMember(b.id, sam, "Admin");
    const invited = () =>
      app.directory.service.listBusinessesOf(sam).filter((x) => x.businessId === b.id);
    expect(invited()).toMatchObject([{ status: "invited" }]);
    await b.remove();
    expect(invited()).toEqual([]);
    await b.restore();
    expect(invited()).toMatchObject([{ status: "invited" }]);
  });

  it("keeps a connected app: refused meanwhile, connected again after", async () => {
    const b = await setUp();
    const send = async (path: string, init: RequestInit) => {
      const headers = new Headers(init.headers);
      headers.set("cf-connecting-ip", ip()["cf-connecting-ip"]);
      const res = await app.app.request(`${ORIGIN}${path}`, { method: "POST", ...init, headers });
      return { status: res.status, json: (await res.json().catch(() => ({}))) as Rec };
    };
    const callback = "https://claude.ai/api/mcp/auth_callback";
    const { client_id } = (
      await send("/api/auth/oauth2/register", {
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          client_name: "Claude",
          redirect_uris: [callback],
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
          token_endpoint_auth_method: "none",
        }),
      })
    ).json;
    const mcp = `/api/mcp/${b.id}`;
    const resource = `${ORIGIN}${mcp}`;
    const verifier = randomBytes(32).toString("base64url");
    const query = new URLSearchParams({
      response_type: "code",
      client_id,
      redirect_uri: callback,
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
      state: "s",
      scope: "mcp:read mcp:write offline_access",
      resource,
    });
    const asked = await b.there("GET", `/api/auth/oauth2/authorize?${query}`);
    const approved = await b.there("POST", "/api/auth/oauth2/consent", {
      accept: true,
      oauth_query: new URL(asked.headers.get("location")!, ORIGIN).search.slice(1),
    });
    const token = (fields: Record<string, string>) =>
      send("/api/auth/oauth2/token", {
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ client_id, resource, ...fields }).toString(),
      });
    const first = await token({
      grant_type: "authorization_code",
      code: new URL(approved.json.url).searchParams.get("code")!,
      redirect_uri: callback,
      code_verifier: verifier,
    });
    expect(first.status, JSON.stringify(first.json)).toBe(200);
    const tools = (access: string) =>
      send(mcp, {
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${access}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
    expect((await tools(first.json.access_token)).status).toBe(200);

    await b.remove();
    forgetAuthInstances(app.directory); // As after a restart.
    expect((await tools(first.json.access_token)).status).toBe(404);
    // It asks for a new token meanwhile, as apps do by themselves: that must not end it.
    const second = await token({
      grant_type: "refresh_token",
      refresh_token: first.json.refresh_token,
    });
    expect(second.status, JSON.stringify(second.json)).toBe(200);
    expect((await tools(second.json.access_token)).status).toBe(404);

    await b.restore();
    expect((await tools(second.json.access_token)).status).toBe(200);
    expect(
      (await handleWellKnown(new Request(`${ORIGIN}/.well-known/oauth-authorization-server`)))!
        .status,
    ).toBe(200);
  });
});

describe("money that arrives while a business is deleted", { timeout: 60_000 }, () => {
  it("is in the books after the restore, and the owner is told", async () => {
    const b = await setUp();
    const saved = await b.there("PUT", "/api/settings/payments", {
      password: PASSWORD,
      stripe: true,
      stripeSecretKey: "sk_test_heron",
      stripeWebhookSecret: "whsec_heron",
    });
    expect(saved.status, JSON.stringify(saved.json)).toBe(200);
    const { invoice } = await invoiceIn(b);
    await b.remove();

    const event = {
      id: "evt_1",
      type: "checkout.session.completed",
      created: Math.floor(Date.now() / 1000),
      data: {
        object: {
          id: "cs_1",
          object: "checkout.session",
          status: "complete",
          payment_status: "paid",
          amount_total: 25100,
          currency: "usd",
          payment_intent: "pi_1",
          metadata: {
            bosbooks_kind: "invoice",
            invoice_source_id: invoice.sourceId,
            bosbooks_business: `business:${b.id}`,
          },
        },
      },
    };
    const at = Math.floor(Date.now() / 1000);
    const sign = (secret: string) =>
      createHmac("sha256", secret)
        .update(`${at}.${JSON.stringify(event)}`)
        .digest("hex");
    const send = (secret: string) =>
      app.request("POST", `/api/webhooks/stripe/${b.id}`, event, {
        "Stripe-Signature": `t=${at},v1=${sign(secret)}`,
        Cookie: "",
      });
    expect((await send("whsec_wrong")).status).toBe(400);
    const paid = await send("whsec_heron");
    expect(paid.status, JSON.stringify(paid.json)).toBe(200);
    expect((await b.there("GET", "/api/resources/payments")).status).toBe(404);

    await b.restore();
    const payments = (await b.there("GET", "/api/resources/payments")).json.data;
    expect(payments).toMatchObject([{ amount: "251.00", invoiceSourceId: invoice.sourceId }]);
    const after = (await b.there("GET", `/api/resources/invoices/${invoice.sourceId}`)).json.data;
    expect(after.outstanding).toBe("0.00");
    const bell = JSON.stringify((await b.there("GET", "/api/notifications")).json);
    expect(bell).toContain(invoice.invoiceNumber);
  });
});
