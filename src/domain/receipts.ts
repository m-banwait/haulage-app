import { z } from "zod";
import { compareDates, formatDate, todayIn } from "@/lib/dates";
import { db, sql, withTx, type Db } from "@/lib/db";
import { centsOf, formatCents, formatTaxRate, includedTax, parseMoneyInput, proportionOf } from "@/lib/money";
import { audit } from "@/server/audit";
import { can, requirePermission, type Ctx } from "@/server/context";
import { AppError, conflict, forbidden, notFound, validation, type FieldErrors } from "@/server/errors";
import { onceForRequest } from "@/server/idempotency";
import { renderReceiptPdf } from "@/server/receiptDocuments";
import { prepareGenerated, prepareUpload, readStoredFile, writeStoredFile } from "@/server/storage";
import { optText, parseInput, reqText, revisionField } from "@/server/validation";
import { isUuid } from "./common";
import { canSeeBills, payableOutlook, reconcilePayables } from "./payables";
import { customerNow, issuerNow, logoBytes } from "./documentParties";

/**
 * v0.3 receipts (R01–R04, T03, T05).
 * - A receipt records money from one customer. Money reaches a ticket only through an
 *   allocation to its exact issued invoice line; nothing is spread across an invoice by itself.
 * - Corrections are linked reversals (all or part of an allocation); moving money is a reversal
 *   and a new allocation in one transaction. Balances are always derived from these entries.
 * - A receipt never reposts invoice HST. Only money a tax reviewer marks as an advance (paid
 *   before the invoice) records HST when received; when that money later pays a ticket, the HST
 *   already reported is deducted from that ticket's total, so the tax is reported once.
 */

export type Treatment = "review" | "advance" | "deposit" | "overpayment";
export const TREATMENTS = ["review", "advance", "deposit", "overpayment"] as const;
export const TREATMENT_LABEL: Record<Treatment, string> = {
  review: "Needs a decision",
  advance: "Advance for future work (HST reported when received)",
  deposit: "Deposit held (no HST until it pays an invoice)",
  overpayment: "Overpayment (no HST)",
};

export type CollectionStatus = "paid" | "partly_paid" | "unpaid";
export const COLLECTION_LABEL: Record<CollectionStatus, string> = {
  paid: "Paid",
  partly_paid: "Partly paid",
  unpaid: "Unpaid",
};

export function collectionStatus(gross: number, applied: number): CollectionStatus {
  if (applied >= gross && gross > 0) return "paid";
  return applied > 0 ? "partly_paid" : "unpaid";
}

// ---------------------------------------------------------------------------------- Balances

/**
 * Net money applied to each issued line (allocations less their reversals), optionally as of a
 * date: allocations applied and reversals effective on or before it. Reversals are summed per
 * allocation first, so nothing is counted twice.
 */
export function appliedByLine(companyId: string, asOf?: string | null) {
  return sql`(
    SELECT a.invoice_line_id, sum(a.amount_cents - coalesce(rv.total, 0))::bigint AS applied
    FROM receipt_allocation a
    LEFT JOIN (
      SELECT allocation_id, sum(amount_cents) AS total FROM allocation_reversal
      WHERE company_id = ${companyId} ${asOf ? sql`AND reversed_on <= ${asOf}::date` : sql.empty}
      GROUP BY allocation_id
    ) rv ON rv.allocation_id = a.id
    WHERE a.company_id = ${companyId} ${asOf ? sql`AND a.applied_on <= ${asOf}::date` : sql.empty}
    GROUP BY a.invoice_line_id)`;
}

/** Net money applied from each receipt (allocations less reversals), optionally as of a date. */
export function appliedByReceipt(companyId: string, asOf?: string | null) {
  return sql`(
    SELECT a.receipt_id, sum(a.amount_cents - coalesce(rv.total, 0))::bigint AS applied
    FROM receipt_allocation a
    LEFT JOIN (
      SELECT allocation_id, sum(amount_cents) AS total FROM allocation_reversal
      WHERE company_id = ${companyId} ${asOf ? sql`AND reversed_on <= ${asOf}::date` : sql.empty}
      GROUP BY allocation_id
    ) rv ON rv.allocation_id = a.id
    WHERE a.company_id = ${companyId} ${asOf ? sql`AND a.applied_on <= ${asOf}::date` : sql.empty}
    GROUP BY a.receipt_id)`;
}

export function requireReceiptView(ctx: Ctx) {
  if (!can(ctx, "receipt.post") && !can(ctx, "receipt.reverse")) throw forbidden();
}

async function reversalPolicy(tx: Db, companyId: string): Promise<"finance" | "administrator"> {
  const row = await tx.maybeOne<{ reversal_policy: "finance" | "administrator" }>(sql`
    SELECT reversal_policy FROM billing_settings WHERE company_id = ${companyId}`);
  return row?.reversal_policy ?? "finance";
}

/** Settings → Receipts decides whether Finance may reverse, or only Administrators. */
export async function canReverse(ctx: Ctx, tx: Db = db()): Promise<boolean> {
  if (!can(ctx, "receipt.reverse")) return false;
  const policy = await reversalPolicy(tx, ctx.companyId);
  return policy === "finance" || ctx.roles.includes("administrator");
}

async function requireReverse(tx: Db, ctx: Ctx) {
  requirePermission(ctx, "receipt.reverse");
  if ((await reversalPolicy(tx, ctx.companyId)) === "administrator" && !ctx.roles.includes("administrator")) {
    throw forbidden(
      "In this company only an Administrator can reverse or move posted money (Settings → Receipts).",
    );
  }
}

// ---------------------------------------------------------------------------------- Open tickets

export interface OpenTicket {
  line_id: string;
  invoice_id: string;
  invoice_number: string;
  invoice_date: string;
  due_date: string;
  customer_reference: string | null;
  workslip_id: string;
  workslip_number: string;
  ticket_reference: string;
  service_date: string;
  unit_number: string;
  truck_id: string;
  assignment_type: "drivered" | "brokered";
  payee_name: string;
  tax_code: string;
  gross: number;
  applied: number;
  open: number;
}

/** R01: every ticket of this customer's issued invoices that still has money open. */
export async function openTickets(
  ctx: Ctx,
  customerId: string,
  opts: { includePaidLineIds?: string[] } = {},
  tx: Db = db(),
): Promise<OpenTicket[]> {
  requireReceiptView(ctx);
  if (!isUuid(customerId)) return [];
  const extra = (opts.includePaidLineIds ?? []).filter(isUuid);
  const rows = await tx.many<
    Omit<OpenTicket, "gross" | "applied" | "open"> & { gross_cents: string; applied: string }
  >(
    sql`
    SELECT l.id AS line_id, i.id AS invoice_id, i.number AS invoice_number, i.invoice_date, i.due_date,
           i.customer_reference, l.workslip_id, w.number AS workslip_number, ap.ticket_reference, ap.service_date,
           ap.unit_number, ap.truck_id, ap.assignment_type, ap.payee_name, l.tax_code, l.gross_cents,
           coalesce(x.applied, 0)::text AS applied
    FROM invoice_line l
    JOIN invoice i ON i.id = l.invoice_id
    JOIN workslip w ON w.id = l.workslip_id
    JOIN workslip_approval ap ON ap.id = l.approval_id
    LEFT JOIN ${appliedByLine(ctx.companyId)} x ON x.invoice_line_id = l.id
    WHERE l.company_id = ${ctx.companyId} AND l.customer_id = ${customerId} AND l.status = 'issued'
      AND i.status = 'issued'
      AND (l.gross_cents > coalesce(x.applied, 0) ${extra.length ? sql`OR l.id = ANY(${extra}::uuid[])` : sql.empty})
    ORDER BY i.invoice_date, i.number, ap.service_date, w.number
    LIMIT 2000`,
  );
  return rows.map(({ gross_cents, applied, ...r }) => {
    const gross = centsOf(gross_cents);
    const a = centsOf(applied);
    return { ...r, gross, applied: a, open: gross - a };
  });
}

// ---------------------------------------------------------------------------------- Input

export interface AllocationInput {
  line_id: string;
  cents: number;
}

/** Allocations arrive as JSON: [{ line_id, amount }]. Zero or empty amounts are skipped. */
function parseAllocations(raw: unknown): { list: AllocationInput[]; errors: FieldErrors } {
  const errors: FieldErrors = {};
  let items: unknown = raw;
  if (typeof raw === "string") {
    try {
      items = raw.trim() ? JSON.parse(raw) : [];
    } catch {
      return { list: [], errors: { _form: "The list of amounts could not be read. Reload the page." } };
    }
  }
  if (items === undefined || items === null) items = [];
  if (!Array.isArray(items)) return { list: [], errors: { _form: "The list of amounts could not be read." } };
  const seen = new Set<string>();
  const list: AllocationInput[] = [];
  for (const item of items) {
    const lineId = (item as { line_id?: unknown })?.line_id;
    if (typeof lineId !== "string" || !isUuid(lineId)) {
      errors._form = "A ticket in the list is not valid. Reload the page.";
      continue;
    }
    const cents = parseMoneyInput((item as { amount?: unknown }).amount);
    if (cents === "invalid") {
      errors[`line:${lineId}`] = "Enter an amount such as 125.00.";
      continue;
    }
    if (cents === null || cents === 0) continue;
    if (seen.has(lineId)) {
      errors[`line:${lineId}`] = "This ticket is listed twice.";
      continue;
    }
    seen.add(lineId);
    list.push({ line_id: lineId, cents });
  }
  return { list, errors };
}

const headerSchema = z.object({
  customer_id: z.preprocess((v) => (v === "" ? null : v), z.uuid({ error: "Choose the customer who paid." })),
  received_on: z.preprocess(
    (v) => (v === "" ? null : v),
    z.iso.date({ error: "Enter the date the money was received." }),
  ),
  payment_method_id: z.preprocess((v) => (v === "" ? null : v), z.uuid({ error: "Choose how it was paid." })),
  reference: optText(80),
  note: optText(500),
  duplicate_reason: optText(300),
});

export interface ReceiptInput {
  customer_id: string;
  received_on: string;
  payment_method_id: string;
  reference: string | null;
  note: string | null;
  duplicate_reason: string | null;
  amount: number;
  allocations: AllocationInput[];
}

function parseReceiptInput(ctx: Ctx, input: Record<string, unknown>): ReceiptInput {
  let header: z.output<typeof headerSchema> | null = null;
  const errors: FieldErrors = {};
  try {
    header = parseInput(headerSchema, input);
  } catch (e) {
    if (e instanceof AppError && e.fieldErrors) Object.assign(errors, e.fieldErrors);
    else throw e;
  }
  const amount = parseMoneyInput(input.amount);
  if (amount === "invalid") errors.amount = "Enter the amount received, such as 1,000.00.";
  else if (!amount) errors.amount = "Enter the amount received. It must be more than $0.00.";
  if (header && compareDates(header.received_on, todayIn(ctx.timezone)) > 0) {
    errors.received_on = "The received date cannot be in the future.";
  }
  const allocs = parseAllocations(input.allocations);
  Object.assign(errors, allocs.errors);
  if (Object.keys(errors).length || !header || typeof amount !== "number") {
    throw validation(firstMessage(errors), errors);
  }
  const applied = allocs.list.reduce((s, a) => s + a.cents, 0);
  if (applied > amount) {
    throw validation(
      `You applied ${formatCents(applied)} but received ${formatCents(amount)}. Lower the amounts or correct the receipt amount.`,
      { amount: `Applied is ${formatCents(applied - amount)} more than received.` },
    );
  }
  return { ...header, amount, allocations: allocs.list };
}

