import { and, eq } from "drizzle-orm";
import type { createDatabase } from "../../db/client";
import { businessSettings, businesses, memberships, permissions, users } from "../../db/schema";

export type AppDatabase = ReturnType<typeof createDatabase>["db"];

export type RoleName = "owner" | "admin" | "manager" | "accountant" | "employee" | "contractor";

export type ModuleKey =
  | "dashboard"
  | "clients"
  | "invoices"
  | "estimates"
  | "payments"
  | "expenses"
  | "bills"
  | "vendors"
  | "projects"
  | "timeTracking"
  | "accounting"
  | "reports"
  | "itemsAndServices"
  | "teamMembers"
  | "banking"
  | "apps"
  | "settings";

export type CapabilityKey =
  | "canManageMultipleBusinesses"
  | "canCreateBusiness"
  | "canInviteTeamMembers"
  | "canEditTeamRoles"
  | "canDeleteTeamMembers"
  | "canManageBilling"
  | "canManageBankConnections"
  | "canViewAllReports"
  | "canPostJournalEntries"
  | "canApproveTimeAndExpenses"
  | "canViewAllTimeEntries"
  | "canCreateInvoices"
  | "canDeleteRecords";

export interface RolePermissionSet {
  role: RoleName;
  label: string;
  level: number;
  description: string;
  modules: Record<ModuleKey, boolean>;
  capabilities: Record<CapabilityKey, boolean>;
}

export const ROLE_DEFINITIONS: Record<RoleName, RolePermissionSet> = {
  owner: {
    role: "owner",
    label: "Owner",
    level: 100,
    description:
      "Full administrative access to billing, businesses, bank connections, settings, team roles, reports, and all client records.",
    modules: {
      dashboard: true,
      clients: true,
      invoices: true,
      estimates: true,
      payments: true,
      expenses: true,
      bills: true,
      vendors: true,
      projects: true,
      timeTracking: true,
      accounting: true,
      reports: true,
      itemsAndServices: true,
      teamMembers: true,
      banking: true,
      apps: true,
      settings: true,
    },
    capabilities: {
      canManageMultipleBusinesses: true,
      canCreateBusiness: true,
      canInviteTeamMembers: true,
      canEditTeamRoles: true,
      canDeleteTeamMembers: true,
      canManageBilling: true,
      canManageBankConnections: true,
      canViewAllReports: true,
      canPostJournalEntries: true,
      canApproveTimeAndExpenses: true,
      canViewAllTimeEntries: true,
      canCreateInvoices: true,
      canDeleteRecords: true,
    },
  },
  admin: {
    role: "admin",
    label: "Admin",
    level: 80,
    description:
      "Business Partner / Admin access: can manage clients, invoices, estimates, payments, expenses, projects, time tracking, reports, banking, and non-owner team members.",
    modules: {
      dashboard: true,
      clients: true,
      invoices: true,
      estimates: true,
      payments: true,
      expenses: true,
      bills: true,
      vendors: true,
      projects: true,
      timeTracking: true,
      accounting: true,
      reports: true,
      itemsAndServices: true,
      teamMembers: true,
      banking: true,
      apps: true,
      settings: true,
    },
    capabilities: {
      canManageMultipleBusinesses: true,
      canCreateBusiness: false,
      canInviteTeamMembers: true,
      canEditTeamRoles: true,
      canDeleteTeamMembers: true,
      canManageBilling: false,
      canManageBankConnections: true,
      canViewAllReports: true,
      canPostJournalEntries: true,
      canApproveTimeAndExpenses: true,
      canViewAllTimeEntries: true,
      canCreateInvoices: true,
      canDeleteRecords: true,
    },
  },
  manager: {
    role: "manager",
    label: "Manager",
    level: 60,
    description:
      "Operations & Project Manager: can manage clients, invoices, estimates, projects, team time tracking, expenses, and operational reports.",
    modules: {
      dashboard: true,
      clients: true,
      invoices: true,
      estimates: true,
      payments: true,
      expenses: true,
      bills: true,
      vendors: true,
      projects: true,
      timeTracking: true,
      accounting: false,
      reports: true,
      itemsAndServices: true,
      teamMembers: true,
      banking: false,
      apps: false,
      settings: false,
    },
    capabilities: {
      canManageMultipleBusinesses: false,
      canCreateBusiness: false,
      canInviteTeamMembers: false,
      canEditTeamRoles: false,
      canDeleteTeamMembers: false,
      canManageBilling: false,
      canManageBankConnections: false,
      canViewAllReports: false,
      canPostJournalEntries: false,
      canApproveTimeAndExpenses: true,
      canViewAllTimeEntries: true,
      canCreateInvoices: true,
      canDeleteRecords: false,
    },
  },
  accountant: {
    role: "accountant",
    label: "Accountant",
    level: 50,
    description:
      "Access to Accounting, Journal Entries, Chart of Accounts, General Ledger, Trial Balance, Balance Sheet, Tax Reports, Expenses, Bills, Invoices, and Bank Reconciliation.",
    modules: {
      dashboard: true,
      clients: false,
      invoices: true,
      estimates: false,
      payments: true,
      expenses: true,
      bills: true,
      vendors: true,
      projects: false,
      timeTracking: false,
      accounting: true,
      reports: true,
      itemsAndServices: false,
      teamMembers: false,
      banking: true,
      apps: false,
      settings: false,
    },
    capabilities: {
      canManageMultipleBusinesses: false,
      canCreateBusiness: false,
      canInviteTeamMembers: false,
      canEditTeamRoles: false,
      canDeleteTeamMembers: false,
      canManageBilling: false,
      canManageBankConnections: true,
      canViewAllReports: true,
      canPostJournalEntries: true,
      canApproveTimeAndExpenses: false,
      canViewAllTimeEntries: false,
      canCreateInvoices: false,
      canDeleteRecords: false,
    },
  },
  employee: {
    role: "employee",
    label: "Employee",
    level: 30,
    description:
      "Standard team member: can track time, view and manage assigned projects, log expenses and upload receipts, and view assigned clients.",
    modules: {
      dashboard: false,
      clients: true,
      invoices: false,
      estimates: false,
      payments: false,
      expenses: true,
      bills: false,
      vendors: false,
      projects: true,
      timeTracking: true,
      accounting: false,
      reports: false,
      itemsAndServices: false,
      teamMembers: false,
      banking: false,
      apps: false,
      settings: false,
    },
    capabilities: {
      canManageMultipleBusinesses: false,
      canCreateBusiness: false,
      canInviteTeamMembers: false,
      canEditTeamRoles: false,
      canDeleteTeamMembers: false,
      canManageBilling: false,
      canManageBankConnections: false,
      canViewAllReports: false,
      canPostJournalEntries: false,
      canApproveTimeAndExpenses: false,
      canViewAllTimeEntries: false,
      canCreateInvoices: false,
      canDeleteRecords: false,
    },
  },
  contractor: {
    role: "contractor",
    label: "Contractor",
    level: 10,
    description:
      "External contractor / freelancer: can track time on assigned projects and view their own logged hours.",
    modules: {
      dashboard: false,
      clients: false,
      invoices: false,
      estimates: false,
      payments: false,
      expenses: false,
      bills: false,
      vendors: false,
      projects: true,
      timeTracking: true,
      accounting: false,
      reports: false,
      itemsAndServices: false,
      teamMembers: false,
      banking: false,
      apps: false,
      settings: false,
    },
    capabilities: {
      canManageMultipleBusinesses: false,
      canCreateBusiness: false,
      canInviteTeamMembers: false,
      canEditTeamRoles: false,
      canDeleteTeamMembers: false,
      canManageBilling: false,
      canManageBankConnections: false,
      canViewAllReports: false,
      canPostJournalEntries: false,
      canApproveTimeAndExpenses: false,
      canViewAllTimeEntries: false,
      canCreateInvoices: false,
      canDeleteRecords: false,
    },
  },
};

