import { defineConfig, devices } from "@playwright/test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OWNER_STATE } from "./helpers";

/**
 * End-to-end browser tests: the real built Worker (`vp preview`: workerd, the Durable Object's
 * SQLite and local R2) on a throwaway, empty database. Run with `pnpm run e2e` (see CONTRIBUTING.md).
 *
 * The `setup` project runs first-run setup through the UI and saves the owner's session. Every
 * other spec reuses that session, creates its own uniquely named records and runs in parallel.
 *
 * E2E_BASE_URL points the suite at a server you started yourself (it must have an empty database).
 */
const CI = Boolean(process.env.CI);
const port = Number(process.env.E2E_PORT ?? 4391);
const external = process.env.E2E_BASE_URL || undefined;
const baseURL = external ?? `http://localhost:${port}`;
// Each run starts from an empty database, in a throwaway directory (global.teardown.ts removes it).
// Made once, in the main process, which starts the server (worker processes load this file too).
if (!process.env.E2E_PERSIST_DIR && !process.env.TEST_WORKER_INDEX) {
  process.env.E2E_PERSIST_DIR = mkdtempSync(join(tmpdir(), "freshbos-e2e-"));
  process.env.E2E_REMOVE_PERSIST_DIR = "1";
}

export default defineConfig({
  testDir: ".",
  outputDir: "../test-results/e2e",
  fullyParallel: true,
  forbidOnly: CI,
  retries: CI ? 1 : 0,
  workers: process.env.E2E_WORKERS ? Number(process.env.E2E_WORKERS) : CI ? 4 : 2,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  reporter: CI
    ? [["github"], ["list"], ["html", { open: "never", outputFolder: "../playwright-report" }]]
    : [["list"], ["html", { open: "never", outputFolder: "../playwright-report" }]],
  use: {
    baseURL,
    // The business is set up in UTC, so "today" is the same day in the browser and on the server.
    timezoneId: "UTC",
    locale: "en-US",
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    actionTimeout: 15_000,
    navigationTimeout: 30_000,
  },
  projects: [
    { name: "setup", testMatch: /global\.setup\.ts/ },
    {
      name: "chromium",
      testMatch: /.*\.spec\.ts/,
      dependencies: ["setup"],
      use: { ...devices["Desktop Chrome"], storageState: OWNER_STATE },
    },
  ],
  globalTeardown: "./global.teardown.ts",
  // The production build, served by `vp preview` (workerd). APP_URL is built in so links in emails
  // (client sign-in) point at this server (cloudflare.config.ts, FRESHBOS_E2E_APP_URL).
  webServer: external
    ? undefined
    : {
        command: `vp run build && vp preview --port ${port} --strictPort`,
        cwd: "..",
        url: `${baseURL}/api/health`,
        reuseExistingServer: false,
        timeout: 180_000,
        stdout: "ignore",
        stderr: "pipe",
        env: {
          FRESHBOS_PERSIST_DIR: process.env.E2E_PERSIST_DIR ?? "",
          FRESHBOS_E2E_APP_URL: baseURL,
          FRESHBOS_INSPECTOR_PORT: "off",
        },
      },
});
