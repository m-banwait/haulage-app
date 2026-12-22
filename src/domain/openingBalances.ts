import { createHash } from "node:crypto";
import Decimal from "decimal.js";
import Papa from "papaparse";
import PDFDocument from "pdfkit";
import { addDays, compareDates, daysBetween, formatDate, isIsoDate } from "@/lib/dates";
import { db, sql, withTx, type Db } from "@/lib/db";
import { centsOf, formatCents, parseMoneyInput } from "@/lib/money";
import { parseQuantity } from "@/lib/quantities";
import { audit } from "@/server/audit";
import { can, requirePermission, type Ctx } from "@/server/context";
import { clean } from "@/server/documents";
import { notFound, validation } from "@/server/errors";
import { onceForRequest } from "@/server/idempotency";
import { prepareGenerated, writeStoredFile } from "@/server/storage";
import { customerNow, issuerNow } from "./documentParties";
import { openingObligation, reconcilePayables, releaseOpeningHolds } from "./payables";
import { storeReceiptVersion } from "./receipts";
import { findTrucksByUnit, type FleetScope } from "./truckLookup";
import { createOpeningTicket } from "./workslips";

/**
 * L02 · Opening balances at cutover. One CSV brings in what the previous system still had open:
 * unpaid tickets on their original invoices (with any money already applied to them), money
 * received but not yet applied, and whether each driver or broker was already paid.
 *
 * - Each ticket becomes an approved ticket and a line on an invoice that keeps its original
 *   number. The invoice is marked as an opening balance and its PDF says it is a record, not a
 *   new invoice.
 * - GST/HST already reported in the previous system's returns is marked as reported, so the app
 *   never reports it again. Tax not yet reported goes to the open period of the invoice date.
 * - Money applied before cutover becomes an opening receipt applied to the same tickets. Nothing
 *   is applied that the file does not say was applied.
 * - Pay the previous system already made is recorded, so it is never proposed again. Other pay is
 *   held until someone checks the batch: nothing is drafted from an unchecked import.
 * - A file is posted once (by its SHA-256), and each row once (by its source key).
 */

export const OPENING_COLUMNS = [
  "type",
  "customer",
  "document",
  "date",
  "due_date",
  "ticket",
  "service_date",
  "truck",
  "broker",
  "driver",
  "quantity",
  "unit",
  "net",
  "tax",
  "paid_before_cutover",
  "tax_reported_before",
  "payee_paid_before",
  "payee_paid_amount",
  "amount",
  "note",
] as const;

export const OPENING_COLUMN_HELP: Record<(typeof OPENING_COLUMNS)[number], string> = {
  type: "ticket (an unpaid or part-paid ticket on an invoice) or unapplied_cash (money received but not applied).",
  customer: "The customer's name as it is in the app.",
  document: "Tickets: the original invoice number. Unapplied cash: the cheque or payment reference.",
  date: "Tickets: the original invoice date. Unapplied cash: the date the money was received. Before the cutover date.",
  due_date: "Tickets: the original due date. Blank uses the customer's terms.",
  ticket: "Tickets: the ticket number on the original invoice.",
  service_date: "Tickets: the date of the work. Before the cutover date.",
  truck: "Tickets: the truck's unit number on the work date.",
  broker:
    "Tickets on brokered trucks: the broker. Blank means your own truck when a broker uses the same number.",
  driver: "Tickets on company trucks: who drove. Blank uses the truck's driver for that day.",
  quantity: "Tickets: hours, tonnes or loads billed.",
  unit: "Tickets: the unit code, such as h, t or load.",
  net: "Tickets: the amount billed before tax.",
  tax: "Tickets: the GST/HST billed on this ticket.",
  paid_before_cutover:
    "Tickets: how much of this ticket (with tax) the customer already paid. Blank means 0.",
  tax_reported_before:
    "Tickets: yes if this GST/HST was already reported on a return filed or prepared in the previous system.",
  payee_paid_before: "Tickets: yes if the driver or broker was already paid for this ticket.",
  payee_paid_amount: "Tickets: what the driver or broker was paid. Blank uses the pay rate.",
  amount: "Unapplied cash: the amount still unapplied.",
  note: "Optional.",
};

export const OPENING_SAMPLE_CSV = `type,customer,document,date,due_date,ticket,service_date,truck,broker,driver,quantity,unit,net,tax,paid_before_cutover,tax_reported_before,payee_paid_before,payee_paid_amount,amount,note
ticket,Example Customer Ltd.,OLD-1001,2026-11-28,2026-12-28,T-5001,2026-11-27,07,,,8,h,800.00,104.00,0.00,yes,no,,,
ticket,Example Customer Ltd.,OLD-1001,2026-11-28,2026-12-28,T-5002,2026-11-27,08,,,8,h,800.00,104.00,404.00,yes,yes,560.00,,
unapplied_cash,Example Customer Ltd.,CHQ-2211,2026-11-30,,,,,,,,,,,,,,,250.00,Cheque received but not yet applied
`;

const PREVIOUS_METHOD = "Previous system";
const MAX_ROWS = 2000;

export type OpeningKind = "ticket" | "unapplied_cash";
export type OpeningRowStatus = "new" | "already_imported" | "error";

export interface OpeningPreviewRow {
  rowNumber: number;
  kind: OpeningKind | null;
  status: OpeningRowStatus;
  errors: string[];
  customer: string;
  document: string;
  ticket: string;
  date: string;
  serviceDate: string;
  truck: string;
  payee: string;
  gross: number;
  tax: number;
  paid: number;
  taxReportedBefore: boolean | null;
  payeePaidBefore: boolean | null;
}

export interface OpeningTotals {
  tickets: number;
  invoices: number;
  gross: number;
  tax: number;
  paidBefore: number;
  open: number;
  taxReportedBefore: number;
  taxToReport: number;
  payeesPaid: number;
  payeesHeld: number;
  unappliedCash: number;
  unappliedCount: number;
}

export interface OpeningPreview {
  fileName: string;
  fileSha256: string;
  cutover: string | null;
  headerErrors: string[];
  rows: OpeningPreviewRow[];
  counts: Record<OpeningRowStatus, number>;
  totals: OpeningTotals;
  previousBatch: { id: string; posted_at: Date; status: string } | null;
}

