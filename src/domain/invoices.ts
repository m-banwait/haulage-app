import { z } from "zod";
import { addDays, compareDates, formatDate, todayIn } from "@/lib/dates";
import { db, sql, withTx, type Db } from "@/lib/db";
import { centsOf, formatTaxRate, lineAmounts, sumAmounts, type LineAmounts } from "@/lib/money";
import { audit } from "@/server/audit";
import { requirePermission, type Ctx } from "@/server/context";
import { renderBillingPdf, type BillingDocument, type DocTaxGroup } from "@/server/documents";
import { AppError, conflict, notFound, validation } from "@/server/errors";
import { onceForRequest } from "@/server/idempotency";
import { prepareGenerated, readStoredFile, writeStoredFile } from "@/server/storage";
import { checkbox, optDate, optInt, optText, parseInput, reqText, revisionField } from "@/server/validation";
import { readBillingSettings, type TaxTreatment } from "./billingSettings";
import { isUuid } from "./common";

/**
 * v0.2 invoicing (I01–I04, T02, T03, T05).
 * - A draft reserves approved tickets for one customer; one live line per ticket, enforced by
 *   the database, so two clerks can never hold the same ticket.
 * - Issuing re-prices every line under lock, assigns the number, freezes the lines, stores the
 *   PDF and records one immutable sales tax event per line, all in one transaction.
 * - Corrections are a full credit note (negative tax events) and an optional replacement draft.
 */

export type InvoiceStatus = "draft" | "issued" | "credited" | "discarded";
export type LineStatus = "reserved" | "released" | "issued" | "credited";

export const INVOICE_STATUS_LABEL: Record<InvoiceStatus, string> = {
  draft: "Draft",
  issued: "Issued",
  credited: "Credited",
  discarded: "Discarded",
};

type TaxCode = "HST-ON" | "ZR-FREIGHT" | "EXEMPT";
const TAX_MARK: Record<TaxCode, string> = { "HST-ON": "H", "ZR-FREIGHT": "Z", EXEMPT: "E" };

export type TaxDecision =
  | {
      ok: true;
      code: TaxCode;
      mark: string;
      label: string;
      rate: string;
      ruleVersion: string;
      placeOfSupply: string;
      basis: string;
    }
  | { ok: false; reason: string; placeOfSupply: string | null; basis: string };

const PROVINCE_NAME: Record<string, string> = {
  ON: "Ontario",
  QC: "Quebec",
  MB: "Manitoba",
  AB: "Alberta",
  BC: "British Columbia",
  NB: "New Brunswick",
  NL: "Newfoundland and Labrador",
  NS: "Nova Scotia",
  NT: "Northwest Territories",
  NU: "Nunavut",
  PE: "Prince Edward Island",
  SK: "Saskatchewan",
  YT: "Yukon",
  XX: "outside Canada",
};

const BASIS_TEXT: Record<string, string> = {
  hour: "Trucking by the hour",
  weight: "Hauling by weight",
  load: "Hauling by the load",
};

// ---------------------------------------------------------------------------------- Pricing

interface PricingContext {
  date: string;
  treatment: TaxTreatment;
  treatmentReason: string | null;
  reviewedByName: string | null;
  reviewedOn: string | null;
  customerName: string;
  hst: { rate: string; ruleVersion: string } | null;
}

async function pricingContext(
  tx: Db,
  companyId: string,
  customerId: string,
  date: string,
): Promise<PricingContext> {
  const c = await tx.one<{
    name: string;
    tax_treatment: TaxTreatment;
    tax_treatment_reason: string | null;
    reviewed_by_name: string | null;
    tax_reviewed_on: string | null;
  }>(sql`
    SELECT c.name, c.tax_treatment, c.tax_treatment_reason, u.name AS reviewed_by_name, c.tax_reviewed_on
    FROM customer c LEFT JOIN auth_user u ON u.id = c.tax_reviewed_by
    WHERE c.company_id = ${companyId} AND c.id = ${customerId}`);
  const hst = await tx.maybeOne<{ rate: string; rule_version: string }>(sql`
    SELECT rate, rule_version FROM tax_rate
    WHERE company_id = ${companyId} AND code = 'HST-ON' AND daterange(effective_from, effective_to) @> ${date}::date`);
  return {
    date,
    treatment: c.tax_treatment,
    treatmentReason: c.tax_treatment_reason,
    reviewedByName: c.reviewed_by_name,
    reviewedOn: c.tax_reviewed_on,
    customerName: c.name,
    hst: hst ? { rate: hst.rate, ruleVersion: hst.rule_version } : null,
  };
}

interface Sites {
  pickup_name: string | null;
  pickup_province: string | null;
  dropoff_name: string | null;
  dropoff_province: string | null;
}

/**
 * T02 for one sale. The place of supply comes from the move's destination (the drop-off site),
 * then the pickup site; with neither, the company's Ontario-only operations. The treatment
 * comes from the customer's reviewed tax rule. Out-of-province moves always need tax review.
 */
export function decideTax(p: PricingContext, s: Sites): TaxDecision {
  let place = "ON";
  let basis = "No site recorded; Ontario-only operations";
  if (s.dropoff_province) {
    place = s.dropoff_province;
    basis = `Destination ${s.dropoff_name} (${place})`;
  } else if (s.pickup_province) {
    place = s.pickup_province;
    basis = `No destination site; pickup ${s.pickup_name} (${place})`;
  }
  if (place !== "ON") {
    return {
      ok: false,
      placeOfSupply: place,
      basis,
      reason: `The work was delivered ${place === "XX" ? "outside Canada" : `in ${PROVINCE_NAME[place] ?? place}`}. Out-of-province and international moves need tax review; this release invoices Ontario work only.`,
    };
  }
  if (p.treatment === "review") {
    return {
      ok: false,
      placeOfSupply: place,
      basis,
      reason: `${p.customerName}'s sales tax treatment is waiting for tax review.`,
    };
  }
  if (p.treatment === "standard") {
    if (!p.hst) {
      return {
        ok: false,
        placeOfSupply: place,
        basis,
        reason: `No Ontario HST rate is set for ${formatDate(p.date)}.`,
      };
    }
    return {
      ok: true,
      code: "HST-ON",
      mark: "H",
      label: `HST ${formatTaxRate(p.hst.rate)} (Ontario)`,
      rate: p.hst.rate,
      ruleVersion: p.hst.ruleVersion,
      placeOfSupply: place,
      basis: `${basis}; taxable Ontario work`,
    };
  }
  const reviewed = `reviewed by ${p.reviewedByName ?? "a tax reviewer"} on ${formatDate(p.reviewedOn)}`;
  if (p.treatment === "zero_rated_freight") {
    return {
      ok: true,
      code: "ZR-FREIGHT",
      mark: "Z",
      label: "Zero-rated freight",
      rate: "0",
      ruleVersion: "ZR-FREIGHT-REVIEWED",
      placeOfSupply: place,
      basis: `${basis}; zero-rated freight ${reviewed}: ${p.treatmentReason ?? ""}`,
    };
  }
  return {
    ok: true,
    code: "EXEMPT",
    mark: "E",
    label: "Exempt",
    rate: "0",
    ruleVersion: "EXEMPT-DOCUMENTED",
    placeOfSupply: place,
    basis: `${basis}; exempt ${reviewed}: ${p.treatmentReason ?? ""}`,
  };
}

/**
 * The customer agreement for a ticket: the version recorded when it was approved, otherwise the
 * one in force on the service date (same order as findCustomerRateId: job + material first).
 * Must be joined after `ap` (workslip_approval) and `rv` (its revision).
 */
const AGREED_RATE_JOIN = sql`
  LEFT JOIN LATERAL (
    SELECT r.id FROM customer_rate r
    WHERE ap.customer_rate_id IS NULL AND r.company_id = ap.company_id AND r.customer_id = ap.customer_id
      AND r.unit_id = ap.unit_id AND daterange(r.effective_from, r.effective_to) @> ap.service_date
      AND (r.job_id IS NULL OR r.job_id = rv.job_id) AND (r.material_id IS NULL OR r.material_id = rv.material_id)
    ORDER BY (r.job_id IS NOT NULL) DESC, (r.material_id IS NOT NULL) DESC
    LIMIT 1) found_rate ON true`;

// ---------------------------------------------------------------------------------- Lines

export interface InvoiceLineView {
  id: string;
  status: LineStatus;
  workslip_id: string;
  workslip_number: string;
  service_date: string;
  ticket_reference: string;
  truck_id: string;
  unit_number: string;
  assignment_type: "drivered" | "brokered";
  description: string;
  quantity: string;
  unit_code: string;
  rate_id: string | null;
  unit_price: string | null;
  tax_inclusive: boolean;
  price_override: boolean;
  override_reason: string | null;
  override_by_name: string | null;
  tax: TaxDecision;
  amounts: LineAmounts | null;
  problems: string[];
  reserved_by_name: string;
  reserved_at: Date;
  release_reason: string | null;
  evidence_file_id: string | null;
}

interface LineRow extends Sites {
  id: string;
  status: LineStatus;
  workslip_id: string;
  workslip_number: string;
  approval_live: boolean;
  service_date: string;
  ticket_reference: string;
  truck_id: string;
  unit_number: string;
  assignment_type: "drivered" | "brokered";
  description: string;
  quantity: string;
  unit_code: string;
  line_rate_id: string | null;
  agreed_rate_id: string | null;
  agreed_price: string | null;
  agreed_tax_inclusive: boolean | null;
  unit_price: string | null;
  price_tax_inclusive: boolean;
  price_override: boolean;
  override_reason: string | null;
  override_by_name: string | null;
  tax_code: TaxCode | null;
  tax_label: string | null;
  tax_rate: string | null;
  tax_rule_version: string | null;
  place_of_supply: string | null;
  tax_basis: string | null;
  net_cents: string | null;
  tax_cents: string | null;
  gross_cents: string | null;
  reserved_by_name: string;
  reserved_at: Date;
  release_reason: string | null;
  evidence_file_id: string | null;
}

