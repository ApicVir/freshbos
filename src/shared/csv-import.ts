/**
 * Every CSV import reads its file here: invoices, clients, expenses, items, payments, other income
 * and, on the server, bank statements (#1251). An import lists its fields; this finds their columns,
 * says what still has to be asked, and gives each row with its amounts as plain decimals ("1250.50"),
 * its dates as YYYY-MM-DD and its currency as a code, or says why a row can't be read.
 *
 * The currency is asked, and so is how the file writes its amounts and dates when it can be read in two
 * ways: never taken from the business's settings, and never guessed.
 */
import { CsvError, parse } from "csv-parse/browser/esm/sync";
import { MAX_CSV_CHARS } from "./csv";
import {
  amountFormatOf,
  csvDateFormatOf,
  drCr,
  hasDateFormat,
  readCsvAmount,
  readCsvDate,
  readCsvPercent,
} from "./csv-amount";
import type { AmountFormat, CsvDateFormat } from "./csv-amount";
import { isKnownCurrency } from "./currencies";

/** One record of a file, and the line it starts on (a quoted cell can hold several lines). */
export type CsvLine = { line: number; cells: string[]; raw: string };

/** The parser leaves the quotes on a cell with a space after them: "Acme, Inc." , */
const unquoted = (cell: string) => cell.replace(/^"([^]*)"\s+$/, "$1").trim();

const DELIMITERS = [",", ";", "\t"];
/** Records whose number of columns says what separates them. */
const SAMPLE = 20;

/** What separates the columns: the character that splits the most records into the same number. */
function delimiterOf(text: string): string {
  const sample = text
    .slice(0, 20_000)
    .replaceAll(/"[^"]*"/g, "x")
    .split(/[\r\n]+/)
    .filter((l) => l.trim())
    .slice(0, SAMPLE);
  let best = { delimiter: ",", records: 0, columns: 0 };
  for (const delimiter of DELIMITERS) {
    const sizes = new Map<number, number>();
    for (const l of sample) {
      const columns = l.split(delimiter).length;
      if (columns > 1) sizes.set(columns, (sizes.get(columns) ?? 0) + 1);
    }
    for (const [columns, records] of sizes)
      if (records > best.records || (records === best.records && columns > best.columns))
        best = { delimiter, records, columns };
  }
  return best.delimiter;
}

/** The records of a CSV file, without its blank ones. */
export function readCsv(input: string): { delimiter: string; records: CsvLine[] } {
  if (input.length > MAX_CSV_CHARS)
    throw new Error(`The file is too large (limit ${MAX_CSV_CHARS / 1024 / 1024} MB).`);
  if (input.includes("\0"))
    throw new Error("This file isn't plain text. Save it as CSV (UTF-8) and try again.");
  // Excel can put what separates the columns on a line of its own.
  // A line break in a quoted cell is \n too, whatever the file's line endings (#704). An é can be one
  // character or two: the file's are written as the books' are.
  const lines = input
    .replace(/^\ufeff/, "")
    .replaceAll(/\r\n?/g, "\n")
    .normalize("NFC");
  const [separator, named] = /^sep=(.)\n/i.exec(lines) ?? [""];
  const text = lines.slice(separator.length);
  const delimiter = named ?? delimiterOf(text);
  try {
    const records = parse(text, {
      delimiter,
      info: true,
      raw: true,
      record_delimiter: "\n",
      // The callers say which row has too many columns, and what to do about it.
      relax_column_count: true,
      // 5" pipe
      relax_quotes: true,
      // A space before a quoted cell: 2026-01-31, "Acme, Inc."
      ltrim: true,
      skip_empty_lines: true,
      skip_records_with_empty_values: true,
    }) as unknown as Array<{ record: string[]; info: { lines: number }; raw: string }>;
    return {
      delimiter,
      records: records.map(({ record, info, raw }) => ({
        line: info.lines - (raw.trim().split("\n").length - 1) + (separator ? 1 : 0),
        cells: record.map(unquoted),
        raw,
      })),
    };
  } catch (err) {
    if (err instanceof CsvError && err.code === "CSV_QUOTE_NOT_CLOSED")
      throw new Error('A quote (") in this file is opened and never closed.');
    throw err;
  }
}

export type CsvTable = { headers: string[]; rows: CsvLine[] };

