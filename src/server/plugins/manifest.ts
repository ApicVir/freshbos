/**
 * What a plugin says about itself (plugins/<id>/plugin.json). Strict: a field, permission or host
 * BosBooks doesn't know is an error, never something to ignore. See docs/plugins.md.
 */
import { z } from "zod";
import { PLUGIN_PERMISSIONS } from "../../shared/plugins";

const Text = z.string().trim().min(1).max(200);

export const PluginManifest = z.strictObject({
  manifestVersion: z.literal(1),
  /** Also the `source` its time is kept under (src/server/ops/time-intake.ts). */
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,40}$/),
  name: z.string().trim().min(1).max(40),
  version: z.string().regex(/^\d+\.\d+\.\d+$/),
  description: Text,
  /** The only hosts it can reach, over https. Whole names: no wildcards, ports or IP addresses. */
  hosts: z
    .array(z.string().regex(/^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/))
    .min(1)
    .max(5),
  permissions: z
    .array(z.enum(Object.keys(PLUGIN_PERMISSIONS) as [keyof typeof PLUGIN_PERMISSIONS]))
    .min(1),
  /** The person's key for the other app: BosBooks adds it to each request, and the plugin never sees it. */
  key: z.strictObject({
    label: Text,
    help: Text,
    header: z.string().regex(/^(authorization|api-key|x-[a-z0-9-]+)$/i),
    prefix: z.string().max(20).default(""),
  }),
  settings: z
    .array(
      z.strictObject({ id: z.string().regex(/^[a-z][a-zA-Z0-9]{0,30}$/), label: Text, help: Text }),
    )
    .max(10)
    .default([]),
});

export type PluginManifest = z.infer<typeof PluginManifest>;
export type Plugin = { manifest: PluginManifest; code: string };
