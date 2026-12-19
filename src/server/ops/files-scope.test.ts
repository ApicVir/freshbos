/**
 * /api/files follows record scope for files that aren't on a record the member can already see:
 * - unlinked uploads (the Expenses → Uploads inbox, receipts emailed in) are listed to members who
 *   see only their own expenses only when they uploaded them;
 * - a document uploaded for a new bill needs the Bills permission, before it's attached too;
 * - a client's files follow the clients an employee works with.
 */
import { beforeAll, afterAll, describe, expect, it } from "vite-plus/test";
import { createSession, resetRateLimit } from "../services/auth-store";
import { createTeamMemberRecord } from "../services/auth-service";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { opCaller } from "./domain-test-helpers";
import type { OpName } from "./index";

type App = ReturnType<typeof createTestApp>;
let t: App;
let ownerCookie = "";
let employeeCookie = "";
let clientId = "";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

function call(cookie: string, method: string, path: string, op: OpName, input?: unknown) {
  t.setCookie(cookie);
  return opCaller(t)(method, path, op, input);
}

const upload = (cookie: string, entityType: string, entitySourceId: string | null = null) =>
  call(cookie, "POST", "/api/files/upload", "files.upload", {
    filename: "receipt.png",
    bytes: PNG,
    entityType,
    entitySourceId,
    relation: "attachment",
  });

const listed = async (cookie: string) =>
  (
    (await call(cookie, "GET", "/api/files", "files.list")).json.data as Array<{
      source_id: string;
    }>
  ).map((f) => f.source_id);

const content = async (cookie: string, sourceId: string) =>
  (
    await call(
      cookie,
      "GET",
      `/api/files/${encodeURIComponent(sourceId)}/content`,
      "files.content",
      {
        sourceId,
      },
    )
  ).status;

beforeAll(async () => {
  t = createTestApp();
  resetRateLimit("setup-ip:unknown");
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  ownerCookie = t.getCookie();
  const m = createTeamMemberRecord(
    t.db,
    { email: "employee@example.com", firstName: "Sam", role: "employee" },
    { status: "Active" },
  );
  employeeCookie = `freshbos_session=${createSession(t.sqlite as never, m.userSourceId).token}`;
  t.setCookie(ownerCookie);
  clientId = (
    await t.request("POST", "/api/resources/clients", {
      organization: "Acme Inc.",
      email: "jane@example.com",
    })
  ).json.data.sourceId;
});

afterAll(() => t?.close());

describe("/api/files record scope", () => {
  it("lists other people's unlinked uploads only to members who see every expense", async () => {
    const ownerUpload = (await upload(ownerCookie, "expense")).json.data.sourceId as string;
    const employeeUpload = (await upload(employeeCookie, "expense")).json.data.sourceId as string;

    const employeeSees = await listed(employeeCookie);
    expect(employeeSees).toContain(employeeUpload);
    expect(employeeSees).not.toContain(ownerUpload);

    const ownerSees = await listed(ownerCookie);
    expect(ownerSees).toEqual(expect.arrayContaining([ownerUpload, employeeUpload]));
  });

  it("keeps a document uploaded for a new bill to members with the Bills permission", async () => {
    const up = await call(ownerCookie, "POST", "/api/bills/uploads", "bills.uploadDocument", {
      filename: "bill.png",
      bytes: PNG,
    });
    expect(up.status).toBe(201);
    const id = up.json.data.sourceId as string;
    expect(await listed(employeeCookie)).not.toContain(id);
    expect(await content(employeeCookie, id)).toBe(404);
    expect(await content(ownerCookie, id)).toBe(200);
  });

  it("keeps a client's files to the clients an employee works with", async () => {
    const up = await upload(ownerCookie, "client", clientId);
    expect(up.status).toBe(201);
    const id = up.json.data.sourceId as string;
    expect(await listed(employeeCookie)).not.toContain(id);
    expect(await content(employeeCookie, id)).toBe(404);
    expect(await content(ownerCookie, id)).toBe(200);
    // Nor can they attach files to that client.
    expect((await upload(employeeCookie, "client", clientId)).status).toBe(404);
  });
});
