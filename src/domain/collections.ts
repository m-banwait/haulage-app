import { addDays, compareDates, daysBetween, todayIn } from "@/lib/dates";
import { db, sql, type Db } from "@/lib/db";
import { centsOf, formatCents } from "@/lib/money";
import { can, requirePermission, type Ctx } from "@/server/context";
import { notFound, validation } from "@/server/errors";
import { renderStatementPdf, type StatementDocument } from "@/server/receiptDocuments";
import { isUuid } from "./common";
import { customerNow, issuerNow, logoBytes } from "./documentParties";
import {
  appliedByLine,
  appliedByReceipt,
  collectionStatus,
  requireReceiptView,
  type CollectionStatus,
} from "./receipts";

/**
 * v0.3 collections: what each ticket, invoice, customer and truck has been paid, all derived
 * from receipt allocations and their reversals. Nothing here stores a balance.
 */

function canSeeMoney(ctx: Ctx) {
  return can(ctx, "invoice.manage") || can(ctx, "receipt.post") || can(ctx, "receipt.reverse");
}

function requireMoneyView(ctx: Ctx) {
  if (!canSeeMoney(ctx)) requirePermission(ctx, "receipt.post");
}

// ---------------------------------------------------------------------------------- Invoices

export interface LineCollection {
  applied: number;
  open: number;
  status: CollectionStatus;
}

export interface InvoiceCollection {
  gross: number;
  applied: number;
  open: number;
  status: CollectionStatus;
  overdue: boolean;
  daysOverdue: number;
  lines: Record<string, LineCollection>;
  receipts: Array<{
    receipt_id: string;
    number: string;
    received_on: string;
    method_name: string;
    reference: string | null;
    applied: number;
  }>;
}

/** Paid and open money for one issued invoice, per ticket, with the receipts that paid it. */
export async function invoiceCollection(
  ctx: Ctx,
  invoiceId: string,
  tx: Db = db(),
): Promise<InvoiceCollection | null> {
  requireMoneyView(ctx);
  if (!isUuid(invoiceId)) return null;
  const inv = await tx.maybeOne<{ status: string; gross_cents: string | null; due_date: string | null }>(sql`
    SELECT status, gross_cents, due_date FROM invoice WHERE company_id = ${ctx.companyId} AND id = ${invoiceId}`);
  if (!inv || (inv.status !== "issued" && inv.status !== "credited")) return null;
  const lines = await tx.many<{ id: string; gross_cents: string; applied: string; status: string }>(sql`
    SELECT l.id, l.gross_cents, l.status, coalesce(x.applied, 0)::text AS applied
    FROM invoice_line l LEFT JOIN ${appliedByLine(ctx.companyId)} x ON x.invoice_line_id = l.id
    WHERE l.company_id = ${ctx.companyId} AND l.invoice_id = ${invoiceId} AND l.status IN ('issued', 'credited')`);
  const out: Record<string, LineCollection> = {};
  let applied = 0;
  let gross = 0;
  for (const l of lines) {
    const g = centsOf(l.gross_cents);
    const a = centsOf(l.applied);
    const open = l.status === "issued" ? g - a : 0;
    out[l.id] = { applied: a, open, status: collectionStatus(g, a) };
    applied += a;
    gross += g;
  }
  const receipts = (
    await tx.many<{
      receipt_id: string;
      number: string;
      received_on: string;
      method_name: string;
      reference: string | null;
      applied: string;
    }>(sql`
      SELECT r.id AS receipt_id, r.number, r.received_on, r.method_name, r.reference,
             sum(a.amount_cents - coalesce((SELECT sum(v.amount_cents) FROM allocation_reversal v WHERE v.allocation_id = a.id), 0))::text AS applied
      FROM receipt_allocation a JOIN receipt r ON r.id = a.receipt_id
      WHERE a.company_id = ${ctx.companyId} AND a.invoice_id = ${invoiceId}
      GROUP BY r.id ORDER BY r.received_on, r.number`)
  ).map((r) => ({ ...r, applied: centsOf(r.applied) }));
  const today = todayIn(ctx.timezone);
  const open = inv.status === "issued" ? gross - applied : 0;
  const daysOverdue = inv.due_date && open > 0 ? Math.max(0, daysBetween(inv.due_date, today)) : 0;
  return {
    gross: centsOf(inv.gross_cents ?? gross),
    applied,
    open,
    status: collectionStatus(gross, applied),
    overdue: daysOverdue > 0,
    daysOverdue,
    lines: out,
    receipts,
  };
}