export const ALL_MODULE_KEYS: ModuleKey[] = [
  "dashboard",
  "clients",
  "invoices",
  "estimates",
  "payments",
  "expenses",
  "bills",
  "vendors",
  "projects",
  "timeTracking",
  "accounting",
  "reports",
  "itemsAndServices",
  "teamMembers",
  "banking",
  "apps",
  "settings",
];

export const ALL_CAPABILITY_KEYS: CapabilityKey[] = [
  "canManageMultipleBusinesses",
  "canCreateBusiness",
  "canInviteTeamMembers",
  "canEditTeamRoles",
  "canDeleteTeamMembers",
  "canManageBilling",
  "canManageBankConnections",
  "canViewAllReports",
  "canPostJournalEntries",
  "canApproveTimeAndExpenses",
  "canViewAllTimeEntries",
  "canCreateInvoices",
  "canDeleteRecords",
];

function isRecord(value: unknown): value is Record<string, any> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function normalizeRoleName(input: unknown): RoleName {
  const clean = String(input ?? "employee")
    .trim()
    .toLowerCase();
  if (clean === "owner" || clean === "business_owner" || clean === "admin_owner") return "owner";
  if (clean === "admin" || clean === "administrator" || clean === "partner" || clean === "business_partner")
    return "admin";
  if (clean === "manager" || clean === "project_manager") return "manager";
  if (clean === "accountant" || clean === "bookkeeper") return "accountant";
  if (clean === "contractor" || clean === "freelancer") return "contractor";
  return "employee";
}

/** Reads the session token from the `freshbos_session` cookie or an `Authorization: Bearer` header. */
export function parseSessionTokenFromHeaders(headers: {
  authorization?: string | undefined;
  cookie?: string | undefined;
}): string | null {
  if (headers.authorization) {
    const auth = headers.authorization.trim();
    if (auth.toLowerCase().startsWith("bearer ")) {
      const token = auth.slice(7).trim();
      if (token) return token;
    }
  }
  if (headers.cookie) {
    const match = headers.cookie.match(/(?:^|;\s*)freshbos_session=([^;]+)/);
    if (match?.[1]) {
      try {
        return decodeURIComponent(match[1].trim());
      } catch {
        return null;
      }
    }
  }
  return null;
}

export interface ResolvedPermissions {
  role: RoleName;
  roleLabel: string;
  level: number;
  description: string;
  modules: Record<ModuleKey, boolean>;
  capabilities: Record<CapabilityKey, boolean>;
  // Top-level convenience flags for backwards compatibility
  canManageMultipleBusinesses: boolean;
  canCreateBusiness: boolean;
  canInviteTeamMembers: boolean;
  canEditTeamRoles: boolean;
  canDeleteTeamMembers: boolean;
  canManageBilling: boolean;
  canManageBankConnections: boolean;
  canViewAllReports: boolean;
  canPostJournalEntries: boolean;
  canApproveTimeAndExpenses: boolean;
  canViewAllTimeEntries: boolean;
  canCreateInvoices: boolean;
  canDeleteRecords: boolean;
}

export type CustomPermissions = {
  modules?: Partial<Record<ModuleKey, boolean>>;
  capabilities?: Partial<Record<CapabilityKey, boolean>>;
};

/**
 * Normalises custom permission overrides to `{ modules, capabilities }` with boolean values only.
 * Anything else (notably `level`) is dropped: the level always comes from the role.
 * When `ceiling` is given, grants the editor does not hold themselves are dropped.
 */