async function loadLines(
  tx: Db,
  companyId: string,
  invoiceId: string,
  statuses: LineStatus[],
): Promise<LineRow[]> {
  return tx.many<LineRow>(sql`
    SELECT l.id, l.status, l.workslip_id, w.number AS workslip_number, ap.superseded_at IS NULL AS approval_live,
           ap.service_date, ap.ticket_reference, ap.truck_id, ap.unit_number, ap.assignment_type,
           l.description, l.quantity, l.unit_code, l.customer_rate_id AS line_rate_id,
           ar.id AS agreed_rate_id, ar.rate AS agreed_price, ar.tax_inclusive AS agreed_tax_inclusive,
           l.unit_price, l.price_tax_inclusive, l.price_override, l.override_reason, ou.name AS override_by_name,
           l.tax_code, l.tax_label, l.tax_rate, l.tax_rule_version, l.place_of_supply, l.tax_basis,
           l.net_cents, l.tax_cents, l.gross_cents, ru.name AS reserved_by_name, l.reserved_at, l.release_reason,
           ps.name AS pickup_name, ps.province AS pickup_province, ds.name AS dropoff_name, ds.province AS dropoff_province,
           (SELECT a.file_id FROM workslip_attachment a
             WHERE a.workslip_id = l.workslip_id AND a.removed_at IS NULL ORDER BY a.attached_at LIMIT 1) AS evidence_file_id
    FROM invoice_line l
    JOIN workslip w ON w.id = l.workslip_id
    JOIN workslip_approval ap ON ap.id = l.approval_id
    JOIN workslip_revision rv ON rv.id = ap.revision_id
    ${AGREED_RATE_JOIN}
    LEFT JOIN customer_rate ar ON ar.id = coalesce(l.customer_rate_id, ap.customer_rate_id, found_rate.id)
    LEFT JOIN site ps ON ps.id = rv.pickup_site_id
    LEFT JOIN site ds ON ds.id = rv.dropoff_site_id
    LEFT JOIN auth_user ou ON ou.id = l.override_by
    JOIN auth_user ru ON ru.id = l.reserved_by
    WHERE l.company_id = ${companyId} AND l.invoice_id = ${invoiceId} AND l.status = ANY(${statuses}::text[])
    ORDER BY ap.service_date, w.number`);
}

function priceDraftLine(r: LineRow, p: PricingContext): InvoiceLineView {
  const problems: string[] = [];
  const price = r.price_override
    ? { unitPrice: r.unit_price, inclusive: false }
    : r.agreed_price !== null
      ? { unitPrice: r.agreed_price, inclusive: Boolean(r.agreed_tax_inclusive) }
      : null;
  if (!r.approval_live)
    problems.push(`${r.workslip_number} is no longer approved. Remove it from this draft.`);
  if (!price?.unitPrice) {
    problems.push(
      `${r.workslip_number} has no customer price for ${formatDate(r.service_date)}. Add one in Settings → Rates, or set a price for this line.`,
    );
  }
  const tax = decideTax(p, r);
  if (!tax.ok) problems.push(`${r.workslip_number}: ${tax.reason}`);
  const amounts =
    price?.unitPrice && tax.ok ? lineAmounts(r.quantity, price.unitPrice, tax.rate, price.inclusive) : null;
  if (amounts && amounts.gross <= 0) problems.push(`${r.workslip_number}: the line total is $0.00.`);
  return {
    ...baseView(r),
    rate_id: r.price_override ? null : r.agreed_rate_id,
    unit_price: price?.unitPrice ?? null,
    tax_inclusive: price?.inclusive ?? false,
    tax,
    amounts,
    problems,
  };
}

function baseView(r: LineRow) {
  return {
    id: r.id,
    status: r.status,
    workslip_id: r.workslip_id,
    workslip_number: r.workslip_number,
    service_date: r.service_date,
    ticket_reference: r.ticket_reference,
    truck_id: r.truck_id,
    unit_number: r.unit_number,
    assignment_type: r.assignment_type,
    description: r.description,
    quantity: r.quantity,
    unit_code: r.unit_code,
    price_override: r.price_override,
    override_reason: r.override_reason,
    override_by_name: r.override_by_name,
    reserved_by_name: r.reserved_by_name,
    reserved_at: r.reserved_at,
    release_reason: r.release_reason,
    evidence_file_id: r.evidence_file_id,
  };
}

/** An issued (or credited) line, exactly as frozen. */
function frozenLine(r: LineRow): InvoiceLineView {
  const code = r.tax_code ?? "HST-ON";
  return {
    ...baseView(r),
    rate_id: r.line_rate_id,
    unit_price: r.unit_price,
    tax_inclusive: r.price_tax_inclusive,
    tax: {
      ok: true,
      code,
      mark: TAX_MARK[code],
      label: r.tax_label ?? code,
      rate: r.tax_rate ?? "0",
      ruleVersion: r.tax_rule_version ?? "",
      placeOfSupply: r.place_of_supply ?? "ON",
      basis: r.tax_basis ?? "",
    },
    amounts: { net: centsOf(r.net_cents), tax: centsOf(r.tax_cents), gross: centsOf(r.gross_cents) },
    problems: [],
  };
}

export function taxGroups(lines: InvoiceLineView[]): DocTaxGroup[] {
  const groups = new Map<string, DocTaxGroup>();
  for (const l of lines) {
    if (!l.tax.ok || !l.amounts) continue;
    const g = groups.get(l.tax.code) ?? { mark: l.tax.mark, label: l.tax.label, base: 0, tax: 0 };
    g.base += l.amounts.net;
    g.tax += l.amounts.tax;
    groups.set(l.tax.code, g);
  }
  return [...groups.values()].sort((a, b) => a.mark.localeCompare(b.mark));
}

// ---------------------------------------------------------------------------------- Invoices

interface InvoiceRow {
  id: string;
  customer_id: string;
  customer_display_name: string;
  status: InvoiceStatus;
  number: string | null;
  invoice_date: string | null;
  terms_days: number | null;
  due_date: string | null;
  customer_reference: string | null;
  notes: string | null;
  replaces_invoice_id: string | null;
  replaces_number: string | null;
  replaces_date: string | null;
  replaces_credit_note: string | null;
  issuer_legal_name: string | null;
  issuer_trade_name: string | null;
  issuer_address: string | null;
  issuer_gst_number: string | null;
  customer_name: string | null;
  customer_address: string | null;
  net_cents: string | null;
  tax_cents: string | null;
  gross_cents: string | null;
  pdf_file_id: string | null;
  issued_at: Date | null;
  issued_by_name: string | null;
  discarded_at: Date | null;
  discard_reason: string | null;
  created_by_name: string;
  created_at: Date;
  revision: number;
  customer_terms_days: number | null;
}

const INVOICE_SELECT = sql`
  SELECT i.id, i.customer_id, c.name AS customer_display_name, i.status, i.number, i.invoice_date, i.terms_days,
         i.due_date, i.customer_reference, i.notes, i.replaces_invoice_id, ri.number AS replaces_number,
         ri.invoice_date AS replaces_date, rcn.number AS replaces_credit_note,
         i.issuer_legal_name, i.issuer_trade_name, i.issuer_address, i.issuer_gst_number, i.customer_name,
         i.customer_address, i.net_cents, i.tax_cents, i.gross_cents, i.pdf_file_id, i.issued_at,
         iu.name AS issued_by_name, i.discarded_at, i.discard_reason, cu.name AS created_by_name, i.created_at,
         i.revision, c.payment_terms_days AS customer_terms_days
  FROM invoice i
  JOIN customer c ON c.id = i.customer_id
  LEFT JOIN invoice ri ON ri.id = i.replaces_invoice_id
  LEFT JOIN credit_note rcn ON rcn.invoice_id = i.replaces_invoice_id
  LEFT JOIN auth_user iu ON iu.id = i.issued_by
  JOIN auth_user cu ON cu.id = i.created_by`;

async function loadInvoice(tx: Db, ctx: Ctx, id: string, lock = false): Promise<InvoiceRow> {
  if (!isUuid(id)) throw notFound("Invoice");
  if (lock) {
    const locked = await tx.maybeOne<{ id: string }>(sql`
      SELECT id FROM invoice WHERE company_id = ${ctx.companyId} AND id = ${id} FOR UPDATE`);
    if (!locked) throw notFound("Invoice");
  }
  const row = await tx.maybeOne<InvoiceRow>(
    sql`${INVOICE_SELECT} WHERE i.company_id = ${ctx.companyId} AND i.id = ${id}`,
  );
  if (!row) throw notFound("Invoice");
  return row;
}

function requireDraft(inv: InvoiceRow, expectedRevision: number) {
  if (inv.status !== "draft") {
    throw validation(
      inv.status === "issued" || inv.status === "credited"
        ? `This invoice was issued as ${inv.number}. Issued invoices cannot be edited; credit it and issue a replacement.`
        : "This draft was discarded.",
    );
  }
  if (inv.revision !== expectedRevision) {
    throw conflict("Someone else changed this draft. Reload to see the current version.");
  }
}

async function touchDraft(tx: Db, ctx: Ctx, id: string) {
  await tx.exec(sql`
    UPDATE invoice SET revision = revision + 1, updated_at = now(), updated_by = ${ctx.userId} WHERE id = ${id}`);
}

export interface Blocker {
  message: string;
  href?: string;
}

export interface DraftReview {
  date: string;
  dateIsDefault: boolean;
  termsDays: number;
  dueDate: string;
  lines: InvoiceLineView[];
  totals: LineAmounts;
  groups: DocTaxGroup[];
  blockers: Blocker[];
  warnings: string[];
  periodId: string | null;
  gstNumber: string | null;
}

