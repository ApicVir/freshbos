import {
  booleanToInteger,
  decodeJwtPayload,
  isRecord,
  money,
  numberOrNull,
  sourceId,
  stringOrNull,
} from "./context";
import type { ImportContext, JsonRecord } from "./context";

export function importExpense(ctx: ImportContext, raw: JsonRecord) {
  const expenseSourceId = sourceId(raw);
  const amount = money(raw.amount);

  ctx.sqlite
    .prepare(
      `INSERT INTO expenses (
        source_id, accounting_systemid, account_source_id, account_name, client_source_id,
        project_source_id, category_source_id, invoice_source_id, staff_source_id,
        profile_source_id, transaction_source_id, external_invoice_source_id, external_system_id,
        external_account_source_id, converse_project_source_id, modern_project_source_id,
        background_job_source_id, vendor, notes, currency_code, amount, date, bank_name,
        status, markup_percent, compounded_tax, from_bulk_import, billable, bill_matches_json,
        potential_bill_payment, version, has_receipt, include_receipt,
        is_cogs, is_duplicate, updated_at, visibility_state, raw_json
      ) VALUES (
        @sourceId, @accountingSystemId, @accountSourceId, @accountName, @clientSourceId,
        @projectSourceId, @categorySourceId, @invoiceSourceId, @staffSourceId,
        @profileSourceId, @transactionSourceId, @externalInvoiceSourceId, @externalSystemId,
        @externalAccountSourceId, @converseProjectSourceId, @modernProjectSourceId,
        @backgroundJobSourceId, @vendor, @notes, @currencyCode, @amount, @date, @bankName,
        @status, @markupPercent, @compoundedTax, @fromBulkImport, @billable, @billMatchesJson,
        @potentialBillPayment, @version, @hasReceipt, @includeReceipt,
        @isCogs, @isDuplicate, @updatedAt, @visibilityState, @rawJson
      )
      ON CONFLICT(source_id) DO UPDATE SET
        accounting_systemid = excluded.accounting_systemid,
        account_source_id = excluded.account_source_id,
        account_name = excluded.account_name,
        client_source_id = excluded.client_source_id,
        project_source_id = excluded.project_source_id,
        category_source_id = excluded.category_source_id,
        invoice_source_id = excluded.invoice_source_id,
        staff_source_id = excluded.staff_source_id,
        profile_source_id = excluded.profile_source_id,
        transaction_source_id = excluded.transaction_source_id,
        external_invoice_source_id = excluded.external_invoice_source_id,
        external_system_id = excluded.external_system_id,
        external_account_source_id = excluded.external_account_source_id,
        converse_project_source_id = excluded.converse_project_source_id,
        modern_project_source_id = excluded.modern_project_source_id,
        background_job_source_id = excluded.background_job_source_id,
        vendor = excluded.vendor,
        notes = excluded.notes,
        currency_code = excluded.currency_code,
        amount = excluded.amount,
        date = excluded.date,
        bank_name = excluded.bank_name,
        status = excluded.status,
        markup_percent = excluded.markup_percent,
        compounded_tax = excluded.compounded_tax,
        from_bulk_import = excluded.from_bulk_import,
        billable = excluded.billable,
        bill_matches_json = excluded.bill_matches_json,
        potential_bill_payment = excluded.potential_bill_payment,
        version = excluded.version,
        has_receipt = excluded.has_receipt,
        include_receipt = excluded.include_receipt,
        is_cogs = excluded.is_cogs,
        is_duplicate = excluded.is_duplicate,
        updated_at = excluded.updated_at,
        visibility_state = excluded.visibility_state,
        raw_json = excluded.raw_json`,
    )
    .run({
      sourceId: expenseSourceId,
      accountingSystemId: stringOrNull(raw.accounting_systemid),
      accountSourceId: stringOrNull(raw.accountid),
      accountName: stringOrNull(raw.account_name),
      clientSourceId: stringOrNull(raw.clientid),
      projectSourceId: stringOrNull(raw.projectid),
      categorySourceId: stringOrNull(raw.categoryid),
      invoiceSourceId: stringOrNull(raw.invoiceid),
      staffSourceId: stringOrNull(raw.staffid),
      profileSourceId: stringOrNull(raw.profileid),
      transactionSourceId: stringOrNull(raw.transactionid),
      externalInvoiceSourceId: stringOrNull(raw.ext_invoiceid),
      externalSystemId: stringOrNull(raw.ext_systemid),
      externalAccountSourceId: stringOrNull(raw.ext_accountid),
      converseProjectSourceId: stringOrNull(raw.converse_projectid),
      modernProjectSourceId: stringOrNull(raw.modern_projectid),
      backgroundJobSourceId: stringOrNull(raw.background_jobid),
      vendor: stringOrNull(raw.vendor),
      notes: stringOrNull(raw.notes),
      currencyCode: amount.code,
      amount: amount.amount,
      date: stringOrNull(raw.date),
      bankName: stringOrNull(raw.bank_name),
      status: numberOrNull(raw.status),
      markupPercent: stringOrNull(raw.markup_percent),
      compoundedTax: booleanToInteger(raw.compounded_tax),
      fromBulkImport: booleanToInteger(raw.from_bulk_import),
      billable: booleanToInteger(raw.billable),
      billMatchesJson: JSON.stringify(raw.bill_matches ?? null),
      potentialBillPayment: booleanToInteger(raw.potential_bill_payment),
      version: numberOrNull(raw.version),
      hasReceipt: booleanToInteger(raw.has_receipt),
      includeReceipt: booleanToInteger(raw.include_receipt),
      isCogs: booleanToInteger(raw.is_cogs),
      isDuplicate: booleanToInteger(raw.isduplicate),
      updatedAt: stringOrNull(raw.updated),
      visibilityState: numberOrNull(raw.vis_state),
      rawJson: JSON.stringify(raw),
    });

  if (isRecord(raw.category)) importExpenseCategory(ctx, raw.category);
  importExpenseTax(ctx, expenseSourceId, 1, raw.taxName1, raw.taxPercent1, raw.taxAmount1);
  importExpenseTax(ctx, expenseSourceId, 2, raw.taxName2, raw.taxPercent2, raw.taxAmount2);
  if (isRecord(raw.attachment)) importExpenseAttachment(ctx, expenseSourceId, raw.attachment);

  if (raw.bank_name || raw.transactionid) {
    const bankTxSourceId = stringOrNull(raw.transactionid) ?? `exp-tx-${expenseSourceId}`;
    const bankConnectionSourceId = ensureImportedBankConnection(
      ctx,
      stringOrNull(raw.bank_name),
      stringOrNull(raw.account_name),
      amount.code ?? ctx.identity.baseCurrency,
    );
    ctx.sqlite
      .prepare(
        `INSERT INTO bank_transactions (
          source_id, bank_connection_source_id, date, description, merchant,
          amount, currency_code, status, matched_expense_source_id, raw_json
        ) VALUES (
          @sourceId, @bankConnectionSourceId, @date, @description, @merchant,
          @amount, @currencyCode, @status, @matchedExpenseSourceId, @rawJson
        )
        ON CONFLICT(source_id) DO UPDATE SET
          bank_connection_source_id = excluded.bank_connection_source_id,
          date = excluded.date,
          description = excluded.description,
          merchant = excluded.merchant,
          amount = excluded.amount,
          currency_code = excluded.currency_code,
          status = excluded.status,
          matched_expense_source_id = excluded.matched_expense_source_id,
          raw_json = excluded.raw_json`,
      )
      .run({
        sourceId: bankTxSourceId,
        bankConnectionSourceId,
        date: stringOrNull(raw.date) ?? "",
        description: stringOrNull(raw.notes ?? raw.vendor) ?? "Bank Transaction",
        merchant: stringOrNull(raw.vendor),
        amount: amount.amount ?? "0.00",
        currencyCode: amount.code ?? ctx.identity.baseCurrency,
        status: "imported",
        matchedExpenseSourceId: expenseSourceId,
        rawJson: JSON.stringify({
          expenseSourceId,
          transactionid: raw.transactionid,
          bank_name: raw.bank_name,
          vendor: raw.vendor,
          notes: raw.notes,
          amount: raw.amount,
          date: raw.date,
          category_source_id: stringOrNull(raw.categoryid),
        }),
      });
  }
}

