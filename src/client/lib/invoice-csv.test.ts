import { describe, expect, it } from "vite-plus/test";
import type { ClientRow } from "./api";
import { readImport } from "../../shared/csv-import-test-utils";
import type { CsvAnswers } from "../../shared/csv-import";
import {
  guessInvoiceColumns,
  importedInvoiceBody,
  INVOICE_CSV_FIELDS,
  newClientKey,
  planInvoiceImport,
} from "./invoice-csv";
import type { InvoiceImportOptions } from "./invoice-csv";

const client = (sourceId: string, fields: Partial<ClientRow> = {}) =>
  ({
    sourceId,
    organization: null,
    firstName: null,
    lastName: null,
    email: null,
    visibilityState: 0,
    ...fields,
  }) as ClientRow;

const read = (csv: string, answers?: Partial<CsvAnswers>) =>
  readImport(csv, INVOICE_CSV_FIELDS, answers, { guess: guessInvoiceColumns, groupBy: "number" });
const plan = (
  csv: string,
  opts: Partial<InvoiceImportOptions> = {},
  answers?: Partial<CsvAnswers>,
) => {
  const { rows, ...file } = read(csv, answers);
  return planInvoiceImport(rows, {
    ...file,
    clients: [],
    usedNumbers: new Map(),
    ...opts,
  });
};
const HEAD =
  "Invoice Number,Invoice Date,Customer,Item,Quantity,Rate,Amount,Tax Name,Tax Rate,Total";

describe("currency and amounts", () => {
  const one = (amount: string, answers: Partial<CsvAnswers> = {}) =>
    plan(
      `Invoice Number;Invoice Date;Customer;Amount\nA-2;2026-06-01;Fir Plum;${amount}`,
      {},
      answers,
    )[0];

  it("reads 1.250 as the chosen format says, never as a guess", () => {
    expect(one("1.250", { amountFormat: "123.456,00" }).total).toBe("1250.00");
    expect(one("1.250", { amountFormat: "123,456.00" }).total).toBe("1.25");
    expect(one("1250.50", { amountFormat: "123.456,00" }).problem).toBe('Invalid amount "1250.50"');
  });

  it("takes the currency from the person or the file, never from the business", () => {
    expect(one("10", { currency: "EUR" })).toMatchObject({ currency: "EUR", problem: undefined });
    expect(one("10", { currency: "" }).problem).toBe("Missing currency");
    const named = plan(
      "Invoice Number,Invoice Date,Customer,Amount,Currency\nA-2,2026-06-01,Fir Plum,10,cad\nA-3,2026-06-01,Fir Plum,10,",
      {},
      { currency: "" },
    );
    expect(named.map((i) => i.currency)).toEqual(["CAD", ""]);
    expect(named[1].problem).toBe("Missing currency");
  });
});

describe("columns", () => {
  const guess = (header: string) => read(`${header}\n${header.replaceAll(/[^,]+/g, "x")}`).columns;

  it("reads QuickBooks' headers", () => {
    expect(
      guess(
        "*InvoiceNo,*Customer,*InvoiceDate,*DueDate,Terms,Location,Memo,Item(Product/Service),ItemDescription,ItemQuantity,ItemRate,*ItemAmount",
      ),
    ).toMatchObject({
      number: "*InvoiceNo",
      client: "*Customer",
      issueDate: "*InvoiceDate",
      dueDate: "*DueDate",
      item: "Item(Product/Service)",
      description: "ItemDescription",
      quantity: "ItemQuantity",
      rate: "ItemRate",
      amount: "*ItemAmount",
      notes: "Memo",
    });
  });

  it("reads Harvest's and Invoice Ninja's headers", () => {
    expect(
      guess(
        "Invoice ID,Client,Item Type,Item Description,Item Quantity,Item Unit Price,Item Amount,Item Discount,Currency",
      ),
    ).toMatchObject({
      number: "Invoice ID",
      client: "Client",
      item: "Item Type",
      description: "Item Description",
      rate: "Item Unit Price",
      amount: "Item Amount",
      currency: "Currency",
    });
    expect(
      guess(
        "Client Name,Contact Email,Invoice Invoice Number,Invoice Amount,Invoice Date,Invoice Due Date,Invoice Public Notes,Item Quantity,Item Cost,Item Product,Item Notes,Item Tax Name 1,Item Tax Rate 1,Item Line Total",
      ),
    ).toMatchObject({
      number: "Invoice Invoice Number",
      email: "Contact Email",
      issueDate: "Invoice Date",
      dueDate: "Invoice Due Date",
      item: "Item Product",
      description: "Item Notes",
      quantity: "Item Quantity",
      rate: "Item Cost",
      amount: "Item Line Total",
      taxName: "Item Tax Name 1",
      taxPercent: "Item Tax Rate 1",
      total: "Invoice Amount",
      notes: "Invoice Public Notes",
    });
  });

  it("takes a lone total as the amount, but not when an invoice has several rows", () => {
    const columns = (csv: string) => read(csv).columns;
    expect(columns("Invoice No,Client,Total\n1,Acme,10\n2,Acme,20\n")).toMatchObject({
      amount: "Total",
      total: "Total",
    });
    expect(columns("Invoice No,Client,Total\n1,Acme,30\n1,Acme,30\n")).toMatchObject({
      amount: "",
      total: "Total",
    });
  });
});

