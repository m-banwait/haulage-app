import { addDays, compareDates, daysBetween, todayIn } from "@/lib/dates";
import { db, sql, type Db } from "@/lib/db";
import { centsOf } from "@/lib/money";
import { termsDays } from "@/lib/payPeriods";
import { can, type Ctx } from "@/server/context";
import { forbidden, notFound } from "@/server/errors";
import { isUuid, likePattern } from "./common";
import {
  billRights,
  canSeeBills,
  expectedPay,
  readBillSettings,
  requireBillView,
  type BillStatus,
  type HoldReason,
  type PayeeKind,
  type PayStatus,
  type PurchaseTaxRule,
} from "./payables";

/**
 * UI04 and reports for driver and broker bills: what each ticket's pay is doing, the bill queues,
 * holds and exceptions. Read-only. Pay amounts are shown to people who can see bills; the gross
 * margin (customer charge less agreed pay) only to those who can also see rates.
 */

const APPROACHING_DAYS = 7;

/** Net money applied to each issued line (allocations less reversals). */
function appliedSql(companyId: string) {
  return sql`(
    SELECT a.invoice_line_id, sum(a.amount_cents - coalesce(rv.total, 0))::bigint AS applied
    FROM receipt_allocation a
    LEFT JOIN (SELECT allocation_id, sum(amount_cents) AS total FROM allocation_reversal
               WHERE company_id = ${companyId} GROUP BY allocation_id) rv ON rv.allocation_id = a.id
    WHERE a.company_id = ${companyId}
    GROUP BY a.invoice_line_id)`;
}

export interface TicketPay {
  workslip_id: string;
  workslip_number: string;
  ticket_reference: string;
  service_date: string;
  truck_id: string;
  unit_number: string;
  payee_type: PayeeKind;
  payee_id: string;
  payee_name: string;
  quantity: string;
  unit_code: string;
  job_name: string | null;
  invoice_id: string | null;
  invoice_number: string | null;
  invoice_net: number | null;
  customer_gross: number | null;
  customer_paid: number;
  obligation_id: string | null;
  agreed_net: number | null;
  rate_source: string | null;
  due_date: string;
  age_days: number;
  due: "overdue" | "approaching" | null;
  bill_id: string | null;
  bill_number: string | null;
  bill_status: BillStatus | null;
  bill_on_hold: boolean;
  line_id: string | null;
  line_net: number | null;
  line_tax: number | null;
  line_gross: number | null;
  tax_code: string | null;
  early_settled_on: string | null;
  holds: Array<{ id: string; reason: HoldReason; detail: string; owner: string; since: string }>;
  status: PayStatus;
}

export interface TicketPayFilters {
  payeeType?: PayeeKind;
  payeeId?: string;
  truckId?: string;
  workslipIds?: string[];
  status?: PayStatus[];
  from?: string;
  to?: string;
  q?: string;
}

