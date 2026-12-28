/** The plugins that ship with BosBooks. Adding one is a folder in plugins/ and a line here. */
import togglCode from "../../../plugins/toggl/index.js?raw";
import togglManifest from "../../../plugins/toggl/plugin.json";
import { PluginManifest } from "./manifest";
import type { Plugin } from "./manifest";

export const PLUGINS: readonly Plugin[] = [
  { manifest: PluginManifest.parse(togglManifest), code: togglCode },
];

export const findPlugin = (id: string) => PLUGINS.find((p) => p.manifest.id === id);