export interface InvoiceListCollection {
  applied: number;
  open: number;
  status: CollectionStatus;
  overdue: boolean;
}

/** Paid and open money for many invoices at once (the invoice list). */
export async function invoiceCollections(
  ctx: Ctx,
  invoiceIds: string[],
  tx: Db = db(),
): Promise<Record<string, InvoiceListCollection>> {
  if (!canSeeMoney(ctx)) return {};
  const ids = invoiceIds.filter(isUuid);
  if (!ids.length) return {};
  const rows = await tx.many<{
    id: string;
    status: string;
    gross_cents: string;
    due_date: string;
    applied: string;
  }>(sql`
    SELECT i.id, i.status, i.gross_cents, i.due_date,
           coalesce(sum(x.applied), 0)::text AS applied
    FROM invoice i
    JOIN invoice_line l ON l.invoice_id = i.id AND l.status IN ('issued', 'credited')
    LEFT JOIN ${appliedByLine(ctx.companyId)} x ON x.invoice_line_id = l.id
    WHERE i.company_id = ${ctx.companyId} AND i.id = ANY(${ids}::uuid[]) AND i.status IN ('issued', 'credited')
    GROUP BY i.id`);
  const today = todayIn(ctx.timezone);
  const out: Record<string, InvoiceListCollection> = {};
  for (const r of rows) {
    const gross = centsOf(r.gross_cents);
    const applied = centsOf(r.applied);
    const open = r.status === "issued" ? gross - applied : 0;
    out[r.id] = {
      applied,
      open,
      status: collectionStatus(gross, applied),
      overdue: open > 0 && compareDates(r.due_date, today) < 0,
    };
  }
  return out;
}

// ---------------------------------------------------------------------------------- As of a date

export interface OpenInvoiceAsOf {
  invoice_id: string;
  number: string;
  customer_id: string;
  customer_name: string;
  invoice_date: string;
  due_date: string;
  gross: number;
  paid: number;
  open: number;
  days_overdue: number;
}

/**
 * Invoices open on a date: issued on or before it, not credited by then, with money applied
 * and reversed only up to that date counted.
 */
export async function openInvoicesAsOf(
  ctx: Ctx,
  asOf: string,
  opts: { customerId?: string | null } = {},
  tx: Db = db(),
): Promise<OpenInvoiceAsOf[]> {
  const rows = await tx.many<
    Omit<OpenInvoiceAsOf, "gross" | "paid" | "open" | "days_overdue"> & { gross_cents: string; paid: string }
  >(sql`
    SELECT i.id AS invoice_id, i.number, i.customer_id, c.name AS customer_name, i.invoice_date, i.due_date,
           i.gross_cents,
           coalesce((SELECT sum(x.applied) FROM invoice_line l JOIN ${appliedByLine(ctx.companyId, asOf)} x
                     ON x.invoice_line_id = l.id WHERE l.invoice_id = i.id), 0)::text AS paid
    FROM invoice i JOIN customer c ON c.id = i.customer_id
    WHERE i.company_id = ${ctx.companyId} AND i.status IN ('issued', 'credited') AND i.invoice_date <= ${asOf}::date
      AND NOT EXISTS (SELECT 1 FROM credit_note n WHERE n.invoice_id = i.id AND n.credit_date <= ${asOf}::date)
      ${opts.customerId ? sql`AND i.customer_id = ${opts.customerId}` : sql.empty}
    ORDER BY c.name, i.invoice_date, i.number`);
  return rows
    .map(({ gross_cents, paid, ...r }) => {
      const gross = centsOf(gross_cents);
      const p = centsOf(paid);
      return {
        ...r,
        gross,
        paid: p,
        open: gross - p,
        days_overdue: Math.max(0, daysBetween(r.due_date, asOf)),
      };
    })
    .filter((r) => r.open !== 0);
}

