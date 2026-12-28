import { createFileRoute } from "@tanstack/react-router";
import { PluginsSettingsPage } from "../../client/pages/plugins-settings";

// No permission module: the page says so to a member who can't log time (see plugins-settings.tsx).
export const Route = createFileRoute("/settings/plugins")({ component: PluginsSettingsPage });