/** Everything needed to show, check and issue a draft. Read-only. */
async function reviewDraft(tx: Db, ctx: Ctx, inv: InvoiceRow): Promise<DraftReview> {
  const today = todayIn(ctx.timezone);
  const date = inv.invoice_date ?? today;
  const settings = await readBillingSettings(tx, ctx.companyId);
  const termsDays = inv.terms_days ?? inv.customer_terms_days ?? settings.default_terms_days;
  const p = await pricingContext(tx, ctx.companyId, inv.customer_id, date);
  const lines = (await loadLines(tx, ctx.companyId, inv.id, ["reserved"])).map((r) => priceDraftLine(r, p));
  const blockers: Blocker[] = [];
  const warnings: string[] = [];
  if (lines.length === 0) blockers.push({ message: "Add at least one approved ticket." });
  if (compareDates(date, today) > 0) blockers.push({ message: "The invoice date cannot be in the future." });

  const profile = await tx.one<{
    gst_hst_account: string | null;
    registration_effective_from: string | null;
    registration_effective_to: string | null;
    method: string;
  }>(sql`
    SELECT gst_hst_account, registration_effective_from, registration_effective_to, method
    FROM company_tax_profile WHERE company_id = ${ctx.companyId}`);
  const taxHref = "/settings/gst-hst";
  if (!profile.gst_hst_account) {
    blockers.push({
      message: "Your GST/HST registration number is missing. It must be on every invoice.",
      href: taxHref,
    });
  }
  if (!profile.registration_effective_from || compareDates(profile.registration_effective_from, date) > 0) {
    blockers.push({
      message: `Your GST/HST registration is not in effect on ${formatDate(date)}.`,
      href: taxHref,
    });
  } else if (
    profile.registration_effective_to &&
    compareDates(profile.registration_effective_to, date) <= 0
  ) {
    blockers.push({ message: `Your GST/HST registration ended before ${formatDate(date)}.`, href: taxHref });
  }
  if (profile.method === "unconfirmed") {
    blockers.push({
      message: "Confirm your GST/HST method (regular or Quick Method) before issuing invoices.",
      href: taxHref,
    });
  }
  const period = await tx.maybeOne<{ id: string; status: string; start_date: string; end_date: string }>(sql`
    SELECT id, status, start_date, end_date FROM tax_reporting_period
    WHERE company_id = ${ctx.companyId} AND ${date}::date BETWEEN start_date AND end_date`);
  if (!period) {
    blockers.push({
      message: `No GST/HST reporting period covers ${formatDate(date)}. Generate the periods for that year.`,
      href: taxHref,
    });
  } else if (period.status !== "open") {
    blockers.push({
      message: `The GST/HST period ${formatDate(period.start_date)} to ${formatDate(period.end_date)} is locked. Choose a later invoice date.`,
    });
  }
  const priceProblems = lines.filter((l) => !l.unit_price).length;
  if (priceProblems) {
    blockers.push({
      message: `${priceProblems === 1 ? "1 ticket has" : `${priceProblems} tickets have`} no customer price. Add the price in Settings → Rates or set a price on the line.`,
      href: "/settings/rates",
    });
  }
  const seen = new Set<string>();
  for (const l of lines) {
    for (const problem of l.problems) {
      if (problem.includes("no customer price")) continue;
      if (!l.tax.ok && problem.endsWith(l.tax.reason)) {
        if (seen.has(l.tax.reason)) continue;
        seen.add(l.tax.reason);
        blockers.push({
          message: l.tax.reason,
          href: l.tax.reason.includes("tax treatment")
            ? `/customers/${inv.customer_id}#sales-tax`
            : "/settings/sites",
        });
        continue;
      }
      blockers.push({ message: problem });
    }
  }
  for (const l of lines) {
    if (compareDates(date, addDays(l.service_date, 30)) > 0) {
      warnings.push(
        `${l.workslip_number} was worked on ${formatDate(l.service_date)}, more than 30 days before the invoice date. Tax may have been due earlier if invoicing was delayed; the register flags it for review.`,
      );
    }
  }
  const priced = lines.filter((l) => l.amounts);
  const totals = sumAmounts(priced.map((l) => l.amounts!));
  if (lines.length > 0 && priced.length === lines.length && totals.gross <= 0) {
    blockers.push({ message: "The invoice total must be more than $0.00." });
  }
  return {
    date,
    dateIsDefault: inv.invoice_date === null,
    termsDays,
    dueDate: addDays(date, termsDays),
    lines,
    totals,
    groups: taxGroups(lines),
    blockers,
    warnings,
    periodId: period?.status === "open" ? period.id : null,
    gstNumber: profile.gst_hst_account,
  };
}

// ---------------------------------------------------------------------------------- Reads

export interface InvoiceSummary {
  id: string;
  status: InvoiceStatus;
  number: string | null;
  customer_id: string;
  customer_name: string;
  invoice_date: string | null;
  due_date: string | null;
  line_count: number;
  totals: LineAmounts | null;
  replaces_number: string | null;
  credit_note_number: string | null;
  delivered_on: string | null;
  created_by_name: string;
  created_at: Date;
}

export interface InvoiceFilters {
  status?: InvoiceStatus | null;
  customerId?: string | null;
  from?: string | null;
  to?: string | null;
}

export async function listInvoices(
  ctx: Ctx,
  f: InvoiceFilters = {},
  tx: Db = db(),
): Promise<InvoiceSummary[]> {
  requirePermission(ctx, "invoice.manage");
  const rows = await tx.many<{
    id: string;
    status: InvoiceStatus;
    number: string | null;
    customer_id: string;
    customer_name: string;
    invoice_date: string | null;
    due_date: string | null;
    line_count: number;
    net_cents: string | null;
    tax_cents: string | null;
    gross_cents: string | null;
    replaces_number: string | null;
    credit_note_number: string | null;
    delivered_on: string | null;
    created_by_name: string;
    created_at: Date;
  }>(sql`
    SELECT i.id, i.status, i.number, i.customer_id, c.name AS customer_name, i.invoice_date, i.due_date,
           (SELECT count(*)::int FROM invoice_line l WHERE l.invoice_id = i.id
              AND l.status = CASE i.status WHEN 'draft' THEN 'reserved' WHEN 'issued' THEN 'issued'
                                           WHEN 'credited' THEN 'credited' ELSE 'released' END) AS line_count,
           i.net_cents, i.tax_cents, i.gross_cents, ri.number AS replaces_number, cn.number AS credit_note_number,
           (SELECT max(d.delivered_on) FROM document_delivery d WHERE d.invoice_id = i.id) AS delivered_on,
           u.name AS created_by_name, i.created_at
    FROM invoice i
    JOIN customer c ON c.id = i.customer_id
    LEFT JOIN invoice ri ON ri.id = i.replaces_invoice_id
    LEFT JOIN credit_note cn ON cn.invoice_id = i.id
    JOIN auth_user u ON u.id = i.created_by
    WHERE i.company_id = ${ctx.companyId}
      ${f.status ? sql`AND i.status = ${f.status}` : sql`AND i.status <> 'discarded'`}
      ${f.customerId && isUuid(f.customerId) ? sql`AND i.customer_id = ${f.customerId}` : sql.empty}
      ${f.from ? sql`AND coalesce(i.invoice_date, i.created_at::date) >= ${f.from}::date` : sql.empty}
      ${f.to ? sql`AND coalesce(i.invoice_date, i.created_at::date) <= ${f.to}::date` : sql.empty}
    ORDER BY (i.status = 'draft') DESC, i.invoice_date DESC NULLS FIRST, i.number DESC NULLS FIRST, i.created_at DESC
    LIMIT 1000`);
  const out: InvoiceSummary[] = [];
  for (const r of rows) {
    let totals: LineAmounts | null =
      r.gross_cents !== null
        ? { net: centsOf(r.net_cents), tax: centsOf(r.tax_cents), gross: centsOf(r.gross_cents) }
        : null;
    if (r.status === "draft") {
      const review = await reviewDraft(tx, ctx, await loadInvoice(tx, ctx, r.id));
      totals = review.lines.every((l) => l.amounts) ? review.totals : null;
    }
    const { net_cents: _n, tax_cents: _t, gross_cents: _g, ...rest } = r;
    out.push({ ...rest, totals });
  }
  return out;
}

export interface CreditNoteView {
  id: string;
  number: string;
  invoice_id: string;
  invoice_number: string;
  customer_id: string;
  customer_name: string;
  credit_date: string;
  reason: string;
  net: number;
  tax: number;
  gross: number;
  issued_by_name: string;
  issued_at: Date;
}

export async function listCreditNotes(
  ctx: Ctx,
  f: InvoiceFilters = {},
  tx: Db = db(),
): Promise<CreditNoteView[]> {
  requirePermission(ctx, "invoice.manage");
  const rows = await tx.many<CreditNoteRow>(sql`
    ${CREDIT_SELECT}
    WHERE cn.company_id = ${ctx.companyId}
      ${f.customerId && isUuid(f.customerId) ? sql`AND cn.customer_id = ${f.customerId}` : sql.empty}
      ${f.from ? sql`AND cn.credit_date >= ${f.from}::date` : sql.empty}
      ${f.to ? sql`AND cn.credit_date <= ${f.to}::date` : sql.empty}
    ORDER BY cn.credit_date DESC, cn.number DESC`);
  return rows.map(creditView);
}

interface CreditNoteRow {
  id: string;
  number: string;
  invoice_id: string;
  invoice_number: string;
  customer_id: string;
  customer_name: string;
  credit_date: string;
  reason: string;
  net_cents: string;
  tax_cents: string;
  gross_cents: string;
  issued_by_name: string;
  issued_at: Date;
}

const CREDIT_SELECT = sql`
  SELECT cn.id, cn.number, cn.invoice_id, i.number AS invoice_number, cn.customer_id, cn.customer_name, cn.credit_date,
         cn.reason, cn.net_cents, cn.tax_cents, cn.gross_cents, u.name AS issued_by_name, cn.issued_at
  FROM credit_note cn JOIN invoice i ON i.id = cn.invoice_id JOIN auth_user u ON u.id = cn.issued_by`;

function creditView(r: CreditNoteRow): CreditNoteView {
  const { net_cents, tax_cents, gross_cents, ...rest } = r;
  return { ...rest, net: centsOf(net_cents), tax: centsOf(tax_cents), gross: centsOf(gross_cents) };
}

export interface DeliveryView {
  id: string;
  delivered_on: string;
  method: string;
  recipient: string;
  note: string | null;
  recorded_by_name: string;
  recorded_at: Date;
}

