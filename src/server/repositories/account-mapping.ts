/**
 * Which account in the chart each posting goes to.
 *
 *  - Every posting has a *role* (cash, accounts receivable, sales tax, expenses, ...). The default
 *    account for a role is the first account in the chart, in the order the accounts were added,
 *    whose type and name fit the role ("Sales Taxes Payable" for sales tax). With no such account a
 *    built-in default is used, so the books are complete on a fresh install with no chart at all.
 *    When several accounts fit a role the choice is ambiguous: `accountRoleSummary` reports it and
 *    the Chart of Accounts page warns about it.
 *  - An expense category can name its own expense account and a tax its own liability account
 *    (FreshBooks maps each expense category to an account in the chart in the same way). Those
 *    mappings win over the role default; with none (or one pointing at an account that no longer
 *    exists) the role default is used, so books keep posting where they did until a mapping is set.
 *  - A tax is recoverable (tax paid on expenses is claimed back, so it posts to the tax account and
 *    is left out of the expense cost) or not (it is part of the cost). Each tax can say which; a tax
 *    that doesn't follows the business-wide setting.
 *
 * Bills and anything else that posts tax should use `AccountMapper.tax(name)` and
 * `TaxRules.recoverable(name)` from here, so every posting maps the same way.
 */
import { asc } from "drizzle-orm";
import type { DatabaseClient } from "../../db/client";
import { journalEntryAccounts, taxes } from "../../db/schema";

export type AccountType = "asset" | "liability" | "equity" | "income" | "expense";

export type Role =
  | "cash"
  | "ar"
  | "ap"
  | "salesTax"
  | "clientCredit"
  | "revenue"
  | "otherIncome"
  | "expense"
  | "cogs"
  | "equity"
  | "loan";

export type RoleAccount = {
  accountSourceId: string | null;
  accountName: string;
  accountNumber: string;
  accountType: AccountType;
};

/** What each role is called on screen (Chart of Accounts warnings). */
export const ROLE_LABELS: Record<Role, string> = {
  cash: "Cash (payments, expenses)",
  ar: "Accounts Receivable",
  ap: "Accounts Payable",
  salesTax: "Sales tax",
  clientCredit: "Client credits",
  revenue: "Sales (invoices)",
  otherIncome: "Other income",
  expense: "Expenses",
  cogs: "Cost of goods sold",
  equity: "Owner's equity",
  loan: "Loans",
};

export const DEFAULT_ROLE_ACCOUNTS: Record<Role, RoleAccount> = {
  cash: { accountSourceId: null, accountName: "Cash", accountNumber: "1000", accountType: "asset" },
  ar: {
    accountSourceId: null,
    accountName: "Accounts Receivable",
    accountNumber: "1200",
    accountType: "asset",
  },
  ap: {
    accountSourceId: null,
    accountName: "Accounts Payable",
    accountNumber: "2000",
    accountType: "liability",
  },
  salesTax: {
    accountSourceId: null,
    accountName: "Sales Taxes Payable",
    accountNumber: "2200",
    accountType: "liability",
  },
  clientCredit: {
    accountSourceId: null,
    accountName: "Client Credits",
    accountNumber: "2300",
    accountType: "liability",
  },
  revenue: {
    accountSourceId: null,
    accountName: "Sales",
    accountNumber: "4000",
    accountType: "income",
  },
  otherIncome: {
    accountSourceId: null,
    accountName: "Other Income",
    accountNumber: "4900",
    accountType: "income",
  },
  cogs: {
    accountSourceId: null,
    accountName: "Cost of Goods Sold",
    accountNumber: "5000",
    accountType: "expense",
  },
  expense: {
    accountSourceId: null,
    accountName: "Expenses",
    accountNumber: "6000",
    accountType: "expense",
  },
  equity: {
    accountSourceId: null,
    accountName: "Owner's Equity",
    accountNumber: "3000",
    accountType: "equity",
  },
  loan: {
    accountSourceId: null,
    accountName: "Loans Payable",
    accountNumber: "2500",
    accountType: "liability",
  },
};

