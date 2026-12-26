import type Database from "better-sqlite3";
import type { DatabaseClient } from "../../db/client";
import { loadReportBusinessInfo } from "../../server/repositories/business-info";
import { runReport } from "../../server/repositories/reports";
import { formatMinor, moneyDecimals, parseMinor } from "../../shared/money";

export type DamagedRecordKind =
  | "likely_repeat"
  | "payment_client_mismatch"
  | "payment_without_invoice_or_credit"
  | "tax_payment_100x";

export type DamagedRecordFinding = {
  kind: DamagedRecordKind;
  status: "worth a look";
  table: string;
  recordIds: string[];
  date: string | null;
  currency: string | null;
  amount: string | null;
  summary: string;
};

export type DamagedRecordsResult = {
  findings: DamagedRecordFinding[];
};

export type CheckDamagedOptions = {
  /** Maximum seconds between two saves to treat identical records as saved close together. Default 300 (5 min). */
  repeatWindowSeconds?: number;
};

function parseTimestampMs(ts: string | null | undefined): number | null {
  if (!ts) return null;
  const trimmed = ts.trim();
  if (!trimmed) return null;
  // FreshBooks timestamps can be "YYYY-MM-DD HH:MM:SS" (space instead of T).
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(trimmed)
    ? `${trimmed.replace(" ", "T")}Z`
    : trimmed;
  const parsed = Date.parse(normalized);
  return Number.isFinite(parsed) ? parsed : null;
}

function currencyOf(code: string | null | undefined, fallback: string): string {
  const c = code?.trim();
  return c ? c.toUpperCase() : fallback;
}

function isCheckoutLinkPayment(note: string | null, rawJson: string | null): boolean {
  if (note && note.startsWith("Paid online via checkout link")) return true;
  if (!rawJson) return false;
  try {
    const parsed = JSON.parse(rawJson) as Record<string, unknown>;
    return parsed.checkout_link_source_id != null;
  } catch {
    return false;
  }
}

type RepeatCandidate = {
  sourceId: string;
  entityKey: string;
  currency: string;
  amountMinor: number;
  date: string;
  kindKey: string;
  savedAtMs: number | null;
};

function findCloseRepeats(
  table: string,
  candidates: RepeatCandidate[],
  windowMs: number,
): DamagedRecordFinding[] {
  const byKey = new Map<string, RepeatCandidate[]>();
  for (const c of candidates) {
    if (!c.date || c.amountMinor === 0) continue;
    const key = [
      c.entityKey.toLowerCase(),
      c.currency,
      String(c.amountMinor),
      c.date.slice(0, 10),
      c.kindKey.toLowerCase(),
    ].join("|");
    const list = byKey.get(key) ?? [];
    list.push(c);
    byKey.set(key, list);
  }

  const findings: DamagedRecordFinding[] = [];
  for (const group of byKey.values()) {
    if (group.length < 2) continue;
    const withTime = group
      .filter((c): c is RepeatCandidate & { savedAtMs: number } => c.savedAtMs !== null)
      .sort((a, b) => a.savedAtMs - b.savedAtMs);
    if (withTime.length < 2) continue;

    // Cluster consecutive saves within windowMs of each other.
    let cluster: Array<RepeatCandidate & { savedAtMs: number }> = [withTime[0]!];
    const flush = () => {
      if (cluster.length < 2) return;
      const first = cluster[0]!;
      const last = cluster.at(-1)!;
      const decimals = moneyDecimals(first.currency);
      const formatted = formatMinor(first.amountMinor, decimals);
      const spanSec = Math.round((last.savedAtMs - first.savedAtMs) / 1000);
      findings.push({
        kind: "likely_repeat",
        status: "worth a look",
        table,
        recordIds: cluster.map((c) => c.sourceId),
        date: first.date.slice(0, 10),
        currency: first.currency,
        amount: formatted,
        summary: `Worth a look: ${cluster.length} ${table} records with the same party, amount (${formatted} ${first.currency}), date (${first.date.slice(0, 10)}) and kind, saved ${spanSec}s apart.`,
      });
    };

    for (let i = 1; i < withTime.length; i += 1) {
      const prev = withTime[i - 1]!;
      const curr = withTime[i]!;
      if (curr.savedAtMs - prev.savedAtMs <= windowMs) {
        cluster.push(curr);
      } else {
        flush();
        cluster = [curr];
      }
    }
    flush();
  }

  return findings;
}

