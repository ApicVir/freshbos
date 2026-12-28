/**
 * Bank and card statement CSVs, read the same way in the Import Statement window, which asks what the
 * file doesn't say, and on the server, which stores it.
 *
 * Banks disagree on layout: some use one signed Amount column, some split Debit/Credit (or
 * Withdrawals/Deposits, Money out/Money in) columns, some add a Dr/Cr indicator column, and some
 * prefix the header with summary lines. They also disagree on the sign of a signed Amount: most
 * banks and card issuers export money in as positive and money out as negative, but a few card
 * issuers export charges as positive and payments as negative. The window asks; an API caller that
 * leaves it out gets "auto" (see `detectPositiveIsOut`).
 */
import {
  AMOUNT_FORMATS,
  CHOOSE_DATES,
  CHOOSE_FORMAT,
  CSV_DATE_FORMATS,
  drCr,
  readCsvAmount,
  readCsvDate,
} from "./csv-amount";
import type { AmountFormat, CsvDateFormat } from "./csv-amount";
import {
  columnNames,
  columnsAt,
  csvFormats,
  cutAmount,
  readCsv,
  refuseExtraColumns,
  SEVERAL_COLUMNS,
} from "./csv-import";
import type { CsvColumns, CsvField, CsvTable } from "./csv-import";
import { isKnownCurrency } from "./currencies";
import { moneyAmountProblem } from "./money";

/** How to read a signed Amount column. */
export type AmountSign = (typeof AMOUNT_SIGNS)[number];

export const AMOUNT_SIGNS = ["auto", "positive-in", "positive-out"] as const;

/**
 * The most transactions one statement file may hold, as in FreshBooks ("more than 10,000 rows: try
 * splitting it into two or more CSVs"). OFX files are held to the same number.
 */
export const MAX_STATEMENT_ROWS = 10_000;
/** The same in the public demo (docs/demo.md). */
export const DEMO_MAX_STATEMENT_ROWS = 500;
/** Lines a CSV may have besides its transactions (a bank's preamble, the header, totals). */
const EXTRA_LINES = 50;

export function tooManyStatementRows(max = MAX_STATEMENT_ROWS): Error {
  return new Error(
    `This statement has more than ${max.toLocaleString("en-US")} transactions. Split it into two or more files and import each one.`,
  );
}

/** Columns a statement may have: bank exports have a dozen or so. */
export const MAX_CSV_COLUMNS = 100;
/** A payee and a description are cut to these lengths, as a transaction edited by hand is. */
export const MAX_STATEMENT_MERCHANT = 500;
export const MAX_STATEMENT_DESCRIPTION = 2_000;

/** An OFX, QFX or QBO file, which says all this itself. */
export const isOfx = (content: string) => /<OFX|<STMTTRN>|OFXHEADER:/i.test(content);

export const STATEMENT_CSV_FIELDS = [
  { key: "date", label: "Date", aliases: [], type: "date" },
  { key: "description", label: "Description", aliases: [] },
  { key: "merchant", label: "Merchant", aliases: [] },
  { key: "amount", label: "Amount", aliases: [], type: "amount" },
  { key: "moneyOut", label: "Money out", aliases: [], type: "amount" },
  { key: "moneyIn", label: "Money in", aliases: [], type: "amount" },
  { key: "type", label: "Debit or credit", aliases: [] },
  { key: "currency", label: "Currency", aliases: [], type: "currency" },
] as const satisfies ReadonlyArray<CsvField>;
export type StatementField = (typeof STATEMENT_CSV_FIELDS)[number]["key"];
/** Of each group, the file needs one. */
export const STATEMENT_CSV_NEEDS = [["date"], ["amount", "moneyOut", "moneyIn"]] as const;

const isDate = (cell: string) => CSV_DATE_FORMATS.some((f) => readCsvDate(cell, f) !== null);
const isAmount = (cell: string) =>
  AMOUNT_FORMATS.some((f) => readCsvAmount(drCr(cell).text, f) !== null);