function firstMessage(errors: FieldErrors): string {
  const n = Object.keys(errors).length;
  if (n === 0) return "Check the receipt.";
  return n === 1 ? (Object.values(errors)[0] ?? "One field needs attention.") : `${n} fields need attention.`;
}

// ---------------------------------------------------------------------------------- Planning

interface PlannedLine {
  line_id: string;
  invoice_id: string;
  invoice_number: string;
  invoice_date: string;
  due_date: string;
  workslip_id: string;
  workslip_number: string;
  ticket_reference: string;
  service_date: string;
  unit_number: string;
  assignment_type: "drivered" | "brokered";
  tax_code: string;
  tax_rule_version: string;
  place_of_supply: string;
  gross: number;
  applied: number;
  cents: number;
}

/**
 * Checks each amount against the ticket's balance now. With lock, the lines are locked in id
 * order first, so two people applying money to the same ticket are served one after the other.
 * Every problem is returned at once, keyed by line, so the screen can mark just those rows.
 */
async function planAllocations(
  tx: Db,
  ctx: Ctx,
  customerId: string,
  list: AllocationInput[],
  lock: boolean,
): Promise<{ lines: PlannedLine[]; errors: FieldErrors }> {
  if (list.length === 0) return { lines: [], errors: {} };
  const ids = [...list.map((a) => a.line_id)].sort();
  if (lock) {
    await tx.exec(sql`SELECT id FROM invoice_line WHERE id = ANY(${ids}::uuid[]) ORDER BY id FOR UPDATE`);
  }
  const rows = await tx.many<
    Omit<PlannedLine, "gross" | "applied" | "cents"> & {
      gross_cents: string;
      applied: string;
      customer_id: string;
      status: string;
      invoice_status: string;
      company_id: string;
    }
  >(sql`
    SELECT l.id AS line_id, l.company_id, l.customer_id, l.status, i.status AS invoice_status, i.id AS invoice_id,
           i.number AS invoice_number, i.invoice_date, i.due_date, l.workslip_id, w.number AS workslip_number,
           ap.ticket_reference, ap.service_date, ap.unit_number, ap.assignment_type, l.tax_code, l.tax_rule_version,
           l.place_of_supply, l.gross_cents, coalesce(x.applied, 0)::text AS applied
    FROM invoice_line l
    JOIN invoice i ON i.id = l.invoice_id
    JOIN workslip w ON w.id = l.workslip_id
    JOIN workslip_approval ap ON ap.id = l.approval_id
    LEFT JOIN ${appliedByLine(ctx.companyId)} x ON x.invoice_line_id = l.id
    WHERE l.id = ANY(${ids}::uuid[]) AND l.company_id = ${ctx.companyId}`);
  const byId = new Map(rows.map((r) => [r.line_id, r]));
  const errors: FieldErrors = {};
  const lines: PlannedLine[] = [];
  for (const a of list) {
    const r = byId.get(a.line_id);
    const key = `line:${a.line_id}`;
    if (!r || r.customer_id !== customerId) {
      errors[key] = "This ticket is not on an invoice for this customer.";
      continue;
    }
    if (r.status !== "issued" || r.invoice_status !== "issued") {
      errors[key] =
        `${r.workslip_number} is no longer on an issued invoice (it was credited). Remove the amount.`;
      continue;
    }
    const gross = centsOf(r.gross_cents);
    const applied = centsOf(r.applied);
    const open = gross - applied;
    if (a.cents > open) {
      errors[key] =
        open === 0
          ? `${r.workslip_number} is already paid in full.`
          : `Only ${formatCents(open)} is open on ${r.workslip_number}.`;
      continue;
    }
    lines.push({
      line_id: r.line_id,
      invoice_id: r.invoice_id,
      invoice_number: r.invoice_number,
      invoice_date: r.invoice_date,
      due_date: r.due_date,
      workslip_id: r.workslip_id,
      workslip_number: r.workslip_number,
      ticket_reference: r.ticket_reference,
      service_date: r.service_date,
      unit_number: r.unit_number,
      assignment_type: r.assignment_type,
      tax_code: r.tax_code,
      tax_rule_version: r.tax_rule_version,
      place_of_supply: r.place_of_supply,
      gross,
      applied,
      cents: a.cents,
    });
  }
  lines.sort((x, y) => x.line_id.localeCompare(y.line_id));
  return { lines, errors };
}

function staleError(errors: FieldErrors): AppError {
  return validation(
    "Some balances changed since you started, or an amount is more than is open. The marked tickets need a new amount; the others are kept.",
    errors,
  );
}

// ---------------------------------------------------------------------------------- Preview (UI03)

export interface ReceiptPreviewTicket {
  line_id: string;
  workslip_id: string;
  workslip_number: string;
  ticket_reference: string;
  unit_number: string;
  assignment_type: "drivered" | "brokered";
  gross: number;
  open_before: number;
  apply: number;
  open_after: number;
}

export interface ReceiptPreview {
  customer_name: string;
  received_on: string;
  method_name: string;
  reference: string | null;
  amount: number;
  applied: number;
  unapplied: number;
  invoices: Array<{
    invoice_id: string;
    number: string;
    due_date: string;
    open_before: number;
    open_after: number;
    status_after: CollectionStatus;
    tickets: ReceiptPreviewTicket[];
  }>;
  counts: { fully_paid: number; partly_paid: number; still_unpaid: number };
  /** Plain sentences about tickets this receipt leaves part-paid. */
  notes: string[];
  /** What full payment does on the pay side (driver and broker bills). Only for people who see bills. */
  pay_notes: string[];
  duplicates: DuplicateReceipt[];
}

export interface DuplicateReceipt {
  id: string;
  number: string;
  received_on: string;
  amount: number;
  reference: string | null;
  customer_name: string;
  status: string;
}

/** R01: an earlier receipt with the same reference, or the same customer, date and amount. */
async function findDuplicateReceipts(
  tx: Db,
  ctx: Ctx,
  input: { customer_id: string; reference: string | null; received_on: string; amount: number },
  excludeId?: string,
): Promise<DuplicateReceipt[]> {
  const ref = input.reference?.trim().toLowerCase() || null;
  const rows = await tx.many<Omit<DuplicateReceipt, "amount"> & { amount_cents: string }>(sql`
    SELECT r.id, r.number, r.received_on, r.amount_cents, r.reference, c.name AS customer_name, r.status
    FROM receipt r JOIN customer c ON c.id = r.customer_id
    WHERE r.company_id = ${ctx.companyId} ${excludeId ? sql`AND r.id <> ${excludeId}` : sql.empty}
      AND (
        ${ref ? sql`lower(btrim(r.reference)) = ${ref}` : sql`false`}
        OR (r.customer_id = ${input.customer_id} AND r.received_on = ${input.received_on}::date
            AND r.amount_cents = ${input.amount})
      )
    ORDER BY r.posted_at DESC LIMIT 10`);
  return rows.map(({ amount_cents, ...r }) => ({ ...r, amount: centsOf(amount_cents) }));
}

async function previewFor(
  tx: Db,
  ctx: Ctx,
  customerId: string,
  lines: PlannedLine[],
  amount: number,
): Promise<Pick<ReceiptPreview, "invoices" | "counts" | "applied" | "unapplied" | "notes" | "pay_notes">> {
  const ids = lines.map((l) => l.line_id);
  // Every ticket of this customer still open, so the review also shows what stays unpaid.
  const all = await tx.many<{
    line_id: string;
    invoice_id: string;
    number: string;
    due_date: string;
    invoice_gross: string;
    workslip_id: string;
    workslip_number: string;
    ticket_reference: string;
    unit_number: string;
    assignment_type: "drivered" | "brokered";
    gross_cents: string;
    applied: string;
  }>(sql`
    SELECT l.id AS line_id, i.id AS invoice_id, i.number, i.due_date, i.gross_cents AS invoice_gross, l.workslip_id,
           w.number AS workslip_number, ap.ticket_reference, ap.unit_number, ap.assignment_type, l.gross_cents,
           coalesce(x.applied, 0)::text AS applied
    FROM invoice_line l JOIN invoice i ON i.id = l.invoice_id
    JOIN workslip w ON w.id = l.workslip_id JOIN workslip_approval ap ON ap.id = l.approval_id
    LEFT JOIN ${appliedByLine(ctx.companyId)} x ON x.invoice_line_id = l.id
    WHERE l.company_id = ${ctx.companyId} AND l.customer_id = ${customerId} AND l.status = 'issued'
      AND i.status = 'issued'
      AND (l.gross_cents > coalesce(x.applied, 0) ${ids.length ? sql`OR l.id = ANY(${ids}::uuid[])` : sql.empty})
    ORDER BY i.invoice_date, i.number, ap.service_date, w.number
    LIMIT 2000`);
  const applyBy = new Map(lines.map((l) => [l.line_id, l.cents]));
  const invoices = new Map<string, ReceiptPreview["invoices"][number] & { gross: number }>();
  const counts = { fully_paid: 0, partly_paid: 0, still_unpaid: 0 };
  const notes: string[] = [];
  const fullyPaid: Array<{ id: string; number: string }> = [];
  for (const r of all) {
    const gross = centsOf(r.gross_cents);
    const apply = applyBy.get(r.line_id) ?? 0;
    const before = gross - centsOf(r.applied);
    const after = before - apply;
    const inv = invoices.get(r.invoice_id) ?? {
      invoice_id: r.invoice_id,
      number: r.number,
      due_date: r.due_date,
      gross: centsOf(r.invoice_gross),
      open_before: 0,
      open_after: 0,
      status_after: "unpaid" as CollectionStatus,
      tickets: [],
    };
    inv.open_before += before;
    inv.open_after += after;
    inv.tickets.push({
      line_id: r.line_id,
      workslip_id: r.workslip_id,
      workslip_number: r.workslip_number,
      ticket_reference: r.ticket_reference,
      unit_number: r.unit_number,
      assignment_type: r.assignment_type,
      gross,
      open_before: before,
      apply,
      open_after: after,
    });
    if (apply > 0 && after === 0) {
      counts.fully_paid++;
      fullyPaid.push({ id: r.workslip_id, number: r.workslip_number });
    } else if (after > 0 && after < gross) counts.partly_paid++;
    else if (after === gross) counts.still_unpaid++;
    if (apply > 0 && after > 0) {
      notes.push(
        `${r.assignment_type === "brokered" ? "The brokered ticket" : "Ticket"} ${r.workslip_number} still has ${formatCents(after)} outstanding.`,
      );
    }
    invoices.set(r.invoice_id, inv);
  }
  const out = [...invoices.values()].map(({ gross, ...inv }) => ({
    ...inv,
    status_after: collectionStatus(gross, gross - inv.open_after),
  }));
  const applied = lines.reduce((s, l) => s + l.cents, 0);
  const pay_notes = await payNotes(tx, ctx, fullyPaid);
  return { invoices: out, counts, applied, unapplied: amount - applied, notes, pay_notes };
}

