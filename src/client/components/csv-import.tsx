/**
 * The window of every CSV import (#1251): choose the file, say which column holds what, answer what
 * the file doesn't say, check the rows, import. src/shared/csv-import.ts reads the file; a page says
 * which fields it has (useCsvImport), what each row becomes and how one is saved (CsvImportWindow).
 */
import { X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { AMOUNT_FORMATS } from "../../shared/csv-amount";
import type { AmountFormat, CsvDateFormat } from "../../shared/csv-amount";
import {
  columnsAt,
  csvColumn,
  csvFormats,
  csvQuestions,
  matchColumns,
  NO_ANSWERS,
  readCsvRows,
  readCsvTable,
} from "../../shared/csv-import";
import type {
  CsvAnswers,
  CsvColumns,
  CsvField,
  CsvReadOptions,
  CsvRow,
  CsvTable,
} from "../../shared/csv-import";
import { isKnownCurrency } from "../../shared/currencies";
import { ApiError, errorMessage, invalidateResource, newRequestId } from "../lib/api";
import { readFileText } from "../lib/csv";
import { defaultCurrency, defaultLocale } from "../lib/format";
import { currencyOptions } from "../lib/locale-options";
import { DatePicker } from "./date-input";
import { DialogBox, ModalBackdrop } from "./form-bits";
import { FileButton } from "./inputs";
import { NarrowRowSummary } from "./kit/NarrowRowSummary";
import { Loading } from "./ui";

export const DATE_FORMAT_LABELS: Array<{ value: CsvDateFormat; label: string }> = [
  { value: "yyyy-mm-dd", label: "2026-01-31" },
  { value: "dd/mm/yyyy", label: "31/01/2026" },
  { value: "mm/dd/yyyy", label: "01/31/2026" },
];

export const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

type Option = { value: string; label: string };
/** A list the person must choose from. */
export function CsvChoice({
  id,
  label,
  value,
  options,
  onChange,
  groups = [],
}: {
  id: string;
  label: string;
  value: string;
  options?: Option[];
  onChange: (value: string) => void;
  groups?: Array<{ label: string; options: Option[] }>;
}) {
  const list = (items: Option[]) =>
    items.map((o) => (
      <option key={o.value} value={o.value}>
        {o.label}
      </option>
    ));
  return (
    <div className="field">
      <label htmlFor={id}>{label} *</label>
      <select id={id} className="select" value={value} onChange={(e) => onChange(e.target.value)}>
        <option value="">— Choose —</option>
        {list(options ?? [])}
        {groups
          .filter((g) => g.options.length > 0)
          .map((g) => (
            <optgroup key={g.label} label={g.label}>
              {list(g.options)}
            </optgroup>
          ))}
      </select>
    </div>
  );
}

/** The columns and answers of a file, which the window shows and the person changes. */
export type CsvSource = {
  text: string;
  /** Another file: its columns are matched again, and everything is asked again. */
  setText: (text: string) => void;
  /** Why the file can't be read. */
  problem: string;
  /** Not a CSV: it has no columns to choose, and says itself how it is written. */
  plain: boolean;
  /** The columns the file has, and which one each field is read from. */
  headers: string[];
  columns: Array<{ key: string; label: string; required: boolean; value: string; guess?: string }>;
  setColumn: (key: string, header: string) => void;
  /** Columns that nothing is read from. */
  unused: string[];
  /** Lines that aren't rows to import, and why. */
  leftOut: { why: string; lines: Array<{ line: number; text: string }> };
  /** What is asked about this file. What it says itself is among the answers already. */
  asks: Record<keyof CsvAnswers, boolean>;
  answers: CsvAnswers;
  setAnswers: (answers: Partial<CsvAnswers>) => void;
  /** The currency is asked: which column has it, or which one it is. */
  needsCurrency: boolean;
  currencyColumns: string[];
  currencyColumn: string;
  setCurrency: (currency: { column: string } | { code: string }) => void;
  missing: string[];
  ticks: ReadonlyMap<number, boolean>;
  setTicks: (ticks: ReadonlyMap<number, boolean>) => void;
  /** The same for every try with this file, so a row that was saved isn't saved again. */
  requestId: string;
};

const EMPTY: CsvTable = { headers: [], rows: [] };
const NO_TICKS: ReadonlyMap<number, boolean> = new Map();

/**
 * Reads a CSV with the import's fields. `needs`: of each group, one column at least. `groupBy`: see
 * CsvReadOptions. `read` returns null for a file that isn't a CSV and needs no questions.
 */
export function useCsvImport<K extends string>(
  fields: ReadonlyArray<CsvField<K>>,
  {
    needs = [],
    guess = (columns) => columns,
    groupBy,
    read = readCsvTable,
  }: {
    needs?: ReadonlyArray<readonly K[]>;
    guess?: (columns: CsvColumns<K>, table: CsvTable) => CsvColumns<K>;
    groupBy?: K;
    read?: (text: string) => CsvTable | null;
  } = {},
) {
  const [text, setText] = useState("");
  const [chosen, setChosen] = useState<Partial<CsvColumns<K>>>({});
  const [said, setSaid] = useState<CsvAnswers>(NO_ANSWERS);
  const [ticks, setTicks] = useState(NO_TICKS);
  const [requestId, setRequestId] = useState(newRequestId);
  const { table, problem, plain } = useMemo(() => parsed(text, read), [text, read]);
  const guessed = useMemo(
    () => guess(matchColumns(table.headers, fields), table),
    [table, fields, guess],
  );
  const columns = useMemo(() => ({ ...guessed, ...chosen }), [guessed, chosen]);
  const currencyKey = fields.find((f) => f.type === "currency")?.key;
  const currencyColumn = currencyKey ? columns[currencyKey] : "";
  // Only a column that holds currency codes, not all of the file's.
  const currencyColumns = useMemo(
    () =>
      table.headers.filter((h) => {
        const codes = csvColumn(table, h).filter(Boolean);
        return (
          h === currencyColumn ||
          (codes.length > 0 && codes.every((c) => isKnownCurrency(c.toUpperCase())))
        );
      }),
    [table, currencyColumn],
  );

  const asks = useMemo(
    () => csvQuestions(table, fields, columns, groupBy),
    [table, fields, columns, groupBy],
  );
  const formats = useMemo(() => csvFormats(table, fields, columns), [table, fields, columns]);
  /** What the file says itself is chosen already, until the person chooses otherwise. */
  const own = <F extends string>(format: F | "ask") => (plain || format === "ask" ? "" : format);
  const answers: CsvAnswers = {
    ...said,
    amountFormat: said.amountFormat || own(formats.amountFormat),
    dateFormat: said.dateFormat || own(formats.dateFormat),
  };
  const labelOf = (key: K) => fields.find((f) => f.key === key)!.label.toLowerCase();
  const missing = plain
    ? []
    : [
        ...[
          ...fields
            .filter((f) => f.required && f.type !== "date" && f.type !== "currency")
            .map((f) => [f.key]),
          ...needs,
        ]
          .filter((keys) => keys.every((key) => !columns[key]))
          .map((keys) => `the ${keys.map(labelOf).join(" or ")} column`),
        ...(asks.currency && !answers.currency
          ? [currencyColumn ? "the currency of rows without one" : "the currency"]
          : []),
        ...(asks.amountFormat && !answers.amountFormat ? ["how amounts are written"] : []),
        ...(asks.dateFormat && !answers.dateFormat ? ["how dates are written"] : []),
        ...(asks.date && !answers.date ? ["the date"] : []),
      ];
  const used = new Set(
    fields.flatMap((f) => columnsAt(table.headers, columns[f.key])).map((i) => table.headers[i]),
  );
  const empty = table.rows
    .filter(({ cells }) => !cells.some((cell, i) => cell && used.has(table.headers[i])))
    .map(({ line, cells }) => ({ line, text: cells.filter(Boolean).join(" ") }));
  const source: CsvSource = {
    text,
    problem,
    plain,
    headers: table.headers,
    setText: (next) => {
      const { headers } = parsed(next, read).table;
      const alike = JSON.stringify(headers) === JSON.stringify(table.headers);
      // Which column has the currency is asked again, as its other answers are.
      setChosen(
        (c) =>
          Object.fromEntries(
            Object.entries(c).filter(([key]) => alike && key !== currencyKey),
          ) as Partial<CsvColumns<K>>,
      );
      setSaid(NO_ANSWERS);
      setTicks(NO_TICKS);
      setRequestId(newRequestId());
      setText(next);
    },
    columns: fields
      .filter((f) => f.key !== currencyKey || !f.required)
      .map((f) => ({
        key: f.key,
        label: f.label,
        required:
          Boolean(f.required && f.type !== "date") || needs.some(([first]) => first === f.key),
        value: columns[f.key],
        // Two columns read as one ("Description 1 + Description 2") aren't in the list otherwise.
        guess: table.headers.includes(guessed[f.key]) ? undefined : guessed[f.key],
      })),
    setColumn: (key, header) => {
      setTicks(NO_TICKS);
      setChosen((c) => ({ ...c, [key]: header }));
    },
    unused: table.headers.filter((h) => !used.has(h)),
    leftOut: { why: "nothing in the columns chosen", lines: missing.length > 0 ? [] : empty },
    asks,
    needsCurrency: fields.some((f) => f.key === currencyKey && f.required),
    answers,
    setAnswers: (next) => {
      setTicks(NO_TICKS);
      setSaid((a) => ({ ...a, ...next }));
    },
    currencyColumns,
    currencyColumn,
    setCurrency: (currency) => {
      const [column, code] = "column" in currency ? [currency.column, ""] : ["", currency.code];
      setTicks(NO_TICKS);
      setChosen((c) => ({ ...c, [currencyKey!]: column }));
      setSaid((a) => ({ ...a, currency: code }));
    },
    missing,
    ticks,
    setTicks,
    requestId,
  };
  return {
    source,
    table,
    columns,
    answers,
    /** Everything is chosen: the rows can be read. */
    ready: plain || (table.rows.length > 0 && missing.length === 0),
    /** The file's rows; none until everything is chosen. */
    read: (currencyOf?: CsvReadOptions<K>["currencyOf"]): Array<CsvRow<K>> =>
      table.rows.length > 0 && missing.length === 0
        ? readCsvRows(table, fields, columns, answers, { currencyOf, groupBy })
        : [],
  };
}

/** A file that can't be read keeps its text, so a line half typed in the box isn't lost. */
function parsed(
  text: string,
  read: (text: string) => CsvTable | null,
): { table: CsvTable; problem: string; plain: boolean } {
  if (!text.trim()) return { table: EMPTY, problem: "", plain: false };
  try {
    const table = read(text);
    if (!table) return { table: EMPTY, problem: "", plain: true };
    return table.rows.length > 0
      ? { table, problem: "", plain: false }
      : {
          table: EMPTY,
          plain: false,
          problem:
            "No rows found. The first line must be a header row followed by at least one data row.",
        };
  } catch (err) {
    return { table: EMPTY, problem: errorMessage(err), plain: false };
  }
}

export type ImportRow = {
  /** The line of the file it starts on. */
  line: number;
  /** What the lists call it, after its line. */
  name?: string;
  /** One for each of the window's `heads`; a phone shows the first, the second and the last. */
  cells: ReactNode[];
  /** Why it can't be imported. */
  problem?: string;
  /** It is in BosBooks already: left out. */
  exists?: boolean;
  /** Only imported when the person ticks it, or leaves it ticked, and why. */
  ask?: { why: string; ticked: boolean };
};

type ImportResult = {
  saved: ImportRow[];
  failed: Array<{ line: number; text: string }>;
  left: number;
  /** What stopped it, when the person didn't. */
  cut: string;
};

const listStyle = {
  fontSize: 12.5,
  margin: "8px 0 0",
  paddingLeft: 18,
  maxHeight: 200,
  overflow: "auto",
};
const gridStyle = {
  display: "grid",
  gridTemplateColumns: "repeat(auto-fill, minmax(140px, 1fr))",
  gap: 8,
  margin: "12px 0",
};
const alertStyle = { color: "var(--danger-text)", fontSize: 12.5, margin: 0 };
const named = (r: ImportRow) => `Line ${r.line}${r.name ? ` (${r.name})` : ""}`;

export function CsvImportWindow<R extends ImportRow>({
  id,
  title,
  noun,
  intro,
  example,
  csv,
  heads,
  rows,
  save,
  saveAll,
  refresh = [],
  file = { label: "Upload CSV File", accept: ".csv,text/csv", content: "CSV Content" },
  lookup,
  partly,
  askAll,
  before,
  choices,
  summary,
  savedText,
  after,
  onClose,
}: {
  /** What the ids of its fields start with. */
  id: string;
  title: string;
  /** "invoice", or "entry" and "entries". */
  noun: [one: string, many?: string];
  intro: ReactNode;
  /** Rows to show in the empty text box. */
  example: string;
  csv: CsvSource;
  heads: Array<{ label: string; num?: boolean }>;
  /** In the order they are to be saved. */
  rows: R[];
  save?: (row: R, requestId: string) => Promise<unknown>;
  /** Instead of `save`: all of them in one request. */
  saveAll?: (rows: R[]) => Promise<unknown>;
  /** The lists that show something new afterwards. */
  refresh?: string[];
  file?: { label: string; accept: string; content: string };
  /** What the rows are compared with, while it is being fetched. */
  lookup?: { isFetching: boolean; error: unknown };
  /** Import the others when some can't be; otherwise the file is all or nothing. */
  partly?: boolean;
  /** "Also import 3 invoices that differ from the file" */
  askAll?: (n: number) => string;
  /** Asked before the file. */
  before?: ReactNode;
  /** Asked beside how the file is written. */
  choices?: ReactNode;
  /** Said under the counts, about the rows to be imported. */
  summary?: (chosen: R[]) => ReactNode;
  /** "2 sent invoices and added 1 client" */
  savedText?: (saved: R[]) => string;
  /** What to do next, on the last page. */
  after?: (saved: R[]) => ReactNode;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [result, setResult] = useState<ImportResult | null>(null);
  const [saved, setSaved] = useState<{ requestId: string; lines: ReadonlySet<number> }>({
    requestId: "",
    lines: new Set(),
  });
  const [fileProblem, setFileProblem] = useState("");
  const [reading, setReading] = useState(false);
  const lastFile = useRef<File>(undefined);
  // Stop, or leaving the page: the row being saved is finished, and no other is started.
  const stopped = useRef(false);
  useEffect(
    () => () => {
      stopped.current = true;
    },
    [],
  );

  const importing = progress !== null;
  const many = (n: number) => plural(n, ...noun);
  const isSaved = (r: ImportRow) => saved.requestId === csv.requestId && saved.lines.has(r.line);
  const isTicked = (r: ImportRow) => csv.ticks.get(r.line) ?? r.ask!.ticked;
  const existing = rows.filter((r) => isSaved(r) || r.exists);
  const refused = rows.filter((r) => !existing.includes(r) && r.problem);
  const open = rows.filter((r) => !r.problem && !r.exists && !isSaved(r));
  const asked = open.filter((r) => r.ask);
  const certain = open.filter((r) => !r.ask);
  const chosen = open.filter((r) => !r.ask || isTicked(r));
  const unticked = asked.filter((r) => !isTicked(r));
  const readable = csv.plain || csv.headers.length > 0;
  const looking = Boolean(lookup?.isFetching);
  const canImport =
    csv.missing.length === 0 &&
    !reading &&
    !lookup?.error &&
    !looking &&
    chosen.length > 0 &&
    (partly || refused.length === 0);
  // Every row that needs a decision is shown, however many.
  const shown = [...refused, ...asked, ...certain, ...existing].slice(
    0,
    Math.max(200, refused.length + asked.length),
  );
  const change = (text: string) => {
    setFileProblem("");
    csv.setText(text);
  };
  const choose = async (chosenFile: File) => {
    lastFile.current = chosenFile;
    setReading(true);
    let [text, problem] = ["", ""];
    try {
      text = await readFileText(chosenFile);
    } catch (err) {
      problem = `Couldn't read "${chosenFile.name}": ${errorMessage(err)}`;
    }
    // Another one was chosen meanwhile.
    if (lastFile.current !== chosenFile) return;
    // One that can't be read takes the one before it away too.
    change(text);
    setFileProblem(problem);
    setReading(false);
  };

  const run = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canImport || progress) return;
    const leftOut = [...refused, ...unticked];
    if (
      partly &&
      leftOut.length > 0 &&
      !window.confirm(
        `${many(leftOut.length)} won't be imported. Import the other ${chosen.length}?`,
      )
    )
      return;
    stopped.current = false;
    const done: R[] = [];
    const failed = leftOut.map((r) => ({
      line: r.line,
      text: `${named(r)}: ${r.problem ?? r.ask!.why}`,
    }));
    let tried = 0;
    let cut = "";
    setProgress({ done: 0, total: chosen.length });
    if (saveAll)
      try {
        await saveAll(chosen);
        done.push(...chosen);
        tried = chosen.length;
      } catch (err) {
        cut = errorMessage(err);
      }
    for (const row of save ? chosen : []) {
      if (stopped.current) break;
      try {
        await save!(row, `${csv.requestId}-${row.line}`);
        done.push(row);
      } catch (err) {
        // Only an answer about this row lets the next one go on.
        if (!(err instanceof ApiError) || err.status === 401 || err.status >= 500) {
          cut = errorMessage(err);
          break;
        }
        failed.push({ line: row.line, text: `${named(row)}: ${errorMessage(err)}` });
      }
      setProgress({ done: ++tried, total: chosen.length });
    }
    // Once at the end: refreshing every list after each row would slow a long import down.
    for (const resource of refresh) invalidateResource(qc, resource);
    setSaved((before) => ({
      requestId: csv.requestId,
      lines: new Set([
        ...(before.requestId === csv.requestId ? before.lines : []),
        ...done.map((r) => r.line),
      ]),
    }));
    setProgress(null);
    setResult({
      saved: done,
      failed: failed.sort((a, b) => a.line - b.line),
      left: chosen.length - tried,
      cut,
    });
  };

  const list = (items: string[], style = {}) => (
    <ul style={{ ...listStyle, ...style }}>
      {items.map((text) => (
        <li key={text}>{text}</li>
      ))}
    </ul>
  );

  if (result) {
    const savedRows = result.saved as R[];
    const differing = savedRows.filter((r) => partly && r.ask);
    const savedLines = new Set(savedRows.map((r) => r.line));
    const existed = existing.filter((r) => !savedLines.has(r.line));
    return (
      <Shell title={title} onClose={onClose}>
        <div className="modal-body">
          <div>
            <p style={{ margin: 0 }} role="status">
              Imported {savedText?.(savedRows) ?? many(savedRows.length)}.
              {existed.length > 0 ? ` Skipped ${many(existed.length)} already in BosBooks.` : ""}
            </p>
            {existed.length > 0 ? list(existed.map(named)) : null}
          </div>
          {result.left > 0 ? (
            <p style={{ margin: 0 }}>
              Stopped with {many(result.left)} to go{result.cut ? `: ${result.cut}` : ""}. Go back
              to import the rest: what is imported already isn&apos;t imported again.
            </p>
          ) : null}
          {savedRows.length > 0 ? after?.(savedRows) : null}
          {differing.length > 0 ? (
            <div>
              <p style={{ margin: 0 }}>
                Check {plural(differing.length, `imported ${noun[0]}`)} that{" "}
                {differing.length === 1 ? "differs" : "differ"} from the file:
              </p>
              {list(differing.map((r) => `${named(r)}: ${r.ask!.why}`))}
            </div>
          ) : null}
          {result.failed.length > 0 ? (
            <div role="alert">
              <p style={{ margin: 0 }}>{many(result.failed.length)} not imported:</p>
              {list(
                result.failed.map((f) => f.text),
                { color: "var(--danger-text)" },
              )}
            </div>
          ) : null}
        </div>
        <div className="modal-foot">
          {result.left > 0 || result.failed.length > 0 ? (
            <button type="button" className="btn" onClick={() => setResult(null)}>
              Back
            </button>
          ) : null}
          <button type="button" className="btn primary" onClick={onClose}>
            Done
          </button>
        </div>
      </Shell>
    );
  }

  return (
    <Shell title={title} onClose={importing ? undefined : onClose}>
      <form onSubmit={run}>
        <div className="modal-body">
          <p className="muted" style={{ margin: 0 }}>
            {intro}
          </p>
          {before}
          <div className="field">
            <label htmlFor={`${id}-file`} id={`${id}-file-label`}>
              {file.label}
            </label>
            <FileButton
              id={`${id}-file`}
              labelledBy={`${id}-file-label`}
              accept={file.accept}
              onFile={(chosenFile) => {
                if (chosenFile) void choose(chosenFile);
              }}
            />
          </div>
          <div className="field">
            <label htmlFor={`${id}-csv`}>{file.content}</label>
            <textarea
              id={`${id}-csv`}
              className="textarea"
              rows={4}
              value={csv.text}
              placeholder={example}
              onChange={(e) => {
                // A file that is still being read doesn't replace it.
                lastFile.current = undefined;
                setReading(false);
                change(e.target.value);
              }}
              style={{ fontFamily: "var(--mono)", fontSize: 12 }}
            />
          </div>
          {fileProblem || csv.problem ? (
            <p role="alert" style={alertStyle}>
              {fileProblem || csv.problem}
            </p>
          ) : null}

          {readable ? (
            <fieldset
              disabled={importing}
              style={{ border: 0, margin: 0, padding: 0, minWidth: 0 }}
            >
              {csv.plain ? null : (
                <p style={{ margin: 0 }}>Which column in your file holds each of these?</p>
              )}
              <div style={csv.plain ? undefined : gridStyle}>
                {(csv.plain ? [] : csv.columns).map((c) => (
                  <div className="field" key={c.key}>
                    <label htmlFor={`${id}-${c.key}`}>
                      {c.label}
                      {c.required ? " *" : ""}
                    </label>
                    <select
                      id={`${id}-${c.key}`}
                      className="select"
                      value={c.value}
                      onChange={(e) => csv.setColumn(c.key, e.target.value)}
                    >
                      <option value="">— None —</option>
                      {c.guess ? <option value={c.guess}>{c.guess}</option> : null}
                      {csv.headers.map((h) => (
                        <option key={h} value={h}>
                          {h}
                        </option>
                      ))}
                    </select>
                  </div>
                ))}
              </div>
              {csv.unused.length > 0 ? (
                <p className="muted" style={{ margin: 0, fontSize: 12.5 }}>
                  Not imported: {csv.unused.join(", ")}
                </p>
              ) : null}
              <Questions id={id} csv={csv}>
                {choices}
              </Questions>
              {csv.missing.length > 0 ? (
                <p role="alert" style={alertStyle}>
                  Still to choose: {csv.missing.join(", ")}.
                </p>
              ) : lookup?.error ? (
                <p role="alert" style={alertStyle}>
                  {/* A 400 says what is wrong with the file. */}
                  {lookup.error instanceof ApiError && lookup.error.status === 400
                    ? null
                    : "Couldn't compare the file with your books: "}
                  {errorMessage(lookup.error)}
                </p>
              ) : looking ? (
                <Loading />
              ) : (
                <div style={{ display: "grid", gap: 12 }}>
                  <p style={{ margin: 0 }}>
                    <strong>{certain.length} ready</strong>
                    {existing.length > 0 ? `, ${existing.length} already in BosBooks` : ""}
                    {asked.length > 0 ? `, ${asked.length} to check` : ""}
                    {refused.length > 0 ? `, ${refused.length} can't be imported` : ""}.
                  </p>
                  {!partly && refused.length > 0 ? (
                    <p role="alert" style={alertStyle}>
                      Nothing is imported until every row can be. Correct{" "}
                      {plural(refused.length, "row")} in the file, or choose another column or
                      format.
                    </p>
                  ) : null}
                  {summary?.(chosen)}
                  {csv.leftOut.lines.length > 0 ? (
                    <details className="muted">
                      <summary>
                        {plural(csv.leftOut.lines.length, "line")} left out: {csv.leftOut.why}
                      </summary>
                      {list(csv.leftOut.lines.map((l) => `Line ${l.line}: ${l.text}`))}
                    </details>
                  ) : null}
                  {askAll && asked.length > 1 ? (
                    <label style={{ display: "flex", gap: 8, alignItems: "flex-start" }}>
                      <input
                        type="checkbox"
                        checked={unticked.length === 0}
                        onChange={(e) =>
                          csv.setTicks(new Map(asked.map((r) => [r.line, e.target.checked])))
                        }
                      />
                      {askAll(asked.length)}
                    </label>
                  ) : null}
                  <Rows
                    heads={heads}
                    rows={shown}
                    noun={noun[0]}
                    ticked={asked.length > 0 ? isTicked : undefined}
                    onTick={(r, on) => csv.setTicks(new Map([...csv.ticks, [r.line, on]]))}
                    isSaved={isSaved}
                  />
                  {rows.length > shown.length ? (
                    <p className="muted" style={{ margin: 0 }}>
                      …and {rows.length - shown.length} more.
                    </p>
                  ) : null}
                </div>
              )}
            </fieldset>
          ) : null}
        </div>
        <div className="modal-foot">
          <button
            type="button"
            className="btn"
            onClick={() => {
              if (importing) stopped.current = true;
              else onClose();
            }}
          >
            {importing ? "Stop" : "Cancel"}
          </button>
          <button type="submit" className="btn primary" disabled={importing || !canImport}>
            {progress
              ? `Importing ${progress.done} of ${progress.total}…`
              : `Import ${many(canImport ? chosen.length : 0)}`}
          </button>
        </div>
      </form>
    </Shell>
  );
}

