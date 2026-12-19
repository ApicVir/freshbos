import { ApiError } from "./api";

export type MarkPaidInvoice = {
  sourceId: string;
  clientSourceId?: string | null;
  currencyCode?: string | null;
  /** The balance the list loaded. */
  outstanding?: string | number | null;
  amount?: string | number | null;
};

export type MarkPaidResult = { status: "paid"; amount: string } | { status: "already_paid" };

type Send = (path: string, method: string, body: unknown) => Promise<unknown>;

function balanceChanged(err: unknown): string | null {
  if (!(err instanceof ApiError) || err.status !== 409) return null;
  const body = err.body as { code?: unknown; outstanding?: unknown } | null;
  return body && body.code === "balance_changed" ? String(body.outstanding ?? "0") : null;
}

/**
 * Marks one invoice paid in full: records what it owes now, not what the list loaded (#360). The
 * request carries the loaded balance as `expectedOutstanding`; when a payment came in since, the
 * server answers 409 balance_changed with the current balance, and this pays that instead (or
 * nothing, when it's already paid), so no stale amount turns into an Overpayment credit.
 */
export async function markInvoicePaid(
  send: Send,
  inv: MarkPaidInvoice,
  fields: { date: string; type: string; note: string },
): Promise<MarkPaidResult> {
  let amount = Number(inv.outstanding ?? inv.amount ?? 0).toFixed(2);
  for (let attempt = 0; attempt < 3; attempt++) {
    if (Number(amount) <= 0) return { status: "already_paid" };
    try {
      await send("/api/resources/payments", "POST", {
        invoiceSourceId: inv.sourceId,
        clientSourceId: inv.clientSourceId,
        amount,
        expectedOutstanding: amount,
        currencyCode: inv.currencyCode || undefined,
        ...fields,
      });
      return { status: "paid", amount };
    } catch (err) {
      const current = balanceChanged(err);
      if (current === null) throw err;
      amount = Number(current).toFixed(2);
    }
  }
  throw new Error(`Invoice ${inv.sourceId}'s balance keeps changing. Reload and try again.`);
}
