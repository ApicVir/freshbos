// Client-side CSV helpers used by list "Import" / "Export" actions.
import { MAX_CSV_CHARS, toCsv } from "../../shared/csv";

// The CSV writer is shared with the server (emailed report CSVs, #962).
export { csvCell, toCsv } from "../../shared/csv";

/**
 * A file's text, up to `maxBytes`. Excel on Windows saves a CSV in the system's code page and some
 * apps write UTF-16: read as UTF-8, "Café" would come in as a new client "Caf\ufffd".
 */
export async function readFileText(file: File, maxBytes = MAX_CSV_CHARS): Promise<string> {
  if (file.size > maxBytes)
    throw new Error(`File is too large (limit ${Math.round(maxBytes / 1024 / 1024)} MB).`);
  const bytes = new Uint8Array(await file.arrayBuffer());
  const utf16 = { "255,254": "utf-16le", "254,255": "utf-16be" }[bytes.slice(0, 2).join()];
  try {
    return new TextDecoder(utf16 ?? "utf-8", { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder("windows-1252").decode(bytes);
  }
}

// Download rows as a CSV file. A UTF-8 BOM is prepended so Excel opens non-ASCII text correctly.
export function exportCsv(
  filename: string,
  rows: Array<Record<string, unknown>>,
  columns?: string[],
) {
  const csv = toCsv(rows, columns);
  const blob = new Blob(["﻿", csv], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename.endsWith(".csv") ? filename : `${filename}.csv`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}
