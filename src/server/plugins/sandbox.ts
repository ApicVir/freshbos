/**
 * Runs a plugin in a Cloudflare Dynamic Worker: its own isolate, with no bindings, no access to the
 * books and no network but PluginGateway (./gateway.ts). See docs/plugins.md.
 */
import { exports } from "cloudflare:workers";
import { sha256Hex } from "../security/passwords";
import type { Plugin } from "./manifest";

/** Runs the plugin's `sync(input)` with the person's key, and returns whatever it answered. */
export type RunPlugin = (plugin: Plugin, key: string, input: unknown) => Promise<unknown>;

const TIMEOUT_MS = 60_000;

/** So a plugin is a module with a plain `sync` function. */
const ENTRY = `import { WorkerEntrypoint } from "cloudflare:workers";
import { sync } from "./plugin.js";
export default class extends WorkerEntrypoint {
  sync(input) { return sync(input); }
}`;

/** Undefined without the LOADER binding (BOSBOOKS_PLUGINS=1): plugins are off. */
export function pluginRunner(loader: WorkerLoader | undefined): RunPlugin | undefined {
  if (!loader) return undefined;
  return async ({ manifest, code }, key, input) => {
    // A running sandbox is reused by name, so the name changes with the code, the hosts and the key.
    const name = sha256Hex(JSON.stringify([manifest, code, key]));
    const worker = loader.get(name, () => ({
      compatibilityDate: "2026-12-01",
      mainModule: "entry.js",
      modules: { "entry.js": ENTRY, "plugin.js": code },
      env: {},
      limits: { cpuMs: 1000, subRequests: 200 },
      globalOutbound: exports.PluginGateway({
        props: {
          hosts: manifest.hosts,
          header: manifest.key.header,
          prefix: manifest.key.prefix,
          key,
        },
      }),
    }));
    const entry = worker.getEntrypoint() as unknown as { sync(input: unknown): Promise<unknown> };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tooLong = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`${manifest.name} took longer than a minute.`)),
        TIMEOUT_MS,
      );
    });
    try {
      return await Promise.race([entry.sync(input), tooLong]);
    } finally {
      clearTimeout(timer);
    }
  };
}