/** Every approved ticket with where its pay stands. */
export async function ticketPays(
  tx: Db,
  ctx: Ctx,
  filters: TicketPayFilters = {},
  opts: { withAgreed?: boolean; limit?: number } = {},
): Promise<TicketPay[]> {
  const today = todayIn(ctx.timezone);
  const settings = await readBillSettings(tx, ctx.companyId);
  const pattern = likePattern(filters.q);
  const rows = await tx.many<{
    workslip_id: string;
    workslip_number: string;
    ticket_reference: string;
    service_date: string;
    truck_id: string;
    unit_number: string;
    assignment_type: "drivered" | "brokered";
    payee_id: string;
    payee_name: string;
    payment_terms: string | null;
    quantity: string;
    unit_code: string;
    job_name: string | null;
    invoice_id: string | null;
    invoice_number: string | null;
    invoice_net: string | null;
    gross_cents: string | null;
    applied: string | null;
    obligation_id: string | null;
    agreed_net: string | null;
    rate_source: string | null;
    obligation_due: string | null;
    bill_id: string | null;
    bill_number: string | null;
    bill_status: BillStatus | null;
    on_hold: boolean | null;
    line_id: string | null;
    line_net: string | null;
    line_tax: string | null;
    line_gross: string | null;
    tax_code: string | null;
    early_settled_on: string | null;
    holds: Array<{ id: string; reason: HoldReason; detail: string; owner: string; since: string }> | null;
  }>(sql`
    SELECT ap.workslip_id, w.number AS workslip_number, ap.ticket_reference, ap.service_date, ap.truck_id,
           ap.unit_number, ap.assignment_type, coalesce(ap.driver_id, ap.broker_id) AS payee_id, ap.payee_name,
           coalesce(d.payment_terms, k.payment_terms) AS payment_terms, ap.quantity::text AS quantity,
           u.code AS unit_code, j.name AS job_name,
           i.id AS invoice_id, i.number AS invoice_number, il.net_cents AS invoice_net, il.gross_cents, apl.applied,
           o.id AS obligation_id, o.net_cents AS agreed_net, o.rate_source, o.due_date AS obligation_due,
           b.id AS bill_id, b.number AS bill_number, b.status AS bill_status, b.on_hold,
           bl.id AS line_id, bl.net_cents AS line_net, bl.tax_cents AS line_tax, bl.gross_cents AS line_gross,
           bl.tax_code, es.settled_on AS early_settled_on,
           (SELECT json_agg(json_build_object('id', h.id, 'reason', h.reason, 'detail', h.detail, 'owner', h.owner,
                    'since', h.created_at) ORDER BY h.created_at)
              FROM payable_hold h WHERE h.obligation_id = o.id AND h.resolved_at IS NULL) AS holds
    FROM workslip_approval ap
    JOIN workslip w ON w.id = ap.workslip_id
    JOIN unit_of_measure u ON u.id = ap.unit_id
    LEFT JOIN job j ON j.id = ap.job_id
    LEFT JOIN driver d ON d.id = ap.driver_id
    LEFT JOIN broker k ON k.id = ap.broker_id
    LEFT JOIN invoice_line il ON il.workslip_id = ap.workslip_id AND il.company_id = ap.company_id AND il.status = 'issued'
    LEFT JOIN invoice i ON i.id = il.invoice_id
    LEFT JOIN ${appliedSql(ctx.companyId)} apl ON apl.invoice_line_id = il.id
    LEFT JOIN payable_obligation o ON o.workslip_id = ap.workslip_id AND o.company_id = ap.company_id
    LEFT JOIN bill_line bl ON bl.obligation_id = o.id AND bl.status = 'active'
    LEFT JOIN bill b ON b.id = bl.bill_id
    LEFT JOIN obligation_settlement es ON es.obligation_id = o.id AND es.corrected_at IS NULL
    WHERE ap.company_id = ${ctx.companyId} AND ap.superseded_at IS NULL
      ${filters.payeeType ? sql`AND ap.assignment_type = ${filters.payeeType === "driver" ? "drivered" : "brokered"}` : sql.empty}
      ${filters.payeeId ? sql`AND coalesce(ap.driver_id, ap.broker_id) = ${filters.payeeId}` : sql.empty}
      ${filters.truckId ? sql`AND ap.truck_id = ${filters.truckId}` : sql.empty}
      ${filters.workslipIds ? sql`AND ap.workslip_id = ANY(${filters.workslipIds}::uuid[])` : sql.empty}
      ${filters.from ? sql`AND ap.service_date >= ${filters.from}::date` : sql.empty}
      ${filters.to ? sql`AND ap.service_date <= ${filters.to}::date` : sql.empty}
      ${pattern ? sql`AND (w.number ILIKE ${pattern} OR ap.ticket_reference ILIKE ${pattern} OR ap.payee_name ILIKE ${pattern} OR ap.unit_number ILIKE ${pattern})` : sql.empty}
    ORDER BY ap.service_date, w.number
    LIMIT ${opts.limit ?? 2000}`);
  const out: TicketPay[] = rows.map((r) => {
    const gross = r.gross_cents === null ? null : centsOf(r.gross_cents);
    const paid = centsOf(r.applied);
    const covered = gross !== null && gross > 0 && paid === gross;
    const holds = r.holds ?? [];
    const status: PayStatus =
      r.early_settled_on || r.bill_status === "settled"
        ? "settled"
        : r.bill_status === "approved"
          ? "approved"
          : r.bill_status === "draft"
            ? "drafted"
            : holds.length
              ? "held"
              : covered
                ? "eligible"
                : "waiting";
    const due =
      r.obligation_due ?? addDays(r.service_date, termsDays(r.payment_terms, settings.payee_terms_days));
    const open = status !== "settled";
    return {
      workslip_id: r.workslip_id,
      workslip_number: r.workslip_number,
      ticket_reference: r.ticket_reference,
      service_date: r.service_date,
      truck_id: r.truck_id,
      unit_number: r.unit_number,
      payee_type: r.assignment_type === "drivered" ? "driver" : "broker",
      payee_id: r.payee_id,
      payee_name: r.payee_name,
      quantity: r.quantity,
      unit_code: r.unit_code,
      job_name: r.job_name,
      invoice_id: r.invoice_id,
      invoice_number: r.invoice_number,
      invoice_net: r.invoice_net === null ? null : centsOf(r.invoice_net),
      customer_gross: gross,
      customer_paid: paid,
      obligation_id: r.obligation_id,
      agreed_net:
        r.line_net !== null ? centsOf(r.line_net) : r.agreed_net === null ? null : centsOf(r.agreed_net),
      rate_source: r.rate_source,
      due_date: due,
      age_days: Math.max(0, daysBetween(r.service_date, today)),
      due: !open
        ? null
        : compareDates(due, today) < 0
          ? "overdue"
          : daysBetween(today, due) <= APPROACHING_DAYS
            ? "approaching"
            : null,
      bill_id: r.bill_id,
      bill_number: r.bill_number,
      bill_status: r.bill_status,
      bill_on_hold: Boolean(r.on_hold),
      line_id: r.line_id,
      line_net: r.line_net === null ? null : centsOf(r.line_net),
      line_tax: r.line_tax === null ? null : centsOf(r.line_tax),
      line_gross: r.line_gross === null ? null : centsOf(r.line_gross),
      tax_code: r.tax_code,
      early_settled_on: r.early_settled_on,
      holds,
      status,
    };
  });
  const filtered = filters.status ? out.filter((t) => filters.status!.includes(t.status)) : out;
  if (opts.withAgreed) {
    const missing = filtered.filter((t) => t.agreed_net === null).map((t) => t.workslip_id);
    const expected = await expectedPay(tx, ctx.companyId, missing);
    for (const t of filtered) {
      if (t.agreed_net === null) t.agreed_net = expected.get(t.workslip_id)?.net ?? null;
    }
  }
  return filtered;
}