/** Normalise the many spellings an account type can have ("Assets", "Revenue", "COGS", ...). */
export function normalizeAccountType(raw: string | null | undefined): AccountType | null {
  const t = (raw ?? "").trim().toLowerCase();
  if (!t) return null;
  if (t.startsWith("asset")) return "asset";
  if (t.startsWith("liabilit")) return "liability";
  if (t.startsWith("equity")) return "equity";
  if (t.startsWith("income") || t.startsWith("revenue") || t.startsWith("sales")) return "income";
  if (t.startsWith("expense") || t.includes("cost of goods") || t === "cogs") return "expense";
  return null;
}

export const ROLE_MATCHERS: Record<Role, { type: AccountType; name: RegExp; exclude?: RegExp }> = {
  cash: { type: "asset", name: /\b(cash|bank|checking|chequing)\b/i },
  ar: { type: "asset", name: /receivable/i },
  ap: { type: "liability", name: /accounts payable|^payable/i, exclude: /tax/i },
  salesTax: { type: "liability", name: /tax/i },
  clientCredit: { type: "liability", name: /credit|deposit|unearned|prepaid/i },
  revenue: { type: "income", name: /sales|revenue|income/i, exclude: /other/i },
  otherIncome: { type: "income", name: /other/i },
  cogs: { type: "expense", name: /cost of goods|cogs/i },
  expense: { type: "expense", name: /expense/i, exclude: /cost of goods|cogs/i },
  equity: { type: "equity", name: /owner|equity|capital/i, exclude: /retained/i },
  loan: { type: "liability", name: /loan/i },
};

export type ChartAccount = {
  sourceId: string;
  name: string;
  number: string;
  type: AccountType | null;
};

/** The chart of accounts in the order the accounts were added (the order role defaults use). */
export function loadChart(db: DatabaseClient): ChartAccount[] {
  return db
    .select()
    .from(journalEntryAccounts)
    .orderBy(asc(journalEntryAccounts.id))
    .all()
    .map((a) => ({
      sourceId: a.sourceId,
      name: (a.accountName || a.name || "").trim(),
      number: (a.accountNumber || "").trim(),
      type: normalizeAccountType(a.accountType),
    }));
}

const fitsRole = (a: ChartAccount, role: Role): boolean => {
  const m = ROLE_MATCHERS[role];
  return a.type === m.type && m.name.test(a.name) && !(m.exclude && m.exclude.test(a.name));
};

const toRoleAccount = (a: ChartAccount, type: AccountType, fallback: RoleAccount): RoleAccount => ({
  accountSourceId: a.sourceId,
  accountName: a.name || fallback.accountName,
  accountNumber: a.number || fallback.accountNumber,
  accountType: type,
});

const ROLES = Object.keys(ROLE_MATCHERS) as Role[];

/** The default account for every role: the first fitting account in the chart, else the built-in one. */
export function resolveRoleAccounts(
  chart: ChartAccount[] | DatabaseClient,
): Record<Role, RoleAccount> {
  const accounts = Array.isArray(chart) ? chart : loadChart(chart);
  const resolved = { ...DEFAULT_ROLE_ACCOUNTS };
  for (const role of ROLES) {
    const hit = accounts.find((a) => fitsRole(a, role));
    if (hit)
      resolved[role] = toRoleAccount(hit, ROLE_MATCHERS[role].type, DEFAULT_ROLE_ACCOUNTS[role]);
  }
  return resolved;
}

export type AccountRoleSummary = {
  role: Role;
  label: string;
  /** Every account that fits the role, in chart order; the first is the default. */
  candidates: Array<{ sourceId: string; name: string; number: string }>;
  /** More than one account fits: postings go to the first unless a mapping says otherwise. */
  ambiguous: boolean;
};

/** For each role, the accounts that could receive its postings (for the Chart of Accounts warning). */
export function accountRoleSummary(db: DatabaseClient): AccountRoleSummary[] {
  const chart = loadChart(db);
  return ROLES.map((role) => {
    const candidates = chart
      .filter((a) => fitsRole(a, role))
      .map(({ sourceId, name, number }) => ({ sourceId, name, number }));
    return { role, label: ROLE_LABELS[role], candidates, ambiguous: candidates.length > 1 };
  });
}

const taxKey = (name: string | null | undefined) => (name ?? "").trim().toLowerCase();