describe("rows to invoices", () => {
  it("puts rows with one number on one invoice, wherever they are, and rows without one on their own", () => {
    const p = plan(
      `${HEAD}\nA-1,2025-03-01,Acme Inc.,Design,2,50,100,GST,5%,\n,2025-03-05,Globex,Loose,1,10,10,,,\nA-2,2025-03-02,Globex,Hosting,1,20,20,,,\nA-1,,,Travel,1,30,30,,,\n`,
    );
    expect(p.map((i) => [i.line, i.number, i.lines.length, i.total])).toEqual([
      [2, "A-1", 2, "135.00"],
      [3, "", 1, "10.00"],
      [4, "A-2", 1, "20.00"],
    ]);
    expect(p[0].lines[0]).toEqual({
      name: "Design",
      description: "",
      qty: 2,
      unitCost: 50,
      taxName1: "GST",
      taxPercent1: 5,
    });
    expect(p.some((i) => i.problem || i.differs)).toBe(false);
  });

  it("refuses an invoice whose rows disagree, a void one and one without an issue date", () => {
    const p = plan(
      "Invoice Number,Invoice Date,Customer,Amount,Invoice Status\n1,2025-03-01,Acme,10,Sent\n1,2025-03-01,Globex,10,Sent\n2,2025-03-01,Acme,10,Void\n3,,Acme,10,Sent\n,,Acme,10,\n",
    );
    expect(p.map((i) => i.problem)).toEqual([
      "Its rows have different clients: Acme, Globex",
      'Marked "Void" in the file',
      "Missing issue date",
      // A draft without one would get today's.
      "Missing issue date",
    ]);
  });

  it("names the file's line after a multi-line cell", () => {
    const p = plan(
      'client,date,description,amount\nAcme,2025-03-01,"one\ntwo",5\nAcme,2025-03-01,x,abc\n',
    );
    expect(p.map((i) => [i.line, i.problem])).toEqual([
      [2, undefined],
      [4, 'Invalid amount "abc"'],
    ]);
  });

  it("refuses to combine lines for different clients identified by email", () => {
    const [invoice] = plan(
      "Invoice No,Date,Email,Amount\n1,2025-01-01,a@example.com,10\n1,,b@example.com,20",
    );
    expect(invoice.problem).toContain("different client emails");
  });

  it("skips a used number and refuses locked books", () => {
    const acme = {
      clientSourceId: "1",
      createDate: "2025-03-01",
      amount: "1.00",
      currencyCode: "USD",
    };
    const opts = { clients: [client("1", { organization: "Acme" })] };
    const p = plan(`${HEAD}\nA-1,2025-03-01,Acme,x,1,1,1,,,\nA-2,2025-03-31,Acme,x,1,1,1,,,\n`, {
      ...opts,
      usedNumbers: new Map([["A-1", acme]]),
      lockDate: "2025-03-31",
    });
    // The number of another invoice isn't this one being there already.
    for (const other of [
      { ...acme, clientSourceId: "2" },
      { ...acme, createDate: "2025-02-01" },
      { ...acme, amount: "9.00" },
      { ...acme, currencyCode: "EUR" },
    ])
      expect(
        plan(`${HEAD}\nA-1,2025-03-01,Acme,x,1,1,1,,,\n`, {
          ...opts,
          usedNumbers: new Map([["A-1", other]]),
        })[0],
      ).toMatchObject({
        exists: false,
        problem: expect.stringMatching(/an invoice with this number/),
      });
    expect(p[0].exists).toBe(true);
    // The app that made the file rounded the tax down: the invoice kept that total.
    const rounded = `${HEAD}\nA-1,2025-03-01,Acme,x,1,10.05,10.05,Tax,10,11.05\n`;
    const [r] = plan(rounded, {
      ...opts,
      usedNumbers: new Map([["A-1", { ...acme, amount: "11.05" }]]),
    });
    expect(r).toMatchObject({ total: "11.06", exists: true, problem: undefined });
    // Two invoices with one number, in two months: the first one's total doesn't make both of them known.
    const [two] = plan(
      `${HEAD}\nA-1,2025-03-01,Acme,x,1,1,1,,,1\nA-1,2025-04-01,Acme,x,1,5,5,,,5\n`,
      { ...opts, usedNumbers: new Map([["A-1", acme]]) },
    );
    expect(two).toMatchObject({ exists: false, problem: expect.stringMatching(/issue dates/) });
    expect(p[1].exists).toBe(false);
    expect(p[1].problem).toMatch(/locked through 2025-03-31/);
  });
});