/** B01 preview: tickets that become fully paid go on the payee's draft bill, or are held with the reason. */
async function payNotes(tx: Db, ctx: Ctx, tickets: Array<{ id: string; number: string }>): Promise<string[]> {
  if (tickets.length === 0 || !canSeeBills(ctx)) return [];
  const outlook = await payableOutlook(
    tx,
    ctx.companyId,
    tickets.map((t) => t.id),
  );
  const drafts = new Map<string, string[]>();
  const notes: string[] = [];
  for (const t of tickets) {
    const o = outlook.get(t.id);
    if (!o) continue;
    if (o.state === "will_draft") {
      const key = `the draft ${o.payeeType} bill for ${o.payeeName}`;
      drafts.set(key, [...(drafts.get(key) ?? []), t.number]);
    } else if (o.state === "held")
      notes.push(`${t.number} becomes fully paid but is held from pay: ${o.detail}.`);
    else if (o.state === "settled") notes.push(`${t.number}: ${o.payeeName} was already paid for it early.`);
  }
  const grouped = [...drafts.entries()].map(([bill, numbers]) =>
    numbers.length === 1
      ? `${numbers[0]} becomes fully paid: it goes on ${bill}.`
      : `${numbers.length} tickets become fully paid and go on ${bill} (${numbers.join(", ")}).`,
  );
  return [...grouped, ...notes];
}

async function loadMethod(tx: Db, ctx: Ctx, id: string, requireActive = true) {
  const m = await tx.maybeOne<{ id: string; name: string; active: boolean }>(sql`
    SELECT id, name, active FROM payment_method WHERE company_id = ${ctx.companyId} AND id = ${id}`);
  if (!m || (requireActive && !m.active)) {
    throw validation("Choose how it was paid.", { payment_method_id: "Choose an active payment method." });
  }
  return m;
}

async function loadCustomerName(tx: Db, ctx: Ctx, id: string): Promise<string> {
  const c = await tx.maybeOne<{ name: string }>(sql`
    SELECT name FROM customer WHERE company_id = ${ctx.companyId} AND id = ${id}`);
  if (!c) throw validation("Choose the customer who paid.", { customer_id: "Choose a customer." });
  return c.name;
}

/** UI03 review step: the effect of posting, computed from current balances. Saves nothing. */
export async function previewReceipt(ctx: Ctx, input: Record<string, unknown>): Promise<ReceiptPreview> {
  requirePermission(ctx, "receipt.post");
  const data = parseReceiptInput(ctx, input);
  const tx = db();
  const customerName = await loadCustomerName(tx, ctx, data.customer_id);
  const method = await loadMethod(tx, ctx, data.payment_method_id);
  const plan = await planAllocations(tx, ctx, data.customer_id, data.allocations, false);
  if (Object.keys(plan.errors).length) throw staleError(plan.errors);
  const effect = await previewFor(tx, ctx, data.customer_id, plan.lines, data.amount);
  return {
    customer_name: customerName,
    received_on: data.received_on,
    method_name: method.name,
    reference: data.reference,
    amount: data.amount,
    ...effect,
    duplicates: await findDuplicateReceipts(tx, ctx, data),
  };
}

// ---------------------------------------------------------------------------------- Advances (T03)

interface ReceiptRow {
  id: string;
  number: string;
  customer_id: string;
  status: "posted" | "reversed";
  received_on: string;
  amount: number;
  unapplied_treatment: Treatment;
  advance_cents: number;
  advance_tax_cents: number;
  advance_tax_code: string | null;
  advance_tax_rate: string | null;
  advance_review: "keep" | "reverse" | null;
  revision: number;
}

async function loadReceiptRow(tx: Db, ctx: Ctx, id: string, lock = false): Promise<ReceiptRow> {
  if (!isUuid(id)) throw notFound("Receipt");
  const r = await tx.maybeOne<
    Omit<ReceiptRow, "amount" | "advance_cents" | "advance_tax_cents"> & {
      amount_cents: string;
      advance_cents: string;
      advance_tax_cents: string;
    }
  >(sql`
    SELECT id, number, customer_id, status, received_on, amount_cents, unapplied_treatment, advance_cents,
           advance_tax_cents, advance_tax_code, advance_tax_rate, advance_review, revision
    FROM receipt WHERE company_id = ${ctx.companyId} AND id = ${id} ${lock ? sql`FOR UPDATE` : sql.empty}`);
  if (!r) throw notFound("Receipt");
  return {
    ...r,
    amount: centsOf(r.amount_cents),
    advance_cents: centsOf(r.advance_cents),
    advance_tax_cents: centsOf(r.advance_tax_cents),
  };
}

async function receiptApplied(tx: Db, ctx: Ctx, receiptId: string): Promise<number> {
  const row = await tx.one<{ applied: string }>(sql`
    SELECT coalesce((SELECT applied FROM ${appliedByReceipt(ctx.companyId)} x WHERE x.receipt_id = ${receiptId}), 0)::text AS applied`);
  return centsOf(row.applied);
}

/** Advance money and HST not yet used to pay a ticket. */
async function advanceLeft(tx: Db, r: ReceiptRow): Promise<{ money: number; tax: number }> {
  if (r.advance_cents === 0) return { money: 0, tax: 0 };
  const row = await tx.one<{ used: string; used_tax: string; back: string; back_tax: string }>(sql`
    SELECT coalesce((SELECT sum(advance_cents) FROM receipt_allocation WHERE receipt_id = ${r.id}), 0)::text AS used,
           coalesce((SELECT sum(advance_tax_cents) FROM receipt_allocation WHERE receipt_id = ${r.id}), 0)::text AS used_tax,
           coalesce((SELECT sum(advance_cents) FROM allocation_reversal WHERE receipt_id = ${r.id}), 0)::text AS back,
           coalesce((SELECT sum(advance_tax_cents) FROM allocation_reversal WHERE receipt_id = ${r.id}), 0)::text AS back_tax`);
  return {
    money: r.advance_cents - centsOf(row.used) + centsOf(row.back),
    tax: r.advance_tax_cents - centsOf(row.used_tax) + centsOf(row.back_tax),
  };
}

/**
 * The reporting period for a tax adjustment that belongs with an invoice (or a receipt date):
 * that date's period while it is open, otherwise today's open period with a review note.
 */
async function adjustmentPeriod(
  tx: Db,
  ctx: Ctx,
  preferred: string,
): Promise<{ periodId: string; taxDate: string; note: string }> {
  const at = async (date: string) =>
    tx.maybeOne<{ id: string; status: string }>(sql`
      SELECT id, status FROM tax_reporting_period
      WHERE company_id = ${ctx.companyId} AND ${date}::date BETWEEN start_date AND end_date`);
  const first = await at(preferred);
  if (first?.status === "open") return { periodId: first.id, taxDate: preferred, note: "" };
  const today = todayIn(ctx.timezone);
  const now = await at(today);
  if (now?.status === "open") {
    return {
      periodId: now.id,
      taxDate: today,
      note: ` Review: the period of ${formatDate(preferred)} is ${first ? "locked" : "not set up"}, so this is reported now.`,
    };
  }
  throw validation(
    `No open GST/HST reporting period covers today (${formatDate(today)}). Generate or open the period in GST/HST settings first.`,
  );
}

async function insertTaxEvent(
  tx: Db,
  ctx: Ctx,
  e: {
    sourceKey: string;
    type: "receipt_advance" | "advance_applied" | "advance_restored" | "advance_cancelled";
    taxDate: string;
    periodId: string;
    customerId: string;
    receiptId: string;
    line?: { invoice_id: string; line_id: string; workslip_id: string } | null;
    allocationId?: string | null;
    reversalId?: string | null;
    taxCode: string;
    taxRate: string;
    ruleVersion: string;
    placeOfSupply: string;
    base: number;
    tax: number;
    note: string;
  },
) {
  await tx.exec(sql`
    INSERT INTO sales_tax_event (company_id, source_key, event_type, tax_date, reporting_period_id, customer_id,
      invoice_id, invoice_line_id, workslip_id, receipt_id, allocation_id, allocation_reversal_id, tax_code, tax_rate,
      tax_rule_version, place_of_supply, base_cents, tax_cents, trigger_note, created_by)
    VALUES (${ctx.companyId}, ${e.sourceKey}, ${e.type}, ${e.taxDate}, ${e.periodId}, ${e.customerId},
      ${e.line?.invoice_id ?? null}, ${e.line?.line_id ?? null}, ${e.line?.workslip_id ?? null}, ${e.receiptId},
      ${e.allocationId ?? null}, ${e.reversalId ?? null}, ${e.taxCode}, ${e.taxRate}, ${e.ruleVersion},
      ${e.placeOfSupply}, ${e.base}, ${e.tax}, ${e.note}, ${ctx.userId})`);
}

// ---------------------------------------------------------------------------------- Writing entries

/**
 * Appends allocations from one receipt (lines already locked and checked). Money from a taxable
 * advance first uses the advance; the HST it already reported is deducted from the ticket.
 */
async function insertAllocations(
  tx: Db,
  ctx: Ctx,
  r: ReceiptRow,
  lines: PlannedLine[],
  appliedOn: string,
  movedFrom: string | null = null,
): Promise<string[]> {
  const adv = r.unapplied_treatment === "advance" ? await advanceLeft(tx, r) : { money: 0, tax: 0 };
  const ids: string[] = [];
  for (const l of lines) {
    let advPart = 0;
    let advTax = 0;
    if (adv.money > 0) {
      if (l.tax_code !== r.advance_tax_code) {
        throw validation(
          `${r.number} is an advance with ${r.advance_tax_code} tax reported, but ${l.workslip_number} is taxed as ${l.tax_code}. Ask your tax reviewer; it cannot pay this ticket.`,
          { [`line:${l.line_id}`]: "This advance cannot pay a ticket taxed differently." },
        );
      }
      advPart = Math.min(l.cents, adv.money);
      advTax = advPart === adv.money ? adv.tax : Math.min(adv.tax, proportionOf(advPart, adv.tax, adv.money));
      adv.money -= advPart;
      adv.tax -= advTax;
    }
    const row = await tx.one<{ id: string }>(sql`
      INSERT INTO receipt_allocation (company_id, receipt_id, customer_id, invoice_id, invoice_line_id, workslip_id,
        amount_cents, applied_on, advance_cents, advance_tax_cents, moved_from_allocation_id, created_by)
      VALUES (${ctx.companyId}, ${r.id}, ${r.customer_id}, ${l.invoice_id}, ${l.line_id}, ${l.workslip_id}, ${l.cents},
        ${appliedOn}, ${advPart}, ${advTax}, ${movedFrom}, ${ctx.userId})
      RETURNING id`);
    ids.push(row.id);
    if (advPart > 0) {
      const p = await adjustmentPeriod(tx, ctx, l.invoice_date);
      await insertTaxEvent(tx, ctx, {
        sourceKey: `receipt_allocation:${row.id}:advance`,
        type: "advance_applied",
        taxDate: p.taxDate,
        periodId: p.periodId,
        customerId: r.customer_id,
        receiptId: r.id,
        line: { invoice_id: l.invoice_id, line_id: l.line_id, workslip_id: l.workslip_id },
        allocationId: row.id,
        taxCode: r.advance_tax_code!,
        taxRate: r.advance_tax_rate!,
        ruleVersion: l.tax_rule_version,
        placeOfSupply: l.place_of_supply,
        base: -(advPart - advTax),
        tax: -advTax,
        note: `Advance ${r.number} pays ${l.workslip_number} on ${l.invoice_number}; its HST was reported when received, so it is deducted here.${p.note}`,
      });
    }
  }
  return ids;
}