export function sanitizeCustomPermissions(input: unknown, ceiling?: ResolvedPermissions | null): CustomPermissions | null {
  if (!isRecord(input)) return null;
  const modulesSrc = isRecord(input.modules) ? input.modules : input;
  const capsSrc = isRecord(input.capabilities) ? input.capabilities : input;
  const modules: Partial<Record<ModuleKey, boolean>> = {};
  const capabilities: Partial<Record<CapabilityKey, boolean>> = {};
  for (const k of ALL_MODULE_KEYS) {
    if (typeof modulesSrc[k] !== "boolean") continue;
    if (modulesSrc[k] && ceiling && !ceiling.modules[k]) continue;
    modules[k] = modulesSrc[k];
  }
  for (const k of ALL_CAPABILITY_KEYS) {
    if (typeof capsSrc[k] !== "boolean") continue;
    if (capsSrc[k] && ceiling && !ceiling.capabilities[k]) continue;
    capabilities[k] = capsSrc[k];
  }
  if (Object.keys(modules).length === 0 && Object.keys(capabilities).length === 0) return null;
  return { modules, capabilities };
}

export function resolveMemberPermissions(roleInput: unknown, customOverrides?: unknown): ResolvedPermissions {
  const role = normalizeRoleName(roleInput);
  const base = ROLE_DEFINITIONS[role];
  const modules: Record<ModuleKey, boolean> = { ...base.modules };
  const capabilities: Record<CapabilityKey, boolean> = { ...base.capabilities };

  const custom = sanitizeCustomPermissions(customOverrides);
  if (custom) {
    for (const [k, v] of Object.entries(custom.modules ?? {})) modules[k as ModuleKey] = Boolean(v);
    for (const [k, v] of Object.entries(custom.capabilities ?? {})) capabilities[k as CapabilityKey] = Boolean(v);
  }

  // Owners always keep full access so they can never lock themselves out.
  if (role === "owner") {
    for (const k of ALL_MODULE_KEYS) modules[k] = true;
    for (const k of ALL_CAPABILITY_KEYS) capabilities[k] = true;
  }

  return {
    role,
    roleLabel: base.label,
    // The level is always derived from the role. Custom overrides can never raise it.
    level: base.level,
    description: base.description,
    modules,
    capabilities,
    ...capabilities,
  };
}

export interface TeamMemberRecord {
  sourceId: string;
  userSourceId: string;
  membershipId: number | null;
  businessSourceId: string;
  username: string;
  firstName: string;
  lastName: string;
  fullName: string;
  email: string;
  phone: string;
  jobTitle: string;
  role: RoleName;
  roleLabel: string;
  level: number;
  billableRate: number;
  currencyCode: string;
  status: "Active" | "Invited" | "Suspended" | "Archived" | "Deleted";
  visibilityState: number;
  active: boolean;
  assignedProjectIds: string[];
  permissions: ResolvedPermissions;
  customPermissions: CustomPermissions | null;
  lastLoginAt: string | null;
  hasPassword: boolean;
}

/** The single business this install manages (first configured business), or null on a fresh install. */
export function getPrimaryBusiness(db: AppDatabase): { sourceId: string; accountId: string | null; name: string | null } | null {
  const bs = db.select().from(businessSettings).get();
  if (bs?.businessSourceId) {
    const biz = db.select().from(businesses).where(eq(businesses.sourceId, bs.businessSourceId)).get();
    return { sourceId: bs.businessSourceId, accountId: biz?.accountId ?? null, name: bs.companyName ?? biz?.name ?? null };
  }
  const biz = db.select().from(businesses).get();
  if (biz) return { sourceId: biz.sourceId, accountId: biz.accountId ?? null, name: biz.name ?? null };
  return null;
}

function statusFrom(vis: number, rawStatus: string): TeamMemberRecord["status"] {
  const s = rawStatus.toLowerCase();
  if (vis === 2 || s === "deleted") return "Deleted";
  if (vis === 1 || s === "archived") return "Archived";
  if (s === "suspended" || s === "deactivated") return "Suspended";
  if (s === "invited") return "Invited";
  return "Active";
}

function slugUsername(email: string): string {
  return (email.split("@")[0] ?? "").toLowerCase().replace(/[^a-z0-9._-]/g, "");
}

type UserRow = typeof users.$inferSelect;
type MembershipRow = typeof memberships.$inferSelect;
type PermissionRow = typeof permissions.$inferSelect;