/** Unapplied money per customer on a date: receipts received by then and not yet reversed. */
export async function unappliedAsOf(
  ctx: Ctx,
  asOf: string,
  opts: { customerId?: string | null } = {},
  tx: Db = db(),
): Promise<Array<{ customer_id: string; customer_name: string; unapplied: number; receipts: number }>> {
  const rows = await tx.many<{
    customer_id: string;
    customer_name: string;
    unapplied: string;
    receipts: number;
  }>(sql`
    SELECT r.customer_id, c.name AS customer_name,
           sum(r.amount_cents - coalesce(x.applied, 0))::text AS unapplied, count(*)::int AS receipts
    FROM receipt r JOIN customer c ON c.id = r.customer_id
    LEFT JOIN ${appliedByReceipt(ctx.companyId, asOf)} x ON x.receipt_id = r.id
    WHERE r.company_id = ${ctx.companyId} AND r.received_on <= ${asOf}::date
      AND NOT (r.status = 'reversed' AND r.reversed_on <= ${asOf}::date)
      AND r.amount_cents > coalesce(x.applied, 0)
      ${opts.customerId ? sql`AND r.customer_id = ${opts.customerId}` : sql.empty}
    GROUP BY r.customer_id, c.name ORDER BY c.name`);
  return rows.map((r) => ({ ...r, unapplied: centsOf(r.unapplied) }));
}

export const AGING_BUCKETS = ["current", "d1_30", "d31_60", "d61_90", "over_90"] as const;
export type AgingBucket = (typeof AGING_BUCKETS)[number];
export const AGING_LABEL: Record<AgingBucket, string> = {
  current: "Not yet due",
  d1_30: "1–30 days late",
  d31_60: "31–60 days late",
  d61_90: "61–90 days late",
  over_90: "Over 90 days late",
};

export function bucketOf(daysOverdue: number): AgingBucket {
  if (daysOverdue <= 0) return "current";
  if (daysOverdue <= 30) return "d1_30";
  if (daysOverdue <= 60) return "d31_60";
  if (daysOverdue <= 90) return "d61_90";
  return "over_90";
}

export interface AgingRow {
  customer_id: string;
  customer_name: string;
  buckets: Record<AgingBucket, number>;
  open: number;
  unapplied: number;
  balance: number;
}

export interface Aging {
  asOf: string;
  rows: AgingRow[];
  totals: Omit<AgingRow, "customer_id" | "customer_name">;
  invoices: OpenInvoiceAsOf[];
}

const zeroBuckets = (): Record<AgingBucket, number> => ({
  current: 0,
  d1_30: 0,
  d31_60: 0,
  d61_90: 0,
  over_90: 0,
});

/** R04: what customers owe on a date, by how late it is, less money received but not yet applied. */
export async function agingAsOf(
  ctx: Ctx,
  asOf: string,
  opts: { customerId?: string | null } = {},
  tx: Db = db(),
): Promise<Aging> {
  requireReceiptView(ctx);
  const invoices = await openInvoicesAsOf(ctx, asOf, opts, tx);
  const unapplied = await unappliedAsOf(ctx, asOf, opts, tx);
  const by = new Map<string, AgingRow>();
  const row = (id: string, name: string) => {
    let r = by.get(id);
    if (!r) {
      r = { customer_id: id, customer_name: name, buckets: zeroBuckets(), open: 0, unapplied: 0, balance: 0 };
      by.set(id, r);
    }
    return r;
  };
  for (const i of invoices) {
    const r = row(i.customer_id, i.customer_name);
    r.buckets[bucketOf(i.days_overdue)] += i.open;
    r.open += i.open;
  }
  for (const u of unapplied) row(u.customer_id, u.customer_name).unapplied += u.unapplied;
  const rows = [...by.values()].sort((a, b) => a.customer_name.localeCompare(b.customer_name));
  const totals = { buckets: zeroBuckets(), open: 0, unapplied: 0, balance: 0 };
  for (const r of rows) {
    r.balance = r.open - r.unapplied;
    for (const b of AGING_BUCKETS) totals.buckets[b] += r.buckets[b];
    totals.open += r.open;
    totals.unapplied += r.unapplied;
    totals.balance += r.balance;
  }
  return { asOf, rows, totals, invoices };
}