interface ActiveAllocation {
  id: string;
  receipt_id: string;
  invoice_id: string;
  invoice_number: string;
  invoice_date: string;
  line_id: string;
  workslip_id: string;
  workslip_number: string;
  amount: number;
  reversed: number;
  advance_cents: number;
  advance_tax_cents: number;
  advance_back: number;
  advance_tax_back: number;
  applied_on: string;
  tax_rule_version: string;
  place_of_supply: string;
}

async function loadAllocations(
  tx: Db,
  ctx: Ctx,
  where: { allocationId?: string; receiptId?: string; invoiceId?: string },
): Promise<ActiveAllocation[]> {
  const rows = await tx.many<
    Omit<
      ActiveAllocation,
      "amount" | "reversed" | "advance_cents" | "advance_tax_cents" | "advance_back" | "advance_tax_back"
    > & {
      amount_cents: string;
      reversed: string;
      advance_cents: string;
      advance_tax_cents: string;
      advance_back: string;
      advance_tax_back: string;
    }
  >(sql`
    SELECT a.id, a.receipt_id, a.invoice_id, i.number AS invoice_number, i.invoice_date, a.invoice_line_id AS line_id,
           a.workslip_id, w.number AS workslip_number, a.amount_cents, a.advance_cents, a.advance_tax_cents, a.applied_on,
           l.tax_rule_version, l.place_of_supply,
           coalesce(sum(v.amount_cents), 0)::text AS reversed,
           coalesce(sum(v.advance_cents), 0)::text AS advance_back,
           coalesce(sum(v.advance_tax_cents), 0)::text AS advance_tax_back
    FROM receipt_allocation a
    JOIN invoice i ON i.id = a.invoice_id
    JOIN invoice_line l ON l.id = a.invoice_line_id
    JOIN workslip w ON w.id = a.workslip_id
    LEFT JOIN allocation_reversal v ON v.allocation_id = a.id
    WHERE a.company_id = ${ctx.companyId}
      ${where.allocationId ? sql`AND a.id = ${where.allocationId}` : sql.empty}
      ${where.receiptId ? sql`AND a.receipt_id = ${where.receiptId}` : sql.empty}
      ${where.invoiceId ? sql`AND a.invoice_id = ${where.invoiceId}` : sql.empty}
    GROUP BY a.id, i.number, i.invoice_date, w.number, l.tax_rule_version, l.place_of_supply
    ORDER BY a.id`);
  return rows.map((r) => ({
    ...r,
    amount: centsOf(r.amount_cents),
    reversed: centsOf(r.reversed),
    advance_cents: centsOf(r.advance_cents),
    advance_tax_cents: centsOf(r.advance_tax_cents),
    advance_back: centsOf(r.advance_back),
    advance_tax_back: centsOf(r.advance_tax_back),
  }));
}

/** Appends a reversal of `amount` (allocation locked by the caller) and restores any advance HST. */
async function insertReversal(
  tx: Db,
  ctx: Ctx,
  r: ReceiptRow,
  a: ActiveAllocation,
  amount: number,
  input: {
    reversedOn: string;
    reason: string;
    kind: "reversal" | "move" | "receipt_reversed" | "invoice_credited";
  },
): Promise<string> {
  const remaining = a.amount - a.reversed;
  if (amount <= 0 || amount > remaining) {
    throw validation(`Only ${formatCents(remaining)} of this allocation can still be reversed.`, {
      amount: `Enter up to ${formatCents(remaining)}.`,
    });
  }
  const full = a.reversed + amount === a.amount;
  const advLeft = a.advance_cents - a.advance_back;
  const advTaxLeft = a.advance_tax_cents - a.advance_tax_back;
  const restP = full ? advLeft : Math.min(advLeft, proportionOf(amount, a.advance_cents, a.amount));
  const restT = full
    ? advTaxLeft
    : Math.min(advTaxLeft, restP, proportionOf(amount, a.advance_tax_cents, a.amount));
  const row = await tx.one<{ id: string }>(sql`
    INSERT INTO allocation_reversal (company_id, allocation_id, receipt_id, invoice_line_id, amount_cents, reversed_on,
      reason, kind, advance_cents, advance_tax_cents, created_by)
    VALUES (${ctx.companyId}, ${a.id}, ${a.receipt_id}, ${a.line_id}, ${amount}, ${input.reversedOn}, ${input.reason},
      ${input.kind}, ${restP}, ${restT}, ${ctx.userId})
    RETURNING id`);
  if (restP > 0) {
    const p = await adjustmentPeriod(tx, ctx, a.invoice_date);
    await insertTaxEvent(tx, ctx, {
      sourceKey: `allocation_reversal:${row.id}:advance`,
      type: "advance_restored",
      taxDate: p.taxDate,
      periodId: p.periodId,
      customerId: r.customer_id,
      receiptId: r.id,
      line: { invoice_id: a.invoice_id, line_id: a.line_id, workslip_id: a.workslip_id },
      reversalId: row.id,
      taxCode: r.advance_tax_code!,
      taxRate: r.advance_tax_rate!,
      ruleVersion: a.tax_rule_version,
      placeOfSupply: a.place_of_supply,
      base: restP - restT,
      tax: restT,
      note: `Advance money from ${r.number} taken off ${a.workslip_number} on ${a.invoice_number} (${input.reason}); the HST deducted for it is reported on the invoice again.${p.note}`,
    });
  }
  a.reversed += amount;
  a.advance_back += restP;
  a.advance_tax_back += restT;
  return row.id;
}

// ---------------------------------------------------------------------------------- Receipt PDF (R04)

/** Stores the next version of the customer receipt, showing the allocations as they are now. */
export async function storeReceiptVersion(
  tx: Db,
  ctx: Ctx,
  receiptId: string,
  reason: string,
): Promise<number> {
  const r = await tx.one<{
    number: string;
    customer_id: string;
    status: string;
    received_on: string;
    amount_cents: string;
    method_name: string;
    reference: string | null;
    unapplied_treatment: Treatment;
    reversed_on: string | null;
    reversal_reason: string | null;
    posted_at: Date;
  }>(sql`
    SELECT number, customer_id, status, received_on, amount_cents, method_name, reference, unapplied_treatment,
           reversed_on, reversal_reason, posted_at
    FROM receipt WHERE id = ${receiptId} AND company_id = ${ctx.companyId}`);
  const allocs = (await loadAllocations(tx, ctx, { receiptId })).filter((a) => a.amount > a.reversed);
  const details = allocs.length
    ? await tx.many<{ id: string; ticket_reference: string; service_date: string }>(sql`
        SELECT a.id, ap.ticket_reference, ap.service_date FROM receipt_allocation a
        JOIN invoice_line l ON l.id = a.invoice_line_id JOIN workslip_approval ap ON ap.id = l.approval_id
        WHERE a.id = ANY(${allocs.map((a) => a.id)}::uuid[])`)
    : [];
  const detail = new Map(details.map((d) => [d.id, d]));
  const amount = centsOf(r.amount_cents);
  const applied = allocs.reduce((s, a) => s + a.amount - a.reversed, 0);
  const versionRow = await tx.one<{ v: number; first: Date | null }>(sql`
    SELECT coalesce(max(version), 0)::int + 1 AS v, min(created_at) AS first FROM receipt_document WHERE receipt_id = ${receiptId}`);
  const issuer = await issuerNow(tx, ctx.companyId);
  const customer = await customerNow(tx, ctx.companyId, r.customer_id);
  const unapplied = r.status === "reversed" ? 0 : amount - applied;
  const pdf = await renderReceiptPdf({
    number: r.number,
    version: versionRow.v,
    versionNote: versionRow.v > 1 ? `${reason}.` : null,
    firstIssuedOn: todayInOf(versionRow.first ?? r.posted_at, ctx.timezone),
    reversed: r.status === "reversed" ? { date: r.reversed_on!, reason: r.reversal_reason! } : null,
    receivedOn: r.received_on,
    method: r.method_name,
    reference: r.reference,
    amount,
    issuer: {
      name: issuer.legalName,
      secondName: issuer.tradeName,
      addressLines: issuer.address,
      gstNumber: issuer.gstNumber,
    },
    customer: { name: customer.name, addressLines: customer.address },
    allocations: allocs
      .map((a) => ({
        invoice: a.invoice_number,
        invoiceDate: a.invoice_date,
        workslip: a.workslip_number,
        ticket: detail.get(a.id)?.ticket_reference ?? "",
        serviceDate: detail.get(a.id)?.service_date ?? a.invoice_date,
        amount: a.amount - a.reversed,
      }))
      .sort((x, y) => x.invoice.localeCompare(y.invoice) || x.workslip.localeCompare(y.workslip)),
    applied: r.status === "reversed" ? 0 : applied,
    unapplied,
    unappliedNote:
      unapplied > 0
        ? r.unapplied_treatment === "advance"
          ? `The unapplied ${formatCents(unapplied)} is held as an advance for future work. The GST/HST included in it has been reported.`
          : r.unapplied_treatment === "deposit"
            ? `The unapplied ${formatCents(unapplied)} is held as a deposit on your account.`
            : `The unapplied ${formatCents(unapplied)} stays on your account until it is applied to an invoice.`
        : null,
    logo: await logoBytes(tx, ctx.companyId, issuer.logoFileId),
  });
  const name = versionRow.v > 1 ? `${r.number}-v${versionRow.v}.pdf` : `${r.number}.pdf`;
  const file = prepareGenerated(ctx.companyId, pdf, name, "application/pdf");
  await tx.exec(sql`
    INSERT INTO stored_file (id, company_id, storage_key, original_name, content_type, size_bytes, sha256, uploaded_by)
    VALUES (${file.fileId}, ${ctx.companyId}, ${file.storageKey}, ${file.originalName}, ${file.contentType},
            ${file.sizeBytes}, ${file.sha256}, ${ctx.userId})`);
  await tx.exec(sql`
    INSERT INTO receipt_document (company_id, receipt_id, version, file_id, reason, created_by)
    VALUES (${ctx.companyId}, ${receiptId}, ${versionRow.v}, ${file.fileId}, ${reason}, ${ctx.userId})`);
  await writeStoredFile(file.storageKey, pdf);
  return versionRow.v;
}

function todayInOf(at: Date, tz: string): string {
  return todayIn(tz, at);
}

export async function receiptDocument(
  ctx: Ctx,
  receiptId: string,
  version?: number | null,
  tx: Db = db(),
): Promise<{ bytes: Buffer; filename: string }> {
  requireReceiptView(ctx);
  if (!isUuid(receiptId)) throw notFound("Receipt");
  const row = await tx.maybeOne<{ storage_key: string; original_name: string }>(sql`
    SELECT f.storage_key, f.original_name FROM receipt_document d
    JOIN receipt r ON r.id = d.receipt_id JOIN stored_file f ON f.id = d.file_id
    WHERE r.company_id = ${ctx.companyId} AND d.receipt_id = ${receiptId}
      ${version ? sql`AND d.version = ${version}` : sql.empty}
    ORDER BY d.version DESC LIMIT 1`);
  if (!row) throw notFound("Receipt");
  return { bytes: await readStoredFile(row.storage_key), filename: row.original_name };
}