/**
 * Bank transactions imported from FreshBooks expenses are attached to a
 * connection derived from the expense's own bank/account name (one per
 * account). These connections are marked "imported": they are a record of
 * where the data came from, not a live bank link.
 */
function ensureImportedBankConnection(
  ctx: ImportContext,
  bankName: string | null,
  accountName: string | null,
  currencyCode: string | null,
): string {
  const slug = (value: string | null) =>
    (value ?? "")
      .toLowerCase()
      .replaceAll(/[^a-z0-9]+/g, "-")
      .replaceAll(/^-+|-+$/g, "");
  const key = [slug(bankName), slug(accountName)].filter(Boolean).join(":") || "unknown";
  const connectionSourceId = `freshbooks-import:${key}`;
  const displayName =
    [bankName, accountName].filter(Boolean).join(" — ") || "Imported bank account";

  ctx.sqlite
    .prepare(
      `INSERT INTO bank_connections (
        source_id, institution_name, account_name, account_mask, account_type,
        currency_code, balance, status, last_synced_at, raw_json
      ) VALUES (?, ?, ?, NULL, NULL, ?, NULL, 'imported', NULL, ?)
      ON CONFLICT(source_id) DO NOTHING`,
    )
    .run(
      connectionSourceId,
      bankName,
      displayName,
      currencyCode,
      JSON.stringify({
        provider: "freshbooks-import",
        bank_name: bankName,
        account_name: accountName,
      }),
    );
  return connectionSourceId;
}

