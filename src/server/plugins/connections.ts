/**
 * Each person's connected plugins (docs/plugins.md): their key, their settings, the plugin's notes
 * between runs, and how the last run went.
 *
 * A plugin only proposes. It gets project names and hands back time; this module checks the answer
 * and saves it through the time intake (../ops/time-intake.ts) as the person who connected it, so
 * their permissions, billed time, history and webhooks work as for time logged by hand.
 *
 * The table is made on first use and is never in a backup. A restore empties it: the notes would
 * match a project to the wrong one in the restored books (ALWAYS_CLEARED in ../ops/admin-restore.ts).
 */
import { z } from "zod";
import type { SqliteDatabase } from "../../db/d1-adapter";
import { checkApiEndpointPermission } from "../../shared/api-permissions";
import type { PluginInfo, PluginReport } from "../../shared/plugins";
import { addDays } from "../../shared/report-presets";
import type { AppServices } from "../app-context";
import { list } from "../ops/domain-resources";
import { INACTIVE_STATUSES } from "../ops/session";
import { linkedEntries, timeIntake, TimeIntakeInput } from "../ops/time-intake";
import type { OpContext } from "../ops/types";
import { OpError } from "../ops/types";
import { oneAtATime } from "../payments/charge-lock";
import { businessToday, loadReportBusinessInfo } from "../repositories/business-info";
import { entryLocalStart } from "../../shared/time-entry-times";
import { getTeamMemberByUserId } from "../services/auth-service";
import { openSealedSecret, sealSecret } from "../security/secret-box";
import { findPlugin } from "./catalog";
import type { Plugin } from "./manifest";

const EVERY_MS = 60 * 60 * 1000;
/** Business calendar days to sync, including today. */
const SYNC_DAYS = 30;
const MAX_NOTES_BYTES = 256 * 1024;

type Row = {
  user_source_id: string;
  plugin_id: string;
  sealed_key: string;
  settings_json: string;
  state_json: string | null;
  /** The entries this connection brought over: the only ones it may remove. */
  brought_json: string | null;
  next_run_at: number;
  last_run_at: string | null;
  last_error: string | null;
  last_report_json: string | null;
};

/** What `sync()` must hand back. An entry with a misspelled field is refused, not guessed at. */
const PluginAnswer = z.strictObject({
  entries: z
    .array(
      TimeIntakeInput.shape.entries.element.extend({
        startedAt: z.iso.datetime({ offset: true }),
      }),
    )
    .max(5000),
  state: z.json().optional(),
  notes: z.array(z.string().max(300)).max(10).default([]),
});

function prepare(sqlite: SqliteDatabase, sql: string) {
  sqlite.exec(`CREATE TABLE IF NOT EXISTS plugin_connections (
    user_source_id TEXT NOT NULL,
    plugin_id TEXT NOT NULL,
    sealed_key TEXT NOT NULL,
    settings_json TEXT NOT NULL,
    state_json TEXT,
    brought_json TEXT,
    next_run_at INTEGER NOT NULL,
    last_run_at TEXT,
    last_error TEXT,
    last_report_json TEXT,
    PRIMARY KEY (user_source_id, plugin_id)
  )`);
  return sqlite.prepare(sql);
}

const load = (sqlite: SqliteDatabase, user: string, pluginId: string) =>
  prepare(
    sqlite,
    "SELECT * FROM plugin_connections WHERE user_source_id = ? AND plugin_id = ?",
  ).get(user, pluginId) as Row | undefined;

export function connectionInfo(
  sqlite: SqliteDatabase,
  user: string,
  pluginId: string,
): PluginInfo["connection"] {
  const row = load(sqlite, user, pluginId);
  return row
    ? {
        settings: JSON.parse(row.settings_json),
        lastRunAt: row.last_run_at,
        lastError: row.last_error,
        lastReport: row.last_report_json ? JSON.parse(row.last_report_json) : null,
      }
    : null;
}

/** Saves the person's key and settings. Without a new key the one they saved stays. */
export function saveConnection(
  services: AppServices,
  user: string,
  { manifest }: Plugin,
  { key, settings }: { key?: string; settings: Record<string, string> },
): void {
  const { sqlite } = services;
  const before = load(sqlite, user, manifest.id);
  const known = JSON.stringify(
    Object.fromEntries(manifest.settings.map(({ id }) => [id, settings[id] ?? ""])),
  );
  if (before?.settings_json === known && (!key || openSealedSecret(before.sealed_key) === key))
    return;
  const sealed = key ? sealSecret(key) : before?.sealed_key;
  if (!sealed) throw new OpError(400, `Fill in the ${manifest.key.label}.`);
  const nextRunAt = Date.now() + EVERY_MS;
  // The notes and the list of what came over go: another key or setting can mean another account,
  // where the notes are wrong and the time from this one is missing without being deleted.
  prepare(
    sqlite,
    `INSERT OR REPLACE INTO plugin_connections
       (user_source_id, plugin_id, sealed_key, settings_json, next_run_at) VALUES (?, ?, ?, ?, ?)`,
  ).run(user, manifest.id, sealed, known, nextRunAt);
  void services.scheduleAlarm?.(nextRunAt);
}

