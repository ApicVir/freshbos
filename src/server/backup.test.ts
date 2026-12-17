import { afterEach, describe, expect, it } from "vite-plus/test";
import { splitSqlStatements } from "../db/d1-adapter";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "./test-utils";

const TOKEN = "a-very-long-admin-seed-token";
const apps: Array<ReturnType<typeof createTestApp>> = [];
afterEach(() => {
  while (apps.length) apps.pop()!.close();
});

function literal(value: unknown): string {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "number") return String(value);
  if (typeof value === "object" && value && "$hex" in value)
    return `X'${(value as { $hex: string }).$hex}'`;
  return `'${String(value).replaceAll("'", "''")}'`;
}

describe("backup export and restore", () => {
  it("exports every table through the admin endpoints and restores it into a fresh database", async () => {
    const source = createTestApp({}, { adminToken: TOKEN });
    apps.push(source);
    expect(
      (await source.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER }))
        .status,
    ).toBe(200);
    expect(
      (
        await source.request("POST", "/api/resources/clients", {
          organization: "O'Brien & Co; Ltd",
        })
      ).status,
    ).toBe(201);

    const auth = { Authorization: `Bearer ${TOKEN}` };
    source.setCookie("");
    expect((await source.request("GET", "/api/admin/export")).status).toBe(401);
    const listing = await source.request("GET", "/api/admin/export", undefined, auth);
    expect(listing.status).toBe(200);
    const names = listing.json.tables.map((t: { name: string }) => t.name);
    expect(names).toContain("clients");
    expect(names).toContain("auth_credentials");
    expect(names).not.toContain("auth_sessions");

    const statements: string[] = [];
    for (const { name } of listing.json.tables) {
      let after = 0;
      for (;;) {
        const page = await source.request(
          "POST",
          "/api/admin/export",
          { table: name, afterRowid: after, limit: 2 },
          auth,
        );
        expect(page.status, JSON.stringify(page.json)).toBe(200);
        for (const row of page.json.rows) {
          const cols = Object.keys(row);
          statements.push(
            `INSERT OR REPLACE INTO "${name}" (${cols.map((c) => `"${c}"`).join(", ")}) VALUES (${cols.map((c) => literal(row[c])).join(", ")});`,
          );
        }
        if (page.json.nextAfterRowid === null) break;
        after = page.json.nextAfterRowid;
      }
    }
    expect(
      (await source.request("POST", "/api/admin/export", { table: "auth_sessions" }, auth)).status,
    ).toBe(404);

    const target = createTestApp({}, { adminToken: TOKEN });
    apps.push(target);
    const restored = await target.request(
      "POST",
      "/api/admin/seed-sql",
      { statements: splitSqlStatements(statements.join("\n")) },
      auth,
    );
    expect(restored.status, JSON.stringify(restored.json)).toBe(200);
    const login = await target.request("POST", "/api/auth/login", {
      identifier: TEST_OWNER.email,
      password: TEST_OWNER.password,
    });
    expect(login.status).toBe(200);
    const list = await target.request("GET", "/api/resources/clients");
    expect(JSON.stringify(list.json)).toContain("O'Brien & Co; Ltd");
  });
});