interface TicketPlan {
  kind: "ticket";
  row: OpeningPreviewRow;
  sourceKey: string;
  groupKey: string;
  customerId: string;
  document: string;
  date: string;
  dueDate: string | null;
  ticket: string;
  serviceDate: string;
  truckId: string;
  driverId: string | null;
  quantity: string;
  unitId: string;
  billingBasis: "hour" | "weight" | "load";
  net: number;
  tax: number;
  paid: number;
  taxReportedBefore: boolean;
  periodId: string | null;
  payeePaidBefore: boolean;
  payeePaidAmount: number | null;
  note: string | null;
}

interface CashPlan {
  kind: "unapplied_cash";
  row: OpeningPreviewRow;
  sourceKey: string;
  customerId: string;
  document: string;
  date: string;
  amount: number;
  note: string | null;
}

type Plan = TicketPlan | CashPlan;

const YES = new Set(["yes", "y", "true", "1"]);
const NO = new Set(["no", "n", "false", "0"]);

function yesNo(v: string): boolean | null {
  const s = v.trim().toLowerCase();
  if (YES.has(s)) return true;
  if (NO.has(s)) return false;
  return null;
}

function emptyTotals(): OpeningTotals {
  return {
    tickets: 0,
    invoices: 0,
    gross: 0,
    tax: 0,
    paidBefore: 0,
    open: 0,
    taxReportedBefore: 0,
    taxToReport: 0,
    payeesPaid: 0,
    payeesHeld: 0,
    unappliedCash: 0,
    unappliedCount: 0,
  };
}

export async function cutoverDate(tx: Db, companyId: string): Promise<string | null> {
  const r = await tx.maybeOne<{ cutover_date: string | null }>(sql`
    SELECT cutover_date FROM company_launch WHERE company_id = ${companyId}`);
  return r?.cutover_date ?? null;
}

function requireOpening(ctx: Ctx) {
  requirePermission(ctx, "company.configure");
}

