/**
 * Banking › Import Statement: the CSV import's window (#1251) for a bank's or card's file. A CSV is
 * asked about like any other, and which way a positive amount goes; an OFX, QFX or QBO file says
 * its columns and formats itself, and its sign is read from the account's earlier imports or its
 * rows, asked only when they don't settle it, and can always be reversed (#1514). The server reads
 * the file again, finds what the account has already, and saves it in one go.
 */
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import {
  guessStatementColumns,
  isOfx,
  readStatementRows,
  readStatementTable,
  STATEMENT_CSV_FIELDS,
  STATEMENT_CSV_NEEDS,
} from "../../../shared/bank-statement-csv";
import type { AmountSign } from "../../../shared/bank-statement-csv";
import { importedOtherWayAround, isBeforeImportFrom } from "../../../shared/bank-import-from";
import { MAX_CSV_CHARS } from "../../../shared/csv";
import { CsvChoice, CsvImportWindow, plural, useCsvImport } from "../../components/csv-import";
import type { CsvSource, ImportRow } from "../../components/csv-import";
import { Field, TextField } from "../../components/form-bits";
import { Select, Toggle } from "../../components/inputs";
import { apiSend, errorMessage, useCreateResource } from "../../lib/api";
import { useBusinessProfile } from "../../lib/business";
import { formatDate, formatDateInWords, money } from "../../lib/format";
import { currencyOptions } from "../settings/options";
import type { BankConnection } from "./banking";
import { ImportFromField } from "./ImportFromField";

const NEW_ACCOUNT = "__new__";

type Previewed = {
  line: number;
  date: string;
  merchant: string;
  description: string;
  /** Positive is money out. */
  amount: number;
  currencyCode: string;
  categoryName: string;
  isDuplicate?: boolean;
  possibleDuplicateOf?: string | null;
  isOppositeImported?: boolean;
  /** OFX: its type or description says the other direction. */
  signDisagrees?: boolean;
};
type Preview = {
  transactions: Previewed[];
  /** OFX: how its amounts were read, and whether the file left that open. */
  ofxSign?: { sign: AmountSign | "unsigned"; from: string; asksSign: boolean };
};
type Imported = {
  importedTransactionsCount: number;
  createdExpensesCount: number;
  /** Charges inside the lock date that weren't made into expenses, say. */
  warning?: string;
};

/** An OFX file has no columns to choose (null). */
const readFile = (text: string) => {
  if (!isOfx(text)) return readStatementTable(text);
  if (text.length > MAX_CSV_CHARS) throw new Error("The file is too large (limit 10 MB).");
  return null;
};
const newAccountId = () => `bank-${crypto.randomUUID()}`;
const CSV_OPTIONS = {
  read: readFile,
  needs: STATEMENT_CSV_NEEDS,
  guess: (_: unknown, table: Parameters<typeof guessStatementColumns>[0]) =>
    guessStatementColumns(table),
};

const row = (
  line: number,
  r: Pick<Previewed, "date" | "merchant" | "description" | "currencyCode" | "categoryName"> & {
    amount: number;
    isIn: boolean;
  },
): ImportRow => ({
  line,
  name: r.merchant || r.description,
  cells: [
    r.date && formatDateInWords(r.date),
    r.merchant || r.description,
    r.categoryName,
    r.amount ? (
      <span style={{ whiteSpace: "nowrap", color: r.isIn ? "var(--success)" : undefined }}>
        {r.isIn ? "Money in" : "Money out"} {money(r.amount, r.currencyCode)}
      </span>
    ) : null,
  ],
});