const HEADER_WORDS =
  /desc|amount|debit|credit|withdraw|deposit|payee|merchant|memo|money (in|out)|paid (in|out)|balance/;

const norm = (c: string) => c.toLowerCase().replaceAll(/\s+/g, " ").trim();

/** A statement's columns and rows, without the summary lines a bank may put above them. */
export function readStatementTable(content: string): CsvTable {
  const { delimiter, records } = readCsv(content);
  if (records.length > MAX_STATEMENT_ROWS + EXTRA_LINES) throw tooManyStatementRows();
  if (records.some((r) => r.cells.length > MAX_CSV_COLUMNS))
    throw new Error(
      `This CSV has too many columns (maximum ${MAX_CSV_COLUMNS}). Export only the transaction columns and try again.`,
    );
  const words = records
    .slice(0, 20)
    .map(({ cells }) => (cells.some(isDate) ? [] : cells.map(norm)));
  let at = words.findIndex(
    (cells) =>
      cells.some((c) => c.includes("date")) &&
      cells.some((c) => HEADER_WORDS.test(c) && !c.includes("date")),
  );
  // A row with an amount is a transaction whose date is missing or wrong, "Deposit" too.
  const names = (i: number) => i >= 0 && !words[i]?.some(isAmount);
  // A header in words of its own ("Booked,Text,Net") is what stands above the first date.
  const above = words.findIndex((cells) => cells.length === 0) - 1;
  if (at < 0 && names(above)) at = above;
  // A first line with no date column ("Description,Amount") still counts as a header.
  if (at < 0 && names(0) && words[0]?.some((c) => HEADER_WORDS.test(c))) at = 0;
  const rows = records.slice(at + 1);
  // Without a header, the columns are "Column 1", "Column 2"…
  const header = at < 0 ? (records[0]?.cells ?? []).map(() => "") : records[at].cells;
  refuseExtraColumns(header.length, rows, delimiter);
  return { headers: columnNames(header), rows };
}

/** A Dr/Cr or transaction-type column that says which way the money went. */
function isTypeHeader(c: string): boolean {
  return (
    /^(transaction )?type$/.test(c) ||
    /^(dr\/cr|cr\/dr|debit\/credit|credit\/debit|d\/c|c\/d)( indicator)?$/.test(c) ||
    /indicator$/.test(c) ||
    c === "details"
  );
}

/** An amount's header, and the currency it names: "Amount (JPY)", "Debit JPY", "JPY Debit", "CAD$". */
function moneyHeader(header: string): { name: string; currency: string | null } {
  const words = norm(header)
    .split(/[^\p{L}]+/u)
    .filter(Boolean);
  const code = [words.at(-1), words[0]].find(
    // "All credits" aren't in Albanian lek.
    (w) => w?.length === 3 && w !== "all" && isKnownCurrency(w.toUpperCase()),
  );
  return {
    name: words.filter((w) => w !== code).join(" "),
    currency: code?.toUpperCase() ?? null,
  };
}

/** Every word of a column's name has to say so: a "Payment Reference" isn't money in. */
const MONEY_WORDS = {
  out: /^(?:debits?|withdrawals?|outflow|charges?|spent|dr)$/,
  in: /^(?:credits?|deposits?|inflow|payments?|received|cr)$/,
  beside: /^(?:amount|amt|value|total|all|other|and)$/,
};
function moneyDirection(name: string): Direction | null {
  const words = name.replace(/^(?:money|paid) (in|out)\b/, "$1flow").split(" ");
  const [out, into] = [
    words.some((w) => MONEY_WORDS.out.test(w)),
    words.some((w) => MONEY_WORDS.in.test(w)),
  ];
  if (out === into || !words.every((w) => Object.values(MONEY_WORDS).some((re) => re.test(w))))
    return null;
  return out ? "out" : "in";
}