export interface InvoiceDetail {
  invoice: InvoiceRow;
  lines: InvoiceLineView[];
  released: InvoiceLineView[];
  review: DraftReview | null;
  totals: LineAmounts;
  groups: DocTaxGroup[];
  deliveries: DeliveryView[];
  creditNote: CreditNoteView | null;
  replacement: { id: string; number: string | null; status: InvoiceStatus } | null;
  history: Array<{
    operation: string;
    actor: string | null;
    at: Date;
    reason: string | null;
    details: Record<string, unknown>;
  }>;
}

export async function getInvoice(ctx: Ctx, id: string, tx: Db = db()): Promise<InvoiceDetail> {
  requirePermission(ctx, "invoice.manage");
  const invoice = await loadInvoice(tx, ctx, id);
  let review: DraftReview | null = null;
  let lines: InvoiceLineView[];
  if (invoice.status === "draft") {
    review = await reviewDraft(tx, ctx, invoice);
    lines = review.lines;
  } else {
    const statuses: LineStatus[] = invoice.status === "discarded" ? ["released"] : ["issued", "credited"];
    lines = (await loadLines(tx, ctx.companyId, id, statuses)).map(frozenLine);
    if (invoice.status === "discarded") lines = lines.map((l) => ({ ...l, amounts: null }));
  }
  const released =
    invoice.status === "draft"
      ? (await loadLines(tx, ctx.companyId, id, ["released"])).map((r) => ({
          ...frozenLine(r),
          amounts: null,
        }))
      : [];
  const [deliveries, credit, replacement, history] = await Promise.all([
    tx.many<DeliveryView>(sql`
      SELECT d.id, d.delivered_on, d.method, d.recipient, d.note, u.name AS recorded_by_name, d.recorded_at
      FROM document_delivery d JOIN auth_user u ON u.id = d.recorded_by
      WHERE d.company_id = ${ctx.companyId} AND d.invoice_id = ${id} ORDER BY d.delivered_on DESC, d.recorded_at DESC`),
    tx.maybeOne<CreditNoteRow>(
      sql`${CREDIT_SELECT} WHERE cn.company_id = ${ctx.companyId} AND cn.invoice_id = ${id}`,
    ),
    tx.maybeOne<{ id: string; number: string | null; status: InvoiceStatus }>(sql`
      SELECT id, number, status FROM invoice
      WHERE company_id = ${ctx.companyId} AND replaces_invoice_id = ${id} AND status IN ('draft', 'issued', 'credited')
      ORDER BY created_at DESC LIMIT 1`),
    tx.many<{
      operation: string;
      actor: string | null;
      at: Date;
      reason: string | null;
      details: Record<string, unknown>;
    }>(sql`
      SELECT a.operation, u.name AS actor, a.created_at AS at, a.reason, a.details
      FROM audit_event a LEFT JOIN auth_user u ON u.id = a.actor_user_id
      WHERE a.company_id = ${ctx.companyId} AND a.entity_type = 'invoice' AND a.entity_id = ${id}
      ORDER BY a.id DESC LIMIT 100`),
  ]);
  const totals =
    review?.totals ??
    (invoice.gross_cents !== null
      ? {
          net: centsOf(invoice.net_cents),
          tax: centsOf(invoice.tax_cents),
          gross: centsOf(invoice.gross_cents),
        }
      : { net: 0, tax: 0, gross: 0 });
  return {
    invoice,
    lines,
    released,
    review,
    totals,
    groups: review?.groups ?? taxGroups(lines),
    deliveries,
    creditNote: credit ? creditView(credit) : null,
    replacement,
    history,
  };
}

// ---------------------------------------------------------------------------------- Picker (I01)

export type Availability = "available" | "on_this_invoice" | "reserved_elsewhere" | "issued";

export interface BillableTicket extends Sites {
  workslip_id: string;
  number: string;
  service_date: string;
  ticket_reference: string;
  truck_id: string;
  unit_number: string;
  assignment_type: "drivered" | "brokered";
  payee_name: string;
  driver_id: string | null;
  broker_id: string | null;
  job_label: string | null;
  quantity: string;
  unit_code: string;
  unit_price: string | null;
  tax: TaxDecision;
  amounts: LineAmounts | null;
  evidence_file_id: string | null;
  availability: Availability;
  holder_invoice_id: string | null;
  holder_number: string | null;
  holder_by_name: string | null;
  holder_at: Date | null;
}

export interface PickerFilters {
  jobId?: string | null;
  from?: string | null;
  to?: string | null;
  driverId?: string | null;
  brokerId?: string | null;
  truckId?: string | null;
}

/** Approved tickets for the draft's customer, with why any of them cannot be added. */
export async function billableTickets(
  ctx: Ctx,
  invoiceId: string,
  f: PickerFilters = {},
  tx: Db = db(),
): Promise<BillableTicket[]> {
  requirePermission(ctx, "invoice.manage");
  const inv = await loadInvoice(tx, ctx, invoiceId);
  const p = await pricingContext(
    tx,
    ctx.companyId,
    inv.customer_id,
    inv.invoice_date ?? todayIn(ctx.timezone),
  );
  const rows = await tx.many<
    Omit<BillableTicket, "tax" | "amounts" | "unit_price"> & {
      agreed_price: string | null;
      agreed_tax_inclusive: boolean | null;
      holder_status: string | null;
      holder_invoice_status: string | null;
    }
  >(sql`
    SELECT w.id AS workslip_id, w.number, ap.service_date, ap.ticket_reference, ap.truck_id, ap.unit_number,
           ap.assignment_type, ap.payee_name, ap.driver_id, ap.broker_id,
           CASE WHEN j.id IS NULL THEN NULL ELSE concat_ws(' ', j.code, j.name) END AS job_label,
           ap.quantity, u.code AS unit_code, ar.rate AS agreed_price, ar.tax_inclusive AS agreed_tax_inclusive,
           ps.name AS pickup_name, ps.province AS pickup_province, ds.name AS dropoff_name, ds.province AS dropoff_province,
           (SELECT a.file_id FROM workslip_attachment a
             WHERE a.workslip_id = w.id AND a.removed_at IS NULL ORDER BY a.attached_at LIMIT 1) AS evidence_file_id,
           l.invoice_id AS holder_invoice_id, hi.number AS holder_number, hu.name AS holder_by_name,
           l.reserved_at AS holder_at, l.status AS holder_status, hi.status AS holder_invoice_status
    FROM workslip_approval ap
    JOIN workslip w ON w.id = ap.workslip_id AND w.status = 'approved'
    JOIN workslip_revision rv ON rv.id = ap.revision_id
    JOIN unit_of_measure u ON u.id = ap.unit_id
    ${AGREED_RATE_JOIN}
    LEFT JOIN customer_rate ar ON ar.id = coalesce(ap.customer_rate_id, found_rate.id)
    LEFT JOIN job j ON j.id = ap.job_id
    LEFT JOIN site ps ON ps.id = rv.pickup_site_id
    LEFT JOIN site ds ON ds.id = rv.dropoff_site_id
    LEFT JOIN invoice_line l ON l.workslip_id = w.id AND l.status IN ('reserved', 'issued')
    LEFT JOIN invoice hi ON hi.id = l.invoice_id
    LEFT JOIN auth_user hu ON hu.id = l.reserved_by
    WHERE ap.company_id = ${ctx.companyId} AND ap.customer_id = ${inv.customer_id} AND ap.superseded_at IS NULL
      AND (l.id IS NULL OR l.status = 'reserved' OR l.invoice_id = ${inv.id})
      ${f.jobId && isUuid(f.jobId) ? sql`AND ap.job_id = ${f.jobId}` : sql.empty}
      ${f.from ? sql`AND ap.service_date >= ${f.from}::date` : sql.empty}
      ${f.to ? sql`AND ap.service_date <= ${f.to}::date` : sql.empty}
      ${f.driverId && isUuid(f.driverId) ? sql`AND ap.driver_id = ${f.driverId}` : sql.empty}
      ${f.brokerId && isUuid(f.brokerId) ? sql`AND ap.broker_id = ${f.brokerId}` : sql.empty}
      ${f.truckId && isUuid(f.truckId) ? sql`AND ap.truck_id = ${f.truckId}` : sql.empty}
    ORDER BY ap.service_date, w.number
    LIMIT 500`);
  return rows.map((r) => {
    const { agreed_price, agreed_tax_inclusive, holder_status, holder_invoice_status: _s, ...rest } = r;
    const tax = decideTax(p, r);
    const availability: Availability = !r.holder_invoice_id
      ? "available"
      : r.holder_invoice_id === inv.id
        ? "on_this_invoice"
        : holder_status === "issued"
          ? "issued"
          : "reserved_elsewhere";
    return {
      ...rest,
      unit_price: agreed_price,
      tax,
      amounts:
        agreed_price && tax.ok
          ? lineAmounts(r.quantity, agreed_price, tax.rate, Boolean(agreed_tax_inclusive))
          : null,
      availability,
    };
  });
}

// ---------------------------------------------------------------------------------- Draft commands

export async function createInvoiceDraft(
  ctx: Ctx,
  input: Record<string, unknown>,
  requestKey?: string | null,
): Promise<{ id: string }> {
  requirePermission(ctx, "invoice.manage");
  const data = parseInput(
    z.object({ customer_id: z.uuid({ error: "Choose the customer to invoice." }) }),
    input,
  );
  return withTx((tx) =>
    onceForRequest(
      tx,
      { scope: ctx.companyId, operation: "invoice.create", requestKey, body: data, actor: ctx.userId },
      async () => {
        const customer = await tx.maybeOne<{ id: string; name: string }>(sql`
          SELECT id, name FROM customer WHERE company_id = ${ctx.companyId} AND id = ${data.customer_id}`);
        if (!customer) throw notFound("Customer");
        const row = await tx.one<{ id: string }>(sql`
          INSERT INTO invoice (company_id, customer_id, created_by, updated_by)
          VALUES (${ctx.companyId}, ${customer.id}, ${ctx.userId}, ${ctx.userId}) RETURNING id`);
        await audit(tx, {
          companyId: ctx.companyId,
          actorUserId: ctx.userId,
          operation: "invoice.create",
          entityType: "invoice",
          entityId: row.id,
          details: { customer: customer.name },
        });
        return { id: row.id };
      },
    ),
  );
}

