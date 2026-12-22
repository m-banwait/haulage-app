/**
 * Office permissions. Enforced on the server for every page, action, export and file download.
 * A person can hold several roles; their permissions are the union.
 */
export const PERMISSIONS = [
  "company.configure", // company details, users and roles
  "directory.manage", // customers, drivers, brokers, jobs, sites, materials, units
  "fleet.manage", // trucks, unit numbers, assignments, CSV import
  "workslip.enter", // create and edit workslips, attach evidence, submit for review
  "workslip.review", // approve, reject, request correction, duplicate decisions, reopen
  "rates.view", // see customer prices and driver/broker pay rates
  "rates.manage", // add or end rate versions
  "tax.configure", // GST/HST settings and contractor registration records
  "reports.view", // operational reports and work register export
  "audit.view", // company change history
  // Billing, collection, bill approval, settlement, tax review and period close stay separate.
  "invoice.manage",
  "receipt.post", // record receipts and apply money to tickets
  "receipt.reverse", // reverse or move posted money (Settings → Receipts can limit it to Administrators)
  "bill.manage", // see driver and broker bills, resolve holds, record supplier invoices
  "bill.approve", // approve bills (Settings → Bills can limit it to Administrators)
  "settlement.record", // record payments made outside the app
  "tax.review",
  "period.close",
] as const;

export type Permission = (typeof PERMISSIONS)[number];

export const ROLE_KEYS = ["administrator", "office_clerk", "reviewer", "finance"] as const;
export type RoleKey = (typeof ROLE_KEYS)[number];

export const ROLES: Record<RoleKey, { label: string; description: string; permissions: Permission[] }> = {
  administrator: {
    label: "Administrator",
    description:
      "Everything, including company settings, users, fleet, directory, pricing and GST/HST setup.",
    permissions: [...PERMISSIONS],
  },
  office_clerk: {
    label: "Office clerk",
    description: "Enter workslips, attach evidence and submit them for review. Cannot approve or see rates.",
    permissions: ["workslip.enter", "reports.view"],
  },
  reviewer: {
    label: "Reviewer",
    description:
      "Everything a clerk can do, plus approve, reject, request corrections and decide duplicates.",
    permissions: ["workslip.enter", "workslip.review", "reports.view"],
  },
  finance: {
    label: "Finance",
    description:
      "Prices and pay rates, invoices, receipts, driver and broker bills, GST/HST and the change history.",
    permissions: [
      "rates.view",
      "rates.manage",
      "tax.configure",
      "reports.view",
      "audit.view",
      "invoice.manage",
      "receipt.post",
      "receipt.reverse",
      "bill.manage",
      "bill.approve",
      "settlement.record",
      "tax.review",
      "period.close",
    ],
  },
};

export function permissionsFor(roles: readonly string[]): Set<Permission> {
  const set = new Set<Permission>();
  for (const r of roles) {
    const role = ROLES[r as RoleKey];
    if (role) role.permissions.forEach((p) => set.add(p));
  }
  return set;
}

export function isRoleKey(v: string): v is RoleKey {
  return (ROLE_KEYS as readonly string[]).includes(v);
}