/** The window. Without `onClose` (while it imports) it can't be closed. */
function Shell({
  title,
  onClose,
  children,
}: {
  title: string;
  onClose?: () => void;
  children: ReactNode;
}) {
  return (
    <ModalBackdrop className="modal-backdrop" onClose={onClose}>
      <DialogBox
        onClose={onClose ?? (() => {})}
        style={{ width: "min(860px, calc(100vw - 32px))" }}
      >
        <div className="modal-head">
          <h3>{title}</h3>
          <button
            type="button"
            className="icon-x"
            onClick={onClose}
            disabled={!onClose}
            aria-label="Close"
          >
            <X size={18} />
          </button>
        </div>
        {children}
      </DialogBox>
    </ModalBackdrop>
  );
}

/** What the file leaves open. The business's own currency is first in the list, but not chosen. */
function Questions({ id, csv, children }: { id: string; csv: CsvSource; children?: ReactNode }) {
  const { asks, answers, setAnswers, needsCurrency, currencyColumn } = csv;
  const base = defaultCurrency();
  const all = currencyOptions(defaultLocale());
  const currencies = [
    ...all.filter((o) => o.value === base),
    ...all.filter((o) => o.value !== base),
  ];
  if (!children && !needsCurrency && !Object.values(asks).some(Boolean)) return null;
  return (
    <>
      <p style={{ margin: "12px 0 0" }}>And how should it be read?</p>
      <div style={gridStyle}>
        {needsCurrency ? (
          <CsvChoice
            id={`${id}-currency`}
            label="Currency"
            value={currencyColumn ? `column:${currencyColumn}` : answers.currency}
            groups={[
              {
                label: "From a column in the file",
                options: csv.currencyColumns.map((c) => ({ value: `column:${c}`, label: c })),
              },
              { label: "The same for every row", options: currencies },
            ]}
            onChange={(v) =>
              csv.setCurrency(v.startsWith("column:") ? { column: v.slice(7) } : { code: v })
            }
          />
        ) : null}
        {currencyColumn && asks.currency ? (
          <CsvChoice
            id={`${id}-other-currency`}
            label="Currency of rows without one"
            value={answers.currency}
            options={currencies}
            onChange={(currency) => setAnswers({ currency })}
          />
        ) : null}
        {asks.amountFormat ? (
          <CsvChoice
            id={`${id}-amounts`}
            label="Amounts are written"
            value={answers.amountFormat}
            options={AMOUNT_FORMATS.map((f) => ({ value: f, label: f }))}
            onChange={(v) => setAnswers({ amountFormat: v as AmountFormat | "" })}
          />
        ) : null}
        {asks.dateFormat ? (
          <CsvChoice
            id={`${id}-dates`}
            label="Dates are written"
            value={answers.dateFormat}
            options={DATE_FORMAT_LABELS}
            onChange={(v) => setAnswers({ dateFormat: v as CsvDateFormat | "" })}
          />
        ) : null}
        {asks.date ? (
          <div className="field">
            <label htmlFor={`${id}-one-date`}>Date for every row *</label>
            <DatePicker
              id={`${id}-one-date`}
              value={answers.date}
              onChange={(date) => setAnswers({ date })}
            />
          </div>
        ) : null}
        {children}
      </div>
    </>
  );
}

