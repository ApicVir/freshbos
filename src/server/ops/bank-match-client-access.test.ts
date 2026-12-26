/**
 * The bank match window and match changes follow Client Access: a member limited to some clients
 * sees a line matched to another client's record only as its kind, and can't unmatch, rematch or
 * transfer that line. Fictional data only.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";
import { eq } from "drizzle-orm";
import * as schema from "../../db/schema";
import { createTeamMemberRecord } from "../services/auth-service";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

type App = ReturnType<typeof createTestApp>;
let t: App;
let owner = "";
let paymentId = "";
const cookies: Record<string, string> = {};
const today = new Date().toISOString().slice(0, 10);

async function as(who: string, method: string, path: string, body?: unknown) {
  t.setCookie(who === "owner" ? owner : cookies[who]!);
  return t.request(method, path, body);
}

function member(name: string, role: string, extra: Record<string, unknown> = {}) {
  const m = createTeamMemberRecord(
    t.db,
    { email: `${name}@example.com`, firstName: name, role, ...extra },
    { status: "Active" },
  );
  cookies[name] = t.sessionCookie(m.userSourceId);
}

/** Puts tx-pay back as matched to the hidden client's payment, and tx-other unmatched. */
function resetMatches() {
  for (const id of ["tx-pay", "tx-other"])
    t.db
      .delete(schema.bankTransactionMatches)
      .where(eq(schema.bankTransactionMatches.bankTransactionSourceId, id))
      .run();
  t.db
    .update(schema.bankTransactions)
    .set({ status: "unmatched", matchedExpenseSourceId: null })
    .where(eq(schema.bankTransactions.sourceId, "tx-other"))
    .run();
  t.db
    .update(schema.bankTransactions)
    .set({ status: "matched", matchedExpenseSourceId: null })
    .where(eq(schema.bankTransactions.sourceId, "tx-pay"))
    .run();
  t.db
    .insert(schema.bankTransactionMatches)
    .values({
      bankTransactionSourceId: "tx-pay",
      matchType: "payment",
      matchSourceId: paymentId,
      createdAt: new Date().toISOString(),
    })
    .run();
}

function currentMatch(txId: string) {
  return t.db
    .select()
    .from(schema.bankTransactionMatches)
    .where(eq(schema.bankTransactionMatches.bankTransactionSourceId, txId))
    .get();
}

beforeAll(async () => {
  t = createTestApp();
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  owner = t.getCookie();
  const client = async (organization: string) =>
    (
      await as("owner", "POST", "/api/resources/clients", {
        organization,
        email: `${organization.split(" ")[0]!.toLowerCase()}@example.com`,
      })
    ).json.data.sourceId as string;
  const visible = await client("Globex Ltd.");
  const hidden = await client("Initech Corp.");
  const inv = await as("owner", "POST", "/api/resources/invoices", {
    clientSourceId: hidden,
    status: "sent",
    createDate: today,
    dueDate: "2999-01-01",
    lines: [{ name: "Work", qty: 1, unitCost: 777 }],
  });
  expect(inv.status).toBe(201);
  const pay = await as("owner", "POST", "/api/resources/payments", {
    invoiceSourceId: inv.json.data.sourceId,
    amount: "777.00",
    date: today,
    type: "Cash",
  });
  expect(pay.status).toBe(201);
  paymentId = pay.json.data.sourceId;
  const account = (sourceId: string, accountName: string) => ({
    sourceId,
    institutionName: "Example Bank",
    accountName,
    accountType: "checking",
    currencyCode: "USD",
    status: "manual",
    rawJson: {},
  });
  t.db
    .insert(schema.bankConnections)
    .values([account("acct-1", "Operating"), account("acct-2", "Savings")])
    .run();
  const line = (sourceId: string, conn: string, amount: string) => ({
    sourceId,
    bankConnectionSourceId: conn,
    date: today,
    merchant: "Deposit",
    description: "",
    amount,
    currencyCode: "USD",
    status: "unmatched",
    rawJson: {},
  });
  t.db
    .insert(schema.bankTransactions)
    .values([line("tx-pay", "acct-1", "-777.00"), line("tx-other", "acct-2", "777.00")])
    .run();
  const onlyVisible = { mode: "specific", clientIds: [visible] };
  member("ada", "admin", { clientAccess: onlyVisible });
  member("fay", "admin");
});

beforeEach(() => resetMatches());

afterAll(() => t?.close());

describe("bank match window and changes follow Client Access", () => {
  it("the match window doesn't name the hidden client's record", async () => {
    const full = await as("fay", "GET", "/api/banking/transactions/tx-pay/match");
    expect(full.status).toBe(200);
    expect(full.json.transaction.match).toMatchObject({ type: "payment", sourceId: paymentId });
    expect(full.json.transaction.match.label).toContain("Initech");

    const res = await as("ada", "GET", "/api/banking/transactions/tx-pay/match");
    expect(res.status).toBe(200);
    expect(res.json.transaction.match).toEqual({
      type: "payment",
      sourceId: null,
      label: "Payment",
    });
    expect(res.json.candidates.some((c: { sourceId: string }) => c.sourceId === paymentId)).toBe(
      false,
    );
    expect(JSON.stringify(res.json)).not.toContain("Initech");
  });

  it("a limited member can't unmatch, rematch or transfer a line matched to a hidden record", async () => {
    const refused = [
      await as("ada", "POST", "/api/banking/transactions/tx-pay/unmatch"),
      await as("ada", "POST", "/api/banking/transactions/tx-pay/match", { type: "owner_equity" }),
      await as("ada", "POST", "/api/banking/transactions/tx-pay/transfer", {
        counterpartSourceId: "tx-other",
      }),
      // The hidden match on the other side of the transfer is checked too.
      await as("ada", "POST", "/api/banking/transactions/tx-other/transfer", {
        counterpartSourceId: "tx-pay",
      }),
    ];
    for (const res of refused) expect(res.status).toBe(404);
    expect(currentMatch("tx-pay")).toMatchObject({
      matchType: "payment",
      matchSourceId: paymentId,
    });
    expect(currentMatch("tx-other")).toBeUndefined();
  });

  it("a limited member can still match and unmatch a line with no hidden record", async () => {
    const marked = await as("ada", "POST", "/api/banking/transactions/tx-other/match", {
      type: "owner_equity",
    });
    expect(marked.status).toBe(200);
    expect(marked.json.transaction.match).toMatchObject({ type: "owner_equity" });
    expect((await as("ada", "POST", "/api/banking/transactions/tx-other/unmatch")).status).toBe(
      200,
    );
  });

  it("a member with every client still changes the match", async () => {
    const rematch = await as("fay", "POST", "/api/banking/transactions/tx-pay/match", {
      type: "owner_equity",
    });
    expect(rematch.status).toBe(200);
    expect(currentMatch("tx-pay")).toMatchObject({ matchType: "owner_equity" });
    resetMatches();
    expect((await as("fay", "POST", "/api/banking/transactions/tx-pay/unmatch")).status).toBe(200);
    expect(currentMatch("tx-pay")).toBeUndefined();
    resetMatches();
    const transfer = await as("fay", "POST", "/api/banking/transactions/tx-pay/transfer", {
      counterpartSourceId: "tx-other",
    });
    expect(transfer.status).toBe(200);
    expect(currentMatch("tx-pay")).toMatchObject({ matchType: "transfer" });
  });
});