/**
 * Which column holds what, by the names banks give them: shown in the window, where it can be
 * changed. Two description columns, and an amount column for each currency, are read together.
 */
export function guessStatementColumns({ headers, rows }: CsvTable): CsvColumns<StatementField> {
  const columns = (found: Partial<Record<StatementField, number | number[]>>) =>
    Object.fromEntries(
      STATEMENT_CSV_FIELDS.map(({ key }) => [
        key,
        [found[key] ?? []]
          .flat()
          .filter((i) => i >= 0 && i < headers.length)
          .map((i) => headers[i])
          .join(SEVERAL_COLUMNS),
      ]),
    ) as CsvColumns<StatementField>;

  if (headers.every((h, i) => h === `Column ${i + 1}`)) {
    // Wells Fargo style: "date","-45.00","*","","DESCRIPTION"
    if (headers.length === 5 && rows[0]?.cells[2] === "*")
      return columns({ date: 0, amount: 1, description: 4 });
    // date, description, amount
    if (headers.length === 3) return columns({ date: 0, description: 1, amount: 2 });
    // date, description, debit, credit[, balance]
    return columns({ date: 0, description: 1, moneyOut: 2, moneyIn: 3 });
  }

  // The second of two columns named Amount is "Amount (2)".
  const h = headers.map((name) => norm(name.replace(/ \(\d+\)$/, "")));
  const find = (pred: (c: string, i: number) => boolean) => h.findIndex(pred);
  const all = (pred: (c: string, i: number) => boolean) =>
    h.flatMap((c, i) => (pred(c, i) ? [i] : []));
  const hasDescription = h.some((c) => /^description\b|^desc\b|^narrative/.test(c));
  // "Details" is a Dr/Cr column next to a Description column, and the description otherwise.
  const type = find((c) => isTypeHeader(c) && (c !== "details" || hasDescription));
  // "Posted date" or "Transaction date" over "Value date"; any column with "date" otherwise.
  let date = find((c) => c === "date" || c === "transaction date" || c === "posted date");
  if (date < 0) date = find((c) => c.includes("date"));
  // By another name ("Booked"), when no other column has more than half as many dates.
  if (date < 0) {
    const dates = h.map((_, i) => rows.filter((r) => isDate(r.cells[i] ?? "")).length);
    const most = Math.max(...dates);
    if (dates.filter((n) => n * 2 > most).length === 1) date = dates.indexOf(most);
  }
  const merchant = find((c) =>
    ["merchant", "vendor", "payee", "name", "counter party", "counterparty", "payee name"].includes(
      c,
    ),
  );
  let description = all((c) =>
    /^description\b|^desc\b|^narrative|^transaction description/.test(c),
  );
  if (description.length === 0)
    description = all(
      (c, i) =>
        ["memo", "details", "reference", "transaction details", "particulars"].includes(c) &&
        i !== type,
    ).slice(0, 1);
  const amountNames = ["amount", "total", "value", "transaction amount", "amount (net)"];
  const amount = all((c, i) => {
    const { name, currency } = moneyHeader(c);
    return (
      i !== type &&
      (amountNames.includes(c) ||
        (currency !== null && amountNames.includes(name)) ||
        /^[a-z]{3}\$$/.test(c))
    );
  });
  // Every column of the first one's name: "Debit (CAD)" and "Debit (USD)", or two named Debit.
  const moneyColumns = (direction: Direction) => {
    const names = h.map((c) => moneyHeader(c).name);
    const found = all((_, i) => i !== type && moneyDirection(names[i]) === direction);
    return found.filter((i) => names[i] === names[found[0]]);
  };
  const [moneyOut, moneyIn] = [moneyColumns("out"), moneyColumns("in")];
  const currency = find((c) => c === "currency" || c === "curr" || c === "currency code");
  // Money out and money in each in their own column say more than an amount beside them.
  const split = moneyOut.length > 0 && moneyIn.length > 0;
  return columns({
    date,
    description,
    merchant,
    type,
    currency,
    ...(split || amount.length === 0 ? { moneyOut, moneyIn } : { amount }),
  });
}