/** Forgets the key. The time that came over stays. */
export function removeConnection(sqlite: SqliteDatabase, user: string, pluginId: string): void {
  prepare(sqlite, "DELETE FROM plugin_connections WHERE user_source_id = ? AND plugin_id = ?").run(
    user,
    pluginId,
  );
}

/** The person who connected the plugin, as if they were signed in; null once they've left. */
function contextOf(services: AppServices, user: string, pluginName: string): OpContext | null {
  const member = getTeamMemberByUserId(services.db, user);
  if (!member || INACTIVE_STATUSES.has(member.status)) return null;
  const notHere = () => {
    throw new Error("A plugin can't sign anyone in");
  };
  return {
    db: services.db,
    sqlite: services.sqlite,
    storage: services.storage,
    env: services.env,
    services: {
      ...services,
      recordEvent: (type, source, payload) =>
        services.recordEvent(type, source, {
          userSourceId: user,
          ...payload,
          via: `${pluginName} plugin`,
        }),
    },
    session: { userSourceId: user, member, token: "" },
    request: {
      method: "PUT",
      url: "https://plugin.invalid/api/time-intake",
      cookie: null,
      authorization: null,
      userAgent: null,
      forwardedProto: null,
      clientIp: "unknown",
    },
    principalUserId: null,
    databaseSize: () => 0,
    setStatus: () => {},
    appendHeader: () => {},
    startSession: notHere,
    setSessionCookie: notHere,
    clearSessionCookie: notHere,
  };
}

async function run(
  services: AppServices,
  ctx: OpContext,
  row: Row,
  plugin: Plugin,
): Promise<{ report: PluginReport; state: string | null; brought: string | null } | null> {
  const { manifest } = plugin;
  const { sqlite } = services;
  const user = row.user_source_id;
  const may = checkApiEndpointPermission(
    "PUT",
    "/api/time-intake",
    ctx.session!.member.permissions,
  );
  if (!may.allowed) throw new OpError(403, "You no longer have access to Time Tracking.");
  const key = openSealedSecret(row.sealed_key);
  if (!key)
    throw new OpError(409, `The saved ${manifest.key.label} can't be read. Enter it again.`);

  const { timezone } = loadReportBusinessInfo(services.db);
  const today = businessToday({ timezone });
  const first = addDays(today, 1 - SYNC_DAYS);
  const projects = manifest.permissions.includes("projects:read")
    ? ((await list.run(ctx, { resource: "projects" })) as { data: Array<Record<string, any>> }).data
        .filter((p) => p.active && !p.complete)
        .map((p) => ({
          id: String(p.sourceId),
          name: String(p.title),
          client: p.clientSourceId
            ? { id: String(p.clientSourceId), name: String(p.clientName || p.clientSourceId) }
            : null,
        }))
    : [];

  const answer = PluginAnswer.safeParse(
    await services.runPlugin!(plugin, key, {
      projects,
      // A day wider on both sides, for any time zone. What falls outside the days is left out below.
      from: `${addDays(first, -1)}T00:00:00Z`,
      to: `${addDays(today, 2)}T00:00:00Z`,
      state: row.state_json ? JSON.parse(row.state_json) : null,
      settings: JSON.parse(row.settings_json),
    }),
  );
  if (!answer.success) {
    const [issue] = answer.error.issues;
    throw new OpError(
      502,
      `${manifest.name} answered something BosBooks can't use, so nothing was changed. ${["answer", ...(issue?.path ?? [])].join(".")}: ${issue?.message}`,
    );
  }
  // Disconnecting or changing the account while it ran makes the answer obsolete.
  const current = load(sqlite, user, manifest.id);
  if (current?.sealed_key !== row.sealed_key || current.settings_json !== row.settings_json)
    return null;

  const { entries, state, notes } = answer.data;
  const saved = state === undefined ? null : JSON.stringify(state);
  if (saved && saved.length > MAX_NOTES_BYTES)
    throw new OpError(502, `${manifest.name} wants to keep more notes than BosBooks allows.`);
  const report: PluginReport = { added: 0, changed: 0, removed: 0, refused: 0, reasons: [], notes };
  if (entries.length && !manifest.permissions.includes("time:write"))
    throw new OpError(502, `${manifest.name} sent time, which its manifest doesn't ask for.`);
  let brought: string | null = null;
  if (manifest.permissions.includes("time:write")) {
    const linked = () => linkedEntries(sqlite, user, manifest.id, first, today);
    const ours = new Set<string>(row.brought_json ? JSON.parse(row.brought_json) : []);
    // Once each: paging through a list that is still changing can bring the same entry twice.
    const unique = new Map(entries.map((e) => [e.externalId, e]));
    const missing = linked().filter((l) => ours.has(l.externalId) && !unique.has(l.externalId));
    const gone = new Set(missing.map((l) => l.externalId));
    const days = new Map<string, typeof entries>(missing.map(({ day }) => [day, []]));
    for (const entry of unique.values()) {
      const day = entryLocalStart(entry.startedAt, timezone)!.slice(0, 10);
      if (day >= first && day <= today) days.set(day, [...(days.get(day) ?? []), entry]);
    }
    const inputs = Array.from(days, ([day, entries]) =>
      TimeIntakeInput.parse({ source: manifest.id, day, entries }),
    );
    for (const input of inputs) {
      const { data } = await timeIntake.run(ctx, input, gone);
      for (const { externalId, status, error } of data) {
        if (status === "added" || status === "changed" || status === "unchanged")
          ours.add(externalId);
        if (status === "unchanged" || status === "deleted_here") continue;
        report[status]++;
        if (error && !report.reasons.includes(error) && report.reasons.length < 10)
          report.reasons.push(error);
      }
    }
    // One whose delete was refused is still linked, so it stays listed and is tried again.
    const ids = linked().map((l) => l.externalId);
    brought = JSON.stringify(ids.filter((id) => ours.has(id)));
  }
  return { report, state: saved, brought };
}