// ---------------------------------------------------------------------------------- Queues

export interface QueueTotals {
  waiting: { count: number; amount: number; unknown: number };
  held: { count: number; amount: number };
  draft: { bills: number; amount: number };
  approved: { bills: number; amount: number; onHold: number };
  settled: { bills: number; amount: number };
  overdue: number;
  approaching: number;
  exceptions: number;
}

export async function queueTotals(ctx: Ctx, type: PayeeKind, tx: Db = db()): Promise<QueueTotals> {
  requireBillView(ctx);
  const tickets = await ticketPays(
    tx,
    ctx,
    { payeeType: type, status: ["waiting", "held", "eligible"] },
    { withAgreed: true },
  );
  const sum = (list: TicketPay[]) => list.reduce((s, t) => s + (t.agreed_net ?? 0), 0);
  const waiting = tickets.filter((t) => t.status === "waiting" || t.status === "eligible");
  const held = tickets.filter((t) => t.status === "held");
  const bills = await tx.many<{ status: BillStatus; on_hold: boolean; n: number; amount: string }>(sql`
    SELECT b.status, b.on_hold, count(DISTINCT b.id)::int AS n, coalesce(sum(l.gross_cents), 0)::bigint AS amount
    FROM bill b LEFT JOIN bill_line l ON l.bill_id = b.id AND l.status = 'active'
    WHERE b.company_id = ${ctx.companyId} AND b.payee_type = ${type} AND b.status = 'draft'
    GROUP BY b.status, b.on_hold
    UNION ALL
    SELECT b.status, b.on_hold, count(*)::int, sum(b.approved_gross_cents)::bigint
    FROM bill b WHERE b.company_id = ${ctx.companyId} AND b.payee_type = ${type} AND b.status IN ('approved', 'settled')
    GROUP BY b.status, b.on_hold`);
  const pick = (status: BillStatus, hold?: boolean) =>
    bills.filter((b) => b.status === status && (hold === undefined || b.on_hold === hold));
  const add = (list: typeof bills) => ({
    bills: list.reduce((s, b) => s + b.n, 0),
    amount: list.reduce((s, b) => s + centsOf(b.amount), 0),
  });
  const ex = await tx.one<{ n: number }>(sql`
    SELECT count(*)::int AS n FROM payable_exception e JOIN payable_obligation o ON o.id = e.obligation_id
    WHERE e.company_id = ${ctx.companyId} AND e.resolved_at IS NULL AND o.payee_type = ${type}`);
  const open = tickets.filter((t) => t.status !== "settled");
  return {
    waiting: {
      count: waiting.length,
      amount: sum(waiting),
      unknown: waiting.filter((t) => t.agreed_net === null).length,
    },
    held: { count: held.length, amount: sum(held) },
    draft: add(pick("draft")),
    approved: { ...add(pick("approved")), onHold: pick("approved", true).reduce((s, b) => s + b.n, 0) },
    settled: add(pick("settled")),
    overdue: open.filter((t) => t.due === "overdue").length,
    approaching: open.filter((t) => t.due === "approaching").length,
    exceptions: ex.n + pick("approved", true).reduce((s, b) => s + b.n, 0),
  };
}

export interface BillSummary {
  id: string;
  payee_type: PayeeKind;
  payee_id: string;
  payee_name: string;
  number: string | null;
  status: BillStatus;
  on_hold: boolean;
  period_start: string;
  period_end: string;
  lines: number;
  net: number;
  tax: number;
  gross: number;
  due_date: string | null;
  approved_at: string | null;
  settled_on: string | null;
  settlement_reference: string | null;
}