/** A name for every column: a second "Amount" is "Amount (2)", and one without a name "Column 3". */
export function columnNames(header: string[]): string[] {
  const used = new Set<string>();
  return header.map((cell, i) => {
    const name = cell || `Column ${i + 1}`;
    let unique = name;
    for (let n = 2; used.has(unique); n++) unique = `${name} (${n})`;
    used.add(unique);
    return unique;
  });
}

/**
 * Refuses a row with more values than there are columns: an unquoted 1,250.50 would be read as 1. An
 * empty one that every row has is how some programs end a line.
 */
export function refuseExtraColumns(columns: number, rows: CsvLine[], delimiter: string): void {
  const sameEnd = new Set(rows.map(({ cells }) => cells.length)).size === 1;
  for (const { line, cells } of rows) {
    const extra = cells.slice(columns);
    if (extra.some(Boolean) || (extra.length > 0 && !sameEnd))
      throw new Error(
        delimiter === ","
          ? `Line ${line} has more columns than the header. Put quotes around each value that has a comma in it, like "1,250.00".`
          : `Line ${line} has more columns than the header.`,
      );
  }
}

/** A file whose first record names its columns. */
export function readCsvTable(text: string): CsvTable {
  const { delimiter, records } = readCsv(text);
  const [header, ...rows] = records;
  if (!header) return { headers: [], rows: [] };
  refuseExtraColumns(header.cells.length, rows, delimiter);
  return { headers: columnNames(header.cells), rows };
}

export type CsvField<K extends string = string> = {
  key: K;
  label: string;
  /** Header names besides its own, in any case, with or without spaces and punctuation; the first one found is read. */
  aliases: string[];
  /** Text when left out. A quantity is written as amounts are, but has no currency. */
  type?: "amount" | "quantity" | "percent" | "date" | "currency";
  required?: boolean;
  /** One cell can hold several, as "5.00; 10.00". */
  list?: boolean;
};

/** The header each field is read from, "" for none. A bank statement can read one from several. */
export type CsvColumns<K extends string = string> = Record<K, string>;
export const SEVERAL_COLUMNS = " + ";

/** Where the columns stand that a field is read from. */
export const columnsAt = (headers: string[], value: string): number[] =>
  (headers.includes(value) ? [value] : value.split(SEVERAL_COLUMNS)).flatMap((name) =>
    headers.includes(name) ? [headers.indexOf(name)] : [],
  );