type Direction = "in" | "out";

/** Which way a Dr/Cr column says the money went, in so many words. */
function exactType(cell: string): Direction | null {
  if (/^(dr|db|d|debit)\.?$/i.test(cell)) return "out";
  return /^(cr|c|credit)\.?$/i.test(cell) ? "in" : null;
}

/** The same for a transaction type ("ACH_DEBIT", "Sale"), if it says. */
function directionFromType(cell: string): Direction | null {
  if (/^(dr|d)$|debit|withdraw|purchase|sale|charge|fee|check|cheque|atm|pos\b/i.test(cell))
    return "out";
  if (/^(cr|c)$|credit|deposit|refund|return|interest|payment/i.test(cell)) return "in";
  return null;
}

/** Text that marks money coming in, for files whose amounts are all positive. */
const MONEY_IN_TEXT =
  /payment thank you|paiement merci|payment received|refund|deposit|credit|interest paid|transfer from/i;

/** A card's own description of a payment the cardholder made to it. */
const CARD_PAYMENT = /thank you|merci|payment received|autopay payment|payment - received/i;

/**
 * Auto-detects the sign convention of a single signed Amount column. Most banks and card issuers
 * export money in as positive. Some card issuers export charges as positive and payments as
 * negative: that is recognised when the negative rows are card payments ("PAYMENT - THANK YOU")
 * and the positive rows are not.
 */
function detectPositiveIsOut(rows: Array<{ value: number; description: string }>): boolean {
  const payments = rows.filter((r) => CARD_PAYMENT.test(r.description));
  return payments.length > 0 && payments.every((r) => r.value < 0);
}

/** "Total", "Ending balance as of 12/31/2026" where a date would be. */
const SUMMARY = /^(?:totals?|(?:opening|closing|beginning|ending) balance)\b/i;
const SUMMARY_OR_PENDING = /\b(?:totals?|balance|pending)\b/i;

export type StatementAnswers = {
  amountFormat: AmountFormat;
  dateFormat: CsvDateFormat;
  amountSign: AmountSign;
};

export type CsvStatementRow = {
  /** The line of the file it starts on. */
  line: number;
  rawDate: string;
  date: string;
  description: string;
  merchant: string;
  currency: string;
  /** Always positive. */
  amount: number;
  direction: Direction;
  /** Why it can't be imported. */
  problems: string[];
};

export type CsvStatementParse = {
  rows: CsvStatementRow[];
  /** Rows without an amount, and totals and balances without a date: shown, not imported. */
  skipped: Array<{ line: number; text: string }>;
  /**
   * How the single Amount column was read: a sign convention, or "unsigned" when every amount was
   * positive and the direction came from a Dr/Cr column or the description. Null when the file has
   * separate debit and credit columns.
   */
  amountSign: Exclude<AmountSign, "auto"> | "unsigned" | null;
  /** The file doesn't say which way a positive amount goes: ask, rather than detect it. */
  asksSign: boolean;
};

/** "0.00" and "-" are no amount. What a spreadsheet couldn't work out (#VALUE!, #DIV/0!) is one, lost. */
const hasAmount = (cell: string | undefined) => /[1-9]|^#[A-Z]/.test(cell ?? "");

