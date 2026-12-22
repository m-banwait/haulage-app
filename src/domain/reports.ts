import { db, sql, type Db } from "@/lib/db";
import { requirePermission, type Ctx } from "@/server/context";
import { isUuid, likePattern } from "./common";
import type { WorkslipStatus } from "./workslips";

/**
 * v0.1 reports (section 5): work counts, quantities by unit, review backlog, duplicate decisions,
 * change history. Hours, tonnes and loads are always kept in separate columns. Every figure is a
 * count or a quantity from the current revision of each ticket — never multiplied by joins.
 */

export interface QuantityRow {
  key: string | null;
  label: string;
  sublabel: string | null;
  tickets: number;
  hours: string;
  tonnes: string;
  loads: string;
}

export type GroupBy = "truck" | "customer" | "job" | "payee";

export async function quantitiesByUnit(
  ctx: Ctx,
  f: { from: string; to: string; groupBy: GroupBy; status: "approved" | "all_open" },
  tx: Db = db(),
): Promise<QuantityRow[]> {
  requirePermission(ctx, "reports.view");
  const group =
    f.groupBy === "truck"
      ? {
          key: sql`r.truck_id::text`,
          label: sql`coalesce(string_agg(DISTINCT r.unit_number, ' / '), '—')`,
          sub: sql`max(CASE WHEN r.assignment_type = 'brokered' THEN 'Brokered' ELSE 'My trucks' END)`,
        }
      : f.groupBy === "customer"
        ? {
            key: sql`r.customer_id::text`,
            label: sql`coalesce(max(c.name), 'No customer')`,
            sub: sql`NULL::text`,
          }
        : f.groupBy === "job"
          ? { key: sql`r.job_id::text`, label: sql`coalesce(max(j.name), 'No job')`, sub: sql`max(c.name)` }
          : {
              key: sql`coalesce(r.driver_id, r.broker_id)::text`,
              label: sql`coalesce(max(r.payee_name), 'Unassigned')`,
              sub: sql`max(CASE r.assignment_type WHEN 'drivered' THEN 'Driver' WHEN 'brokered' THEN 'Broker' END)`,
            };
  return tx.many<QuantityRow>(sql`
    SELECT ${group.key} AS key, ${group.label} AS label, ${group.sub} AS sublabel, count(*)::int AS tickets,
      coalesce(sum(r.normalized_quantity) FILTER (WHERE r.normalized_unit = 'h'), 0)::text AS hours,
      coalesce(sum(r.normalized_quantity) FILTER (WHERE r.normalized_unit = 't'), 0)::text AS tonnes,
      coalesce(sum(r.normalized_quantity) FILTER (WHERE r.normalized_unit = 'load'), 0)::text AS loads
    FROM workslip w
    JOIN workslip_revision r ON r.workslip_id = w.id AND r.revision_no = w.current_revision_no
    LEFT JOIN customer c ON c.id = r.customer_id
    LEFT JOIN job j ON j.id = r.job_id
    WHERE w.company_id = ${ctx.companyId} AND r.service_date BETWEEN ${f.from} AND ${f.to}
      ${f.status === "approved" ? sql`AND w.status = 'approved'` : sql`AND w.status <> 'rejected'`}
    GROUP BY 1
    ORDER BY 2`);
}

export interface BacklogRow {
  id: string;
  number: string;
  status: WorkslipStatus;
  service_date: string | null;
  customer_name: string | null;
  unit_number: string | null;
  payee_name: string | null;
  created_by_name: string;
  waiting_since: string;
  age_days: number;
  last_reason: string | null;
}

export async function reviewBacklog(ctx: Ctx, tx: Db = db()): Promise<BacklogRow[]> {
  requirePermission(ctx, "reports.view");
  return tx.many<BacklogRow>(sql`
    SELECT w.id, w.number, w.status, r.service_date, c.name AS customer_name, r.unit_number, r.payee_name,
      u.name AS created_by_name, coalesce(w.submitted_at, w.created_at) AS waiting_since,
      (current_date - coalesce(w.submitted_at, w.created_at)::date)::int AS age_days,
      (SELECT e.reason FROM workslip_event e WHERE e.workslip_id = w.id AND e.action = 'correction_requested'
        ORDER BY e.id DESC LIMIT 1) AS last_reason
    FROM workslip w
    JOIN workslip_revision r ON r.workslip_id = w.id AND r.revision_no = w.current_revision_no
    LEFT JOIN customer c ON c.id = r.customer_id
    JOIN auth_user u ON u.id = w.created_by
    WHERE w.company_id = ${ctx.companyId} AND w.status IN ('in_review', 'needs_correction')
    ORDER BY waiting_since`);
}

