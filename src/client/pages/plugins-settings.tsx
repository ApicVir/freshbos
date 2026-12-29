/**
 * Settings → Plugins (`/settings/plugins`), for everyone who can log time.
 *
 * One row a plugin; Connect or Manage opens it in place. Everything is drawn from its manifest: what
 * it does, what it may do, a field for the person's own key and its settings, and how the last run
 * went. No plugin code runs in the browser.
 *
 * API: /api/plugins (src/server/ops/plugins.ts). Guide: docs/plugins.md.
 */
import { useState } from "react";
import type { FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertCircle, CheckCircle2, RefreshCw } from "lucide-react";
import { APP_NAME } from "../../shared/app-info";
import { PLUGIN_PERMISSIONS } from "../../shared/plugins";
import type { PluginInfo, PluginList, PluginReport } from "../../shared/plugins";
import { Loading } from "../components/ui";
import { useToast } from "../components/toast";
import { apiGet, apiSend, errorMessage } from "../lib/api";
import { PLUGINS_GUIDE_URL } from "../lib/docs-links";
import { SettingsPageFrame } from "./settings/settings-nav";

const LIST_KEY = ["plugins"] as const;

function summary({ added, changed, removed, refused }: PluginReport): string {
  const parts = [
    added && `${added} added`,
    changed && `${changed} changed`,
    removed && `${removed} removed`,
    refused && `${refused} not accepted`,
  ].filter(Boolean);
  return parts.length ? `Time entries: ${parts.join(", ")}.` : "Nothing new.";
}

function LastRun({ connection }: { connection: NonNullable<PluginInfo["connection"]> }) {
  const { lastRunAt, lastError, lastReport } = connection;
  if (!lastRunAt) return null;
  const at = new Date(lastRunAt).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
  if (lastError)
    return (
      <div className="notice warn" role="alert">
        <strong>The last sync didn't work</strong> ({at}). {lastError}
      </div>
    );
  const refused = Boolean(lastReport?.refused);
  const Icon = refused ? AlertCircle : CheckCircle2;
  return (
    <div style={{ fontSize: 13.5 }}>
      <strong style={{ color: refused ? "var(--amber-text)" : "var(--green-text)" }}>
        <Icon size={15} aria-hidden="true" style={{ verticalAlign: "-2.5px" }} /> Last synced {at}.
      </strong>{" "}
      {lastReport ? summary(lastReport) : null}
      {[...(lastReport?.reasons ?? []), ...(lastReport?.notes ?? [])].map((line) => (
        <div key={line} className="muted" style={{ marginTop: 4 }}>
          {line}
        </div>
      ))}
    </div>
  );
}

/** The row's status: enough to see which plugin needs opening. */
function Status({ connection }: Pick<PluginInfo, "connection">) {
  if (!connection) return null;
  const { lastRunAt, lastError } = connection;
  if (lastError)
    return <strong style={{ color: "var(--amber-text)", fontSize: 13 }}>Needs a look</strong>;
  const at = lastRunAt ? new Date(lastRunAt) : null;
  const today = at?.toDateString() === new Date().toDateString();
  return (
    <span className="muted" style={{ fontSize: 13 }}>
      {at
        ? `Synced ${
            today
              ? at.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })
              : at.toLocaleDateString(undefined, { month: "short", day: "numeric" })
          }`
        : "Connected"}
    </span>
  );
}