export async function listBills(
  ctx: Ctx,
  filters: { payeeType?: PayeeKind; payeeId?: string; status?: BillStatus[]; q?: string } = {},
  tx: Db = db(),
): Promise<BillSummary[]> {
  requireBillView(ctx);
  const pattern = likePattern(filters.q);
  const rows = await tx.many<{
    id: string;
    payee_type: PayeeKind;
    payee_key: string;
    payee_name: string;
    number: string | null;
    status: BillStatus;
    on_hold: boolean;
    period_start: string;
    period_end: string;
    lines: number;
    net: string;
    tax: string;
    gross: string;
    approved_net_cents: string | null;
    approved_tax_cents: string | null;
    approved_gross_cents: string | null;
    due_date: string | null;
    approved_at: string | null;
    settled_on: string | null;
    reference: string | null;
  }>(sql`
    SELECT b.id, b.payee_type, b.payee_key, coalesce(d.display_name, k.display_name) AS payee_name, b.number, b.status,
           b.on_hold, b.period_start, b.period_end, b.approved_net_cents, b.approved_tax_cents, b.approved_gross_cents,
           b.due_date, b.approved_at, s.settled_on, s.reference,
           count(l.id)::int AS lines, coalesce(sum(l.net_cents), 0)::text AS net, coalesce(sum(l.tax_cents), 0)::text AS tax,
           coalesce(sum(l.gross_cents), 0)::text AS gross
    FROM bill b
    LEFT JOIN driver d ON d.id = b.driver_id LEFT JOIN broker k ON k.id = b.broker_id
    LEFT JOIN bill_line l ON l.bill_id = b.id AND (l.status = 'active' OR b.status = 'cancelled')
    LEFT JOIN bill_settlement s ON s.bill_id = b.id AND s.corrected_at IS NULL
    WHERE b.company_id = ${ctx.companyId}
      ${filters.payeeType ? sql`AND b.payee_type = ${filters.payeeType}` : sql.empty}
      ${filters.payeeId ? sql`AND b.payee_key = ${filters.payeeId}` : sql.empty}
      ${filters.status ? sql`AND b.status = ANY(${filters.status}::text[])` : sql.empty}
      ${pattern ? sql`AND (b.number ILIKE ${pattern} OR d.display_name ILIKE ${pattern} OR k.display_name ILIKE ${pattern})` : sql.empty}
    GROUP BY b.id, d.display_name, k.display_name, s.settled_on, s.reference
    ORDER BY CASE b.status WHEN 'draft' THEN 0 WHEN 'approved' THEN 1 WHEN 'settled' THEN 2 ELSE 3 END,
             b.period_start DESC, payee_name
    LIMIT 500`);
  return rows.map((r) => {
    const frozen = r.approved_gross_cents !== null;
    return {
      id: r.id,
      payee_type: r.payee_type,
      payee_id: r.payee_key,
      payee_name: r.payee_name,
      number: r.number,
      status: r.status,
      on_hold: r.on_hold,
      period_start: r.period_start,
      period_end: r.period_end,
      lines: r.lines,
      net: frozen ? centsOf(r.approved_net_cents) : centsOf(r.net),
      tax: frozen ? centsOf(r.approved_tax_cents) : centsOf(r.tax),
      gross: frozen ? centsOf(r.approved_gross_cents) : centsOf(r.gross),
      due_date: r.due_date,
      approved_at: r.approved_at,
      settled_on: r.settled_on,
      settlement_reference: r.reference,
    };
  });
}

export interface HoldRow {
  id: string;
  obligation_id: string;
  reason: HoldReason;
  detail: string;
  owner: string;
  since: string;
  ticket: TicketPay;
}

export async function listHolds(ctx: Ctx, type: PayeeKind, tx: Db = db()): Promise<HoldRow[]> {
  requireBillView(ctx);
  const tickets = await ticketPays(tx, ctx, { payeeType: type, status: ["held"] }, { withAgreed: true });
  return tickets.flatMap((t) => t.holds.map((h) => ({ ...h, obligation_id: t.obligation_id!, ticket: t })));
}

export interface ExceptionRow {
  kind: "coverage_lost_after_settlement" | "payee_changed" | "bill_on_hold";
  id: string;
  bill_id: string | null;
  bill_number: string | null;
  payee_name: string;
  workslip_id: string | null;
  workslip_number: string | null;
  detail: string;
  since: string;
}