function Rows<R extends ImportRow>({
  heads,
  rows,
  noun,
  ticked,
  onTick,
  isSaved,
}: {
  heads: Array<{ label: string; num?: boolean }>;
  rows: R[];
  noun: string;
  ticked?: (row: R) => boolean;
  onTick: (row: R, on: boolean) => void;
  isSaved: (row: R) => boolean;
}) {
  return (
    <div className="table-wrap" style={{ maxHeight: 300, overflow: "auto" }}>
      <table className="tbl">
        <thead>
          <tr>
            {ticked ? <th>Import</th> : null}
            <th>Line</th>
            {heads.map((h) => (
              <th key={h.label} className={h.num ? "num" : undefined}>
                {h.label}
              </th>
            ))}
            <th>Status</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => {
            const done = isSaved(r) || r.exists;
            const status = isSaved(r)
              ? "Imported"
              : r.exists
                ? "Already in BosBooks"
                : (r.problem ?? r.ask?.why ?? "Ready");
            const color = done
              ? "var(--text-muted)"
              : r.problem || r.ask
                ? "var(--danger-text)"
                : "var(--success)";
            return (
              <tr key={r.line} style={{ cursor: "default" }}>
                {ticked ? (
                  <td>
                    {r.ask && !r.problem && !done ? (
                      <input
                        type="checkbox"
                        aria-label={`Import line ${r.line}, this ${noun} too`}
                        checked={ticked(r)}
                        onChange={(e) => onTick(r, e.target.checked)}
                      />
                    ) : null}
                  </td>
                ) : null}
                <td>{r.line}</td>
                {r.cells.map((cell, i) => (
                  <td key={heads[i].label} className={heads[i].num ? "num" : undefined}>
                    {cell || "—"}
                    {i === 0 ? (
                      <NarrowRowSummary>
                        {/* What the window has left beside the Line column. */}
                        <span style={{ width: `calc(100vw - ${ticked ? 230 : 170}px)` }}>
                          {r.cells[1] || "—"}
                        </span>
                        <span>{r.cells.at(-1) || "—"}</span>
                        <span style={{ color, fontSize: 12, fontWeight: 400 }}>{status}</span>
                      </NarrowRowSummary>
                    ) : null}
                  </td>
                ))}
                <td style={{ color, fontSize: 12, minWidth: 160 }}>{status}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
