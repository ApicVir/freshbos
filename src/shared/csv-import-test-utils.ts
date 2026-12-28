import { matchColumns, readCsvRows, readCsvTable } from "./csv-import";
import type {
  CsvAnswers,
  CsvColumns,
  CsvField,
  CsvReadOptions,
  CsvRow,
  CsvTable,
} from "./csv-import";

/** Reads a CSV as an import's window does, with the columns it finds itself and these answers. */
export function readImport<K extends string>(
  csv: string,
  fields: ReadonlyArray<CsvField<K>>,
  answers: Partial<CsvAnswers> = {},
  {
    guess = (columns) => columns,
    ...options
  }: CsvReadOptions<K> & {
    guess?: (columns: CsvColumns<K>, table: CsvTable) => CsvColumns<K>;
  } = {},
): {
  table: CsvTable;
  columns: CsvColumns<K>;
  rows: Array<CsvRow<K>>;
  amountFormat: CsvAnswers["amountFormat"];
} {
  const table = readCsvTable(csv);
  const columns = guess(matchColumns(table.headers, fields), table);
  const said: CsvAnswers = {
    currency: "USD",
    amountFormat: "123,456.00",
    dateFormat: "yyyy-mm-dd",
    date: "",
    ...answers,
  };
  return {
    table,
    columns,
    rows: readCsvRows(table, fields, columns, said, options),
    amountFormat: said.amountFormat,
  };
}