export async function listPayableExceptions(
  ctx: Ctx,
  type: PayeeKind,
  tx: Db = db(),
): Promise<ExceptionRow[]> {
  requireBillView(ctx);
  const ex = await tx.many<ExceptionRow>(sql`
    SELECT e.kind, e.id, e.bill_id, b.number AS bill_number, coalesce(d.display_name, k.display_name) AS payee_name,
           o.workslip_id, w.number AS workslip_number, e.detail, e.created_at AS since
    FROM payable_exception e JOIN payable_obligation o ON o.id = e.obligation_id
    JOIN workslip w ON w.id = o.workslip_id
    LEFT JOIN bill b ON b.id = e.bill_id
    LEFT JOIN driver d ON d.id = o.driver_id LEFT JOIN broker k ON k.id = o.broker_id
    WHERE e.company_id = ${ctx.companyId} AND e.resolved_at IS NULL AND o.payee_type = ${type}
    ORDER BY e.created_at`);
  const held = await tx.many<ExceptionRow>(sql`
    SELECT 'bill_on_hold' AS kind, b.id, b.id AS bill_id, b.number AS bill_number,
           coalesce(d.display_name, k.display_name) AS payee_name, NULL::uuid AS workslip_id, NULL AS workslip_number,
           b.hold_reason AS detail, b.held_at AS since
    FROM bill b LEFT JOIN driver d ON d.id = b.driver_id LEFT JOIN broker k ON k.id = b.broker_id
    WHERE b.company_id = ${ctx.companyId} AND b.payee_type = ${type} AND b.status = 'approved' AND b.on_hold
    ORDER BY b.held_at`);
  return [...held, ...ex];
}

// ---------------------------------------------------------------------------------- One bill

