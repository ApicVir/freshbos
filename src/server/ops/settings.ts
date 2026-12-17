/**
 * Business settings: GET /api/settings, GET/PUT /api/settings/:section.
 * Secrets never leave the server: they come back as "" plus a `<field>Set` flag (redactSettings).
 */
import { z } from "zod";
import { isEmailConfigured } from "../services/email-service";
import {
  isEditableSection,
  isValidCurrency,
  isValidTimezone,
  readSettings,
  redactSettings,
  writeSettingsSection,
} from "../settings-store";
import { getStripeStatus } from "./public-shared";
import { plaidStatus } from "../services/banking-service";
import { defineOp, OpError } from "./types";

const isRecord = (v: unknown): v is Record<string, any> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** GET /api/settings: every section, redacted, plus whether email and Stripe are usable. */
export const getAll = defineOp({
  access: "session",
  run: ({ db, env }) => {
    const raw = readSettings(db) as Record<string, any>;
    const all = redactSettings(raw) as Record<string, any>;
    all.emails = { ...(isRecord(all.emails) ? all.emails : {}), configured: isEmailConfigured(db) };
    const stripe = getStripeStatus({ db, env });
    const plaid = plaidStatus(db, env.vars);
    all.payments = {
      ...(isRecord(all.payments) ? all.payments : {}),
      /** "Pay now" is offered: Stripe is switched on and both the secret key and the webhook secret are set. */
      stripeConfigured: stripe.ready,
      stripeSecretKeyConfigured: stripe.secretKeySet,
      stripeWebhookSecretConfigured: stripe.webhookSecretSet,
      stripeSecretsFromEnv: Boolean(env.stripeSecretKey),
      /** Plaid credentials exist, from PLAID_CLIENT_ID/PLAID_SECRET or Settings. */
      plaidConfigured: plaid.configured,
      /** The Plaid environment in effect (sandbox or production). */
      plaidEnvironment: plaid.environment,
    };
    return all;
  },
});

export const SectionInput = z.object({ section: z.string().trim().min(1).max(64) });

/** GET /api/settings/:section (redacted; `{}` for an unknown section). */
export const getSection = defineOp({
  access: "session",
  input: SectionInput,
  run: ({ db }, { section }) => {
    const all = readSettings(db) as Record<string, unknown>;
    return redactSettings(Object.prototype.hasOwnProperty.call(all, section) ? all[section] : {});
  },
});

export const UpdateSectionInput = SectionInput.extend({
  body: z.union([z.record(z.string(), z.unknown()), z.array(z.unknown())], {
    error: "Body must be an object",
  }),
});

/** PUT /api/settings/:section. An empty or missing secret means "unchanged"; `null` clears it. */
export const updateSection = defineOp({
  access: "session",
  input: UpdateSectionInput,
  run: (ctx, { section, body }) => {
    const auth = ctx.session!;
    if (!isEditableSection(section))
      throw new OpError(400, `Unknown settings section '${section}'`);
    if (!Array.isArray(body)) {
      const cur = body.defaultCurrency ?? body.baseCurrencyCode;
      if (
        section === "finance" &&
        typeof cur === "string" &&
        cur &&
        !isValidCurrency(cur.toUpperCase())
      ) {
        throw new OpError(400, "Unknown currency code");
      }
      if (
        section === "business" &&
        typeof body.timezone === "string" &&
        body.timezone &&
        !isValidTimezone(body.timezone)
      ) {
        throw new OpError(400, "Unknown timezone");
      }
    }
    const data = writeSettingsSection(ctx.db, section, body);
    ctx.services.recordEvent(`settings.${section}.update`, "settings-api", {
      userSourceId: auth.userSourceId,
      section,
      fields: isRecord(body) ? Object.keys(body) : [],
    });
    return { ok: true as const, data: redactSettings(data) };
  },
});