function buildMemberRecord(
  linkedUser: UserRow | undefined,
  m: MembershipRow | null,
  permRows: PermissionRow[],
  fallbackBusinessSourceId: string,
): TeamMemberRecord {
  const mRaw = isRecord(m?.rawJson) ? m!.rawJson : {};
  const uRaw = isRecord(linkedUser?.rawJson) ? linkedUser!.rawJson : {};
  const userSourceId = linkedUser?.sourceId ?? m?.userSourceId ?? "";
  const sourceId = m
    ? String(mRaw.sourceId ?? mRaw.id ?? `mem-${m.id}`)
    : `team-${userSourceId}`;

  const firstName = String(linkedUser?.firstName ?? mRaw.firstName ?? mRaw.first_name ?? uRaw.first_name ?? "");
  const lastName = String(linkedUser?.lastName ?? mRaw.lastName ?? mRaw.last_name ?? uRaw.last_name ?? "");
  const email = String(linkedUser?.email ?? mRaw.email ?? uRaw.email ?? "");
  const fullName = [firstName, lastName].filter(Boolean).join(" ") || String(mRaw.name ?? "") || email;
  const username = String(uRaw.username ?? mRaw.username ?? slugUsername(email));
  const role = normalizeRoleName(m?.role ?? mRaw.role ?? uRaw.role ?? "employee");

  const permRow = permRows.find((p) => p.key === `member:${sourceId}` || p.key === `user:${userSourceId}`);
  const customOverrides = sanitizeCustomPermissions(
    isRecord(permRow?.valueJson) ? permRow!.valueJson : (mRaw.customPermissions ?? uRaw.customPermissions ?? null),
  );
  const resolvedPerms = resolveMemberPermissions(role, customOverrides);
  const vis = Number(mRaw.visibilityState ?? mRaw.vis_state ?? uRaw.visibilityState ?? uRaw.vis_state ?? (m && m.active === false ? 1 : 0)) || 0;
  const status = statusFrom(vis, String(mRaw.status ?? uRaw.status ?? ""));

  return {
    sourceId,
    userSourceId,
    membershipId: m?.id ?? null,
    businessSourceId: m?.businessSourceId || fallbackBusinessSourceId,
    username,
    firstName,
    lastName,
    fullName,
    email,
    phone: String(uRaw.phone ?? mRaw.phone ?? ""),
    jobTitle: String(mRaw.jobTitle ?? mRaw.job_title ?? uRaw.jobTitle ?? resolvedPerms.roleLabel),
    role,
    roleLabel: resolvedPerms.roleLabel,
    level: resolvedPerms.level,
    billableRate: Number(mRaw.billableRate ?? mRaw.rate ?? uRaw.billableRate ?? 0) || 0,
    currencyCode: String(mRaw.currencyCode ?? ""),
    status,
    visibilityState: vis,
    active: status === "Active" || status === "Invited",
    assignedProjectIds: Array.isArray(mRaw.assignedProjectIds)
      ? mRaw.assignedProjectIds.map(String)
      : Array.isArray(uRaw.assignedProjectIds)
        ? uRaw.assignedProjectIds.map(String)
        : [],
    permissions: resolvedPerms,
    customPermissions: customOverrides,
    lastLoginAt: typeof uRaw.lastLoginAt === "string" ? uRaw.lastLoginAt : null,
    hasPassword: uRaw.hasPassword === true,
  };
}

export function listTeamMembers(db: AppDatabase): TeamMemberRecord[] {
  const businessSourceId = getPrimaryBusiness(db)?.sourceId ?? "";
  const allUsers = db.select().from(users).all();
  const allMemberships = db.select().from(memberships).all();
  const allPerms = db.select().from(permissions).all();

  const userById = new Map(allUsers.map((u) => [u.sourceId, u]));
  const results = new Map<string, TeamMemberRecord>();

  for (const m of allMemberships) {
    const linkedUser = userById.get(m.userSourceId);
    if (!linkedUser) continue;
    const rec = buildMemberRecord(linkedUser, m, allPerms, businessSourceId);
    // Prefer the membership for the primary business when a user has several.
    if (!results.has(rec.userSourceId) || m.businessSourceId === businessSourceId) {
      results.set(rec.userSourceId, rec);
    }
  }

  for (const u of allUsers) {
    if (results.has(u.sourceId)) continue;
    const uRaw = isRecord(u.rawJson) ? u.rawJson : {};
    if (uRaw.deleted === true || uRaw.vis_state === 2) continue;
    results.set(u.sourceId, buildMemberRecord(u, null, allPerms, businessSourceId));
  }

  return Array.from(results.values()).sort((a, b) => b.level - a.level || a.fullName.localeCompare(b.fullName));
}

/** Looks a single member up by user id with indexed queries (used on every authenticated request). */
export function getTeamMemberByUserId(db: AppDatabase, userSourceId: string): TeamMemberRecord | null {
  const user = db.select().from(users).where(eq(users.sourceId, userSourceId)).get();
  if (!user) return null;
  const businessSourceId = getPrimaryBusiness(db)?.sourceId ?? "";
  const mems = db.select().from(memberships).where(eq(memberships.userSourceId, userSourceId)).all();
  const m = mems.find((row) => row.businessSourceId === businessSourceId) ?? mems[0] ?? null;
  const permRows = db.select().from(permissions).all().filter((p) => p.key.startsWith("member:") || p.key.startsWith("user:"));
  return buildMemberRecord(user, m, permRows, businessSourceId);
}

/** Finds a member by user id, membership id, username or email (case-insensitive). */
export function findTeamMemberByIdentifier(
  db: AppDatabase,
  identifier: string,
): { member: TeamMemberRecord; userRow: typeof users.$inferSelect } | null {
  const clean = identifier.trim().toLowerCase();
  if (!clean) return null;
  const members = listTeamMembers(db);
  const matchedMember = members.find(
    (m) =>
      m.userSourceId.toLowerCase() === clean ||
      m.sourceId.toLowerCase() === clean ||
      m.username.toLowerCase() === clean ||
      (m.email && m.email.toLowerCase() === clean),
  );
  if (!matchedMember) return null;
  const userRow = db.select().from(users).where(eq(users.sourceId, matchedMember.userSourceId)).get();
  if (!userRow) return null;
  return { member: matchedMember, userRow };
}

/** Finds the account for a login identifier: email or username only, case-insensitive. */
export function findLoginMember(db: AppDatabase, identifier: string): TeamMemberRecord | null {
  const clean = identifier.trim().toLowerCase();
  if (!clean) return null;
  const members = listTeamMembers(db);
  const byEmail = members.filter((m) => m.email && m.email.toLowerCase() === clean);
  if (byEmail.length) return single(byEmail);
  return single(members.filter((m) => m.username && m.username.toLowerCase() === clean));
}

/**
 * One member, or null when there are none or it's ambiguous. An import can leave a password-less
 * copy of a member (same email as the owner, say); prefer the one that can actually sign in, and
 * still refuse to guess when several can.
 */
function single(matches: TeamMemberRecord[]): TeamMemberRecord | null {
  if (matches.length === 1) return matches[0];
  const withPassword = matches.filter((m) => m.hasPassword);
  return withPassword.length === 1 ? withPassword[0] : null;
}

export function countActiveOwners(db: AppDatabase): number {
  return listTeamMembers(db).filter((m) => m.role === "owner" && m.status === "Active").length;
}