// ---------------------------------------------------------------------------------- Statement

export interface StatementData extends Omit<StatementDocument, "issuer" | "customer" | "logo"> {
  customer_id: string;
  customer_name: string;
}

/**
 * R04 customer statement: an opening balance, every invoice, credit note, payment and returned
 * payment in the period with a running balance, then the invoices still open and their age.
 */
export async function statementData(
  ctx: Ctx,
  customerId: string,
  range: { from: string; to: string },
  tx: Db = db(),
): Promise<StatementData> {
  requireReceiptView(ctx);
  if (!isUuid(customerId)) throw notFound("Customer");
  const customer = await tx.maybeOne<{ name: string }>(sql`
    SELECT name FROM customer WHERE company_id = ${ctx.companyId} AND id = ${customerId}`);
  if (!customer) throw notFound("Customer");
  if (compareDates(range.from, range.to) > 0) {
    throw validation("The start date must be on or before the end date.", {
      from: "Choose an earlier date.",
    });
  }
  const entries = await tx.many<{
    date: string;
    sort: number;
    type: string;
    document: string;
    detail: string | null;
    amount: string;
  }>(sql`
    SELECT invoice_date AS date, 1 AS sort, 'Invoice' AS type, number AS document,
           CASE WHEN customer_reference IS NOT NULL THEN 'Your ref. ' || customer_reference || ' · due ' || to_char(due_date, 'Mon DD, YYYY')
                ELSE 'Due ' || to_char(due_date, 'Mon DD, YYYY') END AS detail,
           gross_cents::text AS amount
    FROM invoice WHERE company_id = ${ctx.companyId} AND customer_id = ${customerId}
      AND status IN ('issued', 'credited') AND invoice_date <= ${range.to}::date
    UNION ALL
    SELECT n.credit_date, 2, 'Credit note', n.number, 'Cancels ' || i.number, (-n.gross_cents)::text
    FROM credit_note n JOIN invoice i ON i.id = n.invoice_id
    WHERE n.company_id = ${ctx.companyId} AND n.customer_id = ${customerId} AND n.credit_date <= ${range.to}::date
    UNION ALL
    SELECT received_on, 3, 'Payment', number,
           method_name || CASE WHEN reference IS NOT NULL THEN ' · ref. ' || reference ELSE '' END,
           (-amount_cents)::text
    FROM receipt WHERE company_id = ${ctx.companyId} AND customer_id = ${customerId} AND received_on <= ${range.to}::date
    UNION ALL
    SELECT reversed_on, 4, 'Payment returned', number, reversal_reason, amount_cents::text
    FROM receipt WHERE company_id = ${ctx.companyId} AND customer_id = ${customerId} AND status = 'reversed'
      AND reversed_on <= ${range.to}::date
    ORDER BY 1, 2, 4`);
  let opening = 0;
  let balance = 0;
  const activity: StatementDocument["activity"] = [];
  for (const e of entries) {
    const amount = centsOf(e.amount);
    if (compareDates(e.date, range.from) < 0) {
      opening += amount;
      balance = opening;
      continue;
    }
    balance += amount;
    activity.push({
      date: e.date,
      type: e.type,
      document: e.document,
      detail: e.detail ?? "",
      charge: amount > 0 ? amount : null,
      credit: amount < 0 ? -amount : null,
      balance,
    });
  }
  if (activity.length === 0) balance = opening;
  const open = await openInvoicesAsOf(ctx, range.to, { customerId }, tx);
  const unapplied = (await unappliedAsOf(ctx, range.to, { customerId }, tx))[0]?.unapplied ?? 0;
  const aging = zeroBuckets();
  for (const i of open) aging[bucketOf(i.days_overdue)] += i.open;
  return {
    customer_id: customerId,
    customer_name: customer.name,
    from: range.from,
    to: range.to,
    opening,
    activity,
    closing: balance,
    openInvoices: open.map((i) => ({
      number: i.number,
      date: i.invoice_date,
      due: i.due_date,
      total: i.gross,
      paid: i.paid,
      open: i.open,
      daysOverdue: i.days_overdue,
    })),
    openTotal: open.reduce((s, i) => s + i.open, 0),
    unapplied,
    aging: AGING_BUCKETS.map((b) => ({ label: AGING_LABEL[b], amount: aging[b] })),
  };
}