export async function getBill(ctx: Ctx, id: string, tx: Db = db()) {
  requireBillView(ctx);
  if (!isUuid(id)) throw notFound("Bill");
  const b = await tx.maybeOne<{
    id: string;
    payee_type: PayeeKind;
    payee_key: string;
    payee_name: string;
    payment_terms: string | null;
    period_start: string;
    period_end: string;
    status: BillStatus;
    revision: number;
    number: string | null;
    on_hold: boolean;
    hold_reason: string | null;
    held_at: string | null;
    approved_at: string | null;
    approved_by_name: string | null;
    approved_by: string | null;
    approved_net_cents: string | null;
    approved_tax_cents: string | null;
    approved_gross_cents: string | null;
    terms_days: number | null;
    due_date: string | null;
    pdf_file_id: string | null;
    closed_at: string | null;
    cancelled_at: string | null;
    cancel_reason: string | null;
    cancelled_by_name: string | null;
    created_at: string;
  }>(sql`
    SELECT b.*, coalesce(d.display_name, k.display_name) AS payee_name,
           coalesce(d.payment_terms, k.payment_terms) AS payment_terms,
           ua.name AS approved_by_name, uc.name AS cancelled_by_name
    FROM bill b
    LEFT JOIN driver d ON d.id = b.driver_id LEFT JOIN broker k ON k.id = b.broker_id
    LEFT JOIN auth_user ua ON ua.id = b.approved_by LEFT JOIN auth_user uc ON uc.id = b.cancelled_by
    WHERE b.id = ${id} AND b.company_id = ${ctx.companyId}`);
  if (!b) throw notFound("Bill");
  const lines = await tx.many<{
    id: string;
    obligation_id: string;
    workslip_id: string;
    workslip_number: string;
    ticket_reference: string;
    service_date: string;
    truck_id: string;
    unit_number: string;
    job_name: string | null;
    quantity: string;
    unit_code: string;
    basis: string;
    rate: string | null;
    net_cents: string;
    tax_code: string;
    tax_rate: string;
    tax_cents: string;
    gross_cents: string;
    status: "active" | "withdrawn";
    added_at: string;
    withdrawn_at: string | null;
    withdrawn_reason: string | null;
    override_reason: string | null;
  }>(sql`
    SELECT l.id, l.obligation_id, l.workslip_id, l.workslip_number, l.ticket_reference, l.service_date, l.truck_id,
           l.unit_number, l.job_name, l.quantity::text AS quantity, l.unit_code, l.basis, l.rate::text AS rate,
           l.net_cents, l.tax_code, l.tax_rate::text AS tax_rate, l.tax_cents, l.gross_cents, l.status, l.added_at,
           l.withdrawn_at, l.withdrawn_reason, o.override_reason
    FROM bill_line l JOIN payable_obligation o ON o.id = l.obligation_id
    WHERE l.bill_id = ${b.id} ORDER BY l.service_date, l.workslip_number, l.added_at`);
  const ws = [...new Set(lines.map((l) => l.workslip_id))];
  const coverage = await tx.many<{
    workslip_id: string;
    invoice_id: string;
    invoice_number: string;
    gross_cents: string;
    applied: string | null;
  }>(sql`
    SELECT il.workslip_id, i.id AS invoice_id, i.number AS invoice_number, il.gross_cents, apl.applied
    FROM invoice_line il JOIN invoice i ON i.id = il.invoice_id
    LEFT JOIN ${appliedSql(ctx.companyId)} apl ON apl.invoice_line_id = il.id
    WHERE il.company_id = ${ctx.companyId} AND il.status = 'issued' AND il.workslip_id = ANY(${ws}::uuid[])`);
  const receipts =
    can(ctx, "receipt.post") || can(ctx, "bill.manage")
      ? await tx.many<{ workslip_id: string; receipt_id: string; receipt_number: string; net: string }>(sql`
        SELECT a.workslip_id, r.id AS receipt_id, r.number AS receipt_number,
               (a.amount_cents - coalesce((SELECT sum(v.amount_cents) FROM allocation_reversal v WHERE v.allocation_id = a.id), 0))::text AS net
        FROM receipt_allocation a JOIN receipt r ON r.id = a.receipt_id
        WHERE a.company_id = ${ctx.companyId} AND a.workslip_id = ANY(${ws}::uuid[])
        ORDER BY a.created_at`)
      : [];
  const holds = await tx.many<{ obligation_id: string; reason: HoldReason; detail: string }>(sql`
    SELECT obligation_id, reason, detail FROM payable_hold
    WHERE company_id = ${ctx.companyId} AND resolved_at IS NULL
      AND obligation_id = ANY(${lines.map((l) => l.obligation_id)}::uuid[])`);
  const settlements = await tx.many<{
    id: string;
    settled_on: string;
    method_name: string;
    reference: string | null;
    amount_cents: string;
    note: string | null;
    recorded_by_name: string | null;
    recorded_at: string;
    corrected_at: string | null;
    correction_reason: string | null;
  }>(sql`
    SELECT s.id, s.settled_on, s.method_name, s.reference, s.amount_cents, s.note, u.name AS recorded_by_name,
           s.recorded_at, s.corrected_at, s.correction_reason
    FROM bill_settlement s LEFT JOIN auth_user u ON u.id = s.recorded_by
    WHERE s.bill_id = ${b.id} ORDER BY s.recorded_at`);
  const docs = await tx.many<{
    id: string;
    kind: string;
    number: string;
    workslip_id: string;
    net_cents: string;
    tax_cents: string;
    itc_status: string;
  }>(sql`
    SELECT d.id, d.kind, d.number, l.workslip_id, l.net_cents, l.tax_cents, d.itc_status
    FROM supplier_document_line l JOIN supplier_document d ON d.id = l.document_id
    WHERE d.company_id = ${ctx.companyId} AND d.status = 'recorded' AND l.workslip_id = ANY(${ws}::uuid[])
    ORDER BY d.document_date`);
  const exceptions = await tx.many<{ id: string; kind: string; detail: string; created_at: string }>(sql`
    SELECT id, kind, detail, created_at FROM payable_exception
    WHERE bill_id = ${b.id} AND resolved_at IS NULL ORDER BY created_at`);
  const covByWs = new Map(coverage.map((c) => [c.workslip_id, c]));
  const active = lines.filter((l) => l.status === "active");
  const shaped = lines.map((l) => {
    const c = covByWs.get(l.workslip_id);
    const gross = c ? centsOf(c.gross_cents) : null;
    const paid = c ? centsOf(c.applied) : 0;
    return {
      ...l,
      net: centsOf(l.net_cents),
      tax: centsOf(l.tax_cents),
      gross: centsOf(l.gross_cents),
      coverage: c
        ? {
            invoice_id: c.invoice_id,
            invoice_number: c.invoice_number,
            gross: gross!,
            paid,
            full: gross! > 0 && paid === gross,
          }
        : null,
      receipts: receipts
        .filter((r) => r.workslip_id === l.workslip_id && centsOf(r.net) !== 0)
        .map((r) => ({ id: r.receipt_id, number: r.receipt_number, amount: centsOf(r.net) })),
      holds: holds.filter((h) => h.obligation_id === l.obligation_id),
      documents: docs
        .filter((d) => d.workslip_id === l.workslip_id)
        .map((d) => ({ ...d, net: centsOf(d.net_cents), tax: centsOf(d.tax_cents) })),
    };
  });
  const totals = {
    net: active.reduce((s, l) => s + centsOf(l.net_cents), 0),
    tax: active.reduce((s, l) => s + centsOf(l.tax_cents), 0),
    gross: active.reduce((s, l) => s + centsOf(l.gross_cents), 0),
  };
  const frozen =
    b.approved_gross_cents !== null
      ? {
          net: centsOf(b.approved_net_cents),
          tax: centsOf(b.approved_tax_cents),
          gross: centsOf(b.approved_gross_cents),
        }
      : null;
  const shapedActive = shaped.filter((l) => l.status === "active");
  const blockers = [
    ...shapedActive
      .filter((l) => !l.coverage?.full)
      .map((l) => `${l.workslip_number} is no longer fully paid by the customer.`),
    ...shapedActive.filter((l) => l.holds.length).map((l) => `${l.workslip_number} has an open hold.`),
  ];
  const settings = await readBillSettings(tx, ctx.companyId);
  const proposedTerms = termsDays(b.payment_terms, settings.payee_terms_days);
  return {
    ...b,
    lines: shaped,
    totals,
    frozen,
    settlements: settlements.map((s) => ({ ...s, amount: centsOf(s.amount_cents) })),
    exceptions,
    blockers,
    proposedTerms,
    rights: await billRights(ctx, tx),
  };
}