function describeWork(t: {
  billing_basis: string;
  material_name: string | null;
  pickup_name: string | null;
  pickup_location: string | null;
  dropoff_name: string | null;
  dropoff_location: string | null;
  job_code: string | null;
  job_name: string | null;
}): string {
  const parts = [BASIS_TEXT[t.billing_basis] ?? "Hauling"];
  if (t.material_name) parts.push(t.material_name);
  const from = t.pickup_name ?? t.pickup_location;
  const to = t.dropoff_name ?? t.dropoff_location;
  if (from && to) parts.push(`${from} to ${to}`);
  else if (from) parts.push(`From ${from}`);
  else if (to) parts.push(`To ${to}`);
  const job = [t.job_code, t.job_name].filter(Boolean).join(" ");
  if (job) parts.push(`Job ${job}`);
  return parts.join(" · ");
}

/** Reserves approved tickets for a draft. Locks the tickets first so concurrent clerks queue. */
async function reserveTickets(
  tx: Db,
  ctx: Ctx,
  inv: { id: string; customer_id: string },
  workslipIds: string[],
): Promise<{ added: string[]; already: string[] }> {
  const ids = [...new Set(workslipIds)].filter(isUuid).sort();
  if (ids.length === 0) throw validation("Choose at least one ticket to add.");
  const tickets = await tx.many<{
    id: string;
    number: string;
    status: string;
    approval_id: string | null;
    customer_id: string | null;
    customer_rate_id: string | null;
    quantity: string | null;
    unit_code: string | null;
    billing_basis: string;
    material_name: string | null;
    pickup_name: string | null;
    pickup_location: string | null;
    dropoff_name: string | null;
    dropoff_location: string | null;
    job_code: string | null;
    job_name: string | null;
  }>(sql`
    SELECT w.id, w.number, w.status, ap.id AS approval_id, ap.customer_id,
           coalesce(ap.customer_rate_id, found_rate.id) AS customer_rate_id, ap.quantity, u.code AS unit_code,
           ap.billing_basis, m.name AS material_name, ps.name AS pickup_name, rv.pickup_location,
           ds.name AS dropoff_name, rv.dropoff_location, j.code AS job_code, j.name AS job_name
    FROM workslip w
    LEFT JOIN workslip_approval ap ON ap.workslip_id = w.id AND ap.superseded_at IS NULL
    LEFT JOIN workslip_revision rv ON rv.id = ap.revision_id
    ${AGREED_RATE_JOIN}
    LEFT JOIN unit_of_measure u ON u.id = ap.unit_id
    LEFT JOIN material m ON m.id = rv.material_id
    LEFT JOIN job j ON j.id = ap.job_id
    LEFT JOIN site ps ON ps.id = rv.pickup_site_id
    LEFT JOIN site ds ON ds.id = rv.dropoff_site_id
    WHERE w.company_id = ${ctx.companyId} AND w.id = ANY(${ids}::uuid[])
    ORDER BY w.id
    FOR UPDATE OF w`);
  if (tickets.length !== ids.length) throw notFound("Workslip");
  for (const t of tickets) {
    if (t.status !== "approved" || !t.approval_id) {
      throw validation(`${t.number} is not approved. Only approved tickets can be invoiced.`);
    }
    if (t.customer_id !== inv.customer_id) {
      throw validation(`${t.number} belongs to another customer. One invoice holds one customer's tickets.`);
    }
  }
  const held = await tx.many<{
    workslip_id: string;
    invoice_id: string;
    line_status: string;
    number: string | null;
    by_name: string;
    reserved_at: Date;
  }>(sql`
    SELECT l.workslip_id, l.invoice_id, l.status AS line_status, i.number, u.name AS by_name, l.reserved_at
    FROM invoice_line l JOIN invoice i ON i.id = l.invoice_id JOIN auth_user u ON u.id = l.reserved_by
    WHERE l.company_id = ${ctx.companyId} AND l.workslip_id = ANY(${ids}::uuid[]) AND l.status IN ('reserved', 'issued')`);
  const already: string[] = [];
  for (const h of held) {
    const t = tickets.find((x) => x.id === h.workslip_id)!;
    if (h.invoice_id === inv.id) {
      already.push(t.number);
      continue;
    }
    throw conflict(
      h.line_status === "issued"
        ? `${t.number} is already on invoice ${h.number}.`
        : `${t.number} is reserved on another draft invoice by ${h.by_name} (${formatDate(h.reserved_at.toISOString().slice(0, 10))}). Remove it from that draft first.`,
    );
  }
  const added: string[] = [];
  for (const t of tickets) {
    if (already.includes(t.number)) continue;
    await tx.exec(sql`
      INSERT INTO invoice_line (company_id, invoice_id, customer_id, workslip_id, approval_id, reserved_by,
                                customer_rate_id, quantity, unit_code, description)
      VALUES (${ctx.companyId}, ${inv.id}, ${inv.customer_id}, ${t.id}, ${t.approval_id}, ${ctx.userId},
              ${t.customer_rate_id}, ${t.quantity}, ${t.unit_code}, ${describeWork(t)})`);
    added.push(t.number);
  }
  return { added, already };
}

export async function addTicketsToDraft(
  ctx: Ctx,
  invoiceId: string,
  input: { workslip_ids: string[]; revision: unknown },
): Promise<{ added: string[]; already: string[] }> {
  requirePermission(ctx, "invoice.manage");
  const revision = parseInput(z.object({ revision: revisionField }), input).revision;
  return withTx(async (tx) => {
    const inv = await loadInvoice(tx, ctx, invoiceId, true);
    requireDraft(inv, revision);
    const r = await reserveTickets(tx, ctx, inv, input.workslip_ids);
    if (r.added.length) {
      await touchDraft(tx, ctx, inv.id);
      await audit(tx, {
        companyId: ctx.companyId,
        actorUserId: ctx.userId,
        operation: "invoice.add_tickets",
        entityType: "invoice",
        entityId: inv.id,
        details: { tickets: r.added },
      });
    }
    return r;
  });
}

async function draftLine(tx: Db, ctx: Ctx, invoiceId: string, lineId: string) {
  if (!isUuid(lineId)) throw notFound("Invoice line");
  const line = await tx.maybeOne<{ id: string; workslip_number: string; unit_price: string | null }>(sql`
    SELECT l.id, w.number AS workslip_number, l.unit_price FROM invoice_line l JOIN workslip w ON w.id = l.workslip_id
    WHERE l.company_id = ${ctx.companyId} AND l.invoice_id = ${invoiceId} AND l.id = ${lineId} AND l.status = 'reserved'
    FOR UPDATE OF l`);
  if (!line) throw notFound("Invoice line");
  return line;
}

/** Removes a ticket from a draft. The ticket is released (kept in the history) and can be invoiced again. */
export async function removeDraftLine(
  ctx: Ctx,
  invoiceId: string,
  lineId: string,
  input: { revision: unknown },
) {
  requirePermission(ctx, "invoice.manage");
  const revision = parseInput(z.object({ revision: revisionField }), input).revision;
  return withTx(async (tx) => {
    const inv = await loadInvoice(tx, ctx, invoiceId, true);
    requireDraft(inv, revision);
    const line = await draftLine(tx, ctx, inv.id, lineId);
    await tx.exec(sql`
      UPDATE invoice_line SET status = 'released', released_by = ${ctx.userId}, released_at = now(),
        release_reason = 'Removed from the draft'
      WHERE id = ${line.id}`);
    await touchDraft(tx, ctx, inv.id);
    await audit(tx, {
      companyId: ctx.companyId,
      actorUserId: ctx.userId,
      operation: "invoice.remove_ticket",
      entityType: "invoice",
      entityId: inv.id,
      details: { ticket: line.workslip_number },
    });
    return { number: line.workslip_number };
  });
}

const PRICE_RE = /^\d{1,10}(\.\d{1,4})?$/;

/** I02: an authorized price for one line, with a reason, before issue. The price is before tax. */
export async function setLinePrice(
  ctx: Ctx,
  invoiceId: string,
  lineId: string,
  input: { unit_price: unknown; reason: unknown; revision: unknown },
) {
  requirePermission(ctx, "invoice.manage");
  const data = parseInput(
    z.object({
      unit_price: z.preprocess(
        (v) => (typeof v === "string" ? v.trim().replace(/[$,]/g, "") : v),
        z.string({ error: "Enter the price." }).regex(PRICE_RE, "Enter a price such as 125 or 14.50."),
      ),
      reason: reqText("Enter the reason for this price. It is kept in the invoice history.", 500),
      revision: revisionField,
    }),
    input,
  );
  return withTx(async (tx) => {
    const inv = await loadInvoice(tx, ctx, invoiceId, true);
    requireDraft(inv, data.revision);
    const line = await draftLine(tx, ctx, inv.id, lineId);
    await tx.exec(sql`
      UPDATE invoice_line SET price_override = true, unit_price = ${data.unit_price}, price_tax_inclusive = false,
        override_reason = ${data.reason}, override_by = ${ctx.userId}, override_at = now()
      WHERE id = ${line.id}`);
    await touchDraft(tx, ctx, inv.id);
    await audit(tx, {
      companyId: ctx.companyId,
      actorUserId: ctx.userId,
      operation: "invoice.price_override",
      entityType: "invoice",
      entityId: inv.id,
      reason: data.reason,
      details: { ticket: line.workslip_number, unit_price: data.unit_price },
    });
  });
}