// ---------------------------------------------------------------------------------- Commands

/** R01–R02: records a receipt and applies it to the chosen tickets, in one transaction. */
export async function postReceipt(
  ctx: Ctx,
  input: Record<string, unknown>,
  file: File | null,
  opts: { requestKey?: string | null } = {},
): Promise<{ id: string; number: string }> {
  requirePermission(ctx, "receipt.post");
  const data = parseReceiptInput(ctx, input);
  const prepared = file ? await prepareUpload(ctx.companyId, file) : null;
  return withTx(async (tx) =>
    onceForRequest(
      tx,
      {
        scope: ctx.companyId,
        operation: "receipt.post",
        requestKey: opts.requestKey,
        body: { ...data, file: prepared?.sha256 ?? null },
        actor: ctx.userId,
      },
      async () => {
        await loadCustomerName(tx, ctx, data.customer_id);
        const method = await loadMethod(tx, ctx, data.payment_method_id);
        const duplicates = await findDuplicateReceipts(tx, ctx, data);
        if (duplicates.length && !data.duplicate_reason) {
          throw validation(
            `This looks like ${duplicates[0]!.number}, which was already recorded. If it is a different payment, say why.`,
            { duplicate_reason: "Say why this is a different payment." },
          );
        }
        const plan = await planAllocations(tx, ctx, data.customer_id, data.allocations, true);
        if (Object.keys(plan.errors).length) throw staleError(plan.errors);
        const seq = await tx.one<{ prefix: string; value: string; pad: number }>(sql`
          UPDATE document_sequence SET next_value = next_value + 1
          WHERE company_id = ${ctx.companyId} AND kind = 'receipt'
          RETURNING prefix, (next_value - 1)::text AS value, pad`);
        const number = `${seq.prefix}${seq.value.padStart(seq.pad, "0")}`;
        if (prepared) {
          await tx.exec(sql`
            INSERT INTO stored_file (id, company_id, storage_key, original_name, content_type, size_bytes, sha256, uploaded_by)
            VALUES (${prepared.fileId}, ${ctx.companyId}, ${prepared.storageKey}, ${prepared.originalName},
                    ${prepared.contentType}, ${prepared.sizeBytes}, ${prepared.sha256}, ${ctx.userId})`);
        }
        const row = await tx.one<{ id: string }>(sql`
          INSERT INTO receipt (company_id, customer_id, number, received_on, amount_cents, payment_method_id, method_name,
            reference, note, remittance_file_id, duplicate_reason, posted_by)
          VALUES (${ctx.companyId}, ${data.customer_id}, ${number}, ${data.received_on}, ${data.amount}, ${method.id},
            ${method.name}, ${data.reference}, ${data.note}, ${prepared?.fileId ?? null},
            ${duplicates.length ? data.duplicate_reason : null}, ${ctx.userId})
          RETURNING id`);
        const r = await loadReceiptRow(tx, ctx, row.id, true);
        await insertAllocations(tx, ctx, r, plan.lines, data.received_on);
        await reconcilePayables(
          tx,
          ctx,
          plan.lines.map((l) => l.workslip_id),
          `receipt ${number}`,
        );
        if (prepared) await writeStoredFile(prepared.storageKey, Buffer.from(await file!.arrayBuffer()));
        await storeReceiptVersion(tx, ctx, row.id, "Issued when the receipt was posted");
        const applied = plan.lines.reduce((s, l) => s + l.cents, 0);
        await audit(tx, {
          companyId: ctx.companyId,
          actorUserId: ctx.userId,
          operation: "receipt.post",
          entityType: "receipt",
          entityId: row.id,
          revision: 1,
          reason: duplicates.length ? data.duplicate_reason : null,
          details: {
            number,
            amount_cents: data.amount,
            applied_cents: applied,
            unapplied_cents: data.amount - applied,
            tickets: plan.lines.map((l) => ({
              workslip: l.workslip_number,
              invoice: l.invoice_number,
              cents: l.cents,
            })),
            repeated_reference_of: duplicates.map((d) => d.number),
          },
        });
        return { id: row.id, number };
      },
    ),
  );
}

/** R02: applies unapplied money of a posted receipt to tickets (the "apply later" queue). */
export async function applyReceipt(
  ctx: Ctx,
  receiptId: string,
  input: Record<string, unknown>,
  opts: { requestKey?: string | null } = {},
): Promise<{ applied: number }> {
  requirePermission(ctx, "receipt.post");
  const allocs = parseAllocations(input.allocations);
  if (Object.keys(allocs.errors).length) throw validation(firstMessage(allocs.errors), allocs.errors);
  if (allocs.list.length === 0) throw validation("Enter an amount for at least one ticket.");
  return withTx(async (tx) => {
    const r = await loadReceiptRow(tx, ctx, receiptId, true);
    return onceForRequest(
      tx,
      {
        scope: ctx.companyId,
        operation: "receipt.apply",
        requestKey: opts.requestKey,
        body: { receiptId, allocations: allocs.list },
        actor: ctx.userId,
      },
      async () => {
        if (r.status !== "posted") throw validation(`${r.number} was reversed. Its money cannot be applied.`);
        const unapplied = r.amount - (await receiptApplied(tx, ctx, r.id));
        const total = allocs.list.reduce((s, a) => s + a.cents, 0);
        if (total > unapplied) {
          throw validation(
            `${r.number} has ${formatCents(unapplied)} unapplied, but you entered ${formatCents(total)}.`,
            { _form: `Lower the amounts by ${formatCents(total - unapplied)}.` },
          );
        }
        const plan = await planAllocations(tx, ctx, r.customer_id, allocs.list, true);
        if (Object.keys(plan.errors).length) throw staleError(plan.errors);
        const today = todayIn(ctx.timezone);
        await insertAllocations(
          tx,
          ctx,
          r,
          plan.lines,
          compareDates(today, r.received_on) < 0 ? r.received_on : today,
        );
        await reconcilePayables(
          tx,
          ctx,
          plan.lines.map((l) => l.workslip_id),
          `receipt ${r.number} applied`,
        );
        await tx.exec(sql`UPDATE receipt SET revision = revision + 1 WHERE id = ${r.id}`);
        const numbers = [...new Set(plan.lines.map((l) => l.invoice_number))].join(", ");
        await storeReceiptVersion(
          tx,
          ctx,
          r.id,
          `Applied ${formatCents(total)} of the unapplied money to ${numbers}`,
        );
        await audit(tx, {
          companyId: ctx.companyId,
          actorUserId: ctx.userId,
          operation: "receipt.apply",
          entityType: "receipt",
          entityId: r.id,
          details: {
            number: r.number,
            applied_cents: total,
            tickets: plan.lines.map((l) => ({
              workslip: l.workslip_number,
              invoice: l.invoice_number,
              cents: l.cents,
            })),
          },
        });
        return { applied: total };
      },
    );
  });
}

const reasonField = reqText("Enter the reason. It is kept with the history.", 500);

function effectiveDate(ctx: Ctx, raw: unknown, notBefore: string): string {
  const today = todayIn(ctx.timezone);
  if (raw === undefined || raw === null || raw === "") return today;
  if (typeof raw !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    throw validation("Enter the date as YYYY-MM-DD.", { reversed_on: "Enter a valid date." });
  }
  if (compareDates(raw, today) > 0) {
    throw validation("The date cannot be in the future.", { reversed_on: "Choose today or earlier." });
  }
  if (compareDates(raw, notBefore) < 0) {
    throw validation(
      `The date cannot be before ${formatDate(notBefore)}, when the money was received or applied.`,
      {
        reversed_on: `Choose ${formatDate(notBefore)} or later.`,
      },
    );
  }
  return raw;
}

/** R03: reverses all or part of one allocation. The money returns to the receipt's unapplied balance. */
export async function reverseAllocation(
  ctx: Ctx,
  allocationId: string,
  input: Record<string, unknown>,
  opts: { requestKey?: string | null } = {},
): Promise<{ receiptId: string; amount: number }> {
  if (!isUuid(allocationId)) throw notFound("Allocation");
  const reason = parseInput(z.object({ reason: reasonField }), input).reason;
  const amount = parseMoneyInput(input.amount);
  if (amount === "invalid" || amount === 0) {
    throw validation("Enter the amount to reverse.", { amount: "Enter an amount such as 100.00." });
  }
  return withTx(async (tx) => {
    await requireReverse(tx, ctx);
    const pre = await tx.maybeOne<{ receipt_id: string }>(sql`
      SELECT receipt_id FROM receipt_allocation WHERE company_id = ${ctx.companyId} AND id = ${allocationId}`);
    if (!pre) throw notFound("Allocation");
    const r = await loadReceiptRow(tx, ctx, pre.receipt_id, true);
    return onceForRequest(
      tx,
      {
        scope: ctx.companyId,
        operation: "receipt.reverse_allocation",
        requestKey: opts.requestKey,
        body: { allocationId, amount, reason, reversed_on: input.reversed_on ?? null },
        actor: ctx.userId,
      },
      async () => {
        const [a] = await loadAllocations(tx, ctx, { allocationId });
        if (!a) throw notFound("Allocation");
        await tx.exec(sql`SELECT id FROM invoice_line WHERE id = ${a.line_id} FOR UPDATE`);
        await tx.exec(sql`SELECT id FROM receipt_allocation WHERE id = ${a.id} FOR UPDATE`);
        const remaining = a.amount - a.reversed;
        const take = amount ?? remaining;
        if (remaining === 0) throw validation("This allocation has already been reversed.");
        const reversedOn = effectiveDate(ctx, input.reversed_on, a.applied_on);
        await insertReversal(tx, ctx, r, a, take, { reversedOn, reason, kind: "reversal" });
        await reconcilePayables(
          tx,
          ctx,
          [a.workslip_id],
          `${formatCents(take)} of ${r.number} reversed: ${reason}`,
        );
        await tx.exec(sql`UPDATE receipt SET revision = revision + 1 WHERE id = ${r.id}`);
        await storeReceiptVersion(
          tx,
          ctx,
          r.id,
          `Reversed ${formatCents(take)} applied to ${a.workslip_number} on ${a.invoice_number}: ${reason}`,
        );
        await audit(tx, {
          companyId: ctx.companyId,
          actorUserId: ctx.userId,
          operation: "receipt.reverse_allocation",
          entityType: "receipt",
          entityId: r.id,
          reason,
          details: {
            number: r.number,
            workslip: a.workslip_number,
            invoice: a.invoice_number,
            amount_cents: take,
            reversed_on: reversedOn,
            original_allocation_cents: a.amount,
          },
        });
        return { receiptId: r.id, amount: take };
      },
    );
  });
}