// ---------------------------------------------------------------------------------- Ticket, truck, payee

/** The pay side of one workslip, for its page (restricted to people who can see bills). */
export async function ticketPayable(ctx: Ctx, workslipId: string, tx: Db = db()) {
  if (!canSeeBills(ctx) || !isUuid(workslipId)) return null;
  const [t] = await ticketPays(tx, ctx, { workslipIds: [workslipId] }, { withAgreed: true });
  if (!t) return null;
  const early = t.obligation_id
    ? await tx.maybeOne<{
        id: string;
        settled_on: string;
        method_name: string;
        reference: string | null;
        amount_cents: string;
        reason: string;
        evidence_file_id: string | null;
      }>(sql`
        SELECT id, settled_on, method_name, reference, amount_cents, reason, evidence_file_id FROM obligation_settlement
        WHERE obligation_id = ${t.obligation_id} AND corrected_at IS NULL`)
    : null;
  const docs = await tx.many<{
    id: string;
    kind: string;
    number: string;
    net_cents: string;
    tax_cents: string;
  }>(sql`
    SELECT d.id, d.kind, d.number, l.net_cents, l.tax_cents FROM supplier_document_line l
    JOIN supplier_document d ON d.id = l.document_id
    WHERE l.workslip_id = ${workslipId} AND d.company_id = ${ctx.companyId} AND d.status = 'recorded'
    ORDER BY d.document_date`);
  return {
    ...t,
    early: early ? { ...early, amount: centsOf(early.amount_cents) } : null,
    documents: docs.map((d) => ({ ...d, net: centsOf(d.net_cents), tax: centsOf(d.tax_cents) })),
    rights: await billRights(ctx, tx),
  };
}

/** FL04: a truck's driver or broker costs and, for people who see rates, its estimated margin. */
export async function truckCosts(ctx: Ctx, truckId: string, tx: Db = db()) {
  if (!canSeeBills(ctx)) throw forbidden();
  const tickets = await ticketPays(tx, ctx, { truckId }, { withAgreed: true, limit: 500 });
  const by = (s: PayStatus) => tickets.filter((t) => t.status === s);
  const sum = (list: TicketPay[]) => list.reduce((a, t) => a + (t.agreed_net ?? 0), 0);
  const showMargin = can(ctx, "rates.view");
  const priced = tickets.filter((t) => t.agreed_net !== null && t.invoice_net !== null);
  return {
    tickets: tickets.reverse(),
    totals: (["waiting", "eligible", "held", "drafted", "approved", "settled"] as PayStatus[]).map((s) => ({
      status: s,
      count: by(s).length,
      amount: sum(by(s)),
    })),
    missingCost: tickets.filter((t) => t.agreed_net === null).length,
    margin: showMargin
      ? {
          tickets: priced.length,
          invoiced: priced.reduce((a, t) => a + t.invoice_net!, 0),
          cost: priced.reduce((a, t) => a + t.agreed_net!, 0),
        }
      : null,
  };
}

/** The payee's purchase GST/HST rule and who decided it (T04). */
export async function payeeTaxRule(ctx: Ctx, type: PayeeKind, payeeId: string, tx: Db = db()) {
  if (!canSeeBills(ctx) || !isUuid(payeeId)) return null;
  const table = sql.raw(type === "driver" ? "driver" : "broker");
  return tx.maybeOne<{
    rule: PurchaseTaxRule;
    reason: string | null;
    decided_by_name: string | null;
    decided_on: string | null;
  }>(sql`
    SELECT p.purchase_tax_rule AS rule, p.purchase_tax_reason AS reason, u.name AS decided_by_name,
           p.purchase_tax_decided_on::text AS decided_on
    FROM ${table} p LEFT JOIN auth_user u ON u.id = p.purchase_tax_decided_by
    WHERE p.id = ${payeeId} AND p.company_id = ${ctx.companyId}`);
}

export async function payeeBills(ctx: Ctx, type: PayeeKind, payeeId: string, tx: Db = db()) {
  if (!canSeeBills(ctx) || !isUuid(payeeId)) return null;
  const tickets = await ticketPays(tx, ctx, { payeeType: type, payeeId }, { withAgreed: true, limit: 1000 });
  const bills = await listBills(ctx, { payeeType: type, payeeId }, tx);
  const by = (s: PayStatus) => tickets.filter((t) => t.status === s);
  return {
    totals: (["waiting", "eligible", "held", "drafted", "approved", "settled"] as PayStatus[]).map((s) => ({
      status: s,
      count: by(s).length,
      amount: by(s).reduce((a, t) => a + (t.agreed_net ?? 0), 0),
    })),
    bills: bills.slice(0, 12),
  };
}