export interface DuplicateDecisionRow {
  workslip_id: string;
  number: string;
  other_id: string;
  other_number: string;
  decision: "distinct" | "duplicate";
  reason: string;
  decided_by_name: string;
  decided_at: string;
}

export async function duplicateDecisions(ctx: Ctx, tx: Db = db()): Promise<DuplicateDecisionRow[]> {
  requirePermission(ctx, "reports.view");
  return tx.many<DuplicateDecisionRow>(sql`
    SELECT d.workslip_id, w.number, d.other_workslip_id AS other_id, o.number AS other_number, d.decision, d.reason,
      u.name AS decided_by_name, d.decided_at
    FROM duplicate_decision d
    JOIN workslip w ON w.id = d.workslip_id JOIN workslip o ON o.id = d.other_workslip_id
    JOIN auth_user u ON u.id = d.decided_by
    WHERE d.company_id = ${ctx.companyId}
    ORDER BY d.decided_at DESC`);
}

export interface OverviewStats {
  counts: Record<WorkslipStatus, number>;
  hours: string;
  tonnes: string;
  loads: string;
  trucksOwn: number;
  trucksBrokered: number;
}

/** Overview for a service-date range: work counts until financial modules exist. */
export async function overviewStats(
  ctx: Ctx,
  from: string,
  to: string,
  tx: Db = db(),
): Promise<OverviewStats> {
  const rows = await tx.many<{ status: WorkslipStatus; n: number }>(sql`
    SELECT w.status, count(*)::int AS n FROM workslip w
    JOIN workslip_revision r ON r.workslip_id = w.id AND r.revision_no = w.current_revision_no
    WHERE w.company_id = ${ctx.companyId} AND r.service_date BETWEEN ${from} AND ${to}
    GROUP BY w.status`);
  const counts: Record<WorkslipStatus, number> = {
    draft: 0,
    in_review: 0,
    needs_correction: 0,
    rejected: 0,
    approved: 0,
  };
  for (const r of rows) counts[r.status] = r.n;
  const q = await tx.one<{ hours: string; tonnes: string; loads: string; own: number; brokered: number }>(sql`
    SELECT
      coalesce(sum(ap.normalized_quantity) FILTER (WHERE ap.normalized_unit = 'h'), 0)::text AS hours,
      coalesce(sum(ap.normalized_quantity) FILTER (WHERE ap.normalized_unit = 't'), 0)::text AS tonnes,
      coalesce(sum(ap.normalized_quantity) FILTER (WHERE ap.normalized_unit = 'load'), 0)::text AS loads,
      count(DISTINCT ap.truck_id) FILTER (WHERE ap.assignment_type = 'drivered')::int AS own,
      count(DISTINCT ap.truck_id) FILTER (WHERE ap.assignment_type = 'brokered')::int AS brokered
    FROM workslip_approval ap
    WHERE ap.company_id = ${ctx.companyId} AND ap.superseded_at IS NULL AND ap.service_date BETWEEN ${from} AND ${to}`);
  return {
    counts,
    hours: q.hours,
    tonnes: q.tonnes,
    loads: q.loads,
    trucksOwn: q.own,
    trucksBrokered: q.brokered,
  };
}

export interface AuditRow {
  id: string;
  created_at: string;
  actor_name: string | null;
  operation: string;
  entity_type: string;
  entity_id: string | null;
  revision: number | null;
  reason: string | null;
  details: Record<string, unknown>;
}

/** Record types that are company configuration (Settings), for the configuration history (v1.0). */
export const CONFIGURATION_TYPES = [
  "company",
  "company_tax_profile",
  "company_launch",
  "launch_signoff",
  "billing_settings",
  "bill_settings",
  "receipt_settings",
  "payment_method",
  "customer_rate",
  "payee_rate",
  "payee_tax_registration",
  "job",
  "site",
  "material",
  "unit_of_measure",
  "membership",
  "tax_filing_frequency",
  "tax_reporting_period",
  "tax_rate",
] as const;