/** Reads the file and checks every row against the app's records, without changing anything. */
async function analyse(
  tx: Db,
  ctx: Ctx,
  fileName: string,
  text: string,
): Promise<{ preview: OpeningPreview; plans: Plan[] }> {
  const normalized = text.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  const fileSha256 = createHash("sha256").update(normalized).digest("hex");
  const parsed = Papa.parse<Record<string, string>>(normalized, {
    header: true,
    skipEmptyLines: "greedy",
    transformHeader: (h) =>
      h
        .trim()
        .toLowerCase()
        .replace(/[\s-]+/g, "_"),
  });
  const headers = parsed.meta.fields ?? [];
  const headerErrors: string[] = [];
  for (const need of ["type", "customer", "document", "date"]) {
    if (!headers.includes(need)) headerErrors.push(`The file needs a ${need} column.`);
  }
  const unknown = headers.filter((h) => !(OPENING_COLUMNS as readonly string[]).includes(h));
  if (unknown.length)
    headerErrors.push(`Unknown columns: ${unknown.join(", ")}. Use the template's columns.`);
  if (parsed.data.length === 0) headerErrors.push("The file has no rows.");
  if (parsed.data.length > MAX_ROWS)
    headerErrors.push(`Import up to ${MAX_ROWS.toLocaleString("en-CA")} rows per file.`);

  const cutover = await cutoverDate(tx, ctx.companyId);
  if (!cutover)
    headerErrors.push("Set the cutover date in Settings → Launch before importing opening balances.");

  const [customers, brokers, drivers, units, periods, existingKeys, issuer, previous] = await Promise.all([
    tx.many<{ id: string; name: string; legal_name: string | null }>(sql`
      SELECT id, name, legal_name FROM customer WHERE company_id = ${ctx.companyId}`),
    tx.many<{ id: string; display_name: string; legal_name: string }>(sql`
      SELECT id, display_name, legal_name FROM broker WHERE company_id = ${ctx.companyId}`),
    tx.many<{ id: string; display_name: string; legal_name: string }>(sql`
      SELECT id, display_name, legal_name FROM driver WHERE company_id = ${ctx.companyId}`),
    tx.many<{ id: string; code: string; label: string; kind: "time" | "weight" | "count" }>(sql`
      SELECT id, code, label, kind FROM unit_of_measure WHERE company_id = ${ctx.companyId} AND status = 'active'`),
    tx.many<{ id: string; start_date: string; end_date: string; status: string }>(sql`
      SELECT id, start_date, end_date, status FROM tax_reporting_period WHERE company_id = ${ctx.companyId}`),
    tx.many<{ source_key: string }>(
      sql`SELECT source_key FROM opening_item WHERE company_id = ${ctx.companyId}`,
    ),
    issuerNow(tx, ctx.companyId),
    tx.maybeOne<{ id: string; posted_at: Date; status: string }>(sql`
      SELECT id, posted_at, status FROM opening_batch WHERE company_id = ${ctx.companyId} AND file_sha256 = ${fileSha256}`),
  ]);
  if (!issuer.gstNumber) {
    headerErrors.push(
      "Add the company's GST/HST number in Settings → GST/HST first: opening invoices carry it.",
    );
  }
  const done = new Set(existingKeys.map((k) => k.source_key));
  const byName = <T extends { id: string }>(
    list: T[],
    name: string,
    names: (x: T) => Array<string | null>,
  ) => {
    const n = name.trim().toLowerCase();
    return list.filter((x) => names(x).some((v) => v && v.trim().toLowerCase() === n));
  };

  const rows: OpeningPreviewRow[] = [];
  const plans: Plan[] = [];
  const seen = new Map<string, number>();
  const groups = new Map<string, { date: string; due: string | null; row: number }>();
  const fatal = headerErrors.some((e) => !e.startsWith("Unknown"));

  for (let i = 0; i < parsed.data.length && !fatal; i++) {
    const raw = parsed.data[i]!;
    const get = (k: string) => (raw[k] ?? "").trim();
    const errors: string[] = [];
    const typeText = get("type")
      .toLowerCase()
      .replace(/[\s-]+/g, "_");
    const kind: OpeningKind | null =
      typeText === "ticket"
        ? "ticket"
        : typeText === "unapplied_cash" || typeText === "cash"
          ? "unapplied_cash"
          : null;
    const row: OpeningPreviewRow = {
      rowNumber: i + 2,
      kind,
      status: "new",
      errors,
      customer: get("customer"),
      document: get("document"),
      ticket: get("ticket"),
      date: get("date"),
      serviceDate: get("service_date"),
      truck: get("truck"),
      payee: "",
      gross: 0,
      tax: 0,
      paid: 0,
      taxReportedBefore: null,
      payeePaidBefore: null,
    };
    rows.push(row);
    if (!kind) errors.push("Type must be ticket or unapplied_cash.");

    // Customer
    let customerId: string | null = null;
    if (!row.customer) errors.push("Customer is missing.");
    else {
      const found = byName(customers, row.customer, (c) => [c.name, c.legal_name]);
      if (found.length === 0) errors.push(`No customer named "${row.customer}". Add the customer first.`);
      else if (found.length > 1) errors.push(`More than one customer is named "${row.customer}".`);
      else customerId = found[0]!.id;
    }
    if (!row.document)
      errors.push(kind === "unapplied_cash" ? "Payment reference is missing." : "Invoice number is missing.");
    else if (row.document.length > 40) errors.push("The document number is longer than 40 characters.");
    if (!isIsoDate(row.date)) errors.push("Date must be YYYY-MM-DD.");
    else if (cutover && compareDates(row.date, cutover) >= 0) {
      errors.push(`Date ${formatDate(row.date)} is not before the cutover date (${formatDate(cutover)}).`);
    }
    const note = get("note") || null;
    if (note && note.length > 300) errors.push("The note is longer than 300 characters.");

    if (kind === "unapplied_cash") {
      const amount = parseMoneyInput(get("amount"));
      if (amount === "invalid" || amount === null || amount <= 0)
        errors.push("Amount must be more than $0.00.");
      else row.gross = amount;
      for (const c of ["ticket", "truck", "net", "tax", "paid_before_cutover"]) {
        if (get(c)) errors.push(`Leave ${c} blank on an unapplied cash row.`);
      }
      const sourceKey = `cash:${customerId ?? "?"}:${row.document.toLowerCase()}`;
      if (seen.has(sourceKey))
        errors.push(`Repeats row ${seen.get(sourceKey)} (same customer and reference).`);
      seen.set(sourceKey, row.rowNumber);
      if (errors.length === 0 && done.has(sourceKey)) row.status = "already_imported";
      if (errors.length === 0 && customerId) {
        plans.push({
          kind,
          row,
          sourceKey,
          customerId,
          document: row.document,
          date: row.date,
          amount: row.gross,
          note,
        });
      }
    } else if (kind === "ticket") {
      if (!row.ticket) errors.push("Ticket number is missing.");
      else if (row.ticket.length > 60) errors.push("The ticket number is longer than 60 characters.");
      if (!isIsoDate(row.serviceDate)) errors.push("Service date must be YYYY-MM-DD.");
      else if (cutover && compareDates(row.serviceDate, cutover) >= 0) {
        errors.push(`The work date ${formatDate(row.serviceDate)} is not before the cutover date.`);
      }
      const due = get("due_date") || null;
      if (due && !isIsoDate(due)) errors.push("Due date must be YYYY-MM-DD.");
      else if (due && isIsoDate(row.date) && compareDates(due, row.date) < 0)
        errors.push("The due date is before the invoice date.");
      else if (due && isIsoDate(row.date) && daysBetween(row.date, due) > 365)
        errors.push("The due date is more than 365 days after the invoice date.");

      // Truck and payee on the work date
      let truckId: string | null = null;
      let ownership: "own" | "brokered" | null = null;
      let fleet: FleetScope | "any" = "any";
      const brokerName = get("broker");
      if (brokerName) {
        const b = byName(brokers, brokerName, (x) => [x.display_name, x.legal_name]);
        if (b.length !== 1)
          errors.push(
            b.length ? `More than one broker is named "${brokerName}".` : `No broker named "${brokerName}".`,
          );
        else fleet = `broker:${b[0]!.id}`;
      }
      if (!row.truck) errors.push("Truck is missing.");
      else if (isIsoDate(row.serviceDate)) {
        let found = await findTrucksByUnit(ctx, { fleet, unit: row.truck, date: row.serviceDate }, tx);
        // No broker named: a number shared with a broker's truck means the company's own truck.
        if (fleet === "any" && found.length > 1) {
          const own = found.filter((t) => t.ownership === "own");
          if (own.length === 1) found = own;
        }
        if (found.length === 0)
          errors.push(`No truck ${row.truck} was in the fleet on ${formatDate(row.serviceDate)}.`);
        else if (found.length > 1)
          errors.push(`More than one fleet used truck number ${row.truck} that day. Fill in the broker.`);
        else {
          truckId = found[0]!.truck_id;
          ownership = found[0]!.ownership;
          row.payee = ownership === "brokered" ? (found[0]!.broker_name ?? "Broker") : "";
        }
      }
      let driverId: string | null = null;
      const driverName = get("driver");
      if (driverName) {
        if (ownership === "brokered")
          errors.push("A brokered truck is paid through its broker. Leave driver blank.");
        else {
          const d = byName(drivers, driverName, (x) => [x.display_name, x.legal_name]);
          if (d.length !== 1)
            errors.push(
              d.length
                ? `More than one driver is named "${driverName}".`
                : `No driver named "${driverName}".`,
            );
          else {
            driverId = d[0]!.id;
            row.payee = d[0]!.display_name;
          }
        }
      }
      if (ownership === "own" && !row.payee) row.payee = "Driver on the truck that day";

      // Quantity and unit
      const q = parseQuantity(get("quantity"));
      if (!q.ok) errors.push(`Quantity: ${q.message}`);
      const unitText = get("unit").toLowerCase();
      const unit = units.find((u) => u.code.toLowerCase() === unitText || u.label.toLowerCase() === unitText);
      if (!unitText) errors.push("Unit is missing.");
      else if (!unit) errors.push(`No unit "${get("unit")}". Use a unit code from Settings → Units.`);

      // Money
      const net = parseMoneyInput(get("net"));
      const tax = parseMoneyInput(get("tax") || "0");
      const paid = parseMoneyInput(get("paid_before_cutover") || "0");
      if (net === "invalid" || net === null || net <= 0) errors.push("Net must be more than $0.00.");
      if (tax === "invalid" || tax === null || tax < 0) errors.push("Tax must be $0.00 or more.");
      if (paid === "invalid" || paid === null || paid < 0)
        errors.push("Paid before cutover must be $0.00 or more.");
      const netC = typeof net === "number" ? net : 0;
      const taxC = typeof tax === "number" ? tax : 0;
      const paidC = typeof paid === "number" ? paid : 0;
      if (netC > 0 && taxC >= netC) errors.push("Tax is not less than the net amount. Check the columns.");
      row.gross = netC + taxC;
      row.tax = taxC;
      row.paid = paidC;
      if (paidC > row.gross) errors.push("Paid before cutover is more than the ticket's total.");
      if (row.gross > 0 && paidC === row.gross) {
        errors.push("This ticket is fully paid. Bring in only tickets with money still owing.");
      }

      row.taxReportedBefore = yesNo(get("tax_reported_before"));
      if (row.taxReportedBefore === null) errors.push("tax_reported_before must be yes or no.");
      // Tax not yet reported goes to the open period of the invoice date.
      let periodId: string | null = null;
      if (row.taxReportedBefore === false && isIsoDate(row.date)) {
        const p = periods.find(
          (x) => compareDates(x.start_date, row.date) <= 0 && compareDates(row.date, x.end_date) <= 0,
        );
        if (!p)
          errors.push(
            `No GST/HST reporting period covers ${formatDate(row.date)}. Generate the periods for that year first.`,
          );
        else if (p.status !== "open") {
          errors.push(
            `The GST/HST period that covers ${formatDate(row.date)} is locked. If that return included this tax, set tax_reported_before to yes.`,
          );
        } else periodId = p.id;
      }
      row.payeePaidBefore = yesNo(get("payee_paid_before"));
      if (row.payeePaidBefore === null) errors.push("payee_paid_before must be yes or no.");
      const payAmount = parseMoneyInput(get("payee_paid_amount"));
      if (payAmount === "invalid" || (typeof payAmount === "number" && payAmount <= 0)) {
        errors.push("payee_paid_amount must be more than $0.00, or blank.");
      }
      if (row.payeePaidBefore === false && typeof payAmount === "number") {
        errors.push("payee_paid_amount is only for tickets the previous system already paid.");
      }

      const groupKey = `${customerId ?? "?"}:${row.document.toLowerCase()}`;
      const sourceKey = `ticket:${groupKey}:${row.ticket.toLowerCase()}`;
      if (seen.has(sourceKey))
        errors.push(`Repeats row ${seen.get(sourceKey)} (same customer, invoice and ticket).`);
      seen.set(sourceKey, row.rowNumber);
      const g = groups.get(groupKey);
      if (g && (g.date !== row.date || g.due !== due)) {
        errors.push(`Invoice ${row.document} has a different date or due date on row ${g.row}.`);
      } else if (!g) groups.set(groupKey, { date: row.date, due, row: row.rowNumber });

      if (errors.length === 0 && done.has(sourceKey)) row.status = "already_imported";
      if (errors.length === 0 && customerId && truckId && unit && q.ok) {
        plans.push({
          kind,
          row,
          sourceKey,
          groupKey,
          customerId,
          document: row.document,
          date: row.date,
          dueDate: due,
          ticket: row.ticket,
          serviceDate: row.serviceDate,
          truckId,
          driverId,
          quantity: q.value,
          unitId: unit.id,
          billingBasis: unit.kind === "time" ? "hour" : unit.kind === "weight" ? "weight" : "load",
          net: netC,
          tax: taxC,
          paid: paidC,
          taxReportedBefore: row.taxReportedBefore === true,
          periodId,
          payeePaidBefore: row.payeePaidBefore === true,
          payeePaidAmount: typeof payAmount === "number" ? payAmount : null,
          note,
        });
      }
    }
    if (errors.length) row.status = "error";
  }

  // Invoice numbers already in the app (an opening invoice keeps its original number).
  const newTicketPlans = plans.filter((p): p is TicketPlan => p.kind === "ticket" && p.row.status === "new");
  const docs = [...new Set(newTicketPlans.map((p) => p.document))];
  if (docs.length) {
    const taken = await tx.many<{ number: string; origin: string }>(sql`
      SELECT number, origin FROM invoice
      WHERE company_id = ${ctx.companyId} AND lower(number) = ANY(${docs.map((d) => d.toLowerCase())}::text[])`);
    const takenSet = new Set(taken.map((t) => t.number.toLowerCase()));
    for (const p of newTicketPlans) {
      if (takenSet.has(p.document.toLowerCase())) {
        p.row.errors.push(
          `Invoice ${p.document} is already in the app. An opening invoice must be brought in whole, once.`,
        );
        p.row.status = "error";
      }
    }
  }
  // Tickets already approved in the app for the same customer.
  const tickets = [...new Set(newTicketPlans.map((p) => p.ticket))];
  if (tickets.length) {
    const dupes = await tx.many<{ ticket_reference: string; customer_id: string; number: string }>(sql`
      SELECT ap.ticket_reference, ap.customer_id, w.number FROM workslip_approval ap JOIN workslip w ON w.id = ap.workslip_id
      WHERE ap.company_id = ${ctx.companyId} AND ap.superseded_at IS NULL
        AND lower(ap.ticket_reference) = ANY(${tickets.map((t) => t.toLowerCase())}::text[])`);
    for (const p of newTicketPlans) {
      const d = dupes.find(
        (x) => x.customer_id === p.customerId && x.ticket_reference.toLowerCase() === p.ticket.toLowerCase(),
      );
      if (d && p.row.status === "new") {
        p.row.errors.push(`Ticket ${p.ticket} for this customer is already in the app as ${d.number}.`);
        p.row.status = "error";
      }
    }
  }
  // A whole invoice is refused when any of its rows has an error.
  const badGroups = new Set(
    plans
      .filter((p): p is TicketPlan => p.kind === "ticket" && p.row.status === "error")
      .map((p) => p.groupKey),
  );
  for (const r of rows) {
    if (r.status !== "error" || r.kind !== "ticket") continue;
    const k = `${customers.find((c) => [c.name, c.legal_name].some((n) => n && n.toLowerCase() === r.customer.toLowerCase()))?.id ?? "?"}:${r.document.toLowerCase()}`;
    badGroups.add(k);
  }
  for (const p of plans) {
    if (p.kind === "ticket" && p.row.status === "new" && badGroups.has(p.groupKey)) {
      p.row.errors.push(`Another row of invoice ${p.document} has an error.`);
      p.row.status = "error";
    }
  }

  const counts: Record<OpeningRowStatus, number> = { new: 0, already_imported: 0, error: 0 };
  for (const r of rows) counts[r.status] += 1;
  const totals = emptyTotals();
  const invoiceKeys = new Set<string>();
  for (const p of plans) {
    if (p.row.status !== "new") continue;
    if (p.kind === "ticket") {
      totals.tickets += 1;
      invoiceKeys.add(p.groupKey);
      totals.gross += p.net + p.tax;
      totals.tax += p.tax;
      totals.paidBefore += p.paid;
      totals.open += p.net + p.tax - p.paid;
      if (p.taxReportedBefore) totals.taxReportedBefore += p.tax;
      else totals.taxToReport += p.tax;
      if (p.payeePaidBefore) totals.payeesPaid += 1;
      else totals.payeesHeld += 1;
    } else {
      totals.unappliedCash += p.amount;
      totals.unappliedCount += 1;
    }
  }
  totals.invoices = invoiceKeys.size;
  return {
    preview: {
      fileName,
      fileSha256,
      cutover,
      headerErrors,
      rows,
      counts,
      totals,
      previousBatch: previous,
    },
    plans,
  };
}