/** "*InvoiceNo", "invoice_no" and "Invoice No" are the same header. */
export const headerKey = (header: string) =>
  header.toLowerCase().replaceAll(/[^\p{L}\p{N}#%]+/gu, "");

/** Each field's column by the file's header names: shown in the window, where it can be changed. */
export function matchColumns<K extends string>(
  headers: string[],
  fields: ReadonlyArray<CsvField<K>>,
): CsvColumns<K> {
  const used = new Set<string>();
  const columns = {} as CsvColumns<K>;
  for (const { key, label, aliases } of fields) {
    const found = [...aliases, label, key]
      .map((name) => headers.find((h) => headerKey(h) === headerKey(name) && !used.has(h)))
      .find((h) => h !== undefined);
    columns[key] = found ?? "";
    if (found) used.add(found);
  }
  return columns;
}

/** What the person says about a file, each "" until they have. */
export type CsvAnswers = {
  currency: string;
  amountFormat: AmountFormat | "";
  dateFormat: CsvDateFormat | "";
  /** The date for every row, when no column has one. */
  date: string;
};
export const NO_ANSWERS: CsvAnswers = { currency: "", amountFormat: "", dateFormat: "", date: "" };

/** An export puts ' before text that a spreadsheet would run as a formula (csvCell). */
export const withoutGuard = (cell: string) => cell.replace(/^'(?=[=+\-@\t\r])/, "");

/** What stands in one column, "" for a column the file doesn't have. */
export const csvColumn = ({ headers, rows }: CsvTable, header: string): string[] => {
  const at = headers.indexOf(header);
  return rows.map(({ cells }) => withoutGuard(cells[at] ?? ""));
};

/** The rows as they are written, each with the currency that it, or its group, names. */
function writtenRows<K extends string>(
  { headers, rows }: CsvTable,
  fields: ReadonlyArray<CsvField<K>>,
  columns: CsvColumns<K>,
  groupBy?: K,
) {
  const at = Object.fromEntries(
    fields.map((f) => [f.key, headers.indexOf(columns[f.key])]),
  ) as Record<K, number>;
  const currency = fields.find((f) => f.type === "currency")?.key;
  const groups = new Map<string, string>();
  const written = rows.flatMap((row) => {
    const texts = Object.fromEntries(
      fields.map((f) => [f.key, withoutGuard(row.cells[at[f.key]] ?? "")]),
    ) as Record<K, string>;
    if (Object.values(texts).every((text) => !text)) return [];
    const [group, code] = [groupBy ? texts[groupBy] : "", currency ? texts[currency] : ""];
    if (group && code && !groups.has(group)) groups.set(group, code);
    return [{ ...row, texts, group, code }];
  });
  return {
    at,
    rows: written.map((row) => ({ ...row, code: row.code || (groups.get(row.group) ?? "") })),
  };
}

/** What stands in the columns of these types, as the file writes it. */
function textsOf<K extends string>(
  { headers, rows }: CsvTable,
  fields: ReadonlyArray<CsvField<K>>,
  columns: CsvColumns<K>,
  ...types: Array<CsvField["type"]>
): string[] {
  return fields
    .filter((f) => types.includes(f.type))
    .flatMap((f) =>
      columnsAt(headers, columns[f.key]).flatMap((i) =>
        rows.flatMap(({ cells, raw }) => {
          const cell = withoutGuard(cells[i] ?? "");
          // With a cell too many, -12,50 can be one amount: it shows how the file writes them.
          const whole = `${cells[i]},${cells[i + 1]}`;
          if (cells.length > headers.length && raw.includes(whole)) return [cell, whole];
          return f.list ? cell.split(";").map((part) => part.trim()) : [cell];
        }),
      ),
    );
}

/**
 * How a file writes its amounts and dates: "ask" when they would be others in another format. The
 * window shows the answer and asks where there is none; the server refuses the file there.
 */
export function csvFormats<K extends string>(
  table: CsvTable,
  fields: ReadonlyArray<CsvField<K>>,
  columns: CsvColumns<K>,
) {
  const money = textsOf(table, fields, columns, "amount").map((text) => drCr(text).text);
  // Hours of 1.5 from a timer don't say what a price of 1.200 beside them is.
  const amountFormat = amountFormatOf(money);
  const quantities = textsOf(table, fields, columns, "quantity");
  return {
    amountFormat: amountFormat === "ask" ? amountFormat : amountFormatOf([...money, ...quantities]),
    dateFormat: csvDateFormatOf(textsOf(table, fields, columns, "date")),
  };
}

/** What the window asks about a file. */
export function csvQuestions<K extends string>(
  table: CsvTable,
  fields: ReadonlyArray<CsvField<K>>,
  columns: CsvColumns<K>,
  groupBy?: K,
) {
  const missing = (type: CsvField["type"]) =>
    fields.some((f) => f.type === type && f.required && !columns[f.key]);
  return {
    /** For every row, or for those that leave the file's own column empty. */
    currency:
      missing("currency") ||
      (fields.some((f) => f.type === "currency" && f.required) &&
        writtenRows(table, fields, columns, groupBy).rows.some((row) => !row.code)),
    amountFormat: fields.some(
      (f) => (f.type === "amount" || f.type === "quantity") && columns[f.key],
    ),
    dateFormat: textsOf(table, fields, columns, "date").some(hasDateFormat),
    date: missing("date"),
  };
}

export type CsvRow<K extends string = string> = {
  line: number;
  /** As plain decimals, YYYY-MM-DD and currency codes; "" when the file has none, or none that can be read. */
  values: Record<K, string>;
  /** Why the row can't be imported. */
  problems: string[];
};

export type CsvReadOptions<K extends string> = {
  /** The currency of a row that names none, when the row says which another way (a payment's invoice). */
  currencyOf?: (written: Record<K, string>) => string | undefined;
  /**
   * Rows with the same value here are one record (an invoice's lines), and often only the first is
   * filled in: the others take its currency, and what they leave out isn't a problem of theirs.
   */
  groupBy?: K;
};

/**
 * An amount that its comma cut in two, put together again: Date,Amount,Memo and 2026-01-31,1,250.00.
 * `columns` is how many the file has, and `typed` are those with numbers of their own.
 */
export function cutAmount(
  { cells, raw }: CsvLine,
  at: number,
  format: AmountFormat,
  columns: number,
  typed: ReadonlySet<number>,
): string | null {
  const next = cells[at + 1] ?? "";
  const whole = `${cells[at]},${next}`;
  // Quoted cells don't stand side by side in the line's own text.
  if (!/\d/.test(next) || !raw.includes(whole)) return null;
  // With a cell too many, it is cut if it can be read as one amount. Otherwise the next one can be a
  // check's number.
  const cut =
    cells.length > columns
      ? readCsvAmount(drCr(whole).text, format) !== null
      : !typed.has(at + 1) && /^\d{3}\.\d{2,3}$/.test(next) && /^\D*\d{1,3}$/.test(cells[at]);
  return cut ? whole : null;
}

const quoted = (label: string) => label.charAt(0).toLowerCase() + label.slice(1);

/** Every row, read as `answers` say. */
export function readCsvRows<K extends string>(
  table: CsvTable,
  fields: ReadonlyArray<CsvField<K>>,
  columns: CsvColumns<K>,
  answers: CsvAnswers,
  { currencyOf, groupBy }: CsvReadOptions<K> = {},
): CsvRow<K>[] {
  const { at, rows } = writtenRows(table, fields, columns, groupBy);
  /** The columns that hold a number or a date of their own. */
  const typed = new Set(fields.filter((f) => f.type).map((f) => at[f.key]));
  return rows.map((row) => {
    const { line, texts, code } = row;
    const problems: string[] = [];
    const currency = (code || currencyOf?.(texts) || answers.currency).toUpperCase();
    const known = isKnownCurrency(currency);

    const read = ({ key, label, type, required }: CsvField<K>, text: string): string => {
      if (type === "currency") {
        if (currency && !known) problems.push(`"${currency}" isn't a currency code like USD`);
        else if (!currency && required && !groupBy) problems.push("Missing currency");
        return known ? currency : "";
      }
      // Accounting programs write no amount as a dash.
      if (!text || (type === "amount" && /^\p{Sc}?\s*[-\u2012-\u2015]$/u.test(text))) {
        if (type === "date" && !columns[key] && required) return answers.date;
        if (required && !groupBy) problems.push(`Missing ${quoted(label)}`);
        return "";
      }
      if (!type) return text;
      const cut =
        type === "amount" &&
        answers.amountFormat &&
        cutAmount(row, at[key], answers.amountFormat, table.headers.length, typed);
      if (cut) {
        problems.push(`Put quotes around the amount: "${cut}"`);
        return "";
      }
      const value =
        type === "date"
          ? answers.dateFormat && readCsvDate(text, answers.dateFormat)
          : type === "percent"
            ? readCsvPercent(text)
            : answers.amountFormat &&
              readCsvAmount(
                text,
                answers.amountFormat,
                type === "amount" && known ? currency : undefined,
              );
      if (!value)
        problems.push(
          `Invalid ${quoted(label)} "${text}"${type === "date" ? ` (read as ${answers.dateFormat})` : ""}`,
        );
      return value || "";
    };
    const values = Object.fromEntries(
      fields.map((f) => [
        f.key,
        f.list && texts[f.key].includes(";")
          ? texts[f.key]
              .split(";")
              .map((part) => read(f, part.trim()))
              .join(";")
          : read(f, texts[f.key]),
      ]),
    ) as Record<K, string>;
    return { line, values, problems };
  });
}

/**
 * What makes a record of a file the same one as in the books (its date, amount…), then what tells two
 * of those apart, the most telling first (a payment's method, its note).
 */
export type RecordKey = [record: string, ...details: string[]];

/**
 * Which rows the books have already. Each record of the books is one row at most, the one most like
 * it: of two alike in the file and one in the books, the other is left to add.
 */
export function alreadyInBooks(rows: RecordKey[], books: RecordKey[]): boolean[] {
  const there = rows.map(() => false);
  const taken = new Set<number>();
  for (let parts = rows[0]?.length ?? 0; parts > 0; parts--) {
    const key = (record: RecordKey) => JSON.stringify(record.slice(0, parts));
    const left = new Map<string, number[]>();
    books.forEach((b, i) => {
      if (!taken.has(i)) left.set(key(b), [...(left.get(key(b)) ?? []), i]);
    });
    rows.forEach((row, i) => {
      const book = there[i] ? undefined : left.get(key(row))?.shift();
      if (book === undefined) return;
      there[i] = true;
      taken.add(book);
    });
  }
  return there;
}