/** Every transaction, read as `how` says. `accountCurrency` is for a file that names none. */
export function readStatementRows(
  { headers, rows: records }: CsvTable,
  columns: CsvColumns<StatementField>,
  how: StatementAnswers,
  accountCurrency: string,
): CsvStatementParse {
  const at = (field: StatementField) => columnsAt(headers, columns[field]);
  const [dateAt, typeAt, currencyAt, merchantAt] = (
    ["date", "type", "currency", "merchant"] as const
  ).map((field) => at(field)[0] ?? -1);
  const [amounts, outs, ins] = [at("amount"), at("moneyOut"), at("moneyIn")];
  const descriptions = at("description");
  const oneColumn = amounts.length > 0;
  const named = headers.map((h) => moneyHeader(h).currency);
  // Not a place where the thousands of an unquoted amount can have ended up.
  const typed = new Set([
    ...amounts,
    ...outs,
    ...ins,
    dateAt,
    ...headers.flatMap((h, i) => (/\bbal(ance)?\b/i.test(h) ? [i] : [])),
  ]);

  const skipped: CsvStatementParse["skipped"] = [];
  const read = records.flatMap((record) => {
    const { line, cells } = record;
    const cell = (i: number) => cells[i] ?? "";
    const stated = cell(currencyAt).toUpperCase();
    // With CAD$ and USD$ side by side, a Currency column says which one is the amount, unless only
    // the other one has it. A column that names no currency comes between the two.
    const rank = (i: number) => (!stated || named[i] === stated ? 0 : named[i] ? 2 : 1);
    const filled = (list: number[]) => {
      const full = list.filter((i) => hasAmount(cells[i]));
      const first = Math.min(...full.map(rank));
      return full.filter((i) => rank(i) === first);
    };
    const [outAt, inAt] = oneColumn ? [filled(amounts), []] : [filled(outs), filled(ins)];
    const [[out], [into]] = [outAt, inAt];
    // Before anything is left out as empty: -0,75 without quotes is a debit of 0 and a credit of 75.
    const cutOf = (i: number) => cutAmount(record, i, how.amountFormat, headers.length, typed);
    const cutAt = [...amounts, ...outs, ...ins].find(cutOf);
    const used = cutAt ?? out ?? into;
    const rawDate = cell(dateAt);
    if (
      used === undefined ||
      SUMMARY.test(rawDate) ||
      (!/\d/.test(rawDate) && cells.some((c) => SUMMARY_OR_PENDING.test(c)))
    ) {
      skipped.push({ line, text: cells.filter(Boolean).join(" ") });
      return [];
    }

    const problems: string[] = [];
    const date = readCsvDate(rawDate, how.dateFormat) ?? "";
    if (!date)
      problems.push(
        rawDate ? `Invalid date "${rawDate}" (read as ${how.dateFormat})` : "Missing date",
      );
    if (out !== undefined && into !== undefined)
      problems.push("It has both money out and money in");
    const currencyAtColumn = (i: number) => named[i] ?? (stated || accountCurrency.toUpperCase());
    // CAD$ and USD$, or an amount before and after a fee: which one is it?
    const amountAt = (i: number) => {
      const { text, says } = drCr(cell(i));
      const amount = readCsvAmount(text, how.amountFormat);
      const mark = text.replaceAll(/[^\p{L}\p{Sc}]/gu, "");
      return amount === null ? text : [says, Number(amount), mark, currencyAtColumn(i)].join(" ");
    };
    for (const several of [outAt, inAt])
      if (new Set(several.map(amountAt)).size > 1)
        problems.push(
          `It has an amount in ${several.map((i) => `"${headers[i]}"`).join(" and in ")}: choose one of these columns`,
        );
    const currency = currencyAtColumn(used);
    const known = isKnownCurrency(currency);
    if (!known) problems.push(`"${currency}" isn't a currency code like USD`);
    const { text, says } = drCr(cell(used));
    const cut = cutOf(used);
    const amount = readCsvAmount(text, how.amountFormat, known ? currency : undefined);
    const value = Number(amount);
    const amountProblem = cut
      ? `Put quotes around the amount: "${cut}"`
      : amount === null
        ? `Invalid amount "${cell(used)}"`
        : known && moneyAmountProblem(Math.abs(value), currency);
    if (amountProblem) problems.push(amountProblem);

    const merchant = cell(merchantAt).slice(0, MAX_STATEMENT_MERCHANT);
    const description = descriptions
      .map(cell)
      .filter(Boolean)
      .join(" ")
      .slice(0, MAX_STATEMENT_DESCRIPTION);
    return [
      {
        line,
        rawDate,
        date,
        description: description || merchant,
        merchant: (merchant || description).slice(0, MAX_STATEMENT_MERCHANT),
        currency,
        value,
        problems,
        isIn: into !== undefined,
        says,
        exact: says ?? exactType(cell(typeAt)),
        type: directionFromType(cell(typeAt)),
        letter: /^[cd]\.?$/i.test(cell(typeAt)),
      },
    ];
  });

  const unsigned = read.every((r) => r.value >= 0);
  // A sign means the same all the way down, so one row that says its direction says it for all. Without
  // signs, each row has to.
  const positiveIsIn = new Set(
    read.flatMap((r) => (r.exact && r.value ? [(r.exact === "in") === r.value > 0] : [])),
  );
  const said = unsigned ? read.every((r) => r.exact) : positiveIsIn.size === 1;
  const sign: Exclude<AmountSign, "auto"> =
    how.amountSign !== "auto"
      ? how.amountSign
      : (said ? positiveIsIn.has(false) : detectPositiveIsOut(read))
        ? "positive-out"
        : "positive-in";
  const byText = oneColumn && how.amountSign === "auto" && unsigned;
  // Some banks (e.g. Monzo's Money Out) write every debit as negative; others write debits as
  // positive and reversals as negative. When a column has positive values, a negative value in that
  // column reverses its direction.
  const reversed = (r: (typeof read)[number]) =>
    r.value < 0 && read.some((other) => other.isIn === r.isIn && other.value > 0);
  const directionOf = (r: (typeof read)[number]): Direction => {
    // The answer is for the rows that don't say it themselves. Beside other codes, C can mean check.
    const own = unsigned && (said || !r.letter) ? r.exact : r.says;
    if (own && oneColumn) return own;
    // Every amount is positive, so the sign says nothing: a Dr/Cr column does, and without one the
    // description is the only clue ("Deposit", "Refund", "Payment - thank you").
    if (byText) return r.exact ?? r.type ?? (MONEY_IN_TEXT.test(r.description) ? "in" : "out");
    if (oneColumn) return r.value > 0 === (sign === "positive-in") ? "in" : "out";
    return r.isIn !== reversed(r) ? "in" : "out";
  };
  return {
    rows: read.map((r) => ({
      line: r.line,
      rawDate: r.rawDate,
      date: r.date,
      description: r.description,
      merchant: r.merchant,
      currency: r.currency,
      amount: Math.abs(r.value),
      direction: directionOf(r),
      problems: r.problems,
    })),
    skipped,
    amountSign: !oneColumn ? null : byText ? "unsigned" : sign,
    asksSign: oneColumn && read.length > 0 && !said,
  };
}