export async function previewOpening(
  ctx: Ctx,
  fileName: string,
  text: string,
  tx: Db = db(),
): Promise<OpeningPreview> {
  requireOpening(ctx);
  return (await analyse(tx, ctx, fileName, text)).preview;
}

async function previousMethod(tx: Db, companyId: string): Promise<{ id: string; name: string }> {
  const found = await tx.maybeOne<{ id: string; name: string }>(sql`
    SELECT id, name FROM payment_method WHERE company_id = ${companyId} AND lower(btrim(name)) = lower(${PREVIOUS_METHOD})`);
  if (found) return found;
  return tx.one<{ id: string; name: string }>(sql`
    INSERT INTO payment_method (company_id, name, active, sort_order)
    VALUES (${companyId}, ${PREVIOUS_METHOD}, false, 999) RETURNING id, name`);
}

async function freeReceiptNumber(tx: Db, companyId: string, base: string): Promise<string> {
  const stem = `OB-${base}`.slice(0, 50);
  for (let n = 1; n < 1000; n++) {
    const candidate = n === 1 ? stem : `${stem}-${n}`;
    const used = await tx.maybeOne<{ id: string }>(sql`
      SELECT id FROM receipt WHERE company_id = ${companyId} AND number = ${candidate}`);
    if (!used) return candidate;
  }
  throw validation(`Could not find a free receipt number for ${base}.`);
}