export function defaultStatementRange(ctx: Ctx): { from: string; to: string } {
  const to = todayIn(ctx.timezone);
  return { from: addDays(to, -89), to };
}

export async function statementPdf(
  ctx: Ctx,
  customerId: string,
  range: { from: string; to: string },
  tx: Db = db(),
): Promise<{ bytes: Buffer; filename: string }> {
  const data = await statementData(ctx, customerId, range, tx);
  const issuer = await issuerNow(tx, ctx.companyId);
  const customer = await customerNow(tx, ctx.companyId, customerId);
  const bytes = await renderStatementPdf({
    ...data,
    issuer: {
      name: issuer.legalName,
      secondName: issuer.tradeName,
      addressLines: issuer.address,
      gstNumber: issuer.gstNumber,
    },
    customer: { name: customer.name, addressLines: customer.address },
    logo: await logoBytes(tx, ctx.companyId, issuer.logoFileId),
  });
  const safe =
    data.customer_name
      .replace(/[^A-Za-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 40) || "customer";
  return { bytes, filename: `Statement-${safe}-${range.to}.pdf` };
}

// ---------------------------------------------------------------------------------- Customers

export interface CustomerPosition {
  open: number;
  overdue: number;
  openInvoices: number;
  unapplied: number;
  balance: number;
  lastReceipt: { id: string; number: string; received_on: string; amount: number } | null;
}

export async function customerPosition(
  ctx: Ctx,
  customerId: string,
  tx: Db = db(),
): Promise<CustomerPosition | null> {
  if (!can(ctx, "receipt.post") && !can(ctx, "receipt.reverse")) return null;
  if (!isUuid(customerId)) return null;
  const today = todayIn(ctx.timezone);
  const open = await openInvoicesAsOf(ctx, today, { customerId }, tx);
  const unapplied = (await unappliedAsOf(ctx, today, { customerId }, tx))[0]?.unapplied ?? 0;
  const last = await tx.maybeOne<{
    id: string;
    number: string;
    received_on: string;
    amount_cents: string;
  }>(sql`
    SELECT id, number, received_on, amount_cents FROM receipt
    WHERE company_id = ${ctx.companyId} AND customer_id = ${customerId} AND status = 'posted'
    ORDER BY received_on DESC, number DESC LIMIT 1`);
  const openTotal = open.reduce((s, i) => s + i.open, 0);
  return {
    open: openTotal,
    overdue: open.filter((i) => i.days_overdue > 0).reduce((s, i) => s + i.open, 0),
    openInvoices: open.length,
    unapplied,
    balance: openTotal - unapplied,
    lastReceipt: last
      ? {
          id: last.id,
          number: last.number,
          received_on: last.received_on,
          amount: centsOf(last.amount_cents),
        }
      : null,
  };
}

// ---------------------------------------------------------------------------------- Tickets and trucks

export interface TicketCollection {
  invoice_id: string;
  invoice_number: string;
  gross: number;
  applied: number;
  open: number;
  status: CollectionStatus;
  receipts: Array<{ id: string; number: string; received_on: string; applied: number }>;
}

/** Collection facts for one ticket (the workslip page). Null when it is not on an issued invoice. */
export async function ticketCollection(
  ctx: Ctx,
  workslipId: string,
  tx: Db = db(),
): Promise<TicketCollection | null> {
  if (!canSeeMoney(ctx) || !isUuid(workslipId)) return null;
  const line = await tx.maybeOne<{
    id: string;
    invoice_id: string;
    number: string;
    gross_cents: string;
    applied: string;
  }>(sql`
    SELECT l.id, l.invoice_id, i.number, l.gross_cents, coalesce(x.applied, 0)::text AS applied
    FROM invoice_line l JOIN invoice i ON i.id = l.invoice_id
    LEFT JOIN ${appliedByLine(ctx.companyId)} x ON x.invoice_line_id = l.id
    WHERE l.company_id = ${ctx.companyId} AND l.workslip_id = ${workslipId} AND l.status = 'issued'`);
  if (!line) return null;
  const receipts = await tx.many<{ id: string; number: string; received_on: string; applied: string }>(sql`
    SELECT r.id, r.number, r.received_on,
           sum(a.amount_cents - coalesce((SELECT sum(v.amount_cents) FROM allocation_reversal v WHERE v.allocation_id = a.id), 0))::text AS applied
    FROM receipt_allocation a JOIN receipt r ON r.id = a.receipt_id
    WHERE a.invoice_line_id = ${line.id}
    GROUP BY r.id ORDER BY r.received_on, r.number`);
  const gross = centsOf(line.gross_cents);
  const applied = centsOf(line.applied);
  return {
    invoice_id: line.invoice_id,
    invoice_number: line.number,
    gross,
    applied,
    open: gross - applied,
    status: collectionStatus(gross, applied),
    receipts: receipts.map((r) => ({ ...r, applied: centsOf(r.applied) })).filter((r) => r.applied !== 0),
  };
}

export interface TruckCollectionRow {
  workslip_id: string;
  workslip_number: string;
  service_date: string;
  ticket_reference: string;
  unit_number: string;
  invoice_id: string;
  invoice_number: string;
  customer_name: string;
  due_date: string;
  gross: number;
  applied: number;
  open: number;
  status: CollectionStatus;
  overdue: boolean;
  last_paid_on: string | null;
}

/** FL04 Collections tab: money collected and still open on one truck's invoiced tickets. */
export async function truckCollections(ctx: Ctx, truckId: string, tx: Db = db()) {
  requireMoneyView(ctx);
  if (!isUuid(truckId)) throw notFound("Truck");
  const today = todayIn(ctx.timezone);
  const raw = await tx.many<
    Omit<TruckCollectionRow, "gross" | "applied" | "open" | "status" | "overdue"> & {
      gross_cents: string;
      applied: string;
    }
  >(sql`
    SELECT l.workslip_id, w.number AS workslip_number, ap.service_date, ap.ticket_reference, ap.unit_number,
           i.id AS invoice_id, i.number AS invoice_number, c.name AS customer_name, i.due_date, l.gross_cents,
           coalesce(x.applied, 0)::text AS applied,
           (SELECT max(a.applied_on) FROM receipt_allocation a WHERE a.invoice_line_id = l.id) AS last_paid_on
    FROM invoice_line l
    JOIN invoice i ON i.id = l.invoice_id
    JOIN customer c ON c.id = i.customer_id
    JOIN workslip w ON w.id = l.workslip_id
    JOIN workslip_approval ap ON ap.id = l.approval_id
    LEFT JOIN ${appliedByLine(ctx.companyId)} x ON x.invoice_line_id = l.id
    WHERE l.company_id = ${ctx.companyId} AND ap.truck_id = ${truckId} AND l.status = 'issued'
    ORDER BY ap.service_date DESC, w.number DESC
    LIMIT 500`);
  const rows: TruckCollectionRow[] = raw.map(({ gross_cents, applied, ...r }) => {
    const gross = centsOf(gross_cents);
    const a = centsOf(applied);
    const open = gross - a;
    return {
      ...r,
      gross,
      applied: a,
      open,
      status: collectionStatus(gross, a),
      overdue: open > 0 && compareDates(r.due_date, today) < 0,
      last_paid_on: a > 0 ? r.last_paid_on : null,
    };
  });
  return {
    rows,
    summary: {
      invoiced: rows.reduce((s, r) => s + r.gross, 0),
      collected: rows.reduce((s, r) => s + r.applied, 0),
      open: rows.reduce((s, r) => s + r.open, 0),
      overdue: rows.filter((r) => r.overdue).reduce((s, r) => s + r.open, 0),
      paid: rows.filter((r) => r.status === "paid").length,
      partly: rows.filter((r) => r.status === "partly_paid").length,
      unpaid: rows.filter((r) => r.status === "unpaid").length,
    },
  };
}

// ---------------------------------------------------------------------------------- Reports

export interface ReceiptMonth {
  month: string;
  receipts: number;
  received: number;
  reversed: number;
  applied_now: number;
  unapplied_now: number;
}

/** Receipts by the month the money arrived; reversed receipts shown separately. */
export async function receiptsByMonth(ctx: Ctx, months = 12, tx: Db = db()): Promise<ReceiptMonth[]> {
  requireReceiptView(ctx);
  const today = todayIn(ctx.timezone);
  const first = monthsBack(`${today.slice(0, 7)}-01`, months - 1);
  const rows = await tx.many<{
    month: string;
    receipts: number;
    received: string;
    reversed: string;
    applied: string;
  }>(sql`
    SELECT to_char(r.received_on, 'YYYY-MM') AS month, count(*)::int AS receipts,
           sum(CASE WHEN r.status = 'posted' THEN r.amount_cents ELSE 0 END)::text AS received,
           sum(CASE WHEN r.status = 'reversed' THEN r.amount_cents ELSE 0 END)::text AS reversed,
           sum(CASE WHEN r.status = 'posted' THEN coalesce(x.applied, 0) ELSE 0 END)::text AS applied
    FROM receipt r LEFT JOIN ${appliedByReceipt(ctx.companyId)} x ON x.receipt_id = r.id
    WHERE r.company_id = ${ctx.companyId} AND r.received_on >= ${first}::date
    GROUP BY 1 ORDER BY 1 DESC`);
  return rows.map((r) => ({
    month: r.month,
    receipts: r.receipts,
    received: centsOf(r.received),
    reversed: centsOf(r.reversed),
    applied_now: centsOf(r.applied),
    unapplied_now: centsOf(r.received) - centsOf(r.applied),
  }));
}

function monthsBack(firstOfMonth: string, n: number): string {
  let y = Number(firstOfMonth.slice(0, 4));
  let m = Number(firstOfMonth.slice(5, 7)) - n;
  while (m < 1) {
    m += 12;
    y -= 1;
  }
  return `${y}-${String(m).padStart(2, "0")}-01`;
}

export interface AllocationEvent {
  at: Date;
  date: string;
  kind: "applied" | "reversal" | "move" | "receipt_reversed" | "invoice_credited";
  receipt_id: string;
  receipt_number: string;
  customer_name: string;
  invoice_id: string;
  invoice_number: string;
  workslip_id: string;
  workslip_number: string;
  amount: number;
  reason: string | null;
  by_name: string;
}

export const ALLOCATION_EVENT_LABEL: Record<AllocationEvent["kind"], string> = {
  applied: "Applied",
  reversal: "Reversed",
  move: "Moved away",
  receipt_reversed: "Receipt reversed",
  invoice_credited: "Invoice credited",
};

/** R03: every application and reversal of money, newest first, with who did it and why. */
export async function allocationHistory(
  ctx: Ctx,
  f: { from?: string | null; to?: string | null; customerId?: string | null } = {},
  tx: Db = db(),
): Promise<AllocationEvent[]> {
  requireReceiptView(ctx);
  const rows = await tx.many<Omit<AllocationEvent, "amount"> & { amount: string }>(sql`
    SELECT * FROM (
      SELECT a.created_at AS at, a.applied_on AS date,
             'applied' AS kind,
             r.id AS receipt_id, r.number AS receipt_number, c.name AS customer_name, a.invoice_id,
             i.number AS invoice_number, a.workslip_id, w.number AS workslip_number, a.amount_cents::text AS amount,
             CASE WHEN a.moved_from_allocation_id IS NOT NULL THEN 'Moved from ' || mw.number ELSE NULL END AS reason,
             u.name AS by_name, a.customer_id
      FROM receipt_allocation a JOIN receipt r ON r.id = a.receipt_id JOIN customer c ON c.id = a.customer_id
      JOIN invoice i ON i.id = a.invoice_id JOIN workslip w ON w.id = a.workslip_id JOIN auth_user u ON u.id = a.created_by
      LEFT JOIN receipt_allocation m ON m.id = a.moved_from_allocation_id LEFT JOIN workslip mw ON mw.id = m.workslip_id
      WHERE a.company_id = ${ctx.companyId}
      UNION ALL
      SELECT v.created_at, v.reversed_on, v.kind, r.id, r.number, c.name, a.invoice_id, i.number, a.workslip_id,
             w.number, (-v.amount_cents)::text, v.reason, u.name, a.customer_id
      FROM allocation_reversal v JOIN receipt_allocation a ON a.id = v.allocation_id JOIN receipt r ON r.id = v.receipt_id
      JOIN customer c ON c.id = a.customer_id JOIN invoice i ON i.id = a.invoice_id JOIN workslip w ON w.id = a.workslip_id
      JOIN auth_user u ON u.id = v.created_by
      WHERE v.company_id = ${ctx.companyId}
    ) e
    WHERE true
      ${f.from ? sql`AND e.date >= ${f.from}::date` : sql.empty}
      ${f.to ? sql`AND e.date <= ${f.to}::date` : sql.empty}
      ${f.customerId && isUuid(f.customerId) ? sql`AND e.customer_id = ${f.customerId}` : sql.empty}
    ORDER BY e.at DESC
    LIMIT 1000`);
  return rows.map(({ amount, ...r }) => {
    const { customer_id: _c, ...rest } = r as typeof r & { customer_id: string };
    return { ...rest, amount: centsOf(amount) };
  });
}

/** Overview tiles: money owed now, how much of it is late, and money not yet applied. */
export async function collectionsOverview(ctx: Ctx, range: { start: string; end: string }, tx: Db = db()) {
  if (!can(ctx, "receipt.post") && !can(ctx, "receipt.reverse")) return null;
  const today = todayIn(ctx.timezone);
  const open = await openInvoicesAsOf(ctx, today, {}, tx);
  const unapplied = await unappliedAsOf(ctx, today, {}, tx);
  const month = await tx.one<{ n: number; total: string }>(sql`
    SELECT count(*)::int AS n, coalesce(sum(amount_cents), 0)::text AS total FROM receipt
    WHERE company_id = ${ctx.companyId} AND status = 'posted' AND origin = 'app'
      AND received_on BETWEEN ${range.start}::date AND ${range.end}::date`);
  return {
    open: open.reduce((s, i) => s + i.open, 0),
    openInvoices: open.length,
    overdue: open.filter((i) => i.days_overdue > 0).reduce((s, i) => s + i.open, 0),
    overdueInvoices: open.filter((i) => i.days_overdue > 0).length,
    unapplied: unapplied.reduce((s, u) => s + u.unapplied, 0),
    receiptsThisMonth: month.n,
    receivedThisMonth: centsOf(month.total),
  };
}

/** A one-line description for the receipt list and history. */
export function describeCollection(open: number, gross: number): string {
  if (open <= 0) return "Paid in full";
  if (open === gross) return `${formatCents(open)} unpaid`;
  return `${formatCents(open)} still open`;
}