type PermissionCheck = { allowed: boolean; requiredModule?: ModuleKey; requiredCapability?: CapabilityKey; reason?: string };

function denyModule(perms: ResolvedPermissions, mod: ModuleKey, label: string): PermissionCheck {
  return { allowed: false, requiredModule: mod, reason: `Role '${perms.role}' does not have access to ${label}` };
}

/** Resource names that must never be exposed through the generic /api/resources surface. */
export const BLOCKED_GENERIC_RESOURCES = new Set([
  "users",
  "memberships",
  "businessMemberships",
  "accounts",
  "businessSettings",
  "businesses",
]);

const RESOURCE_MODULES: Array<{ prefixes: string[]; module: ModuleKey; alt?: ModuleKey; label: string }> = [
  { prefixes: ["/api/resources/expenses", "/api/resources/expenseCategories", "/api/resources/expenseTaxes", "/api/resources/expenseAttachments", "/api/expenses"], module: "expenses", label: "Expenses" },
  { prefixes: ["/api/resources/estimates", "/api/resources/estimateLines", "/api/estimates"], module: "estimates", label: "Estimates" },
  { prefixes: ["/api/resources/payments", "/api/resources/onlinePaymentOrders", "/api/resources/checkoutLinks", "/api/resources/otherIncomes", "/api/resources/otherIncome", "/api/resources/creditNotes", "/api/resources/creditNoteLines", "/api/checkout-links"], module: "payments", alt: "invoices", label: "Payments" },
  { prefixes: ["/api/resources/clients", "/api/resources/clientContacts", "/api/clients"], module: "clients", alt: "invoices", label: "Clients" },
  { prefixes: ["/api/resources/timeEntries", "/api/resources/services", "/api/resources/serviceRates", "/api/resources/tasks"], module: "timeTracking", alt: "projects", label: "Time Tracking" },
  { prefixes: ["/api/resources/projects", "/api/resources/projectServices"], module: "projects", alt: "timeTracking", label: "Projects" },
  { prefixes: ["/api/resources/bills", "/api/resources/billLines", "/api/resources/billPayments"], module: "bills", label: "Bills" },
  { prefixes: ["/api/resources/billVendors"], module: "vendors", alt: "bills", label: "Vendors" },
  { prefixes: ["/api/resources/items", "/api/resources/taxes"], module: "itemsAndServices", alt: "invoices", label: "Items & Services" },
  { prefixes: ["/api/dashboard"], module: "dashboard", label: "the Dashboard" },
  { prefixes: ["/api/apps"], module: "apps", label: "Apps" },
  { prefixes: ["/api/emails", "/api/resources/sentEmails"], module: "invoices", alt: "estimates", label: "Email" },
  { prefixes: ["/api/files"], module: "expenses", alt: "invoices", label: "Files" },
];

/**
 * Checks if a request to an API path/method is permitted for the given user's resolved permissions.
 * Deny by default: any path that is not explicitly listed is only available to owners and admins.
 * Authentication (a valid session) is enforced separately by the API middleware.
 */