export async function listAudit(
  ctx: Ctx,
  f: {
    entityType?: string | null;
    q?: string | null;
    entityId?: string | null;
    from?: string | null;
    to?: string | null;
    configuration?: boolean;
    limit?: number;
  },
  tx: Db = db(),
): Promise<AuditRow[]> {
  requirePermission(ctx, "audit.view");
  const pattern = likePattern(f.q);
  const tz = ctx.timezone;
  return tx.many<AuditRow>(sql`
    SELECT a.id::text, a.created_at, u.name AS actor_name, a.operation, a.entity_type, a.entity_id, a.revision, a.reason, a.details
    FROM audit_event a LEFT JOIN auth_user u ON u.id = a.actor_user_id
    WHERE a.company_id = ${ctx.companyId}
      ${f.entityType ? sql`AND a.entity_type = ${f.entityType}` : sql.empty}
      ${f.entityId && isUuid(f.entityId) ? sql`AND a.entity_id = ${f.entityId}` : sql.empty}
      ${f.configuration ? sql`AND a.entity_type = ANY(${[...CONFIGURATION_TYPES]}::text[])` : sql.empty}
      ${f.from ? sql`AND (a.created_at AT TIME ZONE ${tz})::date >= ${f.from}::date` : sql.empty}
      ${f.to ? sql`AND (a.created_at AT TIME ZONE ${tz})::date <= ${f.to}::date` : sql.empty}
      ${pattern ? sql`AND (a.operation ILIKE ${pattern} OR u.name ILIKE ${pattern} OR a.reason ILIKE ${pattern} OR a.details::text ILIKE ${pattern})` : sql.empty}
    ORDER BY a.id DESC
    LIMIT ${f.limit ?? 200}`);
}

export async function auditEntityTypes(ctx: Ctx, tx: Db = db()): Promise<string[]> {
  requirePermission(ctx, "audit.view");
  const rows = await tx.many<{ entity_type: string }>(sql`
    SELECT DISTINCT entity_type FROM audit_event WHERE company_id = ${ctx.companyId} ORDER BY 1`);
  return rows.map((r) => r.entity_type);
}

export interface TaxConfigurationSummary {
  has_account: boolean;
  registration_effective_from: string | null;
  method: "unconfirmed" | "regular" | "quick";
  method_confirmed_on: string | null;
  filer_type: "corporation" | "individual";
  fiscal_year_end_month: number | null;
  fiscal_year_end_day: number | null;
  reviewer_name: string | null;
  frequency: "monthly" | "quarterly" | "annual" | null;
  frequency_confirmed: boolean | null;
  period_start: string | null;
  period_end: string | null;
  filing_due_date: string | null;
  payment_due_date: string | null;
  period_count: number;
  tax_rate_label: string | null;
}

/** Read-only tax configuration report (section 5, v0.1) for anyone who can view reports. */
export async function taxConfigurationSummary(
  ctx: Ctx,
  today: string,
  tx: Db = db(),
): Promise<TaxConfigurationSummary> {
  requirePermission(ctx, "reports.view");
  return tx.one<TaxConfigurationSummary>(sql`
    SELECT (p.gst_hst_account IS NOT NULL) AS has_account, p.registration_effective_from, p.method, p.method_confirmed_on,
      p.filer_type, p.fiscal_year_end_month, p.fiscal_year_end_day, ru.name AS reviewer_name,
      f.frequency, f.confirmed AS frequency_confirmed,
      per.start_date AS period_start, per.end_date AS period_end, per.filing_due_date, per.payment_due_date,
      (SELECT count(*)::int FROM tax_reporting_period x WHERE x.company_id = p.company_id) AS period_count,
      (SELECT r.label FROM tax_rate r WHERE r.company_id = p.company_id AND daterange(r.effective_from, r.effective_to) @> ${today}::date
        ORDER BY r.code LIMIT 1) AS tax_rate_label
    FROM company_tax_profile p
    LEFT JOIN auth_user ru ON ru.id = p.reviewer_user_id
    LEFT JOIN tax_filing_frequency f ON f.company_id = p.company_id AND daterange(f.effective_from, f.effective_to) @> ${today}::date
    LEFT JOIN tax_reporting_period per ON per.company_id = p.company_id AND ${today}::date BETWEEN per.start_date AND per.end_date
    WHERE p.company_id = ${ctx.companyId}`);
}