interface RecordLine {
  ticket: string;
  serviceDate: string;
  truck: string;
  quantity: string;
  unit: string;
  net: number;
  tax: number;
  paid: number;
  reportedBefore: boolean;
}

/** The PDF kept with an opening invoice: a record of the previous system's invoice, not a new one. */
export async function renderOpeningRecordPdf(d: {
  issuer: string;
  customer: string;
  number: string;
  date: string;
  dueDate: string;
  cutover: string;
  fileName: string;
  lines: RecordLine[];
}): Promise<Buffer> {
  const doc = new PDFDocument({
    size: "LETTER",
    margins: { top: 50, bottom: 50, left: 50, right: 50 },
    info: { Title: clean(`Opening balance record ${d.number}`), Author: clean(d.issuer) },
  });
  const chunks: Buffer[] = [];
  doc.on("data", (c: Buffer) => chunks.push(c));
  const finished = new Promise<Buffer>((resolve, reject) => {
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
  });
  doc.font("Helvetica-Bold").fontSize(16).text("Opening balance record");
  doc.moveDown(0.3).font("Helvetica").fontSize(10);
  doc.text(
    clean(
      `This is not a new invoice. Invoice ${d.number} was issued by ${d.issuer}'s previous system. Its unpaid tickets were brought into this app at the cutover date, ${formatDate(d.cutover)}, from the file ${d.fileName}.`,
    ),
  );
  doc.moveDown(0.8);
  const pairs: Array<[string, string]> = [
    ["Customer", d.customer],
    ["Original invoice", d.number],
    ["Invoice date", formatDate(d.date)],
    ["Due date", formatDate(d.dueDate)],
  ];
  for (const [k, v] of pairs) {
    doc.font("Helvetica-Bold").text(`${k}: `, { continued: true }).font("Helvetica").text(clean(v));
  }
  doc.moveDown(0.8);
  const cols = [50, 130, 205, 255, 320, 390, 455, 520];
  const head = ["Ticket", "Work date", "Truck", "Quantity", "Net", "GST/HST", "Total", "Paid"];
  doc.font("Helvetica-Bold").fontSize(9);
  let y = doc.y;
  head.forEach((h, i) => doc.text(h, cols[i]!, y, { width: (cols[i + 1] ?? 570) - cols[i]! - 4 }));
  doc.font("Helvetica");
  y += 16;
  let net = 0;
  let tax = 0;
  let paid = 0;
  for (const l of d.lines) {
    if (y > 700) {
      doc.addPage();
      y = 50;
    }
    const cells = [
      l.ticket,
      formatDate(l.serviceDate),
      l.truck,
      `${l.quantity} ${l.unit}`,
      formatCents(l.net),
      `${formatCents(l.tax)}${l.reportedBefore ? " *" : ""}`,
      formatCents(l.net + l.tax),
      formatCents(l.paid),
    ];
    cells.forEach((c, i) => doc.text(clean(c), cols[i]!, y, { width: (cols[i + 1] ?? 570) - cols[i]! - 4 }));
    net += l.net;
    tax += l.tax;
    paid += l.paid;
    y += 14;
  }
  doc.font("Helvetica-Bold");
  y += 4;
  [
    "Total",
    "",
    "",
    "",
    formatCents(net),
    formatCents(tax),
    formatCents(net + tax),
    formatCents(paid),
  ].forEach((c, i) => doc.text(c, cols[i]!, y, { width: (cols[i + 1] ?? 570) - cols[i]! - 4 }));
  doc.font("Helvetica").fontSize(9);
  doc.text(
    `Owing at cutover: ${formatCents(net + tax - paid)}. * GST/HST already reported in the previous system's returns; the app does not report it again.`,
    50,
    y + 24,
    { width: 512 },
  );
  doc.end();
  return finished;
}

export interface PostResult {
  batchId: string;
  invoices: number;
  tickets: number;
  receipts: number;
  skipped: number;
}

