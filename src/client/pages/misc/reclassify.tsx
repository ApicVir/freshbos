// Reclassify a reconciled bank line (#1523): its category, a split across categories, a transfer,
// owner's equity or a loan. The amount and date stay as the reconciliation counted them.
// Server: src/server/banking/reclassify.ts (POST /api/banking/transactions/:id/reclassify).
import { useState } from "react";
import { Plus, X } from "lucide-react";
import { formatMinor, moneyDecimals, parseMinor } from "../../../shared/money";
import { UNCATEGORIZED_LABEL } from "../../../shared/uncategorized";
import { apiSend, errorMessage, useResourceList } from "../../lib/api";
import { ExpenseCategoryPicker } from "../../components/expense-category-picker";
import type { RawExpenseCategoryRow } from "../../components/expense-category-picker";
import { Modal } from "../../components/form-bits";
import { MoneyInput } from "../../components/inputs";
import { useToast } from "../../components/toast";
import { formatDate, money } from "../../lib/format";

export type Classification =
  | { type: "category"; categorySourceId: string | null }
  | { type: "split"; parts: Array<{ categorySourceId: string | null; amount: string }> }
  | { type: "transfer"; counterpartSourceId: string | null }
  | { type: "owner_equity" }
  | { type: "loan" };

type Kind = Classification["type"];

type Line = {
  sourceId: string;
  date: string;
  merchant: string;
  amount: string;
  currencyCode: string;
  match: { label: string } | null;
};