/**
 * A statement for the server. What a caller leaves out is taken from the file when it can only be
 * read one way, and refused when it can't: 1.250 is 1,250 or 1.25, and 05/06 is in May or June.
 */
export function parseCsvStatement(
  content: string,
  {
    currency = "USD",
    amountSign = "auto",
    columns = {},
    ...how
  }: {
    currency?: string;
    amountSign?: AmountSign;
    amountFormat?: AmountFormat;
    dateFormat?: CsvDateFormat;
    columns?: Partial<CsvColumns<StatementField>>;
  } = {},
): CsvStatementParse {
  const table = readStatementTable(content);
  if (table.rows.length === 0) return { rows: [], skipped: [], amountSign: null, asksSign: false };
  const chosen = { ...guessStatementColumns(table), ...columns };
  if (!columns.amount && (columns.moneyOut || columns.moneyIn)) chosen.amount = "";
  for (const name of Object.values(columns))
    if (name && columnsAt(table.headers, name).length === 0)
      throw new Error(`This file has no column "${name}". It has: ${table.headers.join(", ")}.`);
  if (!chosen.date) throw new Error("This file has no date column.");
  if (!chosen.amount && !chosen.moneyOut && !chosen.moneyIn)
    throw new Error("This file has no amount column.");

  const says = csvFormats(table, STATEMENT_CSV_FIELDS, chosen);
  const { amountFormat = says.amountFormat, dateFormat = says.dateFormat } = how;
  if (amountFormat === "ask") throw new Error(CHOOSE_FORMAT);
  if (dateFormat === "ask") throw new Error(CHOOSE_DATES);
  return readStatementRows(table, chosen, { amountFormat, dateFormat, amountSign }, currency);
}

