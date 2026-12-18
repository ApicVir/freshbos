/**
 * Sales tax payments (/api/tax-payments): record what was paid to, or refunded by, the tax agency.
 * Business logic lives in repositories/tax-payments.ts. Access is the accounting rule in
 * src/shared/api-permissions.ts: Accounting to read, Post Journal Entries to change.
 */
import { z } from "zod";
import {
  createTaxPayment,
  deleteTaxPayment,
  getTaxPayment,
  listTaxPayments,
  updateTaxPayment,
} from "../repositories/tax-payments";
import { actorOf, asClientError, PathId } from "./domain-shared";
import { defineOp } from "./types";

const OptionalDate = z.string().max(32).nullable().optional();

export const TaxPaymentBody = z.object({
  taxName: z.string().max(100).optional(),
  date: z.string().max(32).optional(),
  amount: z.union([z.number(), z.string().max(32)]).optional(),
  currencyCode: z.string().max(3).optional(),
  periodStart: OptionalDate,
  periodEnd: OptionalDate,
  reference: z.string().max(200).nullable().optional(),
  notes: z.string().max(2000).nullable().optional(),
});

export const list = defineOp({
  access: "session",
  run: (ctx) => asClientError(() => ({ taxPayments: listTaxPayments(ctx.db) })),
});

const IdInput = z.object({ sourceId: PathId });

export const get = defineOp({
  access: "session",
  input: IdInput,
  run: (ctx, { sourceId }) => asClientError(() => getTaxPayment(ctx.db, sourceId)),
});

export const create = defineOp({
  access: "session",
  input: TaxPaymentBody,
  run: async (ctx, body) => {
    const result = await asClientError(() => createTaxPayment(ctx.db, body, actorOf(ctx)));
    ctx.services.recordEvent("tax_payment.create", "tax-payments-api", {
      sourceId: result.sourceId,
      taxName: result.taxName,
      amount: result.amount,
      currencyCode: result.currencyCode,
    });
    ctx.setStatus(201);
    return result;
  },
});

export const update = defineOp({
  access: "session",
  input: z.object({ sourceId: PathId, body: TaxPaymentBody }),
  run: async (ctx, { sourceId, body }) => {
    const result = await asClientError(() => updateTaxPayment(ctx.db, sourceId, body));
    ctx.services.recordEvent("tax_payment.update", "tax-payments-api", {
      sourceId,
      amount: result.amount,
    });
    return result;
  },
});

export const remove = defineOp({
  access: "session",
  input: IdInput,
  run: async (ctx, { sourceId }) => {
    const result = await asClientError(() => deleteTaxPayment(ctx.db, sourceId));
    ctx.services.recordEvent("tax_payment.delete", "tax-payments-api", { sourceId });
    return result;
  },
});
