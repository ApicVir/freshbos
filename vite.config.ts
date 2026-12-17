/// <reference types="vite-plus" />
import { cloudflare } from "@cloudflare/vite-plugin";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import react from "@vitejs/plugin-react";
import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite-plus";
import { routeConfig } from "./src/routes/route-config";

/**
 * One config for everything: `vp dev` runs the real Worker (API + Durable Object) in workerd
 * through the Cloudflare plugin (configured by cloudflare.config.ts), and `vp build` produces the
 * Worker plus the client assets that `cf deploy` uploads. See docs/api-architecture.md.
 */
/** The release version (package.json) and the commit this build came from, shown in the app and /api/health. */
const APP_VERSION = (
  JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")) as {
    version: string;
  }
).version;
function buildCommit(): string {
  // Workers Builds and GitHub Actions say which commit they build; locally, ask git.
  const fromCi = process.env.WORKERS_CI_COMMIT_SHA ?? process.env.GITHUB_SHA;
  if (fromCi) return fromCi.slice(0, 7);
  try {
    return (
      execSync("git rev-parse --short HEAD", { stdio: ["ignore", "pipe", "ignore"] })
        .toString()
        .trim() || "dev"
    );
  } catch {
    return "dev";
  }
}

export default defineConfig(({ mode }) => ({
  define: {
    __FRESHBOS_VERSION__: JSON.stringify(APP_VERSION),
    __FRESHBOS_COMMIT__: JSON.stringify(buildCommit()),
  },
  // Agent worktrees (.claude/worktrees) hold whole copies of the repo: watching them makes the dev
  // server reload whenever an agent edits its copy.
  // Only this project's own .claude folder: a dev server running inside a worktree (whose path
  // contains .claude/worktrees/...) must still watch its own files.
  server: { watch: { ignored: [`${fileURLToPath(new URL("./.claude", import.meta.url))}/**`] } },
  staged: {
    "*": "vp check --fix",
  },
  fmt: { ignorePatterns: ["pnpm-lock.yaml", "src/routeTree.gen.ts"] },
  lint: {
    ignorePatterns: ["src/routeTree.gen.ts"],
    jsPlugins: [{ name: "vite-plus", specifier: "vite-plus/oxlint-plugin" }],
    rules: { "vite-plus/prefer-vite-plus-imports": "error" },
    options: { typeAware: true, typeCheck: true },
  },
  // Vitest runs plain unit tests in Node; it must not start workerd or generate routes.
  plugins:
    mode === "test"
      ? [react()]
      : [
          cloudflare({
            viteEnvironment: { name: "ssr" },
            // Workers AI has no local simulator: with remote bindings on, `cf dev` needs a Cloudflare
            // login. Off by default so dev and CI work without one; set FRESHBOS_REMOTE_BINDINGS=1 (and
            // run `pnpm exec cf auth login`) to try AI categorization against real Workers AI locally.
            remoteBindings: process.env.FRESHBOS_REMOTE_BINDINGS === "1",
            // Several dev servers at once (tests, worktrees) would fight over the default debugger port
            // 9229: FRESHBOS_INSPECTOR_PORT=<port> moves it, FRESHBOS_INSPECTOR_PORT=off turns it off.
            ...(process.env.FRESHBOS_INSPECTOR_PORT
              ? {
                  inspectorPort:
                    process.env.FRESHBOS_INSPECTOR_PORT === "off"
                      ? (false as const)
                      : Number(process.env.FRESHBOS_INSPECTOR_PORT),
                }
              : {}),
            // Local Durable Object/R2 data lives in .cloudflare/state. Set FRESHBOS_PERSIST_DIR to use a
            // throwaway directory instead (the smoke test does).
            ...(process.env.FRESHBOS_PERSIST_DIR
              ? { persistState: { path: process.env.FRESHBOS_PERSIST_DIR } }
              : {}),
          }),
          tanstackStart({
            srcDirectory: "src",
            router: {
              // The UI route list is declared in code (src/routes/route-config.ts) so route ids
              // stay equal to their URL paths; API routes are plain files under src/routes/api.
              virtualRouteConfig: routeConfig,
              routesDirectory: "routes",
              generatedRouteTree: "routeTree.gen.ts",
              quoteStyle: "double",
            },
          }),
          react(),
        ],
  // `cf deploy` uploads the Worker source maps that are in the build output (Wrangler's
  // `upload_source_maps`), so stack traces in Workers Logs point at the original source.
  ...(mode === "test" ? {} : { environments: { ssr: { build: { sourcemap: true } } } }),
  test: {
    // Unit tests only. They must not need a running server, network access or
    // an existing database: use in-memory SQLite and neutral fixtures.
    include: ["src/**/*.test.ts", "src/**/*.test.tsx"],
    exclude: ["node_modules", "dist", "data", ".cloudflare", ".wrangler"],
    environment: "node",
    env: {
      // Make sure a developer's local .env never points tests at a real database.
      DATABASE_URL: ":memory:",
    },
  },
}));