/** R03: moves money from one ticket to another of the same customer — a reversal and a new allocation, atomically. */
export async function moveAllocation(
  ctx: Ctx,
  allocationId: string,
  input: Record<string, unknown>,
  opts: { requestKey?: string | null } = {},
): Promise<{ receiptId: string; amount: number }> {
  if (!isUuid(allocationId)) throw notFound("Allocation");
  const data = parseInput(
    z.object({
      reason: reasonField,
      to_line_id: z.preprocess(
        (v) => (v === "" ? null : v),
        z.uuid({ error: "Choose the ticket to move the money to." }),
      ),
    }),
    input,
  );
  const amount = parseMoneyInput(input.amount);
  if (amount === "invalid" || amount === 0) {
    throw validation("Enter the amount to move.", { amount: "Enter an amount such as 100.00." });
  }
  return withTx(async (tx) => {
    await requireReverse(tx, ctx);
    const pre = await tx.maybeOne<{ receipt_id: string }>(sql`
      SELECT receipt_id FROM receipt_allocation WHERE company_id = ${ctx.companyId} AND id = ${allocationId}`);
    if (!pre) throw notFound("Allocation");
    const r = await loadReceiptRow(tx, ctx, pre.receipt_id, true);
    return onceForRequest(
      tx,
      {
        scope: ctx.companyId,
        operation: "receipt.move_allocation",
        requestKey: opts.requestKey,
        body: { allocationId, amount, ...data },
        actor: ctx.userId,
      },
      async () => {
        if (r.status !== "posted") throw validation(`${r.number} was reversed.`);
        const [a] = await loadAllocations(tx, ctx, { allocationId });
        if (!a) throw notFound("Allocation");
        if (a.line_id === data.to_line_id)
          throw validation("Choose a different ticket.", { to_line_id: "Choose a different ticket." });
        await tx.exec(
          sql`SELECT id FROM invoice_line WHERE id = ANY(${[a.line_id, data.to_line_id].sort()}::uuid[]) ORDER BY id FOR UPDATE`,
        );
        const remaining = a.amount - a.reversed;
        const take = amount ?? remaining;
        if (take > remaining) {
          throw validation(`Only ${formatCents(remaining)} can be moved from ${a.workslip_number}.`, {
            amount: `Enter up to ${formatCents(remaining)}.`,
          });
        }
        const today = todayIn(ctx.timezone);
        await insertReversal(tx, ctx, r, a, take, { reversedOn: today, reason: data.reason, kind: "move" });
        const plan = await planAllocations(
          tx,
          ctx,
          r.customer_id,
          [{ line_id: data.to_line_id, cents: take }],
          false,
        );
        if (Object.keys(plan.errors).length) {
          throw validation(Object.values(plan.errors)[0] ?? "That ticket cannot take this money.", {
            to_line_id: Object.values(plan.errors)[0] ?? "Choose another ticket.",
          });
        }
        await insertAllocations(tx, ctx, r, plan.lines, today, a.id);
        await reconcilePayables(
          tx,
          ctx,
          [a.workslip_id, plan.lines[0]!.workslip_id],
          `${formatCents(take)} of ${r.number} moved: ${data.reason}`,
        );
        await tx.exec(sql`UPDATE receipt SET revision = revision + 1 WHERE id = ${r.id}`);
        const to = plan.lines[0]!;
        await storeReceiptVersion(
          tx,
          ctx,
          r.id,
          `Moved ${formatCents(take)} from ${a.workslip_number} (${a.invoice_number}) to ${to.workslip_number} (${to.invoice_number}): ${data.reason}`,
        );
        await audit(tx, {
          companyId: ctx.companyId,
          actorUserId: ctx.userId,
          operation: "receipt.move_allocation",
          entityType: "receipt",
          entityId: r.id,
          reason: data.reason,
          details: {
            number: r.number,
            amount_cents: take,
            from: { workslip: a.workslip_number, invoice: a.invoice_number },
            to: { workslip: to.workslip_number, invoice: to.invoice_number },
          },
        });
        return { receiptId: r.id, amount: take };
      },
    );
  });
}

/** R03: reverses a whole receipt (for example a returned cheque): every allocation is unwound. */
export async function reverseReceipt(
  ctx: Ctx,
  receiptId: string,
  input: Record<string, unknown>,
  opts: { requestKey?: string | null } = {},
): Promise<{ id: string }> {
  const data = parseInput(z.object({ reason: reasonField, revision: revisionField }), input);
  return withTx(async (tx) => {
    await requireReverse(tx, ctx);
    const r = await loadReceiptRow(tx, ctx, receiptId, true);
    return onceForRequest(
      tx,
      {
        scope: ctx.companyId,
        operation: "receipt.reverse",
        requestKey: opts.requestKey,
        body: { receiptId, ...data, reversed_on: input.reversed_on ?? null },
        actor: ctx.userId,
      },
      async () => {
        if (r.status === "reversed") throw validation(`${r.number} has already been reversed.`);
        if (r.revision !== data.revision) {
          throw conflict("This receipt changed since you opened it. Reload and check before reversing.");
        }
        const allocs = (await loadAllocations(tx, ctx, { receiptId: r.id })).filter(
          (a) => a.amount > a.reversed,
        );
        // Not before the receipt, nor before any of its money still applied was applied.
        const notBefore = allocs.reduce(
          (d, a) => (compareDates(a.applied_on, d) > 0 ? a.applied_on : d),
          r.received_on,
        );
        const reversedOn = effectiveDate(ctx, input.reversed_on, notBefore);
        if (allocs.length) {
          await tx.exec(
            sql`SELECT id FROM invoice_line WHERE id = ANY(${allocs.map((a) => a.line_id).sort()}::uuid[]) ORDER BY id FOR UPDATE`,
          );
        }
        let unwound = 0;
        for (const a of allocs) {
          const left = a.amount - a.reversed;
          await insertReversal(tx, ctx, r, a, left, {
            reversedOn,
            reason: data.reason,
            kind: "receipt_reversed",
          });
          unwound += left;
        }
        await reconcilePayables(
          tx,
          ctx,
          allocs.map((a) => a.workslip_id),
          `receipt ${r.number} reversed: ${data.reason}`,
        );
        await tx.exec(sql`
          UPDATE receipt SET status = 'reversed', reversed_on = ${reversedOn}, reversal_reason = ${data.reason},
            reversed_by = ${ctx.userId}, reversed_at = now(), revision = revision + 1
          WHERE id = ${r.id}`);
        await storeReceiptVersion(tx, ctx, r.id, `Reversed: ${data.reason}`);
        await audit(tx, {
          companyId: ctx.companyId,
          actorUserId: ctx.userId,
          operation: "receipt.reverse",
          entityType: "receipt",
          entityId: r.id,
          revision: r.revision + 1,
          reason: data.reason,
          details: {
            number: r.number,
            amount_cents: r.amount,
            unwound_cents: unwound,
            reversed_on: reversedOn,
          },
        });
        return { id: r.id };
      },
    );
  });
}

/**
 * T05: before an invoice is credited, the money applied to it goes back to each receipt's
 * unapplied balance (a credit is never cash). Called inside the credit transaction, after the
 * invoice is locked; receipts are locked before lines, the same order as every other command.
 */
export async function returnInvoiceMoney(
  tx: Db,
  ctx: Ctx,
  invoiceId: string,
  invoiceNumber: string,
  reason: string,
): Promise<number> {
  const allocs = (await loadAllocations(tx, ctx, { invoiceId })).filter((a) => a.amount > a.reversed);
  if (!allocs.length) return 0;
  await requireReverse(tx, ctx);
  const receiptIds = [...new Set(allocs.map((a) => a.receipt_id))].sort();
  const receipts = new Map<string, ReceiptRow>();
  for (const id of receiptIds) receipts.set(id, await loadReceiptRow(tx, ctx, id, true));
  await tx.exec(
    sql`SELECT id FROM invoice_line WHERE id = ANY(${allocs.map((a) => a.line_id).sort()}::uuid[]) ORDER BY id FOR UPDATE`,
  );
  const today = todayIn(ctx.timezone);
  let total = 0;
  for (const a of allocs) {
    const left = a.amount - a.reversed;
    await insertReversal(tx, ctx, receipts.get(a.receipt_id)!, a, left, {
      reversedOn: compareDates(today, a.applied_on) < 0 ? a.applied_on : today,
      reason: `${invoiceNumber} credited: ${reason}`,
      kind: "invoice_credited",
    });
    total += left;
  }
  for (const id of receiptIds) {
    await tx.exec(sql`UPDATE receipt SET revision = revision + 1 WHERE id = ${id}`);
    await storeReceiptVersion(
      tx,
      ctx,
      id,
      `Money applied to ${invoiceNumber} returned to unapplied because the invoice was credited`,
    );
  }
  await audit(tx, {
    companyId: ctx.companyId,
    actorUserId: ctx.userId,
    operation: "receipt.return_for_credit",
    entityType: "invoice",
    entityId: invoiceId,
    reason,
    details: {
      invoice: invoiceNumber,
      returned_cents: total,
      receipts: receiptIds.map((id) => receipts.get(id)!.number),
    },
  });
  return total;
}

/** Money currently applied to an invoice (for the credit form). */
export async function appliedToInvoice(tx: Db, ctx: Ctx, invoiceId: string): Promise<number> {
  const row = await tx.one<{ applied: string }>(sql`
    SELECT coalesce(sum(x.applied), 0)::text AS applied
    FROM invoice_line l JOIN ${appliedByLine(ctx.companyId)} x ON x.invoice_line_id = l.id
    WHERE l.company_id = ${ctx.companyId} AND l.invoice_id = ${invoiceId}`);
  return centsOf(row.applied);
}