export function importExpenseCategory(ctx: ImportContext, raw: JsonRecord) {
  const categorySourceId = sourceId(raw);

  ctx.sqlite
    .prepare(
      `INSERT INTO expense_categories (
        source_id, category, parent_source_id, created_at, updated_at, is_cogs,
        is_editable, transaction_posted, visibility_state, raw_json
      ) VALUES (
        @sourceId, @category, @parentSourceId, @createdAt, @updatedAt, @isCogs,
        @isEditable, @transactionPosted, @visibilityState, @rawJson
      )
      ON CONFLICT(source_id) DO UPDATE SET
        category = excluded.category,
        parent_source_id = excluded.parent_source_id,
        created_at = excluded.created_at,
        updated_at = excluded.updated_at,
        is_cogs = excluded.is_cogs,
        is_editable = excluded.is_editable,
        transaction_posted = excluded.transaction_posted,
        visibility_state = excluded.visibility_state,
        raw_json = excluded.raw_json`,
    )
    .run({
      sourceId: categorySourceId,
      category: stringOrNull(raw.category),
      parentSourceId: stringOrNull(raw.parentid),
      createdAt: stringOrNull(raw.created_at),
      updatedAt: stringOrNull(raw.updated_at),
      isCogs: booleanToInteger(raw.is_cogs),
      isEditable: booleanToInteger(raw.is_editable),
      transactionPosted: booleanToInteger(raw.transaction_posted),
      visibilityState: numberOrNull(raw.vis_state),
      rawJson: JSON.stringify(raw),
    });
}