export function ImportStatementWindow({
  connections,
  initialConnectionId,
  onClose,
  onImported,
}: {
  connections: BankConnection[];
  initialConnectionId: string | null;
  onClose: () => void;
  onImported: () => Promise<void>;
}) {
  const qc = useQueryClient();
  const { currency: businessCurrency } = useBusinessProfile();
  const createAccount = useCreateResource("bankConnections");
  const [accountId, setAccountId] = useState(
    initialConnectionId ??
      (connections.length === 1 ? connections[0].sourceId : connections.length ? "" : NEW_ACCOUNT),
  );
  const [newAccount, setNewAccount] = useState({ bank: "", name: "", currency: "" });
  // Its id is known before it is made, so the preview compares the file with it and no other account.
  const [newId, setNewId] = useState(newAccountId);
  // Rows before the account's "start importing from" date are skipped (#286).
  const [importFrom, setImportFrom] = useState(
    connections.find((c) => c.sourceId === accountId)?.importFrom ?? null,
  );
  const [createExpenses, setCreateExpenses] = useState(false);
  const [signOf, setSignOf] = useState<{ file: string; sign: AmountSign | "" }>();
  const [imported, setImported] = useState<Imported>();

  const { source, table, columns, answers, ready } = useCsvImport(
    STATEMENT_CSV_FIELDS,
    CSV_OPTIONS,
  );
  const account = connections.find((c) => c.sourceId === accountId);
  const isNew = accountId === NEW_ACCOUNT;
  const currency = isNew ? newAccount.currency : account?.currencyCode || businessCurrency;
  // An OFX file's sign depends on the account too: each remembers its own (#1514).
  const ofxKey = `${source.requestId}-${accountId}`;
  const signKey = source.plain ? ofxKey : source.requestId;
  const chosenSign = signOf?.file === signKey ? signOf.sign : "";
  const { amountFormat, dateFormat } = answers;

  const local = useMemo(() => {
    if (!ready || !currency || !amountFormat || !dateFormat) return null;
    const read = (amountSign: AmountSign) =>
      readStatementRows(table, columns, { amountFormat, dateFormat, amountSign }, currency);
    const bySelf = read("auto");
    return {
      ...(bySelf.asksSign && chosenSign ? read(chosenSign) : bySelf),
      unsigned: bySelf.amountSign === "unsigned",
    };
  }, [ready, table, columns, amountFormat, dateFormat, chosenSign, currency]);
  // An OFX file is read on the server, which says how it read the amounts with "auto".
  const [ofxRead, setOfxRead] = useState<{ key: string; sign: NonNullable<Preview["ofxSign"]> }>();
  const ofx = source.plain && ofxRead?.key === ofxKey ? ofxRead.sign : undefined;
  const asksSign = source.plain ? Boolean(ofx?.asksSign) : Boolean(local?.asksSign);
  // A file that says it itself isn't asked, whatever was chosen before its column was. By its
  // description isn't a choice once the amounts have a sign.
  const sign = source.plain
    ? chosenSign
    : asksSign && (chosenSign !== "auto" || local?.unsigned)
      ? chosenSign
      : "";
  const missing = [
    ...(!accountId ? ["the account"] : []),
    ...(isNew && !newAccount.bank.trim() ? ["the bank's name"] : []),
    ...(isNew && !newAccount.name.trim() ? ["the account's name"] : []),
    ...(isNew && !currency ? ["the account's currency"] : []),
    ...source.missing,
    ...(asksSign && !sign ? ["whether a positive amount is money in or money out"] : []),
  ];
  const unreadable = local?.rows.some((r) => r.problems.length > 0);

  // What is shown and what is imported are read with these same choices.
  const choices = {
    defaultCurrency: currency,
    amountSign: sign || "auto",
    amountFormat,
    dateFormat,
    ...(source.plain ? {} : { columns }),
  };
  const previewKey = ["statement-preview", source.requestId, accountId, choices];
  const preview = useQuery({
    queryKey: previewKey,
    queryFn: async () => {
      const res = await apiSend<{ data?: Preview } & Preview>(
        "/api/banking/parse-preview",
        "POST",
        { ...choices, content: source.text, bankConnectionSourceId: isNew ? newId : accountId },
      );
      const data = res.data ?? res;
      if (data.ofxSign && !sign) setOfxRead({ key: ofxKey, sign: data.ofxSign });
      return data;
    },
    enabled: ready && missing.length === 0 && !unreadable,
    retry: false,
    gcTime: 0,
  });

  const found = preview.data?.transactions ?? [];
  const rows = unreadable
    ? local!.rows.map((r) => ({
        ...row(r.line, {
          ...r,
          categoryName: "",
          currencyCode: r.currency,
          isIn: r.direction === "in",
        }),
        problem: r.problems.join("; ") || undefined,
      }))
    : found
        .filter((r) => !isBeforeImportFrom(r.date, importFrom))
        .map((r) => ({
          ...row(r.line, { ...r, amount: Math.abs(r.amount), isIn: r.amount < 0 }),
          exists: r.isDuplicate,
          ask: r.possibleDuplicateOf
            ? {
                why: `Possible duplicate of ${formatDate(r.possibleDuplicateOf)}`,
                ticked: false,
              }
            : undefined,
        }));
  const early = found.filter((r) => isBeforeImportFrom(r.date, importFrom)).length;
  const disagree = found.filter(
    (r) => r.signDisagrees && !r.isDuplicate && !isBeforeImportFrom(r.date, importFrom),
  ).length;
  const unsignedOfx = ofx?.sign === "unsigned";
  // What the account or the file settled, shown as chosen so it can be reversed.
  const shownSign = sign || (ofx && !ofx.asksSign ? (unsignedOfx ? "auto" : ofx.sign) : "");

  const save = async (chosen: ImportRow[]) => {
    try {
      let connectionId = accountId;
      if (isNew) {
        connectionId = newId;
        await createAccount.mutateAsync({
          sourceId: connectionId,
          institutionName: newAccount.bank.trim(),
          accountName: newAccount.name.trim(),
          currencyCode: currency,
          status: "manual",
          provider: "manual",
        });
        // If the import below fails, a retry reuses this account instead of creating another one.
        setAccountId(connectionId);
        setNewId(newAccountId());
      }
      setImported(
        await apiSend<Imported>("/api/banking/import-statement", "POST", {
          ...choices,
          content: source.text,
          bankConnectionSourceId: connectionId,
          autoConvertExpenses: createExpenses,
          importFrom,
          // These rows and no others, ones that look like duplicates only when they were ticked.
          lines: chosen.map((r) => r.line),
          importPossibleDuplicates: true,
        }),
      );
    } catch (err) {
      // It may have been saved all the same: what the account has is looked up again.
      void qc.invalidateQueries({ queryKey: ["statement-preview", source.requestId] });
      throw err;
    } finally {
      await onImported();
    }
  };

  // A dinar amount with a comma can be read two ways in an OFX file too.
  const wants = (choice: "amountFormat" | "dateFormat") =>
    source.asks[choice] ||
    (source.plain &&
      (answers[choice] !== "" || errorMessage(preview.error).includes(`(${choice})`)));
  const csv: CsvSource = {
    ...source,
    // What was imported into one account isn't in another.
    requestId: `${source.requestId}-${isNew ? newId : accountId}`,
    missing,
    leftOut: { why: "a total or a balance, or no amount", lines: local?.skipped ?? [] },
    asks: { ...source.asks, amountFormat: wants("amountFormat"), dateFormat: wants("dateFormat") },
    // The amounts are in one column, or in one for money out and one for money in.
    setColumn: (key, header) => {
      source.setColumn(key, header);
      if (header && key === "amount") {
        source.setColumn("moneyOut", "");
        source.setColumn("moneyIn", "");
      } else if (header && (key === "moneyOut" || key === "moneyIn"))
        source.setColumn("amount", "");
    },
  };

  return (
    <CsvImportWindow
      id="statement"
      title="Import Bank Statement"
      noun={["transaction"]}
      intro={
        <>
          Upload an OFX, QFX or CSV statement exported from your bank. Transactions that are already
          in the account (same bank transaction id, or same date, amount, direction and merchant)
          are skipped.
        </>
      }
      file={{
        label: "Upload Statement",
        accept: ".ofx,.qfx,.qbo,.csv,text/csv",
        content: "Statement Content",
      }}
      example={
        "Date,Description,Amount\n2026-01-15,Northwind Supplies,-105.25\n2026-01-16,Acme Inc.,660.00"
      }
      csv={csv}
      heads={[
        { label: "Date" },
        { label: "Merchant" },
        { label: "Category" },
        { label: "Amount", num: true },
      ]}
      rows={rows}
      lookup={unreadable ? undefined : preview}
      saveAll={save}
      askAll={(n) =>
        `Also import ${n} possible duplicates (same amount, on a nearby date or with day and month swapped)`
      }
      before={
        <div className="form-grid">
          <Field label="Account" required full>
            <Select
              value={accountId}
              options={[
                ...connections.map((c) => ({
                  value: c.sourceId,
                  label: [
                    c.institutionName,
                    c.accountName,
                    c.accountMask ? `•••• ${c.accountMask}` : "",
                  ]
                    .filter(Boolean)
                    .join(" — "),
                })),
                { value: NEW_ACCOUNT, label: "+ New manual account…" },
              ]}
              onChange={(v) => {
                setAccountId(v);
                setImportFrom(connections.find((c) => c.sourceId === v)?.importFrom ?? null);
                source.setTicks(new Map());
              }}
              placeholder="Choose an account…"
            />
          </Field>
          {isNew ? (
            <>
              <TextField
                label="Bank / Institution"
                value={newAccount.bank}
                onChange={(bank) => setNewAccount((a) => ({ ...a, bank }))}
                placeholder="e.g. First National Bank"
                required
              />
              <TextField
                label="Account Name"
                value={newAccount.name}
                onChange={(name) => setNewAccount((a) => ({ ...a, name }))}
                placeholder="e.g. Business Chequing"
                required
              />
              <Field label="Currency *">
                <Select
                  value={newAccount.currency}
                  options={currencyOptions(newAccount.currency)}
                  onChange={(code) => setNewAccount((a) => ({ ...a, currency: code }))}
                  placeholder="— Choose —"
                  searchable
                />
              </Field>
            </>
          ) : null}
          <ImportFromField
            key={accountId}
            label="Skip transactions before"
            value={importFrom}
            onChange={setImportFrom}
            hint={
              importFrom
                ? `Rows dated before ${importFrom} aren't imported.`
                : "Imports every row in the file."
            }
          />
          <Toggle
            checked={createExpenses}
            onChange={setCreateExpenses}
            label="Also create expenses for charges (categorized by the Expense Auto-Categorizer)"
          />
        </div>
      }
      choices={
        asksSign || (source.plain && (ofx || sign)) ? (
          <CsvChoice
            id="statement-sign"
            label="A positive amount is"
            value={source.plain ? shownSign : sign}
            options={
              // Without a minus sign anywhere, most banks' positive amounts go both ways.
              (source.plain ? unsignedOfx : local?.unsigned)
                ? [
                    { value: "auto", label: "In or out by its type or description" },
                    { value: "positive-in", label: "Money in" },
                    { value: "positive-out", label: "Money out" },
                  ]
                : [
                    { value: "positive-in", label: "Money in (most banks)" },
                    { value: "positive-out", label: "Money out (some cards)" },
                  ]
            }
            onChange={(v) => {
              source.setTicks(new Map());
              setSignOf({ file: signKey, sign: v as AmountSign | "" });
            }}
          />
        ) : undefined
      }
      summary={() => (
        <>
          {disagree > 0 ? (
            <div className="notice warn" role="status" style={{ fontSize: 13 }}>
              {plural(disagree, "transaction")} {disagree === 1 ? "is" : "are"} read the other way
              from what {disagree === 1 ? "its" : "their"} type or description says (a payment as
              money out, or a charge as money in). If the amounts look reversed, change "A positive
              amount is" above.
            </div>
          ) : null}
          {early > 0 ? (
            <p className="muted" style={{ margin: 0 }}>
              {plural(early, "transaction")} before {importFrom} {early === 1 ? "is" : "are"} left
              out.
            </p>
          ) : null}
          {importedOtherWayAround(
            found.map((r) => ({ ...r, isDuplicate: Boolean(r.isDuplicate) })),
            importFrom,
          ) ? (
            <div className="notice warn" role="status" style={{ fontSize: 13 }}>
              Every row to import matches a transaction already on this account with money in and
              money out the other way around. If you imported this file already, importing adds
              duplicates; if these are same-day refunds, continue.
            </div>
          ) : null}
        </>
      )}
      savedText={() =>
        plural(imported?.importedTransactionsCount ?? 0, "transaction") +
        (imported?.createdExpensesCount
          ? ` and created ${plural(imported.createdExpensesCount, "expense")}`
          : "")
      }
      after={() => (imported?.warning ? <p style={{ margin: 0 }}>{imported.warning}</p> : null)}
      onClose={onClose}
    />
  );
}
