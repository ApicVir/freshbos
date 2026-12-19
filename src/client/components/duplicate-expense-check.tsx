/**
 * The duplicate check before saving an expense (#301): typed in, made from a receipt, reviewed from
 * an emailed receipt or created from a bank line. When it looks like one already in the books the
 * dialog says which ("This looks like the $42.50 Acme expense from Mar 3") and why, with
 * Save anyway / Open existing (and Match, for a bank line).
 *
 *   const duplicates = useDuplicateExpenseCheck();
 *   if ((await duplicates.check(body)) !== "save") return;
 *   ...
 *   {duplicates.dialog}
 */
import { useNavigate } from "@tanstack/react-router";
import { useRef, useState } from "react";
import type { ReactNode } from "react";
import { duplicateHeadline } from "../../shared/expense-duplicates";
import { toMinor } from "../../shared/business";
import { apiSend } from "../lib/api";
import { formatDate, money } from "../lib/format";
import { Modal } from "./form-bits";

/** One look-alike, as /api/expenses/duplicates/check returns it. */
export type DuplicateHit = {
  sourceId: string;
  kind: "expense" | "draft";
  score: number;
  reasons: string[];
  date: string | null;
  amount: string;
  currencyCode: string;
  vendor: string | null;
  fromBank: boolean;
  bankMatched: boolean;
};

/** "save": go on; "cancel": don't save; or the expense to match the bank line to instead. */
export type DuplicateDecision = "save" | "cancel" | { match: string };

export function duplicateHitHeadline(hit: DuplicateHit): string {
  return duplicateHeadline(
    {
      vendor: hit.vendor,
      date: hit.date,
      amountMinor: toMinor(hit.amount),
      currency: hit.currencyCode,
    },
    { money: (n, c) => money(n, c), date: (d) => formatDate(d) },
  );
}

/** The reasons as one line: "Same amount · 2 days apart · Similar merchant". */
export function duplicateReasonsText(reasons: string[]): string {
  return reasons.join(" · ");
}

export function useDuplicateExpenseCheck() {
  const navigate = useNavigate();
  const [pending, setPending] = useState<{
    hits: DuplicateHit[];
    allowMatch: boolean;
  } | null>(null);
  const resolver = useRef<((d: DuplicateDecision) => void) | null>(null);

  const finish = (decision: DuplicateDecision) => {
    setPending(null);
    resolver.current?.(decision);
    resolver.current = null;
  };

  /**
   * Checks `body` (the expense as it would be POSTed; add `receiptFileSourceId`, `draftSourceId`,
   * `excludeSourceId` or `onlyUnmatchedManual`). Resolves "save" straight away when nothing looks
   * like it, or when the check itself fails (it never blocks saving).
   */
  async function check(
    body: Record<string, unknown>,
    opts: { allowMatch?: boolean } = {},
  ): Promise<DuplicateDecision> {
    let hits: DuplicateHit[] = [];
    try {
      const res = await apiSend<{ data: DuplicateHit[] }>(
        "/api/expenses/duplicates/check",
        "POST",
        body,
      );
      hits = res.data ?? [];
    } catch {
      return "save";
    }
    if (!hits.length) return "save";
    return new Promise<DuplicateDecision>((resolve) => {
      resolver.current = resolve;
      setPending({ hits, allowMatch: Boolean(opts.allowMatch) });
    });
  }

  const openExisting = (hit: DuplicateHit) => {
    finish("cancel");
    if (hit.kind === "draft") navigate({ to: "/expenses" });
    else navigate({ to: "/expenses/$expenseId", params: { expenseId: hit.sourceId } });
  };

  let dialog: ReactNode = null;
  if (pending) {
    const [best, ...others] = pending.hits;
    dialog = (
      <Modal
        title="Possible duplicate expense"
        onClose={() => finish("cancel")}
        footer={
          <>
            <button type="button" className="btn" onClick={() => finish("cancel")}>
              Cancel
            </button>
            <button type="button" className="btn" onClick={() => openExisting(best)}>
              Open existing
            </button>
            {pending.allowMatch && best.kind === "expense" ? (
              <button
                type="button"
                className="btn primary"
                onClick={() => finish({ match: best.sourceId })}
              >
                Match to it
              </button>
            ) : null}
            <button
              type="button"
              className={pending.allowMatch ? "btn" : "btn primary"}
              onClick={() => finish("save")}
            >
              Save anyway
            </button>
          </>
        }
      >
        <p style={{ marginTop: 0, fontWeight: 600 }} role="alert">
          {duplicateHitHeadline(best)}
        </p>
        <p className="muted" style={{ margin: "0 0 8px", fontSize: 13 }}>
          {best.kind === "draft" ? "An emailed receipt waiting for review. " : ""}
          {best.fromBank ? "Made from a bank transaction. " : ""}
          Why: {duplicateReasonsText(best.reasons)} ({best.score}% match).
        </p>
        {pending.allowMatch && best.kind === "expense" ? (
          <p className="muted" style={{ margin: "0 0 8px", fontSize: 13 }}>
            Match the bank transaction to it so the spending is in your books once.
          </p>
        ) : null}
        {others.length ? (
          <div style={{ fontSize: 13 }}>
            <div className="muted" style={{ marginBottom: 4 }}>
              Also similar:
            </div>
            <ul style={{ margin: 0, paddingLeft: 18 }}>
              {others.map((h) => (
                <li key={`${h.kind}-${h.sourceId}`}>
                  <button
                    type="button"
                    className="link-btn"
                    style={{ padding: 0, border: "none", background: "none", cursor: "pointer" }}
                    onClick={() => openExisting(h)}
                  >
                    {money(Number(h.amount), h.currencyCode)} {h.vendor || "no merchant"}
                    {h.date ? `, ${formatDate(h.date)}` : ""}
                  </button>{" "}
                  <span className="muted">({duplicateReasonsText(h.reasons)})</span>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </Modal>
    );
  }
  return { check, dialog };
}