/** T03: a tax reviewer decides what unapplied money is. An advance records HST now. */
export async function classifyUnapplied(
  ctx: Ctx,
  receiptId: string,
  input: Record<string, unknown>,
): Promise<{ treatment: Treatment }> {
  requirePermission(ctx, "tax.review");
  const data = parseInput(
    z.object({
      treatment: z.enum(["advance", "deposit", "overpayment"], { error: "Choose what the money is." }),
      reason: reqText("Enter the reason, such as what the customer's remittance says.", 500),
      revision: revisionField,
    }),
    input,
  );
  return withTx(async (tx) => {
    const r = await loadReceiptRow(tx, ctx, receiptId, true);
    if (r.status !== "posted") throw validation(`${r.number} was reversed.`);
    if (r.revision !== data.revision)
      throw conflict("This receipt changed since you opened it. Reload and try again.");
    if (r.unapplied_treatment === "advance") {
      throw validation("This money is already an advance with HST reported. That decision is final.");
    }
    const unapplied = r.amount - (await receiptApplied(tx, ctx, r.id));
    if (unapplied <= 0) throw validation(`${r.number} has no unapplied money to decide on.`);
    if (data.treatment !== "advance") {
      await tx.exec(sql`
        UPDATE receipt SET unapplied_treatment = ${data.treatment}, treatment_reason = ${data.reason},
          treatment_by = ${ctx.userId}, treatment_at = now(), revision = revision + 1
        WHERE id = ${r.id}`);
    } else {
      const c = await tx.one<{ tax_treatment: string }>(sql`
        SELECT tax_treatment FROM customer WHERE id = ${r.customer_id}`);
      if (c.tax_treatment === "review") {
        throw validation(
          "This customer's sales tax rule still needs review. Decide it on the customer's page first.",
        );
      }
      let code = "HST-ON";
      let rate = "0";
      let version = "";
      if (c.tax_treatment === "standard") {
        const hst = await tx.maybeOne<{ rate: string; rule_version: string }>(sql`
          SELECT rate, rule_version FROM tax_rate
          WHERE company_id = ${ctx.companyId} AND code = 'HST-ON'
            AND daterange(effective_from, effective_to) @> ${r.received_on}::date`);
        if (!hst) throw validation("No HST rate is set for the received date. Check Settings → GST/HST.");
        rate = hst.rate;
        version = hst.rule_version;
      } else {
        code = c.tax_treatment === "exempt" ? "EXEMPT" : "ZR-FREIGHT";
        version = c.tax_treatment === "exempt" ? "EXEMPT-DOCUMENTED" : "ZR-FREIGHT-REVIEWED";
      }
      const tax = rate === "0" ? 0 : includedTax(unapplied, rate);
      const p = await adjustmentPeriod(tx, ctx, r.received_on);
      await tx.exec(sql`
        UPDATE receipt SET unapplied_treatment = 'advance', treatment_reason = ${data.reason},
          treatment_by = ${ctx.userId}, treatment_at = now(), advance_cents = ${unapplied}, advance_tax_cents = ${tax},
          advance_tax_code = ${code}, advance_tax_rate = ${rate}, revision = revision + 1
        WHERE id = ${r.id}`);
      await insertTaxEvent(tx, ctx, {
        sourceKey: `receipt:${r.id}:advance`,
        type: "receipt_advance",
        taxDate: p.taxDate,
        periodId: p.periodId,
        customerId: r.customer_id,
        receiptId: r.id,
        taxCode: code,
        taxRate: rate,
        ruleVersion: version,
        placeOfSupply: "ON",
        base: unapplied - tax,
        tax,
        note: `Advance ${r.number} received ${formatDate(r.received_on)} before the work was invoiced; tax is due when paid (${formatTaxRate(rate)} included). ${data.reason}${p.note}`,
      });
    }
    await audit(tx, {
      companyId: ctx.companyId,
      actorUserId: ctx.userId,
      operation: "receipt.classify",
      entityType: "receipt",
      entityId: r.id,
      reason: data.reason,
      details: { number: r.number, treatment: data.treatment, unapplied_cents: unapplied },
    });
    return { treatment: data.treatment };
  });
}

/** T03: after an advance is reversed (returned payment), a tax reviewer keeps or reverses its HST. */
export async function decideReversedAdvance(ctx: Ctx, receiptId: string, input: Record<string, unknown>) {
  requirePermission(ctx, "tax.review");
  const data = parseInput(
    z.object({
      decision: z.enum(["keep", "reverse"], { error: "Choose keep or reverse." }),
      reason: reqText("Enter the reason for the decision.", 500),
    }),
    input,
  );
  return withTx(async (tx) => {
    const r = await loadReceiptRow(tx, ctx, receiptId, true);
    if (r.status !== "reversed" || r.unapplied_treatment !== "advance") {
      throw validation("Only a reversed advance needs this decision.");
    }
    if (r.advance_review) throw validation("This decision was already made.");
    const left = await advanceLeft(tx, r);
    if (data.decision === "reverse" && (left.money > 0 || left.tax > 0)) {
      const p = await adjustmentPeriod(tx, ctx, todayIn(ctx.timezone));
      await insertTaxEvent(tx, ctx, {
        sourceKey: `receipt:${r.id}:advance_cancelled`,
        type: "advance_cancelled",
        taxDate: p.taxDate,
        periodId: p.periodId,
        customerId: r.customer_id,
        receiptId: r.id,
        taxCode: r.advance_tax_code!,
        taxRate: r.advance_tax_rate!,
        ruleVersion: "tax-review",
        placeOfSupply: "ON",
        base: -(left.money - left.tax),
        tax: -left.tax,
        note: `Advance ${r.number} was reversed; tax reviewer reversed the HST reported on it: ${data.reason}`,
      });
    }
    await tx.exec(sql`
      UPDATE receipt SET advance_review = ${data.decision}, advance_review_reason = ${data.reason},
        advance_review_by = ${ctx.userId}, advance_review_at = now(), revision = revision + 1
      WHERE id = ${r.id}`);
    await audit(tx, {
      companyId: ctx.companyId,
      actorUserId: ctx.userId,
      operation: "receipt.advance_review",
      entityType: "receipt",
      entityId: r.id,
      reason: data.reason,
      details: { number: r.number, decision: data.decision, tax_cents: left.tax },
    });
  });
}

// ---------------------------------------------------------------------------------- Reading

export interface ReceiptSummary {
  id: string;
  number: string;
  status: "posted" | "reversed";
  customer_id: string;
  customer_name: string;
  received_on: string;
  method_name: string;
  reference: string | null;
  amount: number;
  applied: number;
  unapplied: number;
  unapplied_treatment: Treatment;
  reversed_on: string | null;
}

export interface ReceiptFilters {
  view?: "all" | "unapplied" | "review" | "reversed";
  customerId?: string | null;
  from?: string | null;
  to?: string | null;
  q?: string | null;
}

export async function listReceipts(
  ctx: Ctx,
  f: ReceiptFilters = {},
  tx: Db = db(),
): Promise<ReceiptSummary[]> {
  requireReceiptView(ctx);
  const q = f.q?.trim() ? `%${f.q.trim().replace(/[\\%_]/g, (m) => `\\${m}`)}%` : null;
  const rows = await tx.many<
    Omit<ReceiptSummary, "amount" | "applied" | "unapplied"> & { amount_cents: string; applied: string }
  >(
    sql`
    SELECT r.id, r.number, r.status, r.customer_id, c.name AS customer_name, r.received_on, r.method_name, r.reference,
           r.amount_cents, coalesce(x.applied, 0)::text AS applied, r.unapplied_treatment, r.reversed_on
    FROM receipt r JOIN customer c ON c.id = r.customer_id
    LEFT JOIN ${appliedByReceipt(ctx.companyId)} x ON x.receipt_id = r.id
    WHERE r.company_id = ${ctx.companyId}
      ${f.customerId && isUuid(f.customerId) ? sql`AND r.customer_id = ${f.customerId}` : sql.empty}
      ${f.from ? sql`AND r.received_on >= ${f.from}::date` : sql.empty}
      ${f.to ? sql`AND r.received_on <= ${f.to}::date` : sql.empty}
      ${q ? sql`AND (r.number ILIKE ${q} OR r.reference ILIKE ${q} OR c.name ILIKE ${q})` : sql.empty}
      ${f.view === "reversed" ? sql`AND r.status = 'reversed'` : sql.empty}
      ${f.view === "unapplied" ? sql`AND r.status = 'posted' AND r.amount_cents > coalesce(x.applied, 0)` : sql.empty}
      ${f.view === "review" ? sql`AND r.status = 'posted' AND r.amount_cents > coalesce(x.applied, 0) AND r.unapplied_treatment = 'review'` : sql.empty}
    ORDER BY r.received_on DESC, r.number DESC
    LIMIT 500`,
  );
  return rows.map(({ amount_cents, applied, ...r }) => {
    const amount = centsOf(amount_cents);
    const a = r.status === "reversed" ? 0 : centsOf(applied);
    return { ...r, amount, applied: a, unapplied: r.status === "reversed" ? 0 : amount - a };
  });
}

/** Receipts with unapplied money whose nature is not decided yet (nav badge, T03 review). */
export async function receiptsNeedingDecision(ctx: Ctx, tx: Db = db()): Promise<number> {
  if (!can(ctx, "receipt.post")) return 0;
  const row = await tx.one<{ n: number }>(sql`
    SELECT count(*)::int AS n FROM receipt r LEFT JOIN ${appliedByReceipt(ctx.companyId)} x ON x.receipt_id = r.id
    WHERE r.company_id = ${ctx.companyId} AND r.status = 'posted' AND r.unapplied_treatment = 'review'
      AND r.amount_cents > coalesce(x.applied, 0)`);
  return row.n;
}

export interface AllocationView {
  id: string;
  invoice_id: string;
  invoice_number: string;
  invoice_status: string;
  line_id: string;
  workslip_id: string;
  workslip_number: string;
  ticket_reference: string;
  unit_number: string;
  truck_id: string;
  gross: number;
  line_open: number;
  amount: number;
  reversed: number;
  active: number;
  applied_on: string;
  created_by_name: string;
  created_at: Date;
  moved_from: string | null;
  advance_cents: number;
  advance_tax_cents: number;
}

export interface ReversalView {
  id: string;
  allocation_id: string;
  workslip_number: string;
  invoice_number: string;
  amount: number;
  reversed_on: string;
  reason: string;
  kind: "reversal" | "move" | "receipt_reversed" | "invoice_credited";
  created_by_name: string;
  created_at: Date;
}

export interface ReceiptDetail {
  receipt: ReceiptSummary & {
    received_on: string;
    note: string | null;
    duplicate_reason: string | null;
    remittance_file_id: string | null;
    remittance_name: string | null;
    posted_by_name: string;
    posted_at: Date;
    reversal_reason: string | null;
    reversed_by_name: string | null;
    treatment_reason: string | null;
    treatment_by_name: string | null;
    treatment_at: Date | null;
    advance_cents: number;
    advance_tax_cents: number;
    advance_tax_code: string | null;
    advance_review: "keep" | "reverse" | null;
    advance_review_reason: string | null;
    revision: number;
  };
  allocations: AllocationView[];
  reversals: ReversalView[];
  advanceLeft: { money: number; tax: number } | null;
  needsAdvanceReview: boolean;
  documents: Array<{ version: number; reason: string; created_at: Date; created_by_name: string }>;
  duplicates: DuplicateReceipt[];
  canReverse: boolean;
}