export async function clearLinePrice(
  ctx: Ctx,
  invoiceId: string,
  lineId: string,
  input: { revision: unknown },
) {
  requirePermission(ctx, "invoice.manage");
  const revision = parseInput(z.object({ revision: revisionField }), input).revision;
  return withTx(async (tx) => {
    const inv = await loadInvoice(tx, ctx, invoiceId, true);
    requireDraft(inv, revision);
    const line = await draftLine(tx, ctx, inv.id, lineId);
    await tx.exec(sql`
      UPDATE invoice_line SET price_override = false, unit_price = NULL, override_reason = NULL, override_by = NULL,
        override_at = NULL
      WHERE id = ${line.id}`);
    await touchDraft(tx, ctx, inv.id);
    await audit(tx, {
      companyId: ctx.companyId,
      actorUserId: ctx.userId,
      operation: "invoice.price_restored",
      entityType: "invoice",
      entityId: inv.id,
      details: { ticket: line.workslip_number },
    });
  });
}

export async function updateDraftDetails(ctx: Ctx, invoiceId: string, input: Record<string, unknown>) {
  requirePermission(ctx, "invoice.manage");
  const data = parseInput(
    z.object({
      invoice_date: optDate,
      terms_days: optInt(0, 365),
      customer_reference: optText(120),
      notes: optText(1000),
      revision: revisionField,
    }),
    input,
  );
  if (data.invoice_date && compareDates(data.invoice_date, todayIn(ctx.timezone)) > 0) {
    throw validation("The invoice date cannot be in the future.", {
      invoice_date: "Choose today or an earlier date.",
    });
  }
  return withTx(async (tx) => {
    const inv = await loadInvoice(tx, ctx, invoiceId, true);
    requireDraft(inv, data.revision);
    await tx.exec(sql`
      UPDATE invoice SET invoice_date = ${data.invoice_date}, terms_days = ${data.terms_days},
        customer_reference = ${data.customer_reference}, notes = ${data.notes}
      WHERE id = ${inv.id}`);
    await touchDraft(tx, ctx, inv.id);
    await audit(tx, {
      companyId: ctx.companyId,
      actorUserId: ctx.userId,
      operation: "invoice.details",
      entityType: "invoice",
      entityId: inv.id,
      details: {
        invoice_date: data.invoice_date,
        terms_days: data.terms_days,
        customer_reference: data.customer_reference,
      },
    });
  });
}

/** Cancels a draft and releases its tickets. Drafts have no number and no tax; nothing else changes. */
export async function discardDraft(
  ctx: Ctx,
  invoiceId: string,
  input: { reason: unknown; revision: unknown },
) {
  requirePermission(ctx, "invoice.manage");
  const data = parseInput(
    z.object({ reason: reqText("Enter why the draft is discarded.", 500), revision: revisionField }),
    input,
  );
  return withTx(async (tx) => {
    const inv = await loadInvoice(tx, ctx, invoiceId, true);
    requireDraft(inv, data.revision);
    const n = await tx.exec(sql`
      UPDATE invoice_line SET status = 'released', released_by = ${ctx.userId}, released_at = now(),
        release_reason = ${`Draft discarded: ${data.reason}`}
      WHERE invoice_id = ${inv.id} AND status = 'reserved'`);
    await tx.exec(sql`
      UPDATE invoice SET status = 'discarded', discarded_at = now(), discarded_by = ${ctx.userId},
        discard_reason = ${data.reason}, revision = revision + 1, updated_at = now(), updated_by = ${ctx.userId}
      WHERE id = ${inv.id}`);
    await audit(tx, {
      companyId: ctx.companyId,
      actorUserId: ctx.userId,
      operation: "invoice.discard",
      entityType: "invoice",
      entityId: inv.id,
      reason: data.reason,
      details: { released_tickets: n },
    });
  });
}

// ---------------------------------------------------------------------------------- Documents

function addressLines(a: {
  address_line1: string | null;
  address_line2: string | null;
  city: string | null;
  province: string | null;
  postal_code: string | null;
}): string[] {
  const cityLine = [[a.city, a.province].filter(Boolean).join(" "), a.postal_code].filter(Boolean).join("  ");
  return [a.address_line1, a.address_line2, cityLine].filter((x): x is string => Boolean(x && x.trim()));
}

interface Issuer {
  legalName: string;
  tradeName: string | null;
  address: string[];
  gstNumber: string | null;
  logoFileId: string | null;
}

async function issuerNow(tx: Db, companyId: string): Promise<Issuer> {
  const c = await tx.one<{
    legal_name: string;
    trade_name: string | null;
    address_line1: string | null;
    address_line2: string | null;
    city: string | null;
    province: string | null;
    postal_code: string | null;
    gst_hst_account: string | null;
    logo_file_id: string | null;
  }>(sql`
    SELECT c.legal_name, c.trade_name, c.address_line1, c.address_line2, c.city, c.province, c.postal_code,
           p.gst_hst_account, c.logo_file_id
    FROM company c LEFT JOIN company_tax_profile p ON p.company_id = c.id WHERE c.id = ${companyId}`);
  return {
    legalName: c.legal_name,
    tradeName: c.trade_name && c.trade_name !== c.legal_name ? c.trade_name : null,
    address: addressLines(c),
    gstNumber: c.gst_hst_account,
    logoFileId: c.logo_file_id,
  };
}

async function customerNow(tx: Db, companyId: string, customerId: string) {
  const c = await tx.one<{
    name: string;
    legal_name: string | null;
    contact_name: string | null;
    address_line1: string | null;
    address_line2: string | null;
    city: string | null;
    province: string | null;
    postal_code: string | null;
  }>(sql`
    SELECT name, legal_name, contact_name, address_line1, address_line2, city, province, postal_code
    FROM customer WHERE company_id = ${companyId} AND id = ${customerId}`);
  const lines = addressLines(c);
  if (c.contact_name) lines.unshift(`Attn: ${c.contact_name}`);
  return { name: c.legal_name || c.name, address: lines };
}

async function logoBytes(tx: Db, companyId: string, fileId: string | null): Promise<Buffer | null> {
  if (!fileId) return null;
  const f = await tx.maybeOne<{ storage_key: string; content_type: string }>(sql`
    SELECT storage_key, content_type FROM stored_file WHERE company_id = ${companyId} AND id = ${fileId}`);
  if (!f || !["image/png", "image/jpeg"].includes(f.content_type)) return null;
  try {
    return await readStoredFile(f.storage_key);
  } catch {
    return null;
  }
}

function docLines(lines: InvoiceLineView[]) {
  return lines.map((l) => ({
    serviceDate: l.service_date,
    ticket: l.ticket_reference,
    truck: l.unit_number,
    description: l.description,
    quantity: l.quantity,
    unit: l.unit_code,
    unitPrice: l.unit_price,
    taxMark: l.tax.ok ? l.tax.mark : "?",
    net: l.amounts?.net ?? 0,
  }));
}

async function draftDocument(
  tx: Db,
  ctx: Ctx,
  inv: InvoiceRow,
  review: DraftReview,
): Promise<BillingDocument> {
  const issuer = await issuerNow(tx, ctx.companyId);
  const customer = await customerNow(tx, ctx.companyId, inv.customer_id);
  const settings = await readBillingSettings(tx, ctx.companyId);
  return {
    kind: "invoice",
    preview: true,
    number: null,
    date: review.date,
    dueDate: review.dueDate,
    termsDays: review.termsDays,
    issuer: {
      name: issuer.legalName,
      secondName: issuer.tradeName,
      addressLines: issuer.address,
      gstNumber: issuer.gstNumber,
    },
    customer: { name: customer.name, addressLines: customer.address },
    customerReference: inv.customer_reference,
    replaces: inv.replaces_number
      ? { number: inv.replaces_number, date: inv.replaces_date!, creditNote: inv.replaces_credit_note }
      : null,
    lines: docLines(review.lines),
    taxGroups: review.groups,
    totals: review.totals,
    notes: [inv.notes ?? "", settings.invoice_note ?? ""],
    logo: await logoBytes(tx, ctx.companyId, issuer.logoFileId),
  };
}

// ---------------------------------------------------------------------------------- Issue (I02–I04, T03)

