/**
 * What people must do by hand for a release (a new webhook event, say), from `update-steps.json`:
 * someone who skips a release never reads its notes. The Update panel lists the steps of every
 * release up to the new one, read from the project's main branch (ops/system.ts). After the update,
 * the app lists the ones it shipped with until an owner or admin clicks Done.
 */
import { sql } from "drizzle-orm";
import { z } from "zod";
import shipped from "../../update-steps.json";
import type { DatabaseClient, SqliteDatabase } from "../db/client";
import { recurringProfiles } from "../db/schema";
import { APP_NAME } from "../shared/app-info";
import { APP_VERSION, compareVersions } from "../shared/version";
import type { RuntimeEnv } from "./app-context";
import { getPayPalStatus, getStripeStatus } from "./ops/public-shared";
import { hasAnyUser } from "./ops/session";
import { withRecipientsNotOnClient } from "./repositories/resources";
import { getMeta, setMeta } from "./services/auth-store";

export const ReleaseVersion = z.string().regex(/^\d+\.\d+\.\d+$/);

const UpdateStep = z.object({
  version: ReleaseVersion,
  /** Only for businesses that use this (USES). Without it, or with one this version doesn't know: everyone. */
  for: z.string().optional(),
  title: z.string().min(1),
  /** Text in `backticks` is shown as code. */
  text: z.string().min(1),
  /** A page of this repository, never another address: "docs/configuration.md#stripe". */
  doc: z
    .string()
    .regex(/^docs\/[\w-]+\.md(#[\w-]+)?$/)
    .optional(),
});
export type UpdateStep = z.infer<typeof UpdateStep>;

/** The valid steps in an `update-steps.json`; what can't be read is left out. */
export function parseUpdateSteps(json: unknown): UpdateStep[] {
  const list = (json as { steps?: unknown } | null | undefined)?.steps;
  if (!Array.isArray(list)) return [];
  return list.flatMap((s) => {
    const step = UpdateStep.safeParse(s);
    return step.success ? [step.data] : [];
  });
}

const SHIPPED_STEPS = parseUpdateSteps(shipped).filter(
  (s) => compareVersions(s.version, APP_VERSION) <= 0,
);

type Deps = { db: DatabaseClient; sqlite: SqliteDatabase; env: RuntimeEnv };

const USES: Record<string, (deps: Deps) => boolean> = {
  stripe: (deps) => getStripeStatus(deps).ready,
  paypal: (deps) => getPayPalStatus(deps).ready,
  // Only an import writes source_records.
  freshbooks: (deps) => Boolean(deps.sqlite.prepare("SELECT 1 FROM source_records LIMIT 1").get()),
  recurring: ({ db }) =>
    Boolean(
      db
        .select({ id: recurringProfiles.id })
        .from(recurringProfiles)
        .where(sql`COALESCE(${recurringProfiles.visibilityState}, 0) <> 1`)
        .get(),
    ),
  "recurring-recipients": ({ db }) =>
    withRecipientsNotOnClient(
      db,
      db
        .select()
        .from(recurringProfiles)
        .where(sql`COALESCE(${recurringProfiles.visibilityState}, 0) <> 1`)
        .all(),
    ).some((template) => template.recipientsNotOnClient.length > 0),
};

/** The release whose steps, and all before it, are done (app_meta). */
const DONE_KEY = "update-steps-done";
const skippedKey = (step: UpdateStep) => `update-steps-skipped:${step.version}:${step.for}`;

/** This business's steps that aren't done, oldest first. `coming`: a newer release's file. */
export function pendingUpdateSteps(
  deps: Deps,
  coming: UpdateStep[] = [],
  latest = APP_VERSION,
): UpdateStep[] {
  const done = getMeta(deps.sqlite, DONE_KEY) ?? "0.0.0";
  return [
    ...SHIPPED_STEPS,
    ...coming.filter(
      (s) => compareVersions(s.version, APP_VERSION) > 0 && compareVersions(s.version, latest) <= 0,
    ),
  ]
    .filter(
      (s) =>
        compareVersions(s.version, done) > 0 &&
        (!s.for || (!getMeta(deps.sqlite, skippedKey(s)) && (USES[s.for]?.(deps) ?? true))),
    )
    .sort((a, b) => compareVersions(a.version, b.version));
}

/** Never past the running version, whose steps are the last ones anyone was shown as installed. */
export function markUpdateStepsDone(sqlite: SqliteDatabase, version: string): void {
  const upTo = compareVersions(version, APP_VERSION) > 0 ? APP_VERSION : version;
  if (compareVersions(upTo, getMeta(sqlite, DONE_KEY) ?? "0.0.0") > 0)
    setMeta(sqlite, DONE_KEY, upTo);
}

/**
 * At start-up: a new business, and one no step applies to, is done with the steps so far. Setting up
 * Stripe later follows today's instructions, which already include them. Never blocks start-up.
 */
export function settleUpdateSteps(deps: Deps): void {
  try {
    const pending = hasAnyUser(deps) ? pendingUpdateSteps(deps) : [];
    if (!pending.length) return markUpdateStepsDone(deps.sqlite, APP_VERSION);
    // A first import after the update shouldn't trigger a re-import just because Stripe is pending.
    const done = getMeta(deps.sqlite, DONE_KEY) ?? "0.0.0";
    for (const s of SHIPPED_STEPS) {
      if (!s.for || compareVersions(s.version, done) <= 0 || pending.includes(s)) continue;
      if (!getMeta(deps.sqlite, skippedKey(s))) setMeta(deps.sqlite, skippedKey(s), "1");
    }
  } catch (err) {
    console.warn(
      `[${APP_NAME}] Checking the update steps failed:`,
      err instanceof Error ? err.message : err,
    );
  }
}