export function checkApiEndpointPermission(method: string, pathname: string, perms: ResolvedPermissions): PermissionCheck {
  const isMutation = method === "POST" || method === "PUT" || method === "PATCH" || method === "DELETE";
  const isDelete = method === "DELETE";

  // Generic access to identity/credential tables is never allowed, for any role.
  const resourceMatch = pathname.match(/^\/api\/resources\/([^/]+)/);
  if (resourceMatch && BLOCKED_GENERIC_RESOURCES.has(resourceMatch[1])) {
    return { allowed: false, reason: "This resource is not available through the generic API" };
  }

  if (perms.role === "owner") return { allowed: true };

  // Personal endpoints every signed-in user may use.
  if (
    pathname === "/api/auth/session" ||
    pathname === "/api/auth/logout" ||
    pathname === "/api/auth/change-password" ||
    pathname === "/api/auth/profile" ||
    pathname === "/api/auth/tokens" ||
    pathname.startsWith("/api/auth/tokens/") ||
    pathname === "/api/mcp" ||
    pathname === "/api/notifications" ||
    pathname === "/api/notifications/mark-read" ||
    pathname === "/api/team-members/roles" ||
    (pathname === "/api/business-profile" && method === "GET") ||
    (pathname === "/api/businesses" && method === "GET")
  ) {
    return { allowed: true };
  }

  // Admin tooling is owner-only.
  if (pathname.startsWith("/api/admin/")) {
    return { allowed: false, reason: "Only the account owner can use this endpoint" };
  }

  // Importing data (Settings → Import from FreshBooks) is for owners and admins.
  if (pathname.startsWith("/api/import/")) {
    if (perms.level < ROLE_DEFINITIONS.admin.level) {
      return { allowed: false, requiredModule: "settings", reason: "Only owners and admins can import data" };
    }
    return { allowed: true };
  }

  if (isDelete && !perms.capabilities.canDeleteRecords) {
    return {
      allowed: false,
      requiredCapability: "canDeleteRecords",
      reason: `Role '${perms.role}' does not have permission to delete records`,
    };
  }

  if (pathname.startsWith("/api/team-members")) {
    if (!perms.modules.teamMembers) return denyModule(perms, "teamMembers", "Team Members");
    if (isMutation && !perms.capabilities.canInviteTeamMembers && !perms.capabilities.canEditTeamRoles) {
      return {
        allowed: false,
        requiredModule: "teamMembers",
        requiredCapability: "canEditTeamRoles",
        reason: `Role '${perms.role}' cannot create or modify team members`,
      };
    }
    return { allowed: true };
  }

  if (
    pathname.startsWith("/api/banking") ||
    pathname.startsWith("/api/resources/bankConnections") ||
    pathname.startsWith("/api/resources/bankTransactions")
  ) {
    if (!perms.modules.banking) return denyModule(perms, "banking", "Bank Connections");
    if (isMutation && !perms.capabilities.canManageBankConnections) {
      return {
        allowed: false,
        requiredCapability: "canManageBankConnections",
        reason: `Role '${perms.role}' cannot modify Bank Connections`,
      };
    }
    return { allowed: true };
  }

  if (pathname.startsWith("/api/settings") || pathname.startsWith("/api/business-profile") || pathname.startsWith("/api/businesses")) {
    if (!perms.modules.settings) return denyModule(perms, "settings", "Business Settings");
    if (isMutation && perms.level < ROLE_DEFINITIONS.admin.level) {
      return { allowed: false, requiredModule: "settings", reason: "Only owners and admins can change settings" };
    }
    return { allowed: true };
  }

  if (pathname.startsWith("/api/reports")) {
    if (!perms.modules.reports) return denyModule(perms, "reports", "Financial Reports");
    return { allowed: true };
  }

  if (
    pathname.startsWith("/api/invoices") ||
    pathname.startsWith("/api/resources/invoices") ||
    pathname.startsWith("/api/resources/invoiceLines") ||
    pathname.startsWith("/api/resources/invoicePaymentOptions") ||
    pathname.startsWith("/api/resources/paymentOptions") ||
    pathname.startsWith("/api/resources/recurringProfiles") ||
    pathname.startsWith("/api/resources/invoiceProfiles") ||
    pathname.startsWith("/api/resources/retainers")
  ) {
    if (!perms.modules.invoices) return denyModule(perms, "invoices", "Invoices");
    if (isMutation && !perms.capabilities.canCreateInvoices) {
      return {
        allowed: false,
        requiredCapability: "canCreateInvoices",
        reason: `Role '${perms.role}' has read-only access to Invoices`,
      };
    }
    return { allowed: true };
  }

  if (
    pathname.startsWith("/api/resources/journalEntryAccounts") ||
    pathname.startsWith("/api/resources/journalEntrySubAccounts") ||
    pathname.startsWith("/api/resources/journalEntryDetails") ||
    pathname.startsWith("/api/resources/manualJournalEntries")
  ) {
    if (!perms.modules.accounting) return denyModule(perms, "accounting", "Accounting & Journal Entries");
    if (isMutation && !perms.capabilities.canPostJournalEntries) {
      return {
        allowed: false,
        requiredCapability: "canPostJournalEntries",
        reason: `Role '${perms.role}' cannot post Journal Entries`,
      };
    }
    return { allowed: true };
  }

  for (const rule of RESOURCE_MODULES) {
    if (rule.prefixes.some((p) => pathname === p || pathname.startsWith(`${p}/`) || pathname.startsWith(`${p}?`))) {
      if (perms.modules[rule.module] || (rule.alt && perms.modules[rule.alt])) return { allowed: true };
      return denyModule(perms, rule.module, rule.label);
    }
  }

  // Deny by default. Admins (who hold every module) may use the remaining endpoints.
  if (perms.level >= ROLE_DEFINITIONS.admin.level) return { allowed: true };
  return { allowed: false, reason: `Role '${perms.role}' does not have access to this endpoint` };
}

// ---------------------------------------------------------------------------
// Team member writes
// ---------------------------------------------------------------------------

const EMAIL_RE = /^[^\s@<>"',;]+@[^\s@<>"',;]+\.[^\s@<>"',;]+$/;

export function isValidEmail(value: unknown): value is string {
  return typeof value === "string" && value.length <= 254 && EMAIL_RE.test(value.trim());
}

function cleanString(value: unknown, max = 200): string {
  return String(value ?? "").trim().slice(0, max);
}

/**
 * Creates a team member. New members have no password: they set one through a single-use invite link.
 * Owners are created only through first-run setup or `createOwnerAccount`.
 */
export function createTeamMemberRecord(
  db: AppDatabase,
  body: Record<string, any>,
  options: { status?: "Active" | "Invited"; allowOwner?: boolean; ceiling?: ResolvedPermissions | null } = {},
): TeamMemberRecord {
  const email = cleanString(body.email, 254).toLowerCase();
  if (!isValidEmail(email)) throw new Error("A valid email address is required");
  const firstName = cleanString(body.firstName ?? body.first_name, 100);
  const lastName = cleanString(body.lastName ?? body.last_name, 100);
  if (!firstName) throw new Error("First name is required");

  const existing = listTeamMembers(db).find((m) => m.email.toLowerCase() === email);
  if (existing) throw new Error("A team member with that email already exists");

  const username = (cleanString(body.username, 64).toLowerCase().replace(/[^a-z0-9._-]/g, "") || slugUsername(email)) ;
  let role = normalizeRoleName(body.role ?? body.type ?? "employee");
  if (role === "owner" && !options.allowOwner) role = "admin";

  const customPermissions = sanitizeCustomPermissions(body.customPermissions ?? body.permissions, options.ceiling);
  const resolved = resolveMemberPermissions(role, customPermissions);
  const billableRate = Number(body.billableRate ?? body.rate ?? 0) || 0;
  const jobTitle = cleanString(body.jobTitle ?? body.job_title, 120) || resolved.roleLabel;
  const status = options.status ?? "Invited";
  const assignedProjectIds = Array.isArray(body.assignedProjectIds) ? body.assignedProjectIds.map(String).slice(0, 500) : [];
  const phone = cleanString(body.phone, 40);

  const business = getPrimaryBusiness(db);
  const businessSourceId = business?.sourceId ?? "";
  const accountSourceId = business?.accountId ?? null;
  const userSourceId = `user-${crypto.randomUUID()}`;
  const membershipSourceId = `team-${crypto.randomUUID()}`;

  db.insert(users)
    .values({
      sourceId: userSourceId,
      identityUuid: crypto.randomUUID(),
      firstName,
      lastName,
      email,
      language: cleanString(body.language, 10) || null,
      timezone: cleanString(body.timezone, 64) || null,
      setupComplete: true,
      rawJson: {
        id: userSourceId,
        username,
        first_name: firstName,
        last_name: lastName,
        email,
        phone,
        role,
        jobTitle,
        billableRate,
        status,
        vis_state: 0,
        assignedProjectIds,
        hasPassword: false,
      },
    })
    .run();

  db.insert(memberships)
    .values({
      userSourceId,
      businessSourceId,
      accountSourceId,
      role,
      active: true,
      rawJson: {
        id: membershipSourceId,
        sourceId: membershipSourceId,
        user_source_id: userSourceId,
        business_source_id: businessSourceId,
        username,
        firstName,
        lastName,
        name: [firstName, lastName].filter(Boolean).join(" "),
        email,
        phone,
        jobTitle,
        role: resolved.roleLabel,
        billableRate,
        status,
        vis_state: 0,
        visibilityState: 0,
        active: true,
        assignedProjectIds,
        customPermissions,
      },
    })
    .run();

  if (customPermissions) {
    db.insert(permissions)
      .values({ accountId: accountSourceId ?? "local", key: `member:${membershipSourceId}`, valueJson: customPermissions })
      .run();
  }

  return getTeamMemberByUserId(db, userSourceId)!;
}