function PluginCard({ plugin }: { plugin: PluginInfo }) {
  const qc = useQueryClient();
  const toast = useToast();
  const { connection } = plugin;
  const [open, setOpen] = useState(false);
  const [key, setKey] = useState("");
  const [settings, setSettings] = useState<Record<string, string>>(connection?.settings ?? {});
  const [busy, setBusy] = useState<"save" | "sync" | "disconnect" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const url = `/api/plugins/${encodeURIComponent(plugin.id)}`;

  const act = async (what: NonNullable<typeof busy>, fn: () => Promise<unknown>) => {
    setError(null);
    setBusy(what);
    try {
      await fn();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      await qc.invalidateQueries({ queryKey: LIST_KEY });
      setBusy(null);
    }
  };
  const syncNow = async () => {
    const { data } = await apiSend<{ data: PluginInfo }>(`${url}/sync`, "POST");
    // A sync that failed has no report: the card says why.
    const report = data.connection?.lastReport;
    if (report)
      toast(`${plugin.name} synced. ${summary(report)}`, report.refused ? "default" : "success");
  };
  const save = (e: FormEvent) => {
    e.preventDefault();
    void act("save", async () => {
      await apiSend(url, "PUT", { ...(key.trim() ? { key: key.trim() } : {}), settings });
      setKey("");
      await syncNow();
    });
  };
  const disconnect = async () => {
    const what = `${APP_NAME} forgets your key and stops syncing. The time that came over stays.`;
    if (!window.confirm(`Disconnect ${plugin.name}? ${what}`)) return;
    await act("disconnect", async () => {
      await apiSend(url, "DELETE");
      setSettings({});
      toast(`${plugin.name} disconnected`, "success");
    });
  };

  return (
    <section
      className="card"
      aria-label={plugin.name}
      style={{
        padding: "14px 20px",
        display: "grid",
        gridTemplateColumns: "minmax(0, 1fr)",
        gap: 14,
      }}
    >
      <div
        style={{
          display: "flex",
          flexWrap: "wrap",
          alignItems: "center",
          justifyContent: "space-between",
          gap: "10px 16px",
        }}
      >
        <div style={{ flex: "1 1 260px", minWidth: 0 }}>
          <h2 style={{ margin: 0, fontSize: 16 }}>
            {plugin.name}
            {open ? (
              <span className="muted" style={{ fontWeight: 400, fontSize: 12.5 }}>
                {" "}
                {plugin.version}
              </span>
            ) : null}
          </h2>
          <p style={{ margin: "4px 0 0", fontSize: 13.5 }}>{plugin.description}</p>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
          <Status connection={connection} />
          <button
            type="button"
            className={`btn ${open || connection ? "btn-secondary" : "btn-primary"}`}
            aria-expanded={open}
            aria-label={`${open ? "Close" : connection ? "Manage" : "Connect"} ${plugin.name}`}
            onClick={() => setOpen(!open)}
          >
            {open ? "Close" : connection ? "Manage" : "Connect"}
          </button>
        </div>
      </div>
      {open ? (
        <>
          <div style={{ fontSize: 13.5 }}>
            <strong>What it may do</strong>
            <ul style={{ margin: "4px 0 0", paddingLeft: 18 }}>
              {plugin.permissions.map((p) => (
                <li key={p}>{PLUGIN_PERMISSIONS[p]}</li>
              ))}
              <li>Send data to {plugin.hosts.join(", ")}, and nowhere else</li>
            </ul>
          </div>
          {connection ? <LastRun connection={connection} /> : null}
          <form onSubmit={save} style={{ display: "grid", gap: 12 }}>
            <label style={{ display: "grid", gap: 4 }}>
              <span style={{ fontWeight: 600, fontSize: 13.5 }}>{plugin.key.label}</span>
              <input
                className="input"
                type="password"
                autoComplete="off"
                required={!connection}
                placeholder={connection ? "Saved. Type a new one to replace it" : undefined}
                value={key}
                onChange={(e) => setKey(e.target.value)}
              />
              <span className="muted" style={{ fontSize: 12.5 }}>
                {plugin.key.help} It's stored encrypted, and the plugin itself never sees it.
              </span>
            </label>
            {plugin.settings.map((s) => (
              <label key={s.id} style={{ display: "grid", gap: 4 }}>
                <span style={{ fontWeight: 600, fontSize: 13.5 }}>{s.label}</span>
                <input
                  className="input"
                  maxLength={200}
                  value={settings[s.id] ?? ""}
                  onChange={(e) => setSettings({ ...settings, [s.id]: e.target.value })}
                />
                <span className="muted" style={{ fontSize: 12.5 }}>
                  {s.help}
                </span>
              </label>
            ))}
            {error ? (
              <div className="notice warn" role="alert">
                {error}
              </div>
            ) : null}
            {connection ? null : (
              <p className="muted" style={{ margin: 0, fontSize: 12.5 }}>
                The first sync brings over the last 30 days. Time you already logged here by hand
                would then be in twice.
              </p>
            )}
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              <button type="submit" className="btn btn-primary" disabled={busy !== null}>
                {busy === "save" ? "Syncing…" : connection ? "Save and sync" : "Connect"}
              </button>
              {connection ? (
                <>
                  <button
                    type="button"
                    className="btn btn-secondary"
                    disabled={busy !== null}
                    onClick={() => void act("sync", syncNow)}
                  >
                    <RefreshCw
                      size={14}
                      aria-hidden="true"
                      className={busy === "sync" ? "spin" : undefined}
                    />{" "}
                    {busy === "sync" ? "Syncing…" : "Sync now"}
                  </button>
                  <button
                    type="button"
                    className="btn btn-secondary"
                    disabled={busy !== null}
                    onClick={() => void disconnect()}
                  >
                    Disconnect
                  </button>
                </>
              ) : null}
            </div>
          </form>
        </>
      ) : null}
    </section>
  );
}

export function PluginsSettingsPage() {
  const { data, error } = useQuery({
    queryKey: LIST_KEY,
    queryFn: () => apiGet<PluginList>("/api/plugins"),
  });
  const guide = (
    <a className="text-link" href={PLUGINS_GUIDE_URL} target="_blank" rel="noreferrer">
      Plugins guide
    </a>
  );
  return (
    <SettingsPageFrame
      section="plugins"
      title="Plugins"
      description="Connect other apps to your own account here. Each one syncs every hour."
    >
      {error ? (
        <div className="notice warn" role="alert">
          {errorMessage(error, "Couldn't load plugins.")}
        </div>
      ) : !data ? (
        <Loading />
      ) : data.available ? (
        <>
          {data.data.map((p) => (
            <PluginCard key={p.id} plugin={p} />
          ))}
          <p className="muted" style={{ margin: 0, fontSize: 13.5 }}>
            {guide}
          </p>
        </>
      ) : (
        <div className="card pad" style={{ fontSize: 13.5 }}>
          Plugins are off on this install. They run in a sandbox that needs Cloudflare's Workers
          Paid plan. The {guide} shows how to turn them on.
        </div>
      )}
    </SettingsPageFrame>
  );
}