export type TaxRule = {
  /** The configured tax this name refers to, if any. */
  taxSourceId: string | null;
  /** Liability account mapped to the tax, or null for the Sales tax role default. */
  accountSourceId: string | null;
  /** Tax paid on expenses is claimed back (true) or part of the expense cost (false). */
  recoverable: boolean;
};

export type TaxRules = {
  /** The rule for a tax by its name as recorded on a document (case and spaces ignored). */
  forName(name: string | null | undefined): TaxRule;
  recoverable(name: string | null | undefined): boolean;
};

/**
 * The account and recoverability of each tax. Documents record taxes by name; a name that matches
 * no configured tax (or a tax with no setting) is recoverable when the business-wide setting says
 * so. With two taxes of the same name, the first one added wins.
 */
export function loadTaxRules(db: DatabaseClient, recoverableByDefault: boolean): TaxRules {
  const byName = new Map<string, TaxRule>();
  for (const t of db.select().from(taxes).orderBy(asc(taxes.id)).all()) {
    const key = taxKey(t.name);
    if (!key || byName.has(key)) continue;
    byName.set(key, {
      taxSourceId: t.sourceId,
      accountSourceId: t.accountSourceId || null,
      recoverable:
        t.recoverable === null || t.recoverable === undefined
          ? recoverableByDefault
          : Boolean(t.recoverable),
    });
  }
  const fallback: TaxRule = {
    taxSourceId: null,
    accountSourceId: null,
    recoverable: recoverableByDefault,
  };
  const forName = (name: string | null | undefined) => byName.get(taxKey(name)) ?? fallback;
  return { forName, recoverable: (name) => forName(name).recoverable };
}

/** Resolves the account for a role, an expense category or a tax. */
export type AccountMapper = {
  role(role: Role): RoleAccount;
  /** The account an expense in this category posts its cost to. */
  expense(
    category: { accountSourceId?: string | null; isCogs?: boolean | null } | undefined,
    isCogs: boolean,
  ): RoleAccount;
  /** The liability account a tax posts to. */
  tax(name: string | null | undefined): RoleAccount;
};

export function createAccountMapper(db: DatabaseClient, rules: TaxRules): AccountMapper {
  const chart = loadChart(db);
  const roles = resolveRoleAccounts(chart);
  const byId = new Map(chart.map((a) => [a.sourceId, a]));
  /** A mapped account, if it still exists and has the expected type. */
  const mapped = (sourceId: string | null | undefined, type: AccountType, role: Role) => {
    const a = sourceId ? byId.get(sourceId) : undefined;
    return a && a.type === type ? toRoleAccount(a, type, roles[role]) : null;
  };
  return {
    role: (role) => roles[role],
    expense(category, isCogs) {
      const role: Role = isCogs ? "cogs" : "expense";
      // An expense marked COGS on its own, in a category that isn't, goes to COGS.
      if (isCogs && !category?.isCogs) return roles.cogs;
      return mapped(category?.accountSourceId, "expense", role) ?? roles[role];
    },
    tax(name) {
      return mapped(rules.forName(name).accountSourceId, "liability", "salesTax") ?? roles.salesTax;
    },
  };
}

/**
 * For a NEW expense category or tax: the account of the given type whose name is exactly the same
 * (case and surrounding spaces ignored), or null. With two such accounts the first one added wins.
 * Only used when the category or tax is created without a mapping, so existing ones never move.
 */
export function sameNameAccount(
  db: DatabaseClient,
  name: string | null | undefined,
  type: AccountType,
): string | null {
  const key = (name ?? "").trim().toLowerCase();
  if (!key) return null;
  return (
    loadChart(db).find((a) => a.type === type && a.name.toLowerCase() === key)?.sourceId ?? null
  );
}

/**
 * Checks a mapping sent to the API: null/"" clears it, otherwise it must name an account of the
 * given type. Returns the value to store, or throws a message for a 400.
 */
export function checkedAccountMapping(
  db: DatabaseClient,
  value: unknown,
  type: AccountType,
): string | null {
  if (value === null || value === undefined || value === "") return null;
  const id = String(value).trim();
  const account = loadChart(db).find((a) => a.sourceId === id);
  if (!account) throw new Error(`No account with id ${id} in the chart of accounts`);
  if (account.type !== type)
    throw new Error(
      `"${account.name || id}" is not ${type === "expense" ? "an" : "a"} ${type} account`,
    );
  return id;
}