export async function issueInvoice(
  ctx: Ctx,
  invoiceId: string,
  input: { revision: unknown },
  opts: { requestKey?: string | null } = {},
): Promise<{ id: string; number: string }> {
  requirePermission(ctx, "invoice.manage");
  const expected = parseInput(z.object({ revision: revisionField }), input).revision;
  return withTx(async (tx) => {
    const inv = await loadInvoice(tx, ctx, invoiceId, true);
    return onceForRequest(
      tx,
      {
        scope: ctx.companyId,
        operation: "invoice.issue",
        requestKey: opts.requestKey,
        body: { id: invoiceId, expected },
        actor: ctx.userId,
      },
      async () => {
        if (inv.status !== "draft") {
          throw validation(
            inv.number
              ? `This invoice was already issued as ${inv.number}.`
              : "Only a draft invoice can be issued.",
          );
        }
        if (inv.revision !== expected) {
          throw conflict("The draft changed after you reviewed it. Review it again before issuing.");
        }
        await tx.exec(sql`
          SELECT id FROM invoice_line WHERE invoice_id = ${inv.id} AND status = 'reserved' ORDER BY id FOR UPDATE`);
        const review = await reviewDraft(tx, ctx, inv);
        if (review.blockers.length > 0 || !review.periodId) {
          throw new AppError(
            "validation",
            `The invoice cannot be issued yet: ${review.blockers.map((b) => b.message).join(" ")}`,
            undefined,
            { blockers: review.blockers },
          );
        }
        const seq = await tx.one<{ prefix: string; value: string; pad: number }>(sql`
          UPDATE document_sequence SET next_value = next_value + 1
          WHERE company_id = ${ctx.companyId} AND kind = 'invoice'
          RETURNING prefix, (next_value - 1)::text AS value, pad`);
        const number = `${seq.prefix}${seq.value.padStart(seq.pad, "0")}`;
        const doc = await draftDocument(tx, ctx, inv, review);
        doc.preview = false;
        doc.number = number;
        const issuer = await issuerNow(tx, ctx.companyId);
        const customer = await customerNow(tx, ctx.companyId, inv.customer_id);
        const pdf = await renderBillingPdf(doc);
        const file = prepareGenerated(ctx.companyId, pdf, `${number}.pdf`, "application/pdf");
        await tx.exec(sql`
          INSERT INTO stored_file (id, company_id, storage_key, original_name, content_type, size_bytes, sha256, uploaded_by)
          VALUES (${file.fileId}, ${ctx.companyId}, ${file.storageKey}, ${file.originalName}, ${file.contentType},
                  ${file.sizeBytes}, ${file.sha256}, ${ctx.userId})`);
        for (const l of review.lines) {
          if (!l.tax.ok || !l.amounts) throw new Error("Unpriced line passed review");
          await tx.exec(sql`
            UPDATE invoice_line SET status = 'issued', customer_rate_id = ${l.rate_id}, unit_price = ${l.unit_price},
              price_tax_inclusive = ${l.tax_inclusive}, tax_code = ${l.tax.code}, tax_label = ${l.tax.label},
              tax_rate = ${l.tax.rate}, tax_rule_version = ${l.tax.ruleVersion}, place_of_supply = ${l.tax.placeOfSupply},
              tax_basis = ${l.tax.basis}, net_cents = ${l.amounts.net}, tax_cents = ${l.amounts.tax},
              gross_cents = ${l.amounts.gross}, issued_at = now()
            WHERE id = ${l.id}`);
        }
        await tx.exec(sql`
          UPDATE invoice SET status = 'issued', number = ${number}, invoice_date = ${review.date},
            terms_days = ${review.termsDays}, due_date = ${review.dueDate}, issuer_legal_name = ${issuer.legalName},
            issuer_trade_name = ${issuer.tradeName}, issuer_address = ${issuer.address.join("\n") || null},
            issuer_gst_number = ${issuer.gstNumber}, customer_name = ${customer.name},
            customer_address = ${customer.address.join("\n") || null}, net_cents = ${review.totals.net},
            tax_cents = ${review.totals.tax}, gross_cents = ${review.totals.gross}, pdf_file_id = ${file.fileId},
            issued_at = now(), issued_by = ${ctx.userId}, revision = revision + 1, updated_at = now(),
            updated_by = ${ctx.userId}
          WHERE id = ${inv.id}`);
        for (const l of review.lines) {
          if (!l.tax.ok || !l.amounts) continue;
          const late = compareDates(review.date, addDays(l.service_date, 30)) > 0;
          await tx.exec(sql`
            INSERT INTO sales_tax_event (company_id, source_key, event_type, tax_date, reporting_period_id, customer_id,
              invoice_id, invoice_line_id, workslip_id, tax_code, tax_rate, tax_rule_version, place_of_supply,
              base_cents, tax_cents, trigger_note, created_by)
            VALUES (${ctx.companyId}, ${`invoice_line:${l.id}:issued`}, 'invoice_issued', ${review.date},
              ${review.periodId}, ${inv.customer_id}, ${inv.id}, ${l.id}, ${l.workslip_id}, ${l.tax.code},
              ${l.tax.rate}, ${l.tax.ruleVersion}, ${l.tax.placeOfSupply}, ${l.amounts.net}, ${l.amounts.tax},
              ${`Invoice ${number} issued; consideration due on the invoice date.${late ? " Review: invoiced more than 30 days after the work." : ""}`},
              ${ctx.userId})`);
        }
        await writeStoredFile(file.storageKey, pdf);
        await audit(tx, {
          companyId: ctx.companyId,
          actorUserId: ctx.userId,
          operation: "invoice.issue",
          entityType: "invoice",
          entityId: inv.id,
          revision: inv.revision + 1,
          details: {
            number,
            invoice_date: review.date,
            tickets: review.lines.length,
            net_cents: review.totals.net,
            tax_cents: review.totals.tax,
            gross_cents: review.totals.gross,
          },
        });
        return { id: inv.id, number };
      },
    );
  });
}

/** The draft as it would print, marked as a preview. */
export async function previewPdf(ctx: Ctx, invoiceId: string, tx: Db = db()): Promise<Buffer> {
  requirePermission(ctx, "invoice.manage");
  const inv = await loadInvoice(tx, ctx, invoiceId);
  if (inv.status !== "draft")
    throw validation("Only a draft has a preview. Download the issued PDF instead.");
  const review = await reviewDraft(tx, ctx, inv);
  return renderBillingPdf(await draftDocument(tx, ctx, inv, review));
}

/** The exact stored copy of an issued invoice or credit note. */
export async function storedDocument(
  ctx: Ctx,
  kind: "invoice" | "credit_note",
  id: string,
  tx: Db = db(),
): Promise<{ bytes: Buffer; filename: string }> {
  requirePermission(ctx, "invoice.manage");
  if (!isUuid(id)) throw notFound(kind === "invoice" ? "Invoice" : "Credit note");
  const row = await tx.maybeOne<{ storage_key: string; number: string }>(sql`
    SELECT f.storage_key, d.number FROM ${sql.raw(kind)} d JOIN stored_file f ON f.id = d.pdf_file_id
    WHERE d.company_id = ${ctx.companyId} AND d.id = ${id} AND d.number IS NOT NULL`);
  if (!row) throw notFound(kind === "invoice" ? "Issued invoice" : "Credit note");
  return { bytes: await readStoredFile(row.storage_key), filename: `${row.number}.pdf` };
}

const DELIVERY_METHODS = ["email", "mail", "hand", "portal", "other"] as const;
export const DELIVERY_LABEL: Record<(typeof DELIVERY_METHODS)[number], string> = {
  email: "Email",
  mail: "Mail",
  hand: "By hand",
  portal: "Customer portal",
  other: "Other",
};

/** I04: the PDF is sent outside the app; this records when, how and to whom. */
export async function recordDelivery(ctx: Ctx, input: Record<string, unknown>) {
  requirePermission(ctx, "invoice.manage");
  const data = parseInput(
    z.object({
      invoice_id: z.uuid().nullable().optional(),
      credit_note_id: z.uuid().nullable().optional(),
      delivered_on: optDate,
      method: z.enum(DELIVERY_METHODS, { error: "Choose how it was sent." }),
      recipient: reqText("Enter who received it, such as an email address.", 200),
      note: optText(500),
    }),
    input,
  );
  const deliveredOn = data.delivered_on ?? todayIn(ctx.timezone);
  if (compareDates(deliveredOn, todayIn(ctx.timezone)) > 0) {
    throw validation("The delivery date cannot be in the future.", {
      delivered_on: "Choose today or earlier.",
    });
  }
  return withTx(async (tx) => {
    const target = data.invoice_id
      ? await tx.maybeOne<{ id: string; number: string | null; issued_on: string | null }>(sql`
          SELECT id, number, invoice_date AS issued_on FROM invoice
          WHERE company_id = ${ctx.companyId} AND id = ${data.invoice_id} AND status IN ('issued', 'credited')`)
      : data.credit_note_id
        ? await tx.maybeOne<{ id: string; number: string | null; issued_on: string | null }>(sql`
            SELECT id, number, credit_date AS issued_on FROM credit_note
            WHERE company_id = ${ctx.companyId} AND id = ${data.credit_note_id}`)
        : null;
    if (!target) throw notFound("Issued document");
    if (target.issued_on && compareDates(deliveredOn, target.issued_on) < 0) {
      throw validation("It cannot be delivered before it was issued.", {
        delivered_on: "Choose a later date.",
      });
    }
    await tx.exec(sql`
      INSERT INTO document_delivery (company_id, invoice_id, credit_note_id, delivered_on, method, recipient, note, recorded_by)
      VALUES (${ctx.companyId}, ${data.invoice_id ?? null}, ${data.credit_note_id ?? null}, ${deliveredOn},
              ${data.method}, ${data.recipient}, ${data.note}, ${ctx.userId})`);
    await audit(tx, {
      companyId: ctx.companyId,
      actorUserId: ctx.userId,
      operation: "invoice.delivered",
      entityType: "invoice",
      entityId: data.invoice_id ?? null,
      details: {
        document: target.number,
        delivered_on: deliveredOn,
        method: data.method,
        recipient: data.recipient,
      },
    });
  });
}

// ---------------------------------------------------------------------------------- Credit and replace (T05)

async function insertReplacementDraft(tx: Db, ctx: Ctx, original: InvoiceRow): Promise<string> {
  const live = await tx.maybeOne<{ id: string }>(sql`
    SELECT id FROM invoice WHERE replaces_invoice_id = ${original.id} AND status IN ('draft', 'issued')`);
  if (live) return live.id;
  const row = await tx.one<{ id: string }>(sql`
    INSERT INTO invoice (company_id, customer_id, terms_days, customer_reference, notes, replaces_invoice_id,
                         created_by, updated_by)
    VALUES (${ctx.companyId}, ${original.customer_id}, ${original.terms_days}, ${original.customer_reference},
            ${original.notes}, ${original.id}, ${ctx.userId}, ${ctx.userId})
    RETURNING id`);
  const tickets = await tx.many<{ workslip_id: string }>(sql`
    SELECT l.workslip_id FROM invoice_line l
    JOIN workslip w ON w.id = l.workslip_id AND w.status = 'approved'
    WHERE l.invoice_id = ${original.id} AND l.status = 'credited'
      AND NOT EXISTS (SELECT 1 FROM invoice_line x WHERE x.workslip_id = l.workslip_id AND x.status IN ('reserved', 'issued'))`);
  if (tickets.length) {
    await reserveTickets(
      tx,
      ctx,
      { id: row.id, customer_id: original.customer_id },
      tickets.map((t) => t.workslip_id),
    );
  }
  await audit(tx, {
    companyId: ctx.companyId,
    actorUserId: ctx.userId,
    operation: "invoice.create",
    entityType: "invoice",
    entityId: row.id,
    details: { replaces: original.number, tickets: tickets.length },
  });
  return row.id;
}

/**
 * Cancels an issued invoice in full with a numbered credit note. The tickets return to approved,
 * unbilled work; the original number, PDF and tax stay on record, and negative tax events are
 * recorded in the period of the credit note. Optionally starts a replacement draft.
 * v0.3 adds receipts: allocations on the invoice must then be resolved before crediting.
 */