export function ReclassifyModal({
  tx,
  classification,
  transfers,
  onClose,
  onDone,
}: {
  tx: Line;
  classification: Classification | null;
  /** Lines in your other accounts that could be the other side of a transfer. */
  transfers: Array<{ sourceId: string; label: string; date: string }>;
  onClose: () => void;
  onDone: (message: string) => void;
}) {
  const toast = useToast();
  const amount = Number(tx.amount);
  const moneyOut = amount > 0;
  const currency = tx.currencyCode;
  const decimals = moneyDecimals(currency);
  const totalMinor = Math.abs(parseMinor(tx.amount, decimals));
  const categories = useResourceList<RawExpenseCategoryRow>("expenseCategories", undefined, {
    list: { includeArchived: true },
  });
  const [kind, setKind] = useState<Kind>(classification?.type ?? "category");
  const [category, setCategory] = useState(
    classification?.type === "category" ? (classification.categorySourceId ?? "") : "",
  );
  const [parts, setParts] = useState<Array<{ categorySourceId: string; amount: string }>>(
    classification?.type === "split"
      ? classification.parts.map((p) => ({
          categorySourceId: p.categorySourceId ?? "",
          amount: p.amount,
        }))
      : [
          { categorySourceId: category, amount: formatMinor(totalMinor, decimals) },
          { categorySourceId: "", amount: "" },
        ],
  );
  const [counterpart, setCounterpart] = useState(
    classification?.type === "transfer" ? (classification.counterpartSourceId ?? "") : "",
  );
  const [busy, setBusy] = useState(false);

  const assignedMinor = parts.reduce((s, p) => s + (parseMinor(p.amount || "0", decimals) || 0), 0);
  const leftMinor = totalMinor - assignedMinor;
  const splitValid =
    parts.length >= 2 &&
    leftMinor === 0 &&
    parts.every((p) => parseMinor(p.amount || "0", decimals) > 0);

  const kinds: Array<{ type: Kind; label: string }> = [
    { type: "category", label: moneyOut ? "Category" : "Expense refund" },
    ...(moneyOut ? [{ type: "split" as const, label: "Split" }] : []),
    { type: "transfer", label: "Transfer" },
    { type: "owner_equity", label: "Owner's equity" },
    { type: "loan", label: "Loan" },
  ];
  // Other sides already on offer, plus the current one (it is matched, so not offered again).
  const transferOptions =
    classification?.type === "transfer" &&
    classification.counterpartSourceId &&
    !transfers.some((t) => t.sourceId === classification.counterpartSourceId)
      ? [
          {
            sourceId: classification.counterpartSourceId,
            label: tx.match?.label ?? "Current other side",
            date: "",
          },
          ...transfers,
        ]
      : transfers;

  const body = (): Record<string, unknown> => {
    if (kind === "category") return { type: kind, categorySourceId: category || null };
    if (kind === "split")
      return {
        type: kind,
        parts: parts.map((p) => ({
          categorySourceId: p.categorySourceId || null,
          amount: p.amount,
        })),
      };
    if (kind === "transfer") return { type: kind, counterpartSourceId: counterpart || null };
    return { type: kind };
  };

  const save = async () => {
    setBusy(true);
    try {
      await apiSend(
        `/api/banking/transactions/${encodeURIComponent(tx.sourceId)}/reclassify`,
        "POST",
        body(),
      );
      onDone("Transaction reclassified");
    } catch (err) {
      toast(errorMessage(err), "error");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      title={`Reclassify ${tx.merchant || "transaction"}`}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="btn primary"
            disabled={busy || (kind === "split" && !splitValid)}
            onClick={save}
          >
            Save
          </button>
        </>
      }
    >
      <p className="muted" style={{ marginTop: 0, fontSize: 13 }}>
        {formatDate(tx.date)} · {moneyOut ? "Money out" : "Money in"}{" "}
        {money(Math.abs(amount), currency)}
        {tx.match ? ` · Now: ${tx.match.label}` : ""}
      </p>
      <p className="muted" style={{ fontSize: 12.5 }}>
        This transaction is part of a finished reconciliation, so its amount and date can't change.
        You can still change where it goes in the books.
      </p>
      <div
        role="radiogroup"
        aria-label="Classify as"
        // Far enough apart that each radio has a 24px target (WCAG 2.5.8).
        style={{ display: "flex", gap: 16, flexWrap: "wrap", margin: "12px 0", fontSize: 13.5 }}
      >
        {kinds.map((k) => (
          <label key={k.type} style={{ display: "flex", gap: 6, alignItems: "center" }}>
            <input
              type="radio"
              name="reclassify-kind"
              checked={kind === k.type}
              onChange={() => setKind(k.type)}
            />
            {k.label}
          </label>
        ))}
      </div>

      {kind === "category" ? (
        <div className="field" style={{ maxWidth: 320 }}>
          <label htmlFor="reclassify-category">
            {moneyOut ? "Category" : "Expense refund category"}
          </label>
          <ExpenseCategoryPicker
            id="reclassify-category"
            categories={categories.data}
            value={category}
            keepHiddenId={
              classification?.type === "category"
                ? (classification.categorySourceId ?? undefined)
                : undefined
            }
            onChange={(v) => setCategory(v)}
            placeholder={UNCATEGORIZED_LABEL}
          />
        </div>
      ) : null}

      {kind === "split" ? (
        <div>
          <table className="tbl" style={{ width: "100%" }}>
            <thead>
              <tr>
                <th>Category</th>
                <th style={{ textAlign: "right", width: 160 }}>Amount</th>
                <th style={{ width: 36 }} />
              </tr>
            </thead>
            <tbody>
              {parts.map((p, i) => (
                <tr key={i}>
                  <td>
                    <ExpenseCategoryPicker
                      ariaLabel={`Part ${i + 1} category`}
                      categories={categories.data}
                      value={p.categorySourceId}
                      onChange={(v) =>
                        setParts(parts.map((q, j) => (j === i ? { ...q, categorySourceId: v } : q)))
                      }
                      placeholder={UNCATEGORIZED_LABEL}
                    />
                  </td>
                  <td>
                    <MoneyInput
                      ariaLabel={`Part ${i + 1} amount`}
                      value={p.amount}
                      currency={currency}
                      onChange={(v) =>
                        setParts(parts.map((q, j) => (j === i ? { ...q, amount: v } : q)))
                      }
                    />
                  </td>
                  <td>
                    {parts.length > 2 ? (
                      <button
                        type="button"
                        className="btn sm ghost"
                        aria-label={`Remove part ${i + 1}`}
                        onClick={() => setParts(parts.filter((_, j) => j !== i))}
                      >
                        <X size={14} />
                      </button>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              marginTop: 8,
            }}
          >
            <button
              type="button"
              className="btn sm"
              disabled={parts.length >= 50}
              onClick={() =>
                setParts([
                  ...parts,
                  {
                    categorySourceId: "",
                    amount: leftMinor > 0 ? formatMinor(leftMinor, decimals) : "",
                  },
                ])
              }
            >
              <Plus size={14} /> Add a part
            </button>
            <span
              role="status"
              style={{
                fontSize: 13,
                color: leftMinor === 0 ? "var(--text-muted)" : "var(--danger)",
              }}
            >
              {leftMinor === 0
                ? `Adds up to ${money(formatMinor(totalMinor, decimals), currency)}`
                : leftMinor > 0
                  ? `${money(formatMinor(leftMinor, decimals), currency)} left to assign`
                  : `${money(formatMinor(-leftMinor, decimals), currency)} over the transaction`}
            </span>
          </div>
        </div>
      ) : null}

      {kind === "transfer" ? (
        <div className="field" style={{ maxWidth: 420 }}>
          <label htmlFor="reclassify-counterpart">Other side</label>
          <select
            id="reclassify-counterpart"
            className="input"
            value={counterpart}
            onChange={(e) => setCounterpart(e.target.value)}
          >
            <option value="">Not recorded in another account</option>
            {transferOptions.map((t) => (
              <option key={t.sourceId} value={t.sourceId}>
                {t.date ? `${formatDate(t.date)} · ` : ""}
                {t.label}
              </option>
            ))}
          </select>
        </div>
      ) : null}
    </Modal>
  );
}