/**
 * Text a card statement puts on a payment it received. The account holder paid the card: money in
 * to the card account.
 */
const CARD_PAYMENT_TEXT =
  /payment\s*-?\s*thank\s*you|payment received|thank you for your payment|paiement\s*-?\s*merci/i;
/** OFX transaction types that say money in or money out, whatever the amount's sign. */
const OFX_SAYS_IN = new Set(["CREDIT", "DEP", "DIRECTDEP"]);
const OFX_SAYS_OUT = new Set(["DEBIT", "FEE", "SRVCHG", "POS"]);

/**
 * Which way an OFX row's type or text says it goes, or null when it doesn't say. PAYMENT and INT
 * say nothing: a bank's bill payment is money out, a card's payment is money in, and interest is
 * earned in one account and charged in another.
 */
export function ofxRowSays(trnType: string, text: string): Direction | null {
  if (CARD_PAYMENT_TEXT.test(text)) return "in";
  const type = trnType.trim().toUpperCase();
  if (OFX_SAYS_IN.has(type)) return "in";
  if (OFX_SAYS_OUT.has(type)) return "out";
  return null;
}

export type OfxSign = {
  /** How a signed amount is read; "unsigned" reads each row by its type and description. */
  sign: Exclude<AmountSign, "auto"> | "unsigned";
  /**
   * Where it came from: the person's choice, the account's earlier imports, the file's own rows,
   * or the OFX standard (negative is money out) when nothing settled it.
   */
  from: "chosen" | "account" | "file" | "standard";
  /** The file's rows don't settle it, or contradict each other: ask before importing. */
  asksSign: boolean;
};

/**
 * How to read an OFX file's amounts (#1514). The standard is negative for money out, but some card
 * issuers export charges as positive and payments as negative. A choice wins, then what the account
 * used before; otherwise the rows that say their direction decide, when they agree.
 */
export function ofxAmountSign(
  rows: Array<{ amount: number; trnType: string; text: string }>,
  chosen: AmountSign | undefined,
  remembered: Exclude<AmountSign, "auto"> | null,
): OfxSign {
  if (chosen === "positive-in" || chosen === "positive-out")
    return { sign: chosen, from: "chosen", asksSign: false };
  // A file with no negative amount was always read by each row's type and description.
  if (!rows.some((r) => r.amount < 0))
    return { sign: "unsigned", from: "standard", asksSign: false };
  if (remembered) return { sign: remembered, from: "account", asksSign: false };
  let standard = 0;
  let reversed = 0;
  for (const r of rows) {
    const says = ofxRowSays(r.trnType, r.text);
    if (!says || r.amount === 0) continue;
    if (r.amount < 0 === (says === "out")) standard++;
    else reversed++;
  }
  if (reversed > 0 && standard === 0)
    return { sign: "positive-out", from: "file", asksSign: false };
  if (standard > 0 && reversed === 0) return { sign: "positive-in", from: "file", asksSign: false };
  return { sign: "positive-in", from: "standard", asksSign: true };
}