// ---------------------------------------------------------------------------------- Reports and overview

export interface PayeeReportRow {
  payee_type: PayeeKind;
  payee_id: string;
  payee_name: string;
  counts: Record<PayStatus, number>;
  amounts: Record<PayStatus, number>;
  missing: number;
  invoiced: number;
  cost: number;
}

/** Reports → Bills and payees: tickets by payee and where their pay stands, with restricted margin. */
export async function payeeReport(ctx: Ctx, range: { from?: string; to?: string }, tx: Db = db()) {
  requireBillView(ctx);
  const tickets = await ticketPays(
    tx,
    ctx,
    { from: range.from, to: range.to },
    { withAgreed: true, limit: 5000 },
  );
  const rows = new Map<string, PayeeReportRow>();
  const zero = () => ({ waiting: 0, eligible: 0, held: 0, drafted: 0, approved: 0, settled: 0 });
  for (const t of tickets) {
    let r = rows.get(t.payee_id);
    if (!r) {
      r = {
        payee_type: t.payee_type,
        payee_id: t.payee_id,
        payee_name: t.payee_name,
        counts: zero(),
        amounts: zero(),
        missing: 0,
        invoiced: 0,
        cost: 0,
      };
      rows.set(t.payee_id, r);
    }
    r.counts[t.status]++;
    r.amounts[t.status] += t.agreed_net ?? 0;
    if (t.agreed_net === null) r.missing++;
    if (t.agreed_net !== null && t.invoice_net !== null) {
      r.invoiced += t.invoice_net;
      r.cost += t.agreed_net;
    }
  }
  const list = [...rows.values()].sort(
    (a, b) => a.payee_type.localeCompare(b.payee_type) || a.payee_name.localeCompare(b.payee_name),
  );
  return { rows: list, showMargin: can(ctx, "rates.view") };
}

/** Overview card: what needs finance attention on the pay side, for drivers and brokers. */
export async function billsOverview(ctx: Ctx, tx: Db = db()) {
  if (!canSeeBills(ctx)) return null;
  const today = todayIn(ctx.timezone);
  const rows = await tx.many<{
    kind: PayeeKind;
    drafts: number;
    approved: number;
    approved_gross: string;
    overdue: number;
    held_bills: number;
    holds: number;
    exceptions: number;
  }>(sql`
    SELECT k.kind,
      (SELECT count(*)::int FROM bill
        WHERE company_id = ${ctx.companyId} AND payee_type = k.kind AND status = 'draft') AS drafts,
      (SELECT count(*)::int FROM bill
        WHERE company_id = ${ctx.companyId} AND payee_type = k.kind AND status = 'approved') AS approved,
      (SELECT coalesce(sum(approved_gross_cents), 0) FROM bill
        WHERE company_id = ${ctx.companyId} AND payee_type = k.kind AND status = 'approved') AS approved_gross,
      (SELECT count(*)::int FROM bill
        WHERE company_id = ${ctx.companyId} AND payee_type = k.kind AND status = 'approved'
          AND due_date < ${today}) AS overdue,
      (SELECT count(*)::int FROM bill
        WHERE company_id = ${ctx.companyId} AND payee_type = k.kind AND status = 'approved' AND on_hold) AS held_bills,
      (SELECT count(DISTINCT h.obligation_id)::int FROM payable_hold h
        JOIN payable_obligation o ON o.id = h.obligation_id
        WHERE h.company_id = ${ctx.companyId} AND o.payee_type = k.kind AND h.resolved_at IS NULL) AS holds,
      (SELECT count(*)::int FROM payable_exception e
        JOIN payable_obligation o ON o.id = e.obligation_id
        WHERE e.company_id = ${ctx.companyId} AND o.payee_type = k.kind AND e.resolved_at IS NULL) AS exceptions
    FROM (VALUES ('driver'), ('broker')) AS k (kind)`);
  const out = rows.map((r) => ({ ...r, approved_gross: centsOf(r.approved_gross) }));
  const anything = out.some((r) => r.drafts || r.approved || r.holds || r.exceptions);
  return { rows: out, anything };
}

/** Payment methods for recording payments to payees (the same list as receipts). */
export async function payMethods(ctx: Ctx, tx: Db = db()) {
  requireBillView(ctx);
  return tx.many<{ id: string; name: string }>(sql`
    SELECT id, name FROM payment_method WHERE company_id = ${ctx.companyId} AND active ORDER BY sort_order, name`);
}