export type TeamMemberEditor = { member: TeamMemberRecord };

/**
 * Decides whether `editor` may apply `body` to `target`. Returns an error message, or null when allowed.
 * Rules:
 * - Only owners can change, demote, suspend or delete owners, and only owners can grant the owner role.
 * - Nobody can change their own role or permissions.
 * - Passwords are never set by someone else (send a reset/invite link instead).
 * - Emails of members who already have a password can only be changed by the member themselves.
 * - At least one active owner must always remain.
 */
export function authorizeTeamMemberChange(
  db: AppDatabase,
  editor: TeamMemberRecord,
  target: TeamMemberRecord,
  body: Record<string, any>,
  action: "update" | "delete" = "update",
): string | null {
  const isSelf = editor.userSourceId === target.userSourceId;
  const editorIsOwner = editor.role === "owner";
  if (target.role === "owner" && !editorIsOwner) return "Only an owner can modify another owner";

  if (action === "delete") {
    if (isSelf) return "You cannot delete your own account";
    if (target.role === "owner" && countActiveOwners(db) <= 1) return "Cannot delete the last owner";
    return null;
  }

  const nextRole = body.role !== undefined ? normalizeRoleName(body.role) : target.role;
  if (nextRole === "owner" && target.role !== "owner" && !editorIsOwner) return "Only an owner can assign the Owner role";
  // Non-owners (e.g. a manager given team-editing rights through custom permissions) can't manage
  // anyone above their own level, or hand out a role above it.
  if (!editorIsOwner && !isSelf) {
    if (target.level > editor.level) return "You cannot modify a member with a higher role than yours";
    if (ROLE_DEFINITIONS[nextRole].level > editor.level) return "You cannot assign a role higher than your own";
  }
  if (isSelf && (nextRole !== target.role || body.customPermissions !== undefined || body.permissions !== undefined)) {
    return "You cannot change your own role or permissions";
  }
  const nextStatus = body.status !== undefined ? String(body.status) : target.status;
  if (isSelf && nextStatus !== target.status && ["Suspended", "Archived", "Deleted"].includes(nextStatus)) {
    return "You cannot archive or suspend your own account";
  }
  const demotingOwner = target.role === "owner" && (nextRole !== "owner" || !["Active", "Invited"].includes(nextStatus));
  if (demotingOwner && target.status === "Active" && countActiveOwners(db) <= 1) {
    return "At least one active owner is required";
  }
  if (body.password !== undefined || body.newPassword !== undefined) {
    return "Passwords cannot be set for other members. Send them a password reset link instead.";
  }
  if (body.email !== undefined && String(body.email).trim().toLowerCase() !== target.email.toLowerCase()) {
    if (!isSelf && target.hasPassword) {
      return "Only the member can change the email of an account that is already set up";
    }
  }
  return null;
}

