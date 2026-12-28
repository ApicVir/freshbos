/** Settings → Plugins (docs/plugins.md). Everyone connects their own account of the other app. */
import { z } from "zod";
import type { PluginInfo, PluginList } from "../../shared/plugins";
import {
  connectionInfo,
  removeConnection,
  saveConnection,
  syncConnection,
} from "../plugins/connections";
import { findPlugin, PLUGINS } from "../plugins/catalog";
import type { Plugin } from "../plugins/manifest";
import { isEncryptionEnabled } from "../security/secret-box";
import { defineOp, OpError } from "./types";
import type { OpContext } from "./types";

const PluginId = z.object({ id: z.string().max(64) });
export const SavePluginInput = PluginId.extend({
  /** Left out: the saved key stays. */
  key: z.string().trim().min(1).max(1000).optional(),
  settings: z.record(z.string().max(64), z.string().trim().max(200)).default({}),
});

function pluginOr404(ctx: OpContext, id: string): Plugin {
  if (!ctx.services.runPlugin) throw new OpError(409, "Plugins are off on this install.");
  const plugin = findPlugin(id);
  if (!plugin) throw new OpError(404, "There is no such plugin.");
  return plugin;
}

function info(ctx: OpContext, { manifest }: Plugin): PluginInfo {
  const { id, name, version, description, hosts, permissions, key, settings } = manifest;
  return {
    id,
    name,
    version,
    description,
    hosts,
    permissions,
    key: { label: key.label, help: key.help },
    settings,
    connection: connectionInfo(ctx.sqlite, ctx.session!.userSourceId, id),
  };
}

export const listPlugins = defineOp({
  access: "session",
  input: z.object({}),
  run: (ctx): PluginList => {
    const available = Boolean(ctx.services.runPlugin);
    return { available, data: available ? PLUGINS.map((p) => info(ctx, p)) : [] };
  },
});

export const save = defineOp({
  access: "session",
  input: SavePluginInput,
  run: (ctx, { id, key, settings }) => {
    const plugin = pluginOr404(ctx, id);
    if (!isEncryptionEnabled())
      throw new OpError(
        409,
        "Set SETTINGS_ENCRYPTION_KEY on this install first, so the key is stored encrypted.",
      );
    saveConnection(ctx.services, ctx.session!.userSourceId, plugin, { key, settings });
    return { data: info(ctx, plugin) };
  },
});

export const sync = defineOp({
  access: "session",
  input: PluginId,
  run: async (ctx, { id }) => {
    const plugin = pluginOr404(ctx, id);
    await syncConnection(ctx.services, ctx.session!.userSourceId, plugin);
    const data = info(ctx, plugin);
    if (!data.connection) throw new OpError(404, `Connect ${data.name} first.`);
    return { data };
  },
});

/** Also with plugins off, so a saved key can always be removed. */
export const disconnect = defineOp({
  access: "session",
  input: PluginId,
  run: (ctx, { id }) => {
    removeConnection(ctx.sqlite, ctx.session!.userSourceId, id);
    return { ok: true as const };
  },
});
