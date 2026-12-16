import { createFileRoute } from "@tanstack/react-router";
import { McpSettingsPage } from "../../client/pages/mcp-settings";

export const Route = createFileRoute("/settings/mcp")({ staticData: { module: "settings" }, component: McpSettingsPage });
