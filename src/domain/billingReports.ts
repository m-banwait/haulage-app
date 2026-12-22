import { db, sql, type Db } from "@/lib/db";
import { centsOf, type LineAmounts } from "@/lib/money";
import { can, requirePermission, type Ctx } from "@/server/context";
import { forbidden, notFound } from "@/server/errors";
import { isUuid } from "./common";

/** Billing reports (v0.2): the sales tax register, unbilled work, invoiced totals. */

export type RegisterEventType =
  | "invoice_issued"
  | "credit_note"
  | "receipt_advance"
  | "advance_applied"
  | "advance_restored"
  | "advance_cancelled";

export const REGISTER_EVENT_LABEL: Record<RegisterEventType, string> = {
  invoice_issued: "Invoice",
  credit_note: "Credit note",
  receipt_advance: "Advance received",
  advance_applied: "Advance used",
  advance_restored: "Advance taken back",
  advance_cancelled: "Advance cancelled",
};

export interface RegisterRow {
  id: string;
  event_type: RegisterEventType;
  tax_date: string;
  document_number: string;
  invoice_id: string | null;
  invoice_number: string | null;
  credit_note_id: string | null;
  receipt_id: string | null;
  receipt_number: string | null;
  customer_name: string;
  workslip_id: string | null;
  workslip_number: string | null;
  ticket_reference: string | null;
  unit_number: string | null;
  tax_code: string;
  tax_rate: string;
  tax_rule_version: string;
  place_of_supply: string;
  base_cents: number;
  tax_cents: number;
  trigger_note: string;
  created_at: Date;
}

export interface SalesTaxRegister {
  period: { id: string; start_date: string; end_date: string; status: string; filing_due_date: string };
  rows: RegisterRow[];
  byCode: Array<{ tax_code: string; base: number; tax: number; count: number }>;
  totals: { base: number; tax: number };
  flagged: number;
}

export interface PeriodOption {
  id: string;
  start_date: string;
  end_date: string;
  status: string;
  event_count: number;
}

function requireTaxView(ctx: Ctx) {
  if (!can(ctx, "tax.review") && !can(ctx, "tax.configure") && !can(ctx, "invoice.manage")) throw forbidden();
}

export async function registerPeriods(ctx: Ctx, tx: Db = db()): Promise<PeriodOption[]> {
  requireTaxView(ctx);
  return tx.many<PeriodOption>(sql`
    SELECT p.id, p.start_date, p.end_date, p.status,
           (SELECT count(*)::int FROM sales_tax_event e WHERE e.reporting_period_id = p.id) AS event_count
    FROM tax_reporting_period p WHERE p.company_id = ${ctx.companyId}
    ORDER BY p.start_date DESC`);
}

/** T03: every tax event of a reporting period, exactly as recorded when the document was issued. */
export async function salesTaxRegister(ctx: Ctx, periodId: string, tx: Db = db()): Promise<SalesTaxRegister> {
  requireTaxView(ctx);
  if (!isUuid(periodId)) throw notFound("Reporting period");
  const period = await tx.maybeOne<SalesTaxRegister["period"]>(sql`
    SELECT id, start_date, end_date, status, filing_due_date FROM tax_reporting_period
    WHERE company_id = ${ctx.companyId} AND id = ${periodId}`);
  if (!period) throw notFound("Reporting period");
  const raw = await tx.many<
    Omit<RegisterRow, "base_cents" | "tax_cents"> & { base_cents: string; tax_cents: string }
  >(
    sql`
    SELECT e.id, e.event_type, e.tax_date,
           coalesce(cn.number, CASE WHEN e.receipt_id IS NOT NULL THEN r.number END, i.number) AS document_number,
           e.invoice_id, i.number AS invoice_number, e.credit_note_id, e.receipt_id, r.number AS receipt_number,
           coalesce(i.customer_name, c.name) AS customer_name, e.workslip_id, w.number AS workslip_number,
           ap.ticket_reference, ap.unit_number, e.tax_code, e.tax_rate, e.tax_rule_version, e.place_of_supply,
           e.base_cents, e.tax_cents, e.trigger_note, e.created_at
    FROM sales_tax_event e
    JOIN customer c ON c.id = e.customer_id
    LEFT JOIN invoice i ON i.id = e.invoice_id
    LEFT JOIN workslip w ON w.id = e.workslip_id
    LEFT JOIN invoice_line l ON l.id = e.invoice_line_id
    LEFT JOIN workslip_approval ap ON ap.id = l.approval_id
    LEFT JOIN credit_note cn ON cn.id = e.credit_note_id
    LEFT JOIN receipt r ON r.id = e.receipt_id
    WHERE e.company_id = ${ctx.companyId} AND e.reporting_period_id = ${periodId}
    ORDER BY e.tax_date, document_number, w.number NULLS FIRST`,
  );
  const rows = raw.map((r) => ({ ...r, base_cents: centsOf(r.base_cents), tax_cents: centsOf(r.tax_cents) }));
  const codes = new Map<string, { tax_code: string; base: number; tax: number; count: number }>();
  for (const r of rows) {
    const c = codes.get(r.tax_code) ?? { tax_code: r.tax_code, base: 0, tax: 0, count: 0 };
    c.base += r.base_cents;
    c.tax += r.tax_cents;
    c.count++;
    codes.set(r.tax_code, c);
  }
  return {
    period,
    rows,
    byCode: [...codes.values()].sort((a, b) => a.tax_code.localeCompare(b.tax_code)),
    totals: {
      base: rows.reduce((s, r) => s + r.base_cents, 0),
      tax: rows.reduce((s, r) => s + r.tax_cents, 0),
    },
    flagged: rows.filter((r) => r.trigger_note.includes("Review:")).length,
  };
}