export function updateTeamMemberRecord(
  db: AppDatabase,
  identifier: string,
  body: Record<string, any>,
  options: { ceiling?: ResolvedPermissions | null } = {},
): TeamMemberRecord {
  const found = findTeamMemberByIdentifier(db, identifier);
  if (!found) throw new Error(`Team member '${identifier}' not found`);
  const { member, userRow } = found;

  const uRaw = isRecord(userRow.rawJson) ? { ...userRow.rawJson } : {};
  const firstName = body.firstName !== undefined || body.first_name !== undefined ? cleanString(body.firstName ?? body.first_name, 100) : member.firstName;
  const lastName = body.lastName !== undefined || body.last_name !== undefined ? cleanString(body.lastName ?? body.last_name, 100) : member.lastName;
  const fullName = [firstName, lastName].filter(Boolean).join(" ") || member.fullName;
  let email = member.email;
  if (body.email !== undefined) {
    const next = cleanString(body.email, 254).toLowerCase();
    if (!isValidEmail(next)) throw new Error("A valid email address is required");
    const clash = listTeamMembers(db).find((m) => m.email.toLowerCase() === next && m.userSourceId !== member.userSourceId);
    if (clash) throw new Error("Another team member already uses that email");
    email = next;
  }
  const username = body.username !== undefined
    ? cleanString(body.username, 64).toLowerCase().replace(/[^a-z0-9._-]/g, "") || member.username
    : member.username;
  const role = body.role !== undefined ? normalizeRoleName(body.role) : member.role;
  const jobTitle = body.jobTitle !== undefined || body.job_title !== undefined ? cleanString(body.jobTitle ?? body.job_title, 120) : member.jobTitle;
  const billableRate =
    body.billableRate !== undefined || body.rate !== undefined ? Number(body.billableRate ?? body.rate ?? 0) || 0 : member.billableRate;
  const phone = body.phone !== undefined ? cleanString(body.phone, 40) : member.phone;

  const customPermissions =
    body.customPermissions !== undefined
      ? sanitizeCustomPermissions(body.customPermissions, options.ceiling)
      : body.permissions !== undefined
        ? sanitizeCustomPermissions(body.permissions, options.ceiling)
        : member.customPermissions;

  const nextVis =
    body.visibilityState !== undefined
      ? Number(body.visibilityState) || 0
      : body.vis_state !== undefined
        ? Number(body.vis_state) || 0
        : body.status === "Archived"
          ? 1
          : body.status === "Active"
            ? 0
            : member.visibilityState;
  const allowedStatuses = ["Active", "Invited", "Suspended", "Archived", "Deleted"];
  const status = body.status !== undefined && allowedStatuses.includes(String(body.status))
    ? String(body.status)
    : nextVis === 2
      ? "Deleted"
      : nextVis === 1
        ? "Archived"
        : member.status;

  const assignedProjectIds = Array.isArray(body.assignedProjectIds) ? body.assignedProjectIds.map(String).slice(0, 500) : member.assignedProjectIds;

  const nextUserRaw = {
    ...uRaw,
    username,
    first_name: firstName,
    last_name: lastName,
    email,
    phone,
    role,
    jobTitle,
    billableRate,
    status,
    vis_state: nextVis,
    visibilityState: nextVis,
    assignedProjectIds,
    customPermissions,
  };
  delete (nextUserRaw as Record<string, unknown>).level;

  db.update(users)
    .set({
      firstName,
      lastName,
      email,
      ...(body.timezone !== undefined ? { timezone: cleanString(body.timezone, 64) || null } : {}),
      ...(body.language !== undefined ? { language: cleanString(body.language, 10) || null } : {}),
      rawJson: nextUserRaw,
    })
    .where(eq(users.sourceId, userRow.sourceId))
    .run();

  const resolved = resolveMemberPermissions(role, customPermissions);
  const active = status === "Active" || status === "Invited";
  if (member.membershipId !== null) {
    const memRow = db.select().from(memberships).where(eq(memberships.id, member.membershipId)).get();
    const mRaw = isRecord(memRow?.rawJson) ? { ...memRow!.rawJson } : {};
    delete mRaw.level;
    delete mRaw.permissions;
    db.update(memberships)
      .set({
        role,
        active,
        rawJson: {
          ...mRaw,
          sourceId: member.sourceId,
          username,
          firstName,
          lastName,
          name: fullName,
          email,
          phone,
          jobTitle,
          role: resolved.roleLabel,
          billableRate,
          status,
          vis_state: nextVis,
          visibilityState: nextVis,
          active,
          assignedProjectIds,
          customPermissions,
        },
      })
      .where(eq(memberships.id, member.membershipId))
      .run();
  } else {
    const business = getPrimaryBusiness(db);
    db.insert(memberships)
      .values({
        userSourceId: userRow.sourceId,
        businessSourceId: business?.sourceId ?? "",
        accountSourceId: business?.accountId ?? null,
        role,
        active,
        rawJson: { sourceId: member.sourceId, status, customPermissions },
      })
      .run();
  }

  const permKey = `member:${member.sourceId}`;
  const existingPerm = db.select().from(permissions).where(eq(permissions.key, permKey)).get();
  if (customPermissions) {
    if (existingPerm) {
      db.update(permissions).set({ valueJson: customPermissions }).where(eq(permissions.id, existingPerm.id)).run();
    } else {
      db.insert(permissions)
        .values({ accountId: getPrimaryBusiness(db)?.accountId ?? "local", key: permKey, valueJson: customPermissions })
        .run();
    }
  } else if (existingPerm) {
    db.delete(permissions).where(eq(permissions.id, existingPerm.id)).run();
  }
  db.delete(permissions).where(and(eq(permissions.key, `user:${userRow.sourceId}`))).run();

  return getTeamMemberByUserId(db, userRow.sourceId)!;
}

export function deleteTeamMemberRecord(db: AppDatabase, identifier: string): TeamMemberRecord {
  const found = findTeamMemberByIdentifier(db, identifier);
  if (!found) throw new Error(`Team member '${identifier}' not found`);
  const { member, userRow } = found;
  if (member.role === "owner" && countActiveOwners(db) <= 1) {
    throw new Error("Cannot delete the last owner");
  }
  db.delete(memberships).where(eq(memberships.userSourceId, userRow.sourceId)).run();
  db.delete(permissions).where(eq(permissions.key, `member:${member.sourceId}`)).run();
  db.delete(users).where(eq(users.sourceId, userRow.sourceId)).run();
  return member;
}

/** Updates `lastLoginAt` on the user (non-secret metadata). */
export function touchLastLogin(db: AppDatabase, userSourceId: string): void {
  const row = db.select().from(users).where(eq(users.sourceId, userSourceId)).get();
  if (!row) return;
  const raw = isRecord(row.rawJson) ? { ...row.rawJson } : {};
  raw.lastLoginAt = new Date().toISOString();
  if (raw.status === "Invited") raw.status = "Active";
  db.update(users).set({ rawJson: raw }).where(eq(users.sourceId, userSourceId)).run();
}

/** Marks an invited member as Active (after they accept the invite and set a password). */
export function activateInvitedMember(db: AppDatabase, userSourceId: string): void {
  const member = getTeamMemberByUserId(db, userSourceId);
  if (member && member.status === "Invited") {
    updateTeamMemberRecord(db, userSourceId, { status: "Active" });
  }
}
