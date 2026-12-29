import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { SECURITY_ADVISORY_WHERE_SQL } from "../../db/security-advisory-index";
import { REPO_URL } from "../../shared/app-info";
import { APP_REPOSITORY, compareVersions } from "../../shared/version";
import { claimNotificationAlert } from "../notifications/preferences";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { resetReleaseCache, updateChecksOff, updateLinks } from "./system";

afterEach(() => resetReleaseCache());

describe("versions", () => {
  it("compares semver", () => {
    expect(compareVersions("0.1.0", "0.0.10")).toBeGreaterThan(0);
    expect(compareVersions("v1.2.3", "1.2.3")).toBe(0);
    expect(compareVersions("1.9.0", "1.10.0")).toBeLessThan(0);
  });
});

describe("UPDATE_CHECK", () => {
  it("is off for the usual words for off, and on for anything else", () => {
    for (const value of ["off", "OFF", " off ", "false", "False", "0", "no"])
      expect(updateChecksOff({ UPDATE_CHECK: value }), value).toBe(true);
    for (const value of ["", "on", "true", "1", "yes"])
      expect(updateChecksOff({ UPDATE_CHECK: value }), value).toBe(false);
    expect(updateChecksOff({})).toBe(false);
  });
});

describe("update check", () => {
  async function owner(fetchImpl: (input: string, init?: RequestInit) => Promise<Response>) {
    const t = createTestApp({}, { fetch: fetchImpl });
    expect(
      (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER }))
        .status,
    ).toBe(200);
    return t;
  }

  it("health reports the running version", async () => {
    const t = createTestApp();
    const res = await t.request("GET", "/api/health");
    expect(res.json).toMatchObject({
      ok: true,
      version: expect.any(String),
      commit: expect.any(String),
    });
    t.close();
  });

  it("tells owners about a newer release, asking GitHub once for it and for its steps", async () => {
    const fetchMock = vi.fn(async () =>
      Response.json({
        tag_name: "v999.0.0",
        html_url: `${REPO_URL}/releases/tag/v999.0.0`,
        published_at: "2026-12-17T00:00:00Z",
      }),
    );
    const t = await owner(fetchMock);
    const first = await t.request("GET", "/api/system/update");
    expect(first.json).toMatchObject({ updateAvailable: true, latest: { version: "999.0.0" } });
    await t.request("GET", "/api/system/update");
    const calls = fetchMock.mock.calls as unknown as Array<[string, RequestInit]>;
    const repo = new URL(REPO_URL).pathname;
    expect(calls.map(([url]) => url)).toEqual([
      `https://api.github.com/repos${repo}/releases/latest`,
      `https://raw.githubusercontent.com${repo}/main/update-steps.json`,
    ]);
    for (const [, init] of calls)
      expect(JSON.stringify(init.headers)).not.toMatch(/example\.com|Acme/);
    t.close();
  });

  it("is quiet when GitHub is unreachable or the release is older", async () => {
    const t = await owner(async () => {
      throw new Error("offline");
    });
    expect((await t.request("GET", "/api/system/update")).json).toMatchObject({
      updateAvailable: false,
      latest: null,
    });
    t.close();
    resetReleaseCache();
    const t2 = await owner(async () => Response.json({ tag_name: "v0.0.1" }));
    expect((await t2.request("GET", "/api/system/update")).json).toMatchObject({
      updateAvailable: false,
    });
    t2.close();
  });

  it("says when the new release fixes a security advisory the daily check stored, asking GitHub once", async () => {
    const fetchMock = vi.fn(async () => Response.json({ tag_name: "v999.0.0" }));
    const t = await owner(fetchMock);
    const update = async () => (await t.request("GET", "/api/system/update")).json;
    expect(await update()).toMatchObject({ updateAvailable: true, security: false });
    // What the security check stores (src/server/notifications/security-alerts.ts).
    const advisory = (ghsaId: string, fixedVersion: string) => {
      claimNotificationAlert(t.sqlite, `security_advisory:${ghsaId}`);
      t.services.recordEvent("security.advisory_published", "updates", {
        advisories: [{ ghsaId, severity: "high", fixedVersion }],
      });
    };
    advisory("GHSA-aaaa-bbbb-cccc", "1000.0.0"); // fixed only in a later release
    advisory("GHSA-dddd-eeee-ffff", "0.0.0"); // already fixed in this version
    expect(await update()).toMatchObject({ security: false });
    advisory("GHSA-gggg-hhhh-jjjj", "998.0.0");
    expect(await update()).toMatchObject({ security: true });
    expect(fetchMock).toHaveBeenCalledTimes(2); // the release and its steps
    const plan = (
      t.sqlite
        .prepare(
          `EXPLAIN QUERY PLAN SELECT "payload_json" FROM "app_events" WHERE ${SECURITY_ADVISORY_WHERE_SQL}`,
        )
        .all() as Array<{ detail: string }>
    ).map((r) => r.detail);
    expect(plan.join("\n")).toContain("app_events_security_advisory_idx");
    t.close();
  });
});

describe("update links", () => {
  const upstream = new URL(REPO_URL).pathname.slice(1);
  const linksFor = (repo: string) => ({
    pullRequest: `https://github.com/${repo}/pulls?q=is%3Apr%20is%3Aopen%20head%3Afreshbos-update%20author%3Aapp%2Fgithub-actions`,
    runWorkflow: `https://github.com/${repo}/actions/workflows/update-freshbos.yml`,
    compare: `https://github.com/${repo}/compare/freshbos-update`,
  });
  // Without a configured owner/name, the links are those of the repository this build came from
  // (vite.config.ts): none for upstream's or an unknown one, a fork's own for a fork.
  const buildLinks =
    !APP_REPOSITORY || APP_REPOSITORY.toLowerCase() === upstream.toLowerCase()
      ? null
      : linksFor(APP_REPOSITORY);

  it("links to the copy's workflow-authored update pull request, compare branch, and workflow, never the upstream repository", () => {
    const links = updateLinks({ BOSBOOKS_REPOSITORY: "jane/freshbos" });
    expect(links).toEqual(linksFor("jane/freshbos"));
    const query = new URL(links!.pullRequest).searchParams.get("q");
    expect(query).toContain("head:freshbos-update");
    expect(query).toContain("author:app/github-actions");
    expect(updateLinks({ BOSBOOKS_REPOSITORY: upstream })).toBeNull();
  });

  it("never uses a URL as the repository: it falls back to the repository the build came from", () => {
    expect(updateLinks(undefined)).toEqual(buildLinks);
    expect(updateLinks({})).toEqual(buildLinks);
    // Only owner/name: never a URL (which could hold a token).
    for (const name of ["BOSBOOKS_REPOSITORY", "FRESHBOS_REPOSITORY"]) {
      expect(updateLinks({ [name]: "https://github.com/jane/freshbos" }), name).toEqual(buildLinks);
    }
  });

  it("still reads the repository from FRESHBOS_REPOSITORY, its name before the rename", () => {
    expect(updateLinks({ FRESHBOS_REPOSITORY: "jane/books" })?.compare).toBe(
      "https://github.com/jane/books/compare/freshbos-update",
    );
    expect(
      updateLinks({ BOSBOOKS_REPOSITORY: "jane/new", FRESHBOS_REPOSITORY: "jane/old" })?.compare,
    ).toBe("https://github.com/jane/new/compare/freshbos-update");
  });
});