export function registerCsv(reg: SalesTaxRegister): string {
  const esc = (v: string | number) => {
    let s = String(v);
    // Spreadsheet formula injection guard (numbers such as -12.00 stay numbers).
    if (/^[=+\-@\t\r]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s)) s = `'${s}`;
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const money = (c: number) => (c / 100).toFixed(2);
  const header = [
    "Tax date",
    "Type",
    "Document",
    "Invoice",
    "Receipt",
    "Customer",
    "Workslip",
    "Ticket",
    "Truck",
    "Tax code",
    "Rate",
    "Place of supply",
    "Sales (CAD)",
    "Tax (CAD)",
    "Rule version",
    "Note",
  ];
  const lines = reg.rows.map((r) =>
    [
      r.tax_date,
      REGISTER_EVENT_LABEL[r.event_type],
      r.document_number,
      r.invoice_number ?? "",
      r.receipt_number ?? "",
      r.customer_name,
      r.workslip_number ?? "",
      r.ticket_reference ?? "",
      r.unit_number ?? "",
      r.tax_code,
      r.tax_rate,
      r.place_of_supply,
      money(r.base_cents),
      money(r.tax_cents),
      r.tax_rule_version,
      r.trigger_note,
    ]
      .map(esc)
      .join(","),
  );
  return [header.join(","), ...lines].join("\r\n") + "\r\n";
}

export interface UnbilledRow {
  customer_id: string;
  customer_name: string;
  tickets: number;
  on_drafts: number;
  oldest: string;
  newest: string;
}

/** Approved work not yet on an issued invoice, by customer. */
export async function unbilledByCustomer(ctx: Ctx, tx: Db = db()): Promise<UnbilledRow[]> {
  requirePermission(ctx, "invoice.manage");
  return tx.many<UnbilledRow>(sql`
    SELECT c.id AS customer_id, c.name AS customer_name,
           count(*)::int AS tickets, count(l.id)::int AS on_drafts,
           min(ap.service_date) AS oldest, max(ap.service_date) AS newest
    FROM workslip_approval ap
    JOIN workslip w ON w.id = ap.workslip_id AND w.status = 'approved'
    JOIN customer c ON c.id = ap.customer_id
    LEFT JOIN invoice_line l ON l.workslip_id = w.id AND l.status = 'reserved'
    WHERE ap.company_id = ${ctx.companyId} AND ap.superseded_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM invoice_line x WHERE x.workslip_id = w.id AND x.status = 'issued')
    GROUP BY c.id, c.name
    ORDER BY min(ap.service_date), c.name`);
}

export interface MonthTotals extends LineAmounts {
  month: string;
  invoices: number;
  credits: number;
  credited: number;
}