/** Posts every new row of the file in one transaction, or nothing if any row has an error. */
export async function postOpening(
  ctx: Ctx,
  fileName: string,
  text: string,
  opts: { requestKey?: string | null } = {},
): Promise<PostResult> {
  requireOpening(ctx);
  const pendingFiles: Array<{ key: string; bytes: Buffer }> = [];
  const result = await withTx(async (tx) => {
    await tx.exec(sql`
      INSERT INTO company_launch (company_id) VALUES (${ctx.companyId}) ON CONFLICT (company_id) DO NOTHING`);
    await tx.exec(sql`SELECT company_id FROM company_launch WHERE company_id = ${ctx.companyId} FOR UPDATE`);
    const sha = createHash("sha256")
      .update(text.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n"))
      .digest("hex");
    return onceForRequest(
      tx,
      {
        scope: ctx.companyId,
        operation: "opening.post",
        requestKey: opts.requestKey,
        body: { sha },
        actor: ctx.userId,
      },
      async () => {
        const { preview, plans } = await analyse(tx, ctx, fileName, text);
        if (preview.previousBatch) {
          throw validation(
            `This file was already posted on ${formatDate(preview.previousBatch.posted_at.toISOString().slice(0, 10))}.`,
          );
        }
        const blocking = preview.headerErrors.filter((e) => !e.startsWith("Unknown"));
        if (blocking.length) throw validation(blocking.join(" "));
        if (preview.counts.error > 0) {
          throw validation(
            `${preview.counts.error} row${preview.counts.error === 1 ? " has" : "s have"} errors. Nothing was posted: fix the file and check it again.`,
          );
        }
        const todo = plans.filter((p) => p.row.status === "new");
        if (todo.length === 0)
          throw validation("Every row of this file is already in the app. Nothing was posted.");
        const cutover = preview.cutover!;
        const dayBefore = addDays(cutover, -1);

        const batch = await tx.one<{ id: string }>(sql`
          INSERT INTO opening_batch (company_id, file_name, file_sha256, cutover_date, row_count, totals, posted_by)
          VALUES (${ctx.companyId}, ${fileName.slice(0, 200)}, ${preview.fileSha256}, ${cutover}, ${preview.rows.length},
            ${JSON.stringify(preview.totals)}::jsonb, ${ctx.userId})
          RETURNING id`);
        const method = await previousMethod(tx, ctx.companyId);
        const issuer = await issuerNow(tx, ctx.companyId);
        const company = await tx.one<{ province: string; default_terms_days: number }>(sql`
          SELECT c.province, coalesce(b.default_terms_days, 30) AS default_terms_days
          FROM company c LEFT JOIN billing_settings b ON b.company_id = c.id WHERE c.id = ${ctx.companyId}`);
        const workslipIds: string[] = [];
        let receipts = 0;
        let invoices = 0;

        const groups = new Map<string, TicketPlan[]>();
        for (const p of todo) {
          if (p.kind !== "ticket") continue;
          if (!groups.has(p.groupKey)) groups.set(p.groupKey, []);
          groups.get(p.groupKey)!.push(p);
        }
        for (const group of groups.values()) {
          const first = group[0]!;
          const customer = await customerNow(tx, ctx.companyId, first.customerId);
          const terms = await tx.one<{ days: number | null }>(sql`
            SELECT payment_terms_days AS days FROM customer WHERE id = ${first.customerId}`);
          const termsDays = first.dueDate
            ? daysBetween(first.date, first.dueDate)
            : (terms.days ?? company.default_terms_days);
          const dueDate = first.dueDate ?? addDays(first.date, termsDays);
          // Tickets first: each is checked by the same approval rules as any ticket.
          const made: Array<{
            plan: TicketPlan;
            workslipId: string;
            approvalId: string;
            unitCode: string;
            unitNumber: string;
          }> = [];
          for (const p of group) {
            const ws = await createOpeningTicket(
              tx,
              ctx,
              {
                source: "other",
                ticket_number: p.ticket,
                service_date: p.serviceDate,
                customer_id: p.customerId,
                truck_id: p.truckId,
                driver_id: p.driverId ?? undefined,
                billing_basis: p.billingBasis,
                quantity: p.quantity,
                unit_id: p.unitId,
                notes: `Opening balance from the previous system: invoice ${p.document}.${p.note ? ` ${p.note}` : ""}`,
              },
              { opening_batch: batch.id, original_invoice: p.document },
            );
            const ap = await tx.one<{ unit_code: string; unit_number: string }>(sql`
              SELECT u.code AS unit_code, ap.unit_number FROM workslip_approval ap JOIN unit_of_measure u ON u.id = ap.unit_id
              WHERE ap.id = ${ws.approvalId}`);
            made.push({
              plan: p,
              workslipId: ws.id,
              approvalId: ws.approvalId,
              unitCode: ap.unit_code,
              unitNumber: ap.unit_number,
            });
            workslipIds.push(ws.id);
          }
          const net = group.reduce((s, p) => s + p.net, 0);
          const tax = group.reduce((s, p) => s + p.tax, 0);
          const pdf = await renderOpeningRecordPdf({
            issuer: issuer.legalName,
            customer: customer.name,
            number: first.document,
            date: first.date,
            dueDate,
            cutover,
            fileName,
            lines: made.map((m) => ({
              ticket: m.plan.ticket,
              serviceDate: m.plan.serviceDate,
              truck: m.unitNumber,
              quantity: m.plan.quantity,
              unit: m.unitCode,
              net: m.plan.net,
              tax: m.plan.tax,
              paid: m.plan.paid,
              reportedBefore: m.plan.taxReportedBefore,
            })),
          });
          const file = prepareGenerated(
            ctx.companyId,
            pdf,
            `${first.document} opening balance.pdf`,
            "application/pdf",
          );
          await tx.exec(sql`
            INSERT INTO stored_file (id, company_id, storage_key, original_name, content_type, size_bytes, sha256, uploaded_by)
            VALUES (${file.fileId}, ${ctx.companyId}, ${file.storageKey}, ${file.originalName}, ${file.contentType},
                    ${file.sizeBytes}, ${file.sha256}, ${ctx.userId})`);
          pendingFiles.push({ key: file.storageKey, bytes: pdf });
          const inv = await tx.one<{ id: string }>(sql`
            INSERT INTO invoice (company_id, customer_id, status, number, invoice_date, terms_days, due_date, notes,
              issuer_legal_name, issuer_trade_name, issuer_address, issuer_gst_number, customer_name, customer_address,
              net_cents, tax_cents, gross_cents, pdf_file_id, issued_at, issued_by, created_by, updated_by, origin)
            VALUES (${ctx.companyId}, ${first.customerId}, 'issued', ${first.document}, ${first.date}, ${termsDays},
              ${dueDate}, ${`Opening balance brought from the previous system at cutover (${formatDate(cutover)}).`},
              ${issuer.legalName}, ${issuer.tradeName}, ${issuer.address.join("\n") || null}, ${issuer.gstNumber},
              ${customer.name}, ${customer.address.join("\n") || null}, ${net}, ${tax}, ${net + tax}, ${file.fileId},
              now(), ${ctx.userId}, ${ctx.userId}, ${ctx.userId}, 'opening')
            RETURNING id`);
          invoices += 1;
          const lineIds = new Map<TicketPlan, string>();
          for (const m of made) {
            const p = m.plan;
            const rate = new Decimal(p.tax).div(p.net).toDecimalPlaces(5).toString();
            const unitPrice = new Decimal(p.net).div(100).div(p.quantity).toDecimalPlaces(4).toString();
            const line = await tx.one<{ id: string }>(sql`
              INSERT INTO invoice_line (company_id, invoice_id, customer_id, workslip_id, approval_id, status, reserved_by,
                unit_price, quantity, unit_code, description, tax_code, tax_label, tax_rate, tax_rule_version,
                place_of_supply, tax_basis, net_cents, tax_cents, gross_cents, issued_at,
                reported_before_base_cents, reported_before_tax_cents)
              VALUES (${ctx.companyId}, ${inv.id}, ${p.customerId}, ${m.workslipId}, ${m.approvalId}, 'issued', ${ctx.userId},
                ${unitPrice}, ${p.quantity}, ${m.unitCode},
                ${`Ticket ${p.ticket} · truck ${m.unitNumber} · ${formatDate(p.serviceDate)} (previous system)`},
                'OPENING', 'GST/HST as billed by the previous system', ${rate}, 'opening-balance', ${company.province},
                'Brought in at cutover', ${p.net}, ${p.tax}, ${p.net + p.tax}, now(),
                ${p.taxReportedBefore ? p.net : 0}, ${p.taxReportedBefore ? p.tax : 0})
              RETURNING id`);
            lineIds.set(p, line.id);
            if (!p.taxReportedBefore) {
              await tx.exec(sql`
                INSERT INTO sales_tax_event (company_id, source_key, event_type, tax_date, reporting_period_id, customer_id,
                  invoice_id, invoice_line_id, workslip_id, tax_code, tax_rate, tax_rule_version, place_of_supply,
                  base_cents, tax_cents, trigger_note, created_by)
                VALUES (${ctx.companyId}, ${`opening:${line.id}`}, 'invoice_issued', ${p.date}, ${p.periodId},
                  ${p.customerId}, ${inv.id}, ${line.id}, ${m.workslipId}, 'OPENING', ${rate}, 'opening-balance',
                  ${company.province}, ${p.net}, ${p.tax},
                  ${`Opening balance: invoice ${p.document} from the previous system, not yet reported there.`}, ${ctx.userId})`);
            }
          }
          // Money the customer already paid on these tickets, applied ticket by ticket as the file says.
          const paidLines = made.filter((m) => m.plan.paid > 0);
          let receiptId: string | null = null;
          if (paidLines.length) {
            const amount = paidLines.reduce((s, m) => s + m.plan.paid, 0);
            const number = await freeReceiptNumber(tx, ctx.companyId, first.document);
            const r = await tx.one<{ id: string }>(sql`
              INSERT INTO receipt (company_id, customer_id, number, received_on, amount_cents, payment_method_id, method_name,
                reference, note, posted_by, origin)
              VALUES (${ctx.companyId}, ${first.customerId}, ${number}, ${dayBefore}, ${amount}, ${method.id}, ${method.name},
                ${first.document}, ${`Payments recorded in the previous system on invoice ${first.document} before cutover.`},
                ${ctx.userId}, 'opening')
              RETURNING id`);
            receiptId = r.id;
            receipts += 1;
            for (const m of paidLines) {
              await tx.exec(sql`
                INSERT INTO receipt_allocation (company_id, receipt_id, customer_id, invoice_id, invoice_line_id, workslip_id,
                  amount_cents, applied_on, created_by)
                VALUES (${ctx.companyId}, ${r.id}, ${first.customerId}, ${inv.id}, ${lineIds.get(m.plan)}, ${m.workslipId},
                  ${m.plan.paid}, ${dayBefore}, ${ctx.userId})`);
            }
            await storeReceiptVersion(tx, ctx, r.id, "Opening balance from the previous system");
          }
          for (const m of made) {
            const p = m.plan;
            await tx.exec(sql`
              INSERT INTO opening_item (company_id, batch_id, row_no, kind, source_key, customer_id, workslip_id, invoice_id,
                invoice_line_id, receipt_id, original_invoice, original_reference, gross_cents, tax_cents, paid_cents,
                tax_reported_before, payee_status)
              VALUES (${ctx.companyId}, ${batch.id}, ${p.row.rowNumber}, 'ticket', ${p.sourceKey}, ${p.customerId},
                ${m.workslipId}, ${inv.id}, ${lineIds.get(p)}, ${p.paid > 0 ? receiptId : null}, ${p.document}, ${p.ticket},
                ${p.net + p.tax}, ${p.tax}, ${p.paid}, ${p.taxReportedBefore}, ${p.payeePaidBefore ? "paid" : "not_paid"})`);
            await openingObligation(tx, ctx, m.workslipId, {
              paidBefore: p.payeePaidBefore,
              paidOn: dayBefore,
              amountCents: p.payeePaidAmount,
              reference: `Opening balance ${p.document}`,
            });
          }
        }

        for (const p of todo) {
          if (p.kind !== "unapplied_cash") continue;
          const number = await freeReceiptNumber(tx, ctx.companyId, p.document);
          const r = await tx.one<{ id: string }>(sql`
            INSERT INTO receipt (company_id, customer_id, number, received_on, amount_cents, payment_method_id, method_name,
              reference, note, unapplied_treatment, treatment_reason, treatment_by, treatment_at, posted_by, origin)
            VALUES (${ctx.companyId}, ${p.customerId}, ${number}, ${p.date}, ${p.amount}, ${method.id}, ${method.name},
              ${p.document}, ${p.note ?? "Unapplied money brought from the previous system at cutover."},
              'overpayment',
              'Opening balance: money received before cutover and not yet applied. Any GST/HST on it was handled in the previous system.',
              ${ctx.userId}, now(), ${ctx.userId}, 'opening')
            RETURNING id`);
          receipts += 1;
          await storeReceiptVersion(tx, ctx, r.id, "Opening balance from the previous system");
          await tx.exec(sql`
            INSERT INTO opening_item (company_id, batch_id, row_no, kind, source_key, customer_id, receipt_id,
              original_reference, gross_cents, tax_cents, paid_cents, tax_reported_before)
            VALUES (${ctx.companyId}, ${batch.id}, ${p.row.rowNumber}, 'unapplied_cash', ${p.sourceKey}, ${p.customerId},
              ${r.id}, ${p.document}, ${p.amount}, 0, 0, true)`);
        }

        await reconcilePayables(tx, ctx, workslipIds, "opening balances");
        const tickets = todo.filter((p) => p.kind === "ticket").length;
        await audit(tx, {
          companyId: ctx.companyId,
          actorUserId: ctx.userId,
          operation: "opening.post",
          entityType: "opening_batch",
          entityId: batch.id,
          revision: 1,
          details: {
            file_name: fileName,
            file_sha256: preview.fileSha256,
            cutover_date: cutover,
            invoices,
            tickets,
            receipts,
            skipped: preview.counts.already_imported,
            totals: preview.totals,
          },
        });
        return { batchId: batch.id, invoices, tickets, receipts, skipped: preview.counts.already_imported };
      },
    );
  });
  for (const f of pendingFiles) await writeStoredFile(f.key, f.bytes);
  return result;
}

export interface OpeningBatchRow {
  id: string;
  file_name: string;
  cutover_date: string;
  row_count: number;
  totals: OpeningTotals;
  status: "posted" | "verified";
  posted_at: Date;
  posted_by_name: string;
  verified_at: Date | null;
  verified_by_name: string | null;
  verify_note: string | null;
  items: number;
}

export async function listOpeningBatches(ctx: Ctx, tx: Db = db()): Promise<OpeningBatchRow[]> {
  requireOpeningView(ctx);
  return tx.many<OpeningBatchRow>(sql`
    SELECT b.id, b.file_name, b.cutover_date, b.row_count, b.totals, b.status, b.posted_at, pu.name AS posted_by_name,
           b.verified_at, vu.name AS verified_by_name, b.verify_note,
           (SELECT count(*)::int FROM opening_item i WHERE i.batch_id = b.id) AS items
    FROM opening_batch b JOIN auth_user pu ON pu.id = b.posted_by LEFT JOIN auth_user vu ON vu.id = b.verified_by
    WHERE b.company_id = ${ctx.companyId}
    ORDER BY b.posted_at DESC`);
}

function requireOpeningView(ctx: Ctx) {
  if (!can(ctx, "company.configure") && !can(ctx, "invoice.manage"))
    requirePermission(ctx, "company.configure");
}

export interface OpeningItemRow {
  id: string;
  row_no: number;
  kind: OpeningKind;
  customer_name: string;
  original_invoice: string | null;
  original_reference: string | null;
  workslip_id: string | null;
  workslip_number: string | null;
  invoice_id: string | null;
  receipt_id: string | null;
  receipt_number: string | null;
  gross_cents: number;
  tax_cents: number;
  paid_cents: number;
  tax_reported_before: boolean;
  payee_status: "not_paid" | "paid" | null;
}

export async function getOpeningBatch(ctx: Ctx, id: string, tx: Db = db()) {
  requireOpeningView(ctx);
  const batch = (await listOpeningBatches(ctx, tx)).find((b) => b.id === id);
  if (!batch) throw notFound("Opening balance batch");
  const items = await tx.many<
    Omit<OpeningItemRow, "gross_cents" | "tax_cents" | "paid_cents"> & {
      gross_cents: string;
      tax_cents: string;
      paid_cents: string;
    }
  >(sql`
    SELECT i.id, i.row_no, i.kind, c.name AS customer_name, i.original_invoice, i.original_reference, i.workslip_id,
           w.number AS workslip_number, i.invoice_id, i.receipt_id, r.number AS receipt_number, i.gross_cents::text,
           i.tax_cents::text, i.paid_cents::text, i.tax_reported_before, i.payee_status
    FROM opening_item i JOIN customer c ON c.id = i.customer_id
    LEFT JOIN workslip w ON w.id = i.workslip_id LEFT JOIN receipt r ON r.id = i.receipt_id
    WHERE i.batch_id = ${id} AND i.company_id = ${ctx.companyId}
    ORDER BY i.row_no`);
  return {
    batch,
    items: items.map((i) => ({
      ...i,
      gross_cents: centsOf(i.gross_cents),
      tax_cents: centsOf(i.tax_cents),
      paid_cents: centsOf(i.paid_cents),
    })) as OpeningItemRow[],
  };
}

/** Finance has checked the batch against the previous system: the held pay can now be drafted. */
export async function verifyOpeningBatch(ctx: Ctx, id: string, input: { note?: unknown }) {
  requireOpening(ctx);
  const note = typeof input.note === "string" ? input.note.trim() : "";
  if (note.length < 3) {
    throw validation("Say what you checked, for example the totals you compared.", {
      note: "Say what you checked.",
    });
  }
  if (note.length > 500) throw validation("Keep the note under 500 characters.", { note: "Too long." });
  return withTx(async (tx) => {
    const b = await tx.maybeOne<{ id: string; status: string }>(sql`
      SELECT id, status FROM opening_batch WHERE id = ${id} AND company_id = ${ctx.companyId} FOR UPDATE`);
    if (!b) throw notFound("Opening balance batch");
    if (b.status === "verified") throw validation("This batch was already marked checked.");
    await tx.exec(sql`
      UPDATE opening_batch SET status = 'verified', verified_by = ${ctx.userId}, verified_at = now(), verify_note = ${note}
      WHERE id = ${id}`);
    const held = await tx.many<{ workslip_id: string }>(sql`
      SELECT workslip_id FROM opening_item WHERE batch_id = ${id} AND kind = 'ticket' AND payee_status = 'not_paid'`);
    const r = await releaseOpeningHolds(
      tx,
      ctx,
      held.map((h) => h.workslip_id),
      "Opening balances checked against the previous system",
    );
    await audit(tx, {
      companyId: ctx.companyId,
      actorUserId: ctx.userId,
      operation: "opening.verify",
      entityType: "opening_batch",
      entityId: id,
      revision: 2,
      reason: note,
      details: { released: held.length, drafted: r.drafted.length },
    });
    return { released: held.length };
  });
}

/** Opening totals still open in the app, for the launch checks. */
export async function openingStatus(ctx: Ctx, tx: Db = db()) {
  const r = await tx.one<{ batches: number; unverified: number; tickets: number }>(sql`
    SELECT count(*)::int AS batches, count(*) FILTER (WHERE status = 'posted')::int AS unverified,
           coalesce((SELECT count(*)::int FROM opening_item i WHERE i.company_id = ${ctx.companyId} AND i.kind = 'ticket'), 0) AS tickets
    FROM opening_batch WHERE company_id = ${ctx.companyId}`);
  return r;
}