/** Runs one person's plugin now and keeps how it went. A failure is kept too, never thrown. */
export function syncConnection(services: AppServices, user: string, plugin: Plugin): Promise<void> {
  const { sqlite } = services;
  const { id, name } = plugin.manifest;
  return oneAtATime(services.db, `plugin:${user}:${id}`, async () => {
    const row = load(sqlite, user, id);
    if (!row) return;
    // Earlier previews saved connections without a list of imported IDs.
    if (!Object.hasOwn(row, "brought_json")) {
      sqlite.exec("ALTER TABLE plugin_connections ADD COLUMN brought_json TEXT");
      row.brought_json = null;
    }
    const ctx = contextOf(services, user, name);
    // They left the team: their key goes with them.
    if (!ctx) return removeConnection(sqlite, user, id);
    // Before the run, so one that never finishes isn't tried again right away.
    prepare(
      sqlite,
      "UPDATE plugin_connections SET next_run_at = ? WHERE user_source_id = ? AND plugin_id = ?",
    ).run(Date.now() + EVERY_MS, user, id);
    const finished = (
      error: string | null,
      report: PluginReport | null,
      state: string | null,
      brought: string | null,
    ) =>
      prepare(
        sqlite,
        `UPDATE plugin_connections SET last_run_at = ?, last_error = ?, last_report_json = ?,
           state_json = ?, brought_json = ?
         WHERE user_source_id = ? AND plugin_id = ? AND sealed_key = ? AND settings_json = ?`,
      ).run(
        new Date().toISOString(),
        error,
        report && JSON.stringify(report),
        state,
        brought,
        user,
        id,
        row.sealed_key,
        row.settings_json,
      );
    try {
      const done = await run(services, ctx, row, plugin);
      if (done) finished(null, done.report, done.state, done.brought);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      finished(message.slice(0, 500), null, row.state_json, row.brought_json);
    }
  });
}

/** When the next hourly run is due, or null: nobody connected a plugin, or this install has none. */
export function pluginsPendingAt(services: Pick<AppServices, "sqlite" | "runPlugin">) {
  if (!services.runPlugin) return null;
  const { at } = prepare(
    services.sqlite,
    "SELECT MIN(next_run_at) AS at FROM plugin_connections",
  ).get() as { at: number | null };
  return at;
}

/** The alarm's step: one connection a pass, so a slow app doesn't hold up everything else. Never throws. */
export async function runPluginsStep(services: AppServices): Promise<number | null> {
  try {
    if (!services.runPlugin) return null;
    const due = prepare(
      services.sqlite,
      "SELECT * FROM plugin_connections WHERE next_run_at <= ? ORDER BY next_run_at LIMIT 1",
    ).get(Date.now()) as Row | undefined;
    if (due) {
      const plugin = findPlugin(due.plugin_id);
      if (plugin) await syncConnection(services, due.user_source_id, plugin);
      else removeConnection(services.sqlite, due.user_source_id, due.plugin_id);
    }
    return pluginsPendingAt(services);
  } catch (err) {
    console.error("[BosBooks] Plugins step failed", err);
    return Date.now() + EVERY_MS;
  }
}