/** Issued invoices less credit notes, by the month of the document date. */
export async function invoicedByMonth(ctx: Ctx, months = 12, tx: Db = db()): Promise<MonthTotals[]> {
  requirePermission(ctx, "invoice.manage");
  const rows = await tx.many<{
    month: string;
    invoices: number;
    credits: number;
    net: string;
    tax: string;
    gross: string;
    credited: string;
  }>(sql`
    WITH docs AS (
      SELECT to_char(invoice_date, 'YYYY-MM') AS month, 1 AS inv, 0 AS cr, net_cents, tax_cents, gross_cents, 0::bigint AS credited
      FROM invoice WHERE company_id = ${ctx.companyId} AND status IN ('issued', 'credited')
      UNION ALL
      SELECT to_char(credit_date, 'YYYY-MM'), 0, 1, -net_cents, -tax_cents, -gross_cents, gross_cents
      FROM credit_note WHERE company_id = ${ctx.companyId}
    )
    SELECT month, sum(inv)::int AS invoices, sum(cr)::int AS credits, sum(net_cents)::text AS net,
           sum(tax_cents)::text AS tax, sum(gross_cents)::text AS gross, sum(credited)::text AS credited
    FROM docs GROUP BY month ORDER BY month DESC LIMIT ${months}`);
  return rows.map((r) => ({
    month: r.month,
    invoices: r.invoices,
    credits: r.credits,
    net: centsOf(r.net),
    tax: centsOf(r.tax),
    gross: centsOf(r.gross),
    credited: centsOf(r.credited),
  }));
}

export interface TruckInvoiceRow {
  invoice_id: string;
  number: string | null;
  status: string;
  line_status: string;
  invoice_date: string | null;
  customer_name: string;
  workslip_id: string;
  workslip_number: string;
  service_date: string;
  ticket_reference: string;
  unit_number: string;
  quantity: string;
  unit_code: string;
  net: number | null;
  tax: number | null;
  gross: number | null;
}

/** FL04: every invoice line for one truck's tickets (issued, credited and on drafts). */
export async function truckInvoices(ctx: Ctx, truckId: string, tx: Db = db()) {
  requirePermission(ctx, "invoice.manage");
  if (!isUuid(truckId)) throw notFound("Truck");
  const raw = await tx.many<
    Omit<TruckInvoiceRow, "net" | "tax" | "gross"> & {
      net_cents: string | null;
      tax_cents: string | null;
      gross_cents: string | null;
    }
  >(sql`
    SELECT i.id AS invoice_id, i.number, i.status, l.status AS line_status, i.invoice_date,
           c.name AS customer_name, l.workslip_id, w.number AS workslip_number, ap.service_date,
           ap.ticket_reference, ap.unit_number, l.quantity, l.unit_code, l.net_cents, l.tax_cents, l.gross_cents
    FROM invoice_line l
    JOIN invoice i ON i.id = l.invoice_id
    JOIN customer c ON c.id = i.customer_id
    JOIN workslip w ON w.id = l.workslip_id
    JOIN workslip_approval ap ON ap.id = l.approval_id
    WHERE l.company_id = ${ctx.companyId} AND ap.truck_id = ${truckId} AND l.status <> 'released'
    ORDER BY ap.service_date DESC, w.number DESC
    LIMIT 500`);
  const rows: TruckInvoiceRow[] = raw.map(({ net_cents, tax_cents, gross_cents, ...r }) => ({
    ...r,
    net: net_cents === null ? null : centsOf(net_cents),
    tax: tax_cents === null ? null : centsOf(tax_cents),
    gross: gross_cents === null ? null : centsOf(gross_cents),
  }));
  const issued = rows.filter((r) => r.line_status === "issued");
  const unbilled = await tx.one<{ n: number }>(sql`
    SELECT count(*)::int AS n FROM workslip_approval ap JOIN workslip w ON w.id = ap.workslip_id AND w.status = 'approved'
    WHERE ap.company_id = ${ctx.companyId} AND ap.truck_id = ${truckId} AND ap.superseded_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM invoice_line x WHERE x.workslip_id = w.id AND x.status IN ('reserved', 'issued'))`);
  return {
    rows,
    summary: {
      invoicedTickets: issued.length,
      net: issued.reduce((s, r) => s + (r.net ?? 0), 0),
      gross: issued.reduce((s, r) => s + (r.gross ?? 0), 0),
      onDrafts: rows.filter((r) => r.line_status === "reserved").length,
      unbilled: unbilled.n,
    },
  };
}