export async function getReceipt(ctx: Ctx, id: string, tx: Db = db()): Promise<ReceiptDetail> {
  requireReceiptView(ctx);
  if (!isUuid(id)) throw notFound("Receipt");
  const r = await tx.maybeOne<
    Omit<
      ReceiptDetail["receipt"],
      "amount" | "applied" | "unapplied" | "advance_cents" | "advance_tax_cents"
    > & {
      amount_cents: string;
      advance_cents: string;
      advance_tax_cents: string;
    }
  >(sql`
    SELECT r.id, r.number, r.status, r.customer_id, c.name AS customer_name, r.received_on, r.method_name, r.reference,
           r.amount_cents, r.unapplied_treatment, r.reversed_on, r.note, r.duplicate_reason, r.remittance_file_id,
           f.original_name AS remittance_name, pu.name AS posted_by_name, r.posted_at, r.reversal_reason,
           ru.name AS reversed_by_name, r.treatment_reason, tu.name AS treatment_by_name, r.treatment_at,
           r.advance_cents, r.advance_tax_cents, r.advance_tax_code, r.advance_review, r.advance_review_reason, r.revision
    FROM receipt r JOIN customer c ON c.id = r.customer_id
    JOIN auth_user pu ON pu.id = r.posted_by
    LEFT JOIN auth_user ru ON ru.id = r.reversed_by
    LEFT JOIN auth_user tu ON tu.id = r.treatment_by
    LEFT JOIN stored_file f ON f.id = r.remittance_file_id
    WHERE r.company_id = ${ctx.companyId} AND r.id = ${id}`);
  if (!r) throw notFound("Receipt");
  const allocRows = await tx.many<
    Omit<
      AllocationView,
      "gross" | "line_open" | "amount" | "reversed" | "active" | "advance_cents" | "advance_tax_cents"
    > & {
      gross_cents: string;
      line_applied: string;
      amount_cents: string;
      reversed: string;
      advance_cents: string;
      advance_tax_cents: string;
    }
  >(sql`
    SELECT a.id, a.invoice_id, i.number AS invoice_number, i.status AS invoice_status, a.invoice_line_id AS line_id,
           a.workslip_id, w.number AS workslip_number, ap.ticket_reference, ap.unit_number, ap.truck_id, l.gross_cents,
           coalesce(x.applied, 0)::text AS line_applied, a.amount_cents,
           coalesce((SELECT sum(v.amount_cents) FROM allocation_reversal v WHERE v.allocation_id = a.id), 0)::text AS reversed,
           a.applied_on, u.name AS created_by_name, a.created_at, mw.number AS moved_from, a.advance_cents, a.advance_tax_cents
    FROM receipt_allocation a
    JOIN invoice i ON i.id = a.invoice_id
    JOIN invoice_line l ON l.id = a.invoice_line_id
    JOIN workslip w ON w.id = a.workslip_id
    JOIN workslip_approval ap ON ap.id = l.approval_id
    JOIN auth_user u ON u.id = a.created_by
    LEFT JOIN receipt_allocation m ON m.id = a.moved_from_allocation_id
    LEFT JOIN workslip mw ON mw.id = m.workslip_id
    LEFT JOIN ${appliedByLine(ctx.companyId)} x ON x.invoice_line_id = a.invoice_line_id
    WHERE a.company_id = ${ctx.companyId} AND a.receipt_id = ${id}
    ORDER BY i.invoice_date, i.number, w.number, a.created_at`);
  const allocations: AllocationView[] = allocRows.map((a) => {
    const gross = centsOf(a.gross_cents);
    const amount = centsOf(a.amount_cents);
    const reversed = centsOf(a.reversed);
    return {
      ...a,
      gross,
      line_open: a.invoice_status === "issued" ? gross - centsOf(a.line_applied) : 0,
      amount,
      reversed,
      active: amount - reversed,
      advance_cents: centsOf(a.advance_cents),
      advance_tax_cents: centsOf(a.advance_tax_cents),
    };
  });
  const reversals = (
    await tx.many<Omit<ReversalView, "amount"> & { amount_cents: string }>(sql`
      SELECT v.id, v.allocation_id, w.number AS workslip_number, i.number AS invoice_number, v.amount_cents,
             v.reversed_on, v.reason, v.kind, u.name AS created_by_name, v.created_at
      FROM allocation_reversal v JOIN receipt_allocation a ON a.id = v.allocation_id
      JOIN workslip w ON w.id = a.workslip_id JOIN invoice i ON i.id = a.invoice_id
      JOIN auth_user u ON u.id = v.created_by
      WHERE v.company_id = ${ctx.companyId} AND v.receipt_id = ${id}
      ORDER BY v.created_at`)
  ).map(({ amount_cents, ...v }) => ({ ...v, amount: centsOf(amount_cents) }));
  const amount = centsOf(r.amount_cents);
  const applied = r.status === "reversed" ? 0 : allocations.reduce((s, a) => s + a.active, 0);
  const row = await loadReceiptRow(tx, ctx, id);
  const advance = row.advance_cents > 0 ? await advanceLeft(tx, row) : null;
  const documents = await tx.many<ReceiptDetail["documents"][number]>(sql`
    SELECT d.version, d.reason, d.created_at, u.name AS created_by_name
    FROM receipt_document d JOIN auth_user u ON u.id = d.created_by
    WHERE d.company_id = ${ctx.companyId} AND d.receipt_id = ${id} ORDER BY d.version DESC`);
  return {
    receipt: {
      ...r,
      amount,
      applied,
      unapplied: r.status === "reversed" ? 0 : amount - applied,
      advance_cents: centsOf(r.advance_cents),
      advance_tax_cents: centsOf(r.advance_tax_cents),
    },
    allocations,
    reversals,
    advanceLeft: advance,
    needsAdvanceReview:
      r.status === "reversed" &&
      !r.advance_review &&
      advance !== null &&
      (advance.tax > 0 || advance.money > 0),
    documents,
    duplicates: await findDuplicateReceipts(
      tx,
      ctx,
      { customer_id: r.customer_id, reference: r.reference, received_on: r.received_on, amount },
      id,
    ),
    canReverse: await canReverse(ctx, tx),
  };
}

// ---------------------------------------------------------------------------------- Settings → Receipts

export interface PaymentMethod {
  id: string;
  name: string;
  active: boolean;
  sort_order: number;
  used: number;
}

export async function listPaymentMethods(ctx: Ctx, opts: { activeOnly?: boolean } = {}, tx: Db = db()) {
  requireReceiptView(ctx);
  return tx.many<PaymentMethod>(sql`
    SELECT m.id, m.name, m.active, m.sort_order,
           (SELECT count(*)::int FROM receipt r WHERE r.payment_method_id = m.id) AS used
    FROM payment_method m WHERE m.company_id = ${ctx.companyId}
      ${opts.activeOnly ? sql`AND m.active` : sql.empty}
    ORDER BY m.sort_order, m.name`);
}

export interface ReceiptSettings {
  prefix: string;
  next: number;
  reversal_policy: "finance" | "administrator";
  revision: number;
}

export async function getReceiptSettings(ctx: Ctx, tx: Db = db()): Promise<ReceiptSettings> {
  requireReceiptView(ctx);
  return tx.one<ReceiptSettings>(sql`
    SELECT s.prefix, s.next_value::int AS next, b.reversal_policy, b.revision
    FROM billing_settings b JOIN document_sequence s ON s.company_id = b.company_id AND s.kind = 'receipt'
    WHERE b.company_id = ${ctx.companyId}`);
}

const PREFIX_RE = /^[A-Za-z0-9][A-Za-z0-9\-/]{0,11}$/;

export async function updateReceiptSettings(ctx: Ctx, input: Record<string, unknown>) {
  requirePermission(ctx, "company.configure");
  const data = parseInput(
    z.object({
      prefix: z.preprocess(
        (v) => (typeof v === "string" ? v.trim() : v),
        z.string().regex(PREFIX_RE, "Use up to 12 letters, digits, - or / for the receipt prefix."),
      ),
      next: z.preprocess(
        (v) => (typeof v === "string" ? Number(v.trim().replace(/,/g, "")) : v),
        z.number({ error: "Enter a whole number." }).int("Enter a whole number.").min(1).max(99_999_999),
      ),
      reversal_policy: z.enum(["finance", "administrator"], { error: "Choose who can reverse money." }),
      revision: revisionField,
    }),
    input,
  );
  return withTx(async (tx) => {
    const cur = await tx.one<ReceiptSettings>(sql`
      SELECT s.prefix, s.next_value::int AS next, b.reversal_policy, b.revision
      FROM billing_settings b JOIN document_sequence s ON s.company_id = b.company_id AND s.kind = 'receipt'
      WHERE b.company_id = ${ctx.companyId} FOR UPDATE OF b, s`);
    if (cur.revision !== data.revision)
      throw conflict("These settings changed since you opened them. Reload and try again.");
    const used = await tx.maybeOne<{ n: number }>(sql`
      SELECT max(substring(number FROM ${`^${data.prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([0-9]+)$`})::bigint)::int AS n
      FROM receipt WHERE company_id = ${ctx.companyId}`);
    if (used?.n && data.next <= used.n) {
      throw validation(`${data.prefix}${used.n} is already used. Start at ${used.n + 1} or higher.`, {
        next: `Start at ${used.n + 1} or higher.`,
      });
    }
    await tx.exec(sql`
      UPDATE document_sequence SET prefix = ${data.prefix}, next_value = ${data.next}
      WHERE company_id = ${ctx.companyId} AND kind = 'receipt'`);
    await tx.exec(sql`
      UPDATE billing_settings SET reversal_policy = ${data.reversal_policy}, revision = revision + 1,
        updated_at = now(), updated_by = ${ctx.userId}
      WHERE company_id = ${ctx.companyId}`);
    await audit(tx, {
      companyId: ctx.companyId,
      actorUserId: ctx.userId,
      operation: "settings.receipts",
      entityType: "billing_settings",
      entityId: ctx.companyId,
      details: {
        before: cur,
        after: { prefix: data.prefix, next: data.next, reversal_policy: data.reversal_policy },
      },
    });
  });
}

export async function savePaymentMethod(ctx: Ctx, input: Record<string, unknown>) {
  requirePermission(ctx, "company.configure");
  const data = parseInput(
    z.object({
      id: z.preprocess((v) => (v === "" ? null : v), z.uuid().nullable().optional()),
      name: reqText("Enter the method's name, such as EFT.", 60),
      active: z.preprocess((v) => v === "on" || v === "true" || v === true, z.boolean()).optional(),
      intent: z.enum(["save", "toggle"]).optional(),
    }),
    input,
  );
  return withTx(async (tx) => {
    if (data.id) {
      const cur = await tx.maybeOne<{ name: string; active: boolean }>(sql`
        SELECT name, active FROM payment_method WHERE company_id = ${ctx.companyId} AND id = ${data.id} FOR UPDATE`);
      if (!cur) throw notFound("Payment method");
      const active = data.intent === "toggle" ? !cur.active : cur.active;
      await tx.exec(sql`
        UPDATE payment_method SET name = ${data.name}, active = ${active}
        WHERE company_id = ${ctx.companyId} AND id = ${data.id}`);
      await audit(tx, {
        companyId: ctx.companyId,
        actorUserId: ctx.userId,
        operation: "settings.payment_method",
        entityType: "payment_method",
        entityId: data.id,
        details: { before: cur, after: { name: data.name, active } },
      });
    } else {
      const row = await tx.one<{ id: string }>(sql`
        INSERT INTO payment_method (company_id, name, sort_order)
        VALUES (${ctx.companyId}, ${data.name},
          (SELECT coalesce(max(sort_order), 0) + 1 FROM payment_method WHERE company_id = ${ctx.companyId}))
        RETURNING id`);
      await audit(tx, {
        companyId: ctx.companyId,
        actorUserId: ctx.userId,
        operation: "settings.payment_method",
        entityType: "payment_method",
        entityId: row.id,
        details: { added: data.name },
      });
    }
  });
}

/** People who can post and reverse receipts, for Settings → Receipts. */
export async function receiptPeople(ctx: Ctx, tx: Db = db()) {
  requireReceiptView(ctx);
  return tx.many<{ name: string; email: string; roles: string[] }>(sql`
    SELECT u.name, u.email, array_agg(r.role ORDER BY r.role) AS roles
    FROM membership m JOIN auth_user u ON u.id = m.user_id JOIN membership_role r ON r.membership_id = m.id
    WHERE m.company_id = ${ctx.companyId} AND m.status = 'active'
    GROUP BY u.id, u.name, u.email
    HAVING bool_or(r.role IN ('administrator', 'finance'))
    ORDER BY u.name`);
}