it("reads dates in the chosen order, and no others", () => {
  const csv =
    "Invoice Number,Invoice Date,Due Date,Customer,Amount\n1,3/4/2025,05/06/2025,Acme,1\n";
  expect(plan(csv, {}, { dateFormat: "dd/mm/yyyy" })[0]).toMatchObject({
    issueDate: "2025-04-03",
    dueDate: "2025-06-05",
  });
  expect(plan(csv, {}, { dateFormat: "mm/dd/yyyy" })[0].issueDate).toBe("2025-03-04");
  expect(plan(csv)[0].problem).toMatch(/"3\/4\/2025" \(read as yyyy-mm-dd\)/);
  expect(plan(csv.replace("3/4/2025", "2025-02-30"))[0].problem).toMatch(/Invalid issue date/);
});

describe("money", () => {
  const one = (csv: string, opts?: Partial<InvoiceImportOptions>) => plan(csv, opts)[0];

  it("compares the file's total with the shared math", () => {
    expect(one("Invoice No,Date,Client,Total,Tax Rate\n1,2025-01-01,Acme,110,10").differs).toBe(
      "The file's total is 110, BosBooks works out 121.00",
    );
    expect(one(`${HEAD}\n1,2025-01-01,Acme,x,3,33.33,99.99,HST,13,112.99\n`).differs).toBe(
      undefined,
    );
    expect(one(`${HEAD}\n1,2025-01-01,Acme,x,3,33.33,99.99,HST,13,113.00\n`).differs).toBe(
      "The file's total is 113.00, BosBooks works out 112.99",
    );
  });

  it("keeps currencies with 0 and 3 decimals exact", () => {
    const head = "Invoice Number,Invoice Date,Customer,Quantity,Rate,Tax Rate,Total,Currency";
    expect(one(`${head}\n1,2025-01-01,Acme,1,1234,18,1456,UGX\n`)).toMatchObject({
      total: "1456.00",
      differs: undefined,
    });
    expect(one(`${head}\n1,2025-01-01,Acme,1.25,10.100,,12.625,KWD\n`)).toMatchObject({
      total: "12.625",
      differs: undefined,
    });
  });

  it("rounds an amount once, so 12.495 yen is ¥12", () => {
    const head = "Invoice Number,Invoice Date,Customer,Amount,Currency";
    expect(one(`${head}\n1,2025-01-01,Acme,12.495,JPY\n`).total).toBe("12.00");
  });

  it("works a rate out of quantity and amount only when it gives the amount exactly", () => {
    const head = "Invoice Number,Invoice Date,Customer,Quantity,Amount";
    expect(one(`${head}\n1,2025-01-01,Acme,4,10\n`).lines[0]).toMatchObject({
      qty: 4,
      unitCost: 2.5,
    });
    expect(one(`${head}\n1,2025-01-01,Acme,30000,10\n`)).toMatchObject({
      lines: [{ qty: 1, unitCost: 10 }],
      total: "10.00",
    });
  });

  it("compares the file's tax with the one its percent gives", () => {
    const differs = (rows: string) =>
      one(`Invoice No,Date,Client,Rate,Tax Name,Tax Rate,Tax Amount\n${rows}`).differs;
    expect(differs("1,2025-01-01,Acme,100,GST,10,10")).toBe(undefined);
    // Each line's own, or the invoice's on every line.
    expect(differs("1,2025-01-01,Acme,100,GST,10,10\n1,,,20,GST,10,2")).toBe(undefined);
    expect(differs("1,2025-01-01,Acme,100,GST,10,12\n1,,,20,GST,10,12")).toBe(undefined);
    expect(differs("1,2025-01-01,Acme,100,GST,10,7.5")).toContain("The file's tax is 7.5, ");
    expect(differs("1,2025-01-01,Acme,100,GST,10,10\n1,,,20,,,2")).toContain(
      "The file's tax is 10 + 2, ",
    );
    // A dash for an invoice without tax doesn't hide the others'.
    expect(differs("1,2025-01-01,Acme,100,GST,10,7.5\n2,2025-01-01,Acme,50,,,-")).toContain(
      "The file's tax is 7.5, ",
    );
    // Whatever the column is called; a line's own is never the whole invoice's.
    const named = (header: string, tax: string) =>
      one(
        `Invoice No,Date,Client,Rate,Tax Rate,${header}\n1,2025-01-01,Acme,100,10,${tax}\n1,,,100,10,${tax}`,
      ).differs;
    for (const header of ["Invoice Tax", "Total Tax", "Tax Total"]) {
      expect(named(header, "20"), header).toBe(undefined);
      expect(named(header, "5"), header).toContain("The file's tax is 5 + 5, ");
    }
    for (const header of ["Line Tax Amount", "Item Tax Amount 1"]) {
      expect(named(header, "10"), header).toBe(undefined);
      expect(named(header, "20"), header).toContain("The file's tax is 20 + 20, ");
    }
    // The invoice's own on both lines isn't added up: 10 is not 10 + 10.
    expect(named("Invoice Tax", "10")).toContain("The file's tax is 10 + 10, ");
    // A tax of 0 is a tax, and what can't be read is said.
    const says = (header: string, tax: string) =>
      one(`Invoice No,Date,Client,Rate,Tax Rate,${header}\n1,2025-01-01,Acme,100,20,${tax}`)
        .differs;
    expect(says("Tax Amount", "0.00")).toContain("The file's tax is 0.00, ");
    expect(says("Tax Amount", "'-25")).toContain("The file's tax is -25, ");
    expect(says("Tax Amount,Total Tax", "20,#VALUE!")).toBe(
      '"Total Tax" (#VALUE!) isn\'t imported',
    );
    expect(says("Tax Amount,Total Tax", "20,20 EUR")).toBe('"Total Tax" (20 EUR) isn\'t imported');
    // A second tax would be lost.
    expect(says("Tax Amount,Tax Amount 2", "20,5")).toBe('"Tax Amount 2" (5) isn\'t imported');
    expect(says("Tax Amount,Tax Amount", "20,5")).toBe('"Tax Amount (2)" (5) isn\'t imported');
    expect(says("Tax Amount,Tax Amount 2", "20,0")).toBe(undefined);
    // A column named Tax can hold the tax's name or its percent.
    expect(one("Client,Date,Amount,Tax\nAcme,2025-01-01,100,10%").differs).not.toContain("tax is");
  });

  it("says when a discount, a tax or an amount wouldn't come over, even if the total matches", () => {
    const head =
      "Invoice Number,Invoice Date,Customer,Quantity,Rate,Amount,Tax Name,Discount,Total";
    const differs = (row: string) => one(`${head}\n1,2025-01-01,Acme,${row}\n`).differs;
    expect(differs("1,10,10,,2.00,")).toBe('"Discount" (2.00) isn\'t imported');
    expect(differs("1,10,10,,0.00,")).toBe(undefined);
    expect(differs("1,10,10,GST,,")).toBe('The tax "GST" has no percent');
    expect(differs("2,10,18,,,")).toBe("2 × 10 isn't the amount, 18");
    expect(differs(",,,,,")).toBe("No amount");
    expect(differs("1,10,10,No tax,,10.00")).toBe(undefined);
    expect(differs("1,10,10,,2.00,10.00")).toContain("Discount");
    expect(differs("1,10,10,GST,,10.00")).toContain("no percent");
    expect(one("Client,Total,Tax Amount\nAcme,110,10").differs).toContain("The file's tax is 10,");
  });

  it("doesn't misread amounts: other formats, too many decimals, less than zero", () => {
    const problem = (amount: string) =>
      one(`Invoice Number,Invoice Date,Customer,Rate\n1,2025-01-01,Acme,"${amount}"\n`).problem;
    expect(problem("$1,234.50")).toBe(undefined);
    expect(problem("(100.00)")).toMatch(/less than zero/);
    expect(problem("12,50")).toBe('Invalid rate "12,50"');
    expect(problem("0.12345")).toMatch(/more than 4 decimals/);
    expect(problem("-5")).toMatch(/less than zero/);
    expect(problem("−5")).toMatch(/less than zero/);
    expect(problem("5.00-")).toMatch(/less than zero/);
  });
});