function normTaxName(label: string): string {
  return label
    .replace(/\s*\(#[^)]*\)\s*$/, "")
    .trim()
    .toLowerCase();
}

/**
 * Scans a BosBooks database for records that may have been damaged by earlier bugs.
 * Strictly read-only; labels every finding "worth a look" and never modifies the database.
 */
export function findDamagedRecords(
  db: DatabaseClient,
  sqlite: Database.Database,
  options: CheckDamagedOptions = {},
): DamagedRecordsResult {
  const windowMs = (options.repeatWindowSeconds ?? 300) * 1000;
  const business = loadReportBusinessInfo(db);
  const baseCurrency = business.baseCurrency.toUpperCase();
  const findings: DamagedRecordFinding[] = [];

  // When BosBooks first saved each record, from the audit log: bill payments and credits keep no time
  // of their own, and `updated_at` moves on when an invoice is sent or paid.
  const createdAtMs = new Map(
    (
      sqlite
        .prepare(
          `SELECT json_extract(payload_json, '$.audit.resource') AS resource,
                  json_extract(payload_json, '$.audit.sourceId') AS id, received_at
           FROM app_events
           WHERE CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.audit.action') END = 'create'`,
        )
        .all() as Array<{ resource: string; id: string; received_at: string }>
    ).map((e) => [`${e.resource}:${e.id}`, parseTimestampMs(e.received_at)]),
  );
  const savedAtMs = (resource: string, id: string, otherwise: number | null) =>
    createdAtMs.get(`${resource}:${id}`) ?? otherwise;

  // 1. Likely repeats across money tables (same party, amount, date and kind, saved close together).
  const paymentRows = sqlite
    .prepare(
      `SELECT source_id, invoice_source_id, client_source_id, credit_note_source_id,
              overpayment_id, from_credit, type, note, currency_code, amount, date,
              updated_at, raw_json
       FROM payments
       WHERE COALESCE(visibility_state, 0) != 1`,
    )
    .all() as Array<{
    source_id: string;
    invoice_source_id: string | null;
    client_source_id: string | null;
    credit_note_source_id: string | null;
    overpayment_id: string | null;
    from_credit: number | null;
    type: string | null;
    note: string | null;
    currency_code: string | null;
    amount: string | null;
    date: string | null;
    updated_at: string | null;
    raw_json: string | null;
  }>;

  findings.push(
    ...findCloseRepeats(
      "payments",
      paymentRows.map((p) => {
        const cur = currencyOf(p.currency_code, baseCurrency);
        return {
          sourceId: p.source_id,
          entityKey: p.client_source_id ?? "",
          currency: cur,
          amountMinor: parseMinor(p.amount, moneyDecimals(cur)),
          date: p.date ?? "",
          kindKey: p.type ?? "payment",
          savedAtMs: savedAtMs("payments", p.source_id, parseTimestampMs(p.updated_at)),
        };
      }),
      windowMs,
    ),
  );

  const invoiceRows = sqlite
    .prepare(
      `SELECT source_id, client_source_id, currency_code, amount, create_date, updated_at
       FROM invoices
       WHERE COALESCE(visibility_state, 0) != 1`,
    )
    .all() as Array<{
    source_id: string;
    client_source_id: string | null;
    currency_code: string | null;
    amount: string | null;
    create_date: string | null;
    updated_at: string | null;
  }>;

  findings.push(
    ...findCloseRepeats(
      "invoices",
      invoiceRows.map((i) => {
        const cur = currencyOf(i.currency_code, baseCurrency);
        return {
          sourceId: i.source_id,
          entityKey: i.client_source_id ?? "",
          currency: cur,
          amountMinor: parseMinor(i.amount, moneyDecimals(cur)),
          date: i.create_date ?? "",
          kindKey: "invoice",
          savedAtMs: savedAtMs("invoices", i.source_id, parseTimestampMs(i.updated_at)),
        };
      }),
      windowMs,
    ),
  );

  const expenseRows = sqlite
    .prepare(
      `SELECT source_id, client_source_id, vendor, category_source_id, currency_code, amount, date, updated_at
       FROM expenses
       WHERE COALESCE(visibility_state, 0) != 1`,
    )
    .all() as Array<{
    source_id: string;
    client_source_id: string | null;
    vendor: string | null;
    category_source_id: string | null;
    currency_code: string | null;
    amount: string | null;
    date: string | null;
    updated_at: string | null;
  }>;

  findings.push(
    ...findCloseRepeats(
      "expenses",
      expenseRows.map((e) => {
        const cur = currencyOf(e.currency_code, baseCurrency);
        return {
          sourceId: e.source_id,
          entityKey: e.client_source_id || e.vendor || "",
          currency: cur,
          amountMinor: parseMinor(e.amount, moneyDecimals(cur)),
          date: e.date ?? "",
          kindKey: e.category_source_id ?? "expense",
          savedAtMs: savedAtMs("expenses", e.source_id, parseTimestampMs(e.updated_at)),
        };
      }),
      windowMs,
    ),
  );

  const rawSavedAtMs = (rawJson: string | null): number | null => {
    if (!rawJson) return null;
    try {
      const parsed = JSON.parse(rawJson) as Record<string, unknown>;
      return parseTimestampMs(
        typeof parsed.updated === "string"
          ? parsed.updated
          : typeof parsed.created_at === "string"
            ? parsed.created_at
            : typeof parsed.createdAt === "string"
              ? parsed.createdAt
              : null,
      );
    } catch {
      return null;
    }
  };

  const creditRows = sqlite
    .prepare(
      `SELECT source_id, client_source_id, credit_type, currency_code, amount, date, raw_json
       FROM credit_notes
       WHERE COALESCE(visibility_state, 0) != 1`,
    )
    .all() as Array<{
    source_id: string;
    client_source_id: string | null;
    credit_type: string | null;
    currency_code: string | null;
    amount: string | null;
    date: string | null;
    raw_json: string | null;
  }>;

  findings.push(
    ...findCloseRepeats(
      "credit_notes",
      creditRows.map((c) => {
        const cur = currencyOf(c.currency_code, baseCurrency);
        return {
          sourceId: c.source_id,
          entityKey: c.client_source_id ?? "",
          currency: cur,
          amountMinor: parseMinor(c.amount, moneyDecimals(cur)),
          date: c.date ?? "",
          kindKey: c.credit_type ?? "credit_note",
          savedAtMs: savedAtMs("creditNotes", c.source_id, rawSavedAtMs(c.raw_json)),
        };
      }),
      windowMs,
    ),
  );

  const billPaymentRows = sqlite
    .prepare(
      `SELECT source_id, bill_source_id, vendor_source_id, type, currency_code, amount, date, raw_json
       FROM bill_payments
       WHERE COALESCE(visibility_state, 0) != 1`,
    )
    .all() as Array<{
    source_id: string;
    bill_source_id: string | null;
    vendor_source_id: string | null;
    type: string | null;
    currency_code: string | null;
    amount: string | null;
    date: string | null;
    raw_json: string | null;
  }>;

  findings.push(
    ...findCloseRepeats(
      "bill_payments",
      billPaymentRows.map((bp) => {
        const cur = currencyOf(bp.currency_code, baseCurrency);
        return {
          sourceId: bp.source_id,
          entityKey: bp.vendor_source_id || bp.bill_source_id || "",
          currency: cur,
          amountMinor: parseMinor(bp.amount, moneyDecimals(cur)),
          date: bp.date ?? "",
          kindKey: bp.type ?? "bill_payment",
          savedAtMs: savedAtMs("billPayments", bp.source_id, rawSavedAtMs(bp.raw_json)),
        };
      }),
      windowMs,
    ),
  );

  const otherIncomeRows = sqlite
    .prepare(
      `SELECT source_id, client_source_id, source_name, payment_type, currency_code, amount, date, updated_at
       FROM other_incomes
       WHERE COALESCE(visibility_state, 0) != 1`,
    )
    .all() as Array<{
    source_id: string;
    client_source_id: string | null;
    source_name: string | null;
    payment_type: string | null;
    currency_code: string | null;
    amount: string | null;
    date: string | null;
    updated_at: string | null;
  }>;

  findings.push(
    ...findCloseRepeats(
      "other_incomes",
      otherIncomeRows.map((o) => {
        const cur = currencyOf(o.currency_code, baseCurrency);
        return {
          sourceId: o.source_id,
          entityKey: o.client_source_id || o.source_name || "",
          currency: cur,
          amountMinor: parseMinor(o.amount, moneyDecimals(cur)),
          date: o.date ?? "",
          kindKey: o.payment_type ?? "other_income",
          savedAtMs: savedAtMs("otherIncomes", o.source_id, parseTimestampMs(o.updated_at)),
        };
      }),
      windowMs,
    ),
  );

  const taxPaymentRows = sqlite
    .prepare(
      `SELECT source_id, tax_name, date, amount_minor, currency_code, period_start, period_end, created_at
       FROM tax_payments`,
    )
    .all() as Array<{
    source_id: string;
    tax_name: string;
    date: string;
    amount_minor: number;
    currency_code: string;
    period_start: string | null;
    period_end: string | null;
    created_at: string;
  }>;

  findings.push(
    ...findCloseRepeats(
      "tax_payments",
      taxPaymentRows.map((tp) => ({
        sourceId: tp.source_id,
        entityKey: tp.tax_name,
        currency: currencyOf(tp.currency_code, baseCurrency),
        amountMinor: tp.amount_minor,
        date: tp.date,
        kindKey: "tax_payment",
        savedAtMs: parseTimestampMs(tp.created_at),
      })),
      windowMs,
    ),
  );

  // 2. Payments whose client isn't their invoice's client.
  const invoiceClientById = new Map<string, string | null>(
    invoiceRows.map((i) => [i.source_id, i.client_source_id]),
  );
  for (const p of paymentRows) {
    if (!p.invoice_source_id || !p.client_source_id) continue;
    const invClient = invoiceClientById.get(p.invoice_source_id);
    if (!invClient || invClient === p.client_source_id) continue;
    const cur = currencyOf(p.currency_code, baseCurrency);
    const decimals = moneyDecimals(cur);
    const formatted = formatMinor(parseMinor(p.amount, decimals), decimals);
    findings.push({
      kind: "payment_client_mismatch",
      status: "worth a look",
      table: "payments",
      recordIds: [p.source_id],
      date: p.date?.slice(0, 10) ?? null,
      currency: cur,
      amount: formatted,
      summary: `Worth a look: payment ${p.source_id} (${formatted} ${cur}) is under client ${p.client_source_id}, while its invoice ${p.invoice_source_id} belongs to client ${invClient}.`,
    });
  }

  // 3. Payments with no invoice and no credit (excluding checkout links). The credit a payment left
  // behind names the payment, not the other way round.
  const paymentsWithCredit = new Set(
    (
      sqlite
        .prepare(
          `SELECT json_extract(raw_json, '$.overpayment_payment_source_id') AS id
           FROM credit_notes
           WHERE COALESCE(visibility_state, 0) != 1 AND json_valid(raw_json)`,
        )
        .all() as Array<{ id: string | number | null }>
    ).map((c) => String(c.id)),
  );
  for (const p of paymentRows) {
    const hasInvoice = Boolean(p.invoice_source_id?.trim());
    const hasCredit =
      paymentsWithCredit.has(p.source_id) ||
      Boolean(p.credit_note_source_id?.trim()) ||
      Boolean(p.overpayment_id?.trim()) ||
      Boolean(p.from_credit);
    if (hasInvoice || hasCredit || isCheckoutLinkPayment(p.note, p.raw_json)) continue;
    const cur = currencyOf(p.currency_code, baseCurrency);
    const decimals = moneyDecimals(cur);
    const formatted = formatMinor(parseMinor(p.amount, decimals), decimals);
    findings.push({
      kind: "payment_without_invoice_or_credit",
      status: "worth a look",
      table: "payments",
      recordIds: [p.source_id],
      date: p.date?.slice(0, 10) ?? null,
      currency: cur,
      amount: formatted,
      summary: `Worth a look: payment ${p.source_id} (${formatted} ${cur} on ${p.date?.slice(0, 10) ?? "unknown date"}) has no invoice and no client credit linked.`,
    });
  }

  // 4. Tax payments that look ~100 times too big (e.g. "12,50" saved as 1,250.00).
  const taxSummaryCache = new Map<string, Map<string, { billedMinor: number; netMinor: number }>>();
  const taxReferenceFor = (start: string, end: string, currency: string) => {
    const cacheKey = `${start}|${end}|${currency}`;
    let map = taxSummaryCache.get(cacheKey);
    if (!map) {
      map = new Map();
      const decimals = moneyDecimals(currency);
      const report = runReport(db, "tax-summary", { start, end, currency, method: "accrual" });
      for (const row of report.rows) {
        if (row.kind !== "line") continue;
        map.set(normTaxName(row.label), {
          billedMinor: parseMinor(String(row.cells[2] ?? 0), decimals),
          netMinor: parseMinor(String(row.cells[5] ?? 0), decimals),
        });
      }
      taxSummaryCache.set(cacheKey, map);
    }
    return map;
  };

  for (const tp of taxPaymentRows) {
    const cur = currencyOf(tp.currency_code, baseCurrency);
    const decimals = moneyDecimals(cur);
    const absMinor = Math.abs(tp.amount_minor);
    if (absMinor === 0) continue;

    const year = tp.date.slice(0, 4);
    const start = tp.period_start?.slice(0, 10) || `${year}-01-01`;
    const end = tp.period_end?.slice(0, 10) || `${year}-12-31`;
    const ref = taxReferenceFor(start, end, cur).get(normTaxName(tp.tax_name));
    const refMinor = ref ? Math.max(Math.abs(ref.billedMinor), Math.abs(ref.netMinor)) : 0;

    let suspicious = false;
    let comparisonText = "";
    if (refMinor > 0 && absMinor >= refMinor * 50) {
      suspicious = true;
      comparisonText = `period ${start}..${end} ${tp.tax_name} tax is ${formatMinor(refMinor, decimals)} ${cur}`;
    } else if (refMinor === 0 || (!tp.period_end && absMinor > refMinor)) {
      // Nothing to hold it against, or more than the whole year's tax with no period typed: a
      // quarter's payment 100 times too big is only 25 times the year's, so ask the other payments.
      const peers = taxPaymentRows
        .filter(
          (other) =>
            other.source_id !== tp.source_id &&
            normTaxName(other.tax_name) === normTaxName(tp.tax_name) &&
            currencyOf(other.currency_code, baseCurrency) === cur &&
            Math.abs(other.amount_minor) > 0,
        )
        .map((other) => Math.abs(other.amount_minor))
        .sort((a, b) => a - b);
      if (peers.length > 0) {
        const median = peers[Math.floor(peers.length / 2)]!;
        if (absMinor >= median * 50) {
          suspicious = true;
          comparisonText = `other ${tp.tax_name} payments are around ${formatMinor(median, decimals)} ${cur}`;
        }
      }
    }

    if (suspicious) {
      const formatted = formatMinor(tp.amount_minor, decimals);
      findings.push({
        kind: "tax_payment_100x",
        status: "worth a look",
        table: "tax_payments",
        recordIds: [tp.source_id],
        date: tp.date.slice(0, 10),
        currency: cur,
        amount: formatted,
        summary: `Worth a look: tax payment ${tp.source_id} (${formatted} ${cur} for ${tp.tax_name} on ${tp.date.slice(0, 10)}) looks roughly 100x larger than expected (${comparisonText}).`,
      });
    }
  }

  return { findings };
}

/** Formats findings in plain language, always saying "worth a look" and never "wrong". */
export function formatDamagedRecordsReport(result: DamagedRecordsResult): string {
  if (result.findings.length === 0) {
    return "No records flagged as worth a look.";
  }
  const lines = [
    `Found ${result.findings.length} item(s) worth a look (read-only; nothing changed):`,
  ];
  for (const f of result.findings) {
    lines.push(`- [${f.status}] (${f.kind}) ${f.summary}`);
  }
  return lines.join("\n");
}