function importExpenseTax(
  ctx: ImportContext,
  expenseSourceId: string,
  slot: number,
  taxName: unknown,
  taxPercent: unknown,
  taxAmountValue: unknown,
) {
  if (taxName === null && taxPercent === null && taxAmountValue === null) return;
  const taxAmount = money(taxAmountValue);

  ctx.sqlite
    .prepare("DELETE FROM expense_taxes WHERE expense_source_id = ? AND slot = ?")
    .run(expenseSourceId, slot);
  ctx.sqlite
    .prepare(
      `INSERT INTO expense_taxes (
        expense_source_id, slot, tax_name, tax_percent, tax_amount, currency_code
      ) VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(
      expenseSourceId,
      slot,
      stringOrNull(taxName),
      stringOrNull(taxPercent),
      taxAmount.amount,
      taxAmount.code,
    );
}

function importExpenseAttachment(ctx: ImportContext, expenseSourceId: string, raw: JsonRecord) {
  // Same id download-freshbooks-files.ts uses for the blob and its manifest entry.
  const attachmentId = raw.id ?? raw.attachmentid;
  const attachmentSourceId =
    attachmentId != null && attachmentId !== "" ? String(attachmentId) : sourceId(raw);
  const jwt = stringOrNull(raw.jwt);
  const decoded = decodeJwtPayload(jwt);
  const fileSourceId = `expense-attachment:${attachmentSourceId}`;
  const downloaded =
    ctx.downloadedFiles?.[fileSourceId] ?? ctx.downloadedFiles?.[attachmentSourceId];
  const hasDownloadedFile = Boolean(
    downloaded?.localPath && (ctx.hasStoredFile?.(downloaded) ?? true),
  );

  ctx.sqlite
    .prepare(
      `INSERT INTO files (
        source_id, original_filename, media_type, byte_length, sha256, local_path,
        storage_status, source_jwt, source_bucket, source_key, source_filename,
        downloaded_at, raw_json
      ) VALUES (
        @sourceId, @originalFilename, @mediaType, @byteLength, @sha256, @localPath,
        @storageStatus, @sourceJwt, @sourceBucket, @sourceKey, @sourceFilename,
        @downloadedAt, @rawJson
      )
      ON CONFLICT(source_id) DO UPDATE SET
        original_filename = excluded.original_filename,
        media_type = excluded.media_type,
        byte_length = excluded.byte_length,
        sha256 = COALESCE(excluded.sha256, files.sha256),
        local_path = COALESCE(excluded.local_path, files.local_path),
        storage_status = CASE
          WHEN excluded.storage_status = 'downloaded' THEN 'downloaded'
          ELSE files.storage_status
        END,
        source_jwt = excluded.source_jwt,
        source_bucket = excluded.source_bucket,
        source_key = excluded.source_key,
        source_filename = excluded.source_filename,
        downloaded_at = COALESCE(excluded.downloaded_at, files.downloaded_at),
        raw_json = excluded.raw_json`,
    )
    .run({
      sourceId: fileSourceId,
      originalFilename: stringOrNull(decoded?.original_filename ?? downloaded?.originalFilename),
      mediaType: stringOrNull(raw.media_type ?? decoded?.media_type ?? downloaded?.mediaType),
      byteLength: downloaded?.byteLength ?? numberOrNull(decoded?.length),
      sha256: hasDownloadedFile ? (downloaded?.sha256 ?? null) : null,
      localPath: hasDownloadedFile ? (downloaded?.localPath ?? null) : null,
      storageStatus: hasDownloadedFile ? "downloaded" : "metadata_only",
      sourceJwt: jwt,
      sourceBucket: stringOrNull(decoded?.bucket),
      sourceKey: stringOrNull(decoded?.key),
      sourceFilename: stringOrNull(decoded?.filename),
      downloadedAt: hasDownloadedFile ? (downloaded?.downloadedAt ?? null) : null,
      rawJson: JSON.stringify({ attachment: raw, decoded, downloaded: downloaded ?? null }),
    });

  ctx.sqlite
    .prepare(
      `INSERT INTO expense_attachments (
        source_id, expense_source_id, file_source_id, media_type, jwt, raw_json
      ) VALUES (
        @sourceId, @expenseSourceId, @fileSourceId, @mediaType, @jwt, @rawJson
      )
      ON CONFLICT(source_id) DO UPDATE SET
        expense_source_id = excluded.expense_source_id,
        file_source_id = excluded.file_source_id,
        media_type = excluded.media_type,
        jwt = excluded.jwt,
        raw_json = excluded.raw_json`,
    )
    .run({
      sourceId: attachmentSourceId,
      expenseSourceId,
      fileSourceId,
      mediaType: stringOrNull(raw.media_type),
      jwt,
      rawJson: JSON.stringify(raw),
    });

  ctx.sqlite
    .prepare(
      "DELETE FROM file_links WHERE file_source_id = ? AND entity_type = ? AND entity_source_id = ?",
    )
    .run(fileSourceId, "expense", expenseSourceId);
  ctx.sqlite
    .prepare(
      `INSERT INTO file_links (file_source_id, entity_type, entity_source_id, relation)
       VALUES (?, ?, ?, ?)`,
    )
    .run(fileSourceId, "expense", expenseSourceId, "receipt");
}