describe("clients", () => {
  const csv = (name: string, email = "") =>
    `Invoice Number,Invoice Date,Customer,Email,Amount\n1,2025-01-01,${name},${email},5\n`;

  it("matches by company, full name or email, archived ones too, an active one first", () => {
    const clients = [
      client("1", { organization: "Acme Inc.", visibilityState: 2, email: "old@example.com" }),
      client("2", { organization: "ACME INC.", email: "jane@example.com" }),
      client("3", { firstName: "Sam", lastName: "Lee", visibilityState: 2 }),
    ];
    const match = (name: string, email?: string) => plan(csv(name, email), { clients })[0].client;
    expect(match("acme inc.")?.sourceId).toBe("2");
    expect(match("acme inc.", "old@example.com")?.sourceId).toBe("1");
    expect(match("Sam Lee")?.sourceId).toBe("3");
    expect(match("", "JANE@example.com")?.sourceId).toBe("2");
    // Another company with the same address is another client.
    expect(match("Bluebird Books", "jane@example.com")).toBe(undefined);
    expect(match("Globex", "sam@example.com")).toBe(undefined);
  });

  it("counts the same client once across separate name and email lookup batches", () => {
    const c = client("1", { organization: "Acme", email: "office@example.com" });
    const [invoice] = plan(csv("Acme", c.email!), { clients: [c, { ...c }] });
    expect(invoice.problem).toBeUndefined();
    expect(invoice.client?.sourceId).toBe("1");
  });

  it("tells two clients with one name apart by email, else refuses", () => {
    const clients = [
      client("1", { organization: "Acme", email: "a@example.com" }),
      client("2", { organization: "Acme", email: "b@example.com" }),
    ];
    expect(plan(csv("Acme", "b@example.com"), { clients })[0].client?.sourceId).toBe("2");
    // Either way it says what to do about it.
    expect(plan(csv("Acme"), { clients })[0].problem).toBe(
      'More than one client matches "Acme": add the client\'s email to the file to say which',
    );
    expect(plan(csv("Acme", "c@example.com"), { clients })[0].problem).toMatch(
      /give each its own name or email/,
    );
  });

  it("asks when the client with that name has another email", () => {
    const clients = [client("1", { organization: "Acme", email: "a@example.com" })];
    const differs = (email: string) => plan(csv("Acme", email), { clients })[0].differs;
    expect(differs("b@example.com")).toContain("has the email a@example.com, not b@example.com");
    expect([differs("A@example.com"), differs("")]).toEqual([undefined, undefined]);
  });

  it("gives rows naming the same new client one key", () => {
    const p = plan("client,amount\nAcme,1\n acme ,2\n");
    expect(new Set(p.map(newClientKey)).size).toBe(1);
  });

  it("asks before it makes one client of a name with two emails", () => {
    const p = plan(
      "client,email,date,amount\nAcme,a@example.com,2025-01-01,1\nacme,A@example.com,2025-01-01,2\nAcme,b@example.com,2025-01-01,3\nAcme,,2025-01-01,4\n",
    );
    expect(p.map((i) => i.differs?.slice(0, 57))).toEqual([
      undefined,
      undefined,
      'Another invoice has "Acme" with the email a@example.com: ',
      undefined,
    ]);
  });
});

it("sends no reminders or late fee for a numbered invoice, and a draft for one without a number", () => {
  const [numbered, loose] = plan(`${HEAD}\nA-1,2025-03-01,Acme,x,1,1,1,,,\n,,Acme,x,1,1,1,,,\n`);
  expect(importedInvoiceBody(numbered, "9", "sent")).toMatchObject({
    clientSourceId: "9",
    invoiceNumber: "A-1",
    createDate: "2025-03-01",
    status: "sent",
    lateReminders: [],
    late_fee: null,
  });
  const body = importedInvoiceBody(loose, "9", "sent");
  expect(body.status).toBe("draft");
  expect(body).not.toHaveProperty("lateReminders");
  expect(body).not.toHaveProperty("invoiceNumber");
});
