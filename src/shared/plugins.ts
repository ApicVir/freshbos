/** Plugins (docs/plugins.md): what the server sends and Settings → Plugins shows. */

/** Everything a plugin can ask for, in the words the person sees before connecting it. */
export const PLUGIN_PERMISSIONS = {
  "projects:read": "See the names of your projects and their clients",
  "time:write": "Add, change and remove the time it brought in",
} as const;

export type PluginReport = {
  added: number;
  changed: number;
  removed: number;
  refused: number;
  /** Why, once per reason. */
  reasons: string[];
  /** The plugin's own remarks. */
  notes: string[];
};

export type PluginInfo = {
  id: string;
  name: string;
  version: string;
  description: string;
  hosts: string[];
  permissions: Array<keyof typeof PLUGIN_PERMISSIONS>;
  key: { label: string; help: string };
  settings: Array<{ id: string; label: string; help: string }>;
  /** The signed-in person's own connection. */
  connection: {
    settings: Record<string, string>;
    lastRunAt: string | null;
    lastError: string | null;
    lastReport: PluginReport | null;
  } | null;
};

/** `available`: this install has the sandbox plugins run in (BOSBOOKS_PLUGINS=1). */
export type PluginList = { available: boolean; data: PluginInfo[] };