export async function creditInvoice(
  ctx: Ctx,
  invoiceId: string,
  input: { reason: unknown; replace?: unknown; revision: unknown },
  opts: { requestKey?: string | null } = {},
): Promise<{ creditNoteId: string; number: string; replacementId: string | null }> {
  requirePermission(ctx, "invoice.manage");
  const data = parseInput(
    z.object({
      reason: reqText("Enter the reason for the credit. It is printed on the credit note.", 500),
      replace: checkbox,
      revision: revisionField,
    }),
    input,
  );
  return withTx(async (tx) => {
    const inv = await loadInvoice(tx, ctx, invoiceId, true);
    return onceForRequest(
      tx,
      {
        scope: ctx.companyId,
        operation: "invoice.credit",
        requestKey: opts.requestKey,
        body: { id: invoiceId, ...data },
        actor: ctx.userId,
      },
      async () => {
        if (inv.status === "credited") throw validation(`${inv.number} has already been credited.`);
        if (inv.status !== "issued")
          throw validation("Only an issued invoice can be credited. Discard a draft instead.");
        if (inv.revision !== data.revision) {
          throw conflict("This invoice changed since you opened it. Reload and try again.");
        }
        const today = todayIn(ctx.timezone);
        const period = await tx.maybeOne<{ id: string; status: string }>(sql`
          SELECT id, status FROM tax_reporting_period
          WHERE company_id = ${ctx.companyId} AND ${today}::date BETWEEN start_date AND end_date`);
        if (!period || period.status !== "open") {
          throw validation(
            `No open GST/HST reporting period covers today (${formatDate(today)}). Generate or open the period in GST/HST settings first.`,
          );
        }
        const rows = await loadLines(tx, ctx.companyId, inv.id, ["issued"]);
        await tx.exec(sql`
          SELECT id FROM invoice_line WHERE invoice_id = ${inv.id} AND status = 'issued' ORDER BY id FOR UPDATE`);
        const lines = rows.map(frozenLine);
        const seq = await tx.one<{ prefix: string; value: string; pad: number }>(sql`
          UPDATE document_sequence SET next_value = next_value + 1
          WHERE company_id = ${ctx.companyId} AND kind = 'credit_note'
          RETURNING prefix, (next_value - 1)::text AS value, pad`);
        const number = `${seq.prefix}${seq.value.padStart(seq.pad, "0")}`;
        const totals = {
          net: centsOf(inv.net_cents),
          tax: centsOf(inv.tax_cents),
          gross: centsOf(inv.gross_cents),
        };
        const issuer = await issuerNow(tx, ctx.companyId);
        const pdf = await renderBillingPdf({
          kind: "credit_note",
          number,
          date: today,
          issuer: {
            name: inv.issuer_legal_name!,
            secondName: inv.issuer_trade_name,
            addressLines: inv.issuer_address ? inv.issuer_address.split("\n") : [],
            gstNumber: inv.issuer_gst_number,
          },
          customer: {
            name: inv.customer_name!,
            addressLines: inv.customer_address ? inv.customer_address.split("\n") : [],
          },
          original: { number: inv.number!, date: inv.invoice_date! },
          reason: data.reason,
          lines: docLines(lines),
          taxGroups: taxGroups(lines),
          totals,
          logo: await logoBytes(tx, ctx.companyId, issuer.logoFileId),
        });
        const file = prepareGenerated(ctx.companyId, pdf, `${number}.pdf`, "application/pdf");
        await tx.exec(sql`
          INSERT INTO stored_file (id, company_id, storage_key, original_name, content_type, size_bytes, sha256, uploaded_by)
          VALUES (${file.fileId}, ${ctx.companyId}, ${file.storageKey}, ${file.originalName}, ${file.contentType},
                  ${file.sizeBytes}, ${file.sha256}, ${ctx.userId})`);
        const note = await tx.one<{ id: string }>(sql`
          INSERT INTO credit_note (company_id, number, invoice_id, customer_id, credit_date, reason, issuer_legal_name,
            issuer_trade_name, issuer_address, issuer_gst_number, customer_name, customer_address, net_cents, tax_cents,
            gross_cents, pdf_file_id, issued_by)
          VALUES (${ctx.companyId}, ${number}, ${inv.id}, ${inv.customer_id}, ${today}, ${data.reason},
            ${inv.issuer_legal_name}, ${inv.issuer_trade_name}, ${inv.issuer_address}, ${inv.issuer_gst_number},
            ${inv.customer_name}, ${inv.customer_address}, ${totals.net}, ${totals.tax}, ${totals.gross},
            ${file.fileId}, ${ctx.userId})
          RETURNING id`);
        for (const l of lines) {
          const cl = await tx.one<{ id: string }>(sql`
            INSERT INTO credit_note_line (company_id, credit_note_id, invoice_line_id, net_cents, tax_cents, gross_cents)
            VALUES (${ctx.companyId}, ${note.id}, ${l.id}, ${l.amounts!.net}, ${l.amounts!.tax}, ${l.amounts!.gross})
            RETURNING id`);
          if (!l.tax.ok) continue;
          await tx.exec(sql`
            INSERT INTO sales_tax_event (company_id, source_key, event_type, tax_date, reporting_period_id, customer_id,
              invoice_id, invoice_line_id, credit_note_id, workslip_id, tax_code, tax_rate, tax_rule_version,
              place_of_supply, base_cents, tax_cents, trigger_note, created_by)
            VALUES (${ctx.companyId}, ${`credit_note_line:${cl.id}`}, 'credit_note', ${today}, ${period.id},
              ${inv.customer_id}, ${inv.id}, ${l.id}, ${note.id}, ${l.workslip_id}, ${l.tax.code}, ${l.tax.rate},
              ${l.tax.ruleVersion}, ${l.tax.placeOfSupply}, ${-l.amounts!.net}, ${-l.amounts!.tax},
              ${`Credit note ${number} cancels invoice ${inv.number}: ${data.reason}`}, ${ctx.userId})`);
        }
        await tx.exec(
          sql`UPDATE invoice_line SET status = 'credited' WHERE invoice_id = ${inv.id} AND status = 'issued'`,
        );
        await tx.exec(sql`
          UPDATE invoice SET status = 'credited', revision = revision + 1, updated_at = now(), updated_by = ${ctx.userId}
          WHERE id = ${inv.id}`);
        await writeStoredFile(file.storageKey, pdf);
        await audit(tx, {
          companyId: ctx.companyId,
          actorUserId: ctx.userId,
          operation: "invoice.credit",
          entityType: "invoice",
          entityId: inv.id,
          reason: data.reason,
          details: { credit_note: number, invoice: inv.number, gross_cents: totals.gross },
        });
        const replacementId = data.replace
          ? await insertReplacementDraft(tx, ctx, { ...inv, status: "credited" })
          : null;
        return { creditNoteId: note.id, number, replacementId };
      },
    );
  });
}

/** Starts the replacement for a credited invoice (if not started when crediting). */
export async function createReplacementDraft(ctx: Ctx, invoiceId: string): Promise<{ id: string }> {
  requirePermission(ctx, "invoice.manage");
  return withTx(async (tx) => {
    const inv = await loadInvoice(tx, ctx, invoiceId, true);
    if (inv.status !== "credited") throw validation("Only a credited invoice can be replaced.");
    return { id: await insertReplacementDraft(tx, ctx, inv) };
  });
}

// ---------------------------------------------------------------------------------- Ticket facts

export interface TicketInvoiceFact {
  line_status: LineStatus;
  invoice_id: string;
  invoice_status: InvoiceStatus;
  number: string | null;
  invoice_date: string | null;
  credit_note_number: string | null;
  reserved_by_name: string;
  at: Date;
}

/** The invoicing history of one ticket (separate from its review status). */
export async function ticketInvoiceFacts(
  ctx: Ctx,
  workslipId: string,
  tx: Db = db(),
): Promise<TicketInvoiceFact[]> {
  if (!isUuid(workslipId)) return [];
  return tx.many<TicketInvoiceFact>(sql`
    SELECT l.status AS line_status, i.id AS invoice_id, i.status AS invoice_status, i.number, i.invoice_date,
           cn.number AS credit_note_number, u.name AS reserved_by_name, coalesce(l.issued_at, l.reserved_at) AS at
    FROM invoice_line l JOIN invoice i ON i.id = l.invoice_id JOIN auth_user u ON u.id = l.reserved_by
    LEFT JOIN credit_note cn ON cn.invoice_id = i.id
    WHERE l.company_id = ${ctx.companyId} AND l.workslip_id = ${workslipId} AND l.status <> 'released'
    ORDER BY l.reserved_at DESC`);
}

/** Tickets for this customer that are not approved yet, so the picker can say why they are missing. */
export async function pendingTickets(ctx: Ctx, customerId: string, tx: Db = db()) {
  if (!isUuid(customerId)) return { in_review: 0, needs_correction: 0, draft: 0 };
  const rows = await tx.many<{ status: string; n: number }>(sql`
    SELECT w.status, count(*)::int AS n
    FROM workslip w JOIN workslip_revision r ON r.workslip_id = w.id AND r.revision_no = w.current_revision_no
    WHERE w.company_id = ${ctx.companyId} AND r.customer_id = ${customerId}
      AND w.status IN ('draft', 'in_review', 'needs_correction')
    GROUP BY w.status`);
  const out = { in_review: 0, needs_correction: 0, draft: 0 };
  for (const r of rows) out[r.status as keyof typeof out] = r.n;
  return out;
}

/** A ticket on a draft or issued invoice cannot be reopened (I03). Returns the reason, or null. */
export async function reopenBlock(tx: Db, companyId: string, workslipId: string): Promise<string | null> {
  const live = await tx.maybeOne<{ status: string; number: string | null }>(sql`
    SELECT l.status, i.number FROM invoice_line l JOIN invoice i ON i.id = l.invoice_id
    WHERE l.company_id = ${companyId} AND l.workslip_id = ${workslipId} AND l.status IN ('reserved', 'issued')`);
  if (!live) return null;
  return live.status === "issued"
    ? `It is on issued invoice ${live.number}. Credit that invoice first; the ticket then returns to unbilled work.`
    : "It is on a draft invoice. Remove it from the draft first.";
}
