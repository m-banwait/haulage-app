import { z } from "zod";
import { addDays, compareDates, formatDate, todayIn } from "@/lib/dates";
import { db, sql, withTx, type Db } from "@/lib/db";
import { centsOf, formatCents, lineAmounts, parseMoneyInput } from "@/lib/money";
import { payPeriodFor, termsDays, type PayPeriodKind } from "@/lib/payPeriods";
import { audit } from "@/server/audit";
import { renderBillPdf } from "@/server/billDocuments";
import { can, requirePermission, type Ctx } from "@/server/context";
import { conflict, forbidden, notFound, validation } from "@/server/errors";
import { onceForRequest } from "@/server/idempotency";
import { prepareGenerated, prepareUpload, readStoredFile, writeStoredFile } from "@/server/storage";
import {
  checkbox,
  enumField,
  optText,
  parseInput,
  reqDate,
  reqText,
  reqUuid,
  revisionField,
} from "@/server/validation";
import { isUuid } from "./common";
import { addressLines, issuerNow, logoBytes } from "./documentParties";

/**
 * v0.4 driver and broker bills (B01–B05).
 * - Each approved ticket has one durable pay obligation. It is created when the customer has paid
 *   that ticket in full (its own issued line, tax included, by posted allocations), or earlier
 *   when a payment made outside the app is recorded.
 * - Eligibility is re-evaluated in the same transaction as every allocation, reversal, move and
 *   credit. A fully paid ticket with complete terms joins the open draft for its payee and pay
 *   period; otherwise it is held with a reason and an owner.
 * - Losing full payment withdraws the line from a draft, puts an approved bill on hold, or opens
 *   an exception if the payee was already paid. Nothing is recovered or paid twice automatically.
 * - Lock order everywhere: receipt → invoice lines → obligations (by id) → bill.
 */

export type PayeeKind = "driver" | "broker";
export type HoldReason =
  | "missing_rate"
  | "payee_tax_unknown"
  | "purchase_tax_review"
  | "tax_rate_missing"
  | "payee_changed"
  | "manual";
export type BillStatus = "draft" | "closed" | "approved" | "settled" | "cancelled";
export type PayStatus = "waiting" | "eligible" | "held" | "drafted" | "approved" | "settled";
export type PurchaseTaxRule = "standard" | "zero_rated_freight" | "review";

export const KIND_LABEL: Record<PayeeKind, { one: string; bills: string; Bills: string }> = {
  driver: { one: "driver", bills: "driver bills", Bills: "Driver bills" },
  broker: { one: "broker", bills: "broker bills", Bills: "Broker bills" },
};

export const HOLD_LABEL: Record<HoldReason, string> = {
  missing_rate: "No pay rate",
  payee_tax_unknown: "GST/HST registration not recorded",
  purchase_tax_review: "Purchase tax needs review",
  tax_rate_missing: "No HST rate for the date",
  payee_changed: "Payee changed",
  manual: "Held by the office",
};

export const BILL_STATUS_LABEL: Record<BillStatus, string> = {
  draft: "Draft",
  closed: "Closed (empty)",
  approved: "Approved",
  settled: "Paid",
  cancelled: "Cancelled",
};

export const PAY_STATUS_LABEL: Record<PayStatus, string> = {
  waiting: "Waiting for customer payment",
  eligible: "Fully paid, not on a bill yet",
  held: "Held",
  drafted: "On a draft bill",
  approved: "Approved, not paid yet",
  settled: "Paid",
};

export const PURCHASE_TAX_RULE_LABEL: Record<PurchaseTaxRule, string> = {
  standard: "HST when the payee is registered",
  zero_rated_freight: "Zero-rated freight (reviewed)",
  review: "Needs tax review",
};

export const PURCHASE_TAX_CODE_LABEL: Record<string, string> = {
  "HST-ON": "HST 13% (Ontario)",
  "ZR-FREIGHT": "Zero-rated freight",
  "NOT-REGISTERED": "No GST/HST (not registered)",
};

// ---------------------------------------------------------------------------------- Access

export function canSeeBills(ctx: Ctx): boolean {
  return can(ctx, "bill.manage") || can(ctx, "bill.approve") || can(ctx, "settlement.record");
}

export function requireBillView(ctx: Ctx) {
  if (!canSeeBills(ctx)) throw forbidden();
}

interface Policies {
  approval: "finance" | "administrator";
  settlement: "finance" | "administrator";
  secondPerson: boolean;
}

async function policies(tx: Db, companyId: string): Promise<Policies> {
  const row = await tx.maybeOne<{
    bill_approval_policy: Policies["approval"];
    settlement_policy: Policies["settlement"];
    settlement_second_person: boolean;
  }>(sql`
    SELECT bill_approval_policy, settlement_policy, settlement_second_person
    FROM billing_settings WHERE company_id = ${companyId}`);
  return {
    approval: row?.bill_approval_policy ?? "finance",
    settlement: row?.settlement_policy ?? "finance",
    secondPerson: row?.settlement_second_person ?? false,
  };
}

const isAdmin = (ctx: Ctx) => ctx.roles.includes("administrator");

/** What this person may do with bills, after Settings → Bills. */
export async function billRights(ctx: Ctx, tx: Db = db()) {
  const p = await policies(tx, ctx.companyId);
  return {
    manage: can(ctx, "bill.manage"),
    approve: can(ctx, "bill.approve") && (p.approval === "finance" || isAdmin(ctx)),
    settle: can(ctx, "settlement.record") && (p.settlement === "finance" || isAdmin(ctx)),
    secondPerson: p.secondPerson,
    rates: can(ctx, "rates.view"),
    setAmounts: can(ctx, "bill.manage") && can(ctx, "rates.manage"),
    taxReview: can(ctx, "tax.review"),
  };
}

async function requireApprove(tx: Db, ctx: Ctx) {
  requirePermission(ctx, "bill.approve");
  if ((await policies(tx, ctx.companyId)).approval === "administrator" && !isAdmin(ctx)) {
    throw forbidden("In this company only an Administrator can approve bills (Settings → Bills).");
  }
}

async function requireSettle(tx: Db, ctx: Ctx) {
  requirePermission(ctx, "settlement.record");
  if ((await policies(tx, ctx.companyId)).settlement === "administrator" && !isAdmin(ctx)) {
    throw forbidden(
      "In this company only an Administrator can record payments to payees (Settings → Bills).",
    );
  }
}

// ---------------------------------------------------------------------------------- Settings

export interface BillSettings {
  pay_period: PayPeriodKind;
  pay_period_anchor: string;
  payee_terms_days: number;
  bill_approval_policy: "finance" | "administrator";
  settlement_policy: "finance" | "administrator";
  settlement_second_person: boolean;
  revision: number;
  driver_prefix: string;
  driver_next: number;
  broker_prefix: string;
  broker_next: number;
}

export async function readBillSettings(tx: Db, companyId: string): Promise<BillSettings> {
  const row = await tx.maybeOne<BillSettings>(sql`
    SELECT b.pay_period, b.pay_period_anchor, b.payee_terms_days, b.bill_approval_policy, b.settlement_policy,
           b.settlement_second_person, b.revision,
           d.prefix AS driver_prefix, d.next_value::int AS driver_next,
           k.prefix AS broker_prefix, k.next_value::int AS broker_next
    FROM billing_settings b
    JOIN document_sequence d ON d.company_id = b.company_id AND d.kind = 'driver_bill'
    JOIN document_sequence k ON k.company_id = b.company_id AND k.kind = 'broker_bill'
    WHERE b.company_id = ${companyId}`);
  if (!row) throw notFound("Bill settings");
  return row;
}

export async function getBillSettings(ctx: Ctx, tx: Db = db()): Promise<BillSettings> {
  requireBillView(ctx);
  return readBillSettings(tx, ctx.companyId);
}

const PREFIX_RE = /^[A-Za-z0-9][A-Za-z0-9\-/]{0,11}$/;
const prefixField = (label: string) =>
  z.preprocess(
    (v) => (typeof v === "string" ? v.trim() : v),
    z.string().regex(PREFIX_RE, `Use up to 12 letters, digits, - or / for the ${label}.`),
  );
const wholeField = (min: number, max: number) =>
  z.preprocess(
    (v) => (typeof v === "string" ? Number(v.trim().replace(/,/g, "")) : v),
    z
      .number({ error: "Enter a whole number." })
      .int("Enter a whole number.")
      .min(min, `Enter ${min} or more.`)
      .max(max, `Enter ${max} or less.`),
  );

const settingsSchema = z.object({
  pay_period: enumField(
    ["weekly", "biweekly", "semimonthly", "monthly"] as const,
    "Choose how often you pay.",
  ),
  pay_period_anchor: reqDate("Enter the first day of a pay period."),
  payee_terms_days: wholeField(0, 365),
  driver_prefix: prefixField("driver bill prefix"),
  driver_next: wholeField(1, 999_999_999),
  broker_prefix: prefixField("broker bill prefix"),
  broker_next: wholeField(1, 999_999_999),
  bill_approval_policy: enumField(["finance", "administrator"] as const, "Choose who may approve bills."),
  settlement_policy: enumField(["finance", "administrator"] as const, "Choose who may record payments."),
  settlement_second_person: checkbox,
  revision: revisionField,
});

async function highestBillNumber(tx: Db, companyId: string, prefix: string): Promise<number> {
  const row = await tx.one<{ n: number | null }>(sql`
    SELECT max(substring(number FROM ${prefix.length + 1})::bigint)::int AS n FROM bill
    WHERE company_id = ${companyId} AND number IS NOT NULL AND left(number, ${prefix.length}) = ${prefix}
      AND substring(number FROM ${prefix.length + 1}) ~ '^[0-9]+$'`);
  return row.n ?? 0;
}

export async function updateBillSettings(ctx: Ctx, input: Record<string, unknown>) {
  requirePermission(ctx, "company.configure");
  const data = parseInput(settingsSchema, input);
  if (data.driver_prefix.toLowerCase() === data.broker_prefix.toLowerCase()) {
    throw validation("Driver and broker bills need different prefixes.", {
      broker_prefix: "Use a different prefix from driver bills.",
    });
  }
  return withTx(async (tx) => {
    const cur = await tx.one<{ revision: number }>(sql`
      SELECT revision FROM billing_settings WHERE company_id = ${ctx.companyId} FOR UPDATE`);
    if (cur.revision !== data.revision)
      throw conflict("These settings were changed by someone else. Reload and try again.");
    for (const [kind, prefix, next, field] of [
      ["driver_bill", data.driver_prefix, data.driver_next, "driver_next"],
      ["broker_bill", data.broker_prefix, data.broker_next, "broker_next"],
    ] as const) {
      const used = await highestBillNumber(tx, ctx.companyId, prefix);
      if (next <= used) {
        throw validation(
          `${prefix}${String(used).padStart(4, "0")} is already used. Choose ${used + 1} or more.`,
          {
            [field]: `Choose ${used + 1} or more.`,
          },
        );
      }
      await tx.exec(sql`
        UPDATE document_sequence SET prefix = ${prefix}, next_value = ${next}
        WHERE company_id = ${ctx.companyId} AND kind = ${kind}`);
    }
    await tx.exec(sql`
      UPDATE billing_settings SET pay_period = ${data.pay_period}, pay_period_anchor = ${data.pay_period_anchor},
        payee_terms_days = ${data.payee_terms_days}, bill_approval_policy = ${data.bill_approval_policy},
        settlement_policy = ${data.settlement_policy}, settlement_second_person = ${data.settlement_second_person},
        revision = revision + 1, updated_at = now(), updated_by = ${ctx.userId}
      WHERE company_id = ${ctx.companyId}`);
    await audit(tx, {
      companyId: ctx.companyId,
      actorUserId: ctx.userId,
      operation: "bill_settings.update",
      entityType: "billing_settings",
      entityId: ctx.companyId,
      revision: cur.revision + 1,
      details: { ...data, revision: undefined },
    });
  });
}

// ---------------------------------------------------------------------------------- Building blocks

interface Coverage {
  line_id: string;
  invoice_id: string;
  invoice_number: string;
  gross: number;
  applied: number;
  covered: boolean;
}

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

async function coverageOf(tx: Db, companyId: string, workslipIds: string[]): Promise<Map<string, Coverage>> {
  if (workslipIds.length === 0) return new Map();
  const rows = await tx.many<{
    workslip_id: string;
    line_id: string;
    invoice_id: string;
    invoice_number: string;
    gross_cents: string;
    applied: string | null;
  }>(sql`
    SELECT l.workslip_id, l.id AS line_id, i.id AS invoice_id, i.number AS invoice_number, l.gross_cents, ap.applied
    FROM invoice_line l JOIN invoice i ON i.id = l.invoice_id
    LEFT JOIN ${appliedSql(companyId)} ap ON ap.invoice_line_id = l.id
    WHERE l.company_id = ${companyId} AND l.status = 'issued' AND l.workslip_id = ANY(${workslipIds}::uuid[])`);
  return new Map(
    rows.map((r) => {
      const gross = centsOf(r.gross_cents);
      const applied = centsOf(r.applied);
      return [
        r.workslip_id,
        {
          line_id: r.line_id,
          invoice_id: r.invoice_id,
          invoice_number: r.invoice_number,
          gross,
          applied,
          // Exact coverage of a positive charge: a single cent short is still partial.
          covered: gross > 0 && applied === gross,
        },
      ];
    }),
  );
}

interface ApprovalRow {
  id: string;
  workslip_id: string;
  workslip_number: string;
  ticket_reference: string;
  service_date: string;
  truck_id: string;
  unit_number: string;
  assignment_type: "drivered" | "brokered";
  driver_id: string | null;
  broker_id: string | null;
  payee_name: string;
  quantity: string;
  unit_id: string;
  unit_code: string;
  payee_rate_id: string | null;
  job_name: string | null;
}

async function liveApprovals(
  tx: Db,
  companyId: string,
  workslipIds: string[],
): Promise<Map<string, ApprovalRow>> {
  if (workslipIds.length === 0) return new Map();
  const rows = await tx.many<ApprovalRow>(sql`
    SELECT ap.id, ap.workslip_id, w.number AS workslip_number, ap.ticket_reference, ap.service_date, ap.truck_id,
           ap.unit_number, ap.assignment_type, ap.driver_id, ap.broker_id, ap.payee_name, ap.quantity::text AS quantity,
           ap.unit_id, u.code AS unit_code, ap.payee_rate_id, j.name AS job_name
    FROM workslip_approval ap
    JOIN workslip w ON w.id = ap.workslip_id
    JOIN unit_of_measure u ON u.id = ap.unit_id
    LEFT JOIN job j ON j.id = ap.job_id
    WHERE ap.company_id = ${companyId} AND ap.superseded_at IS NULL AND ap.workslip_id = ANY(${workslipIds}::uuid[])`);
  return new Map(rows.map((r) => [r.workslip_id, r]));
}

const payeeTypeOf = (ap: { assignment_type: "drivered" | "brokered" }): PayeeKind =>
  ap.assignment_type === "drivered" ? "driver" : "broker";
const payeeIdOf = (ap: { driver_id: string | null; broker_id: string | null }) =>
  (ap.driver_id ?? ap.broker_id)!;

interface Terms {
  source: "approval" | "later" | "override";
  payee_rate_id: string | null;
  basis: "per_unit" | "flat_ticket" | "override";
  rate: string | null;
  net: number;
}

const toAmount = (cents: number) => (cents / 100).toFixed(2);

/** The pay agreed for the ticket: the rate frozen at approval, else the rate in force on the work date. */
async function rateTerms(tx: Db, companyId: string, ap: ApprovalRow): Promise<Terms | null> {
  let rateId = ap.payee_rate_id;
  let source: Terms["source"] = "approval";
  if (!rateId) {
    const found = await tx.maybeOne<{ id: string }>(sql`
      SELECT id FROM payee_rate
      WHERE company_id = ${companyId} AND coalesce(driver_id, broker_id) = ${payeeIdOf(ap)}
        AND daterange(effective_from, effective_to) @> ${ap.service_date}::date
        AND (unit_id = ${ap.unit_id} OR basis = 'flat_ticket')
      ORDER BY (basis = 'per_unit') DESC LIMIT 1`);
    if (!found) return null;
    rateId = found.id;
    source = "later";
  }
  const r = await tx.one<{ rate: string; basis: "per_unit" | "flat_ticket" }>(sql`
    SELECT rate::text AS rate, basis FROM payee_rate WHERE id = ${rateId} AND company_id = ${companyId}`);
  const net = lineAmounts(r.basis === "per_unit" ? ap.quantity : "1", r.rate, "0").net;
  return { source, payee_rate_id: rateId, basis: r.basis, rate: r.rate, net };
}

interface PayeeInfo {
  name: string;
  legal_name: string;
  business_name: string | null;
  payment_terms: string | null;
  rule: PurchaseTaxRule;
  address: string[];
}

async function payeeInfo(tx: Db, companyId: string, type: PayeeKind, id: string): Promise<PayeeInfo> {
  const table = sql.raw(type);
  const businessName = type === "driver" ? sql`business_name` : sql`NULL::text`;
  const row = await tx.maybeOne<{
    display_name: string;
    legal_name: string;
    business_name: string | null;
    payment_terms: string | null;
    purchase_tax_rule: PurchaseTaxRule;
    address_line1: string | null;
    address_line2: string | null;
    city: string | null;
    province: string | null;
    postal_code: string | null;
  }>(sql`
    SELECT display_name, legal_name, ${businessName} AS business_name, payment_terms, purchase_tax_rule,
           address_line1, address_line2, city, province, postal_code
    FROM ${table} WHERE company_id = ${companyId} AND id = ${id}`);
  if (!row) throw notFound(type === "driver" ? "Driver" : "Broker");
  return {
    name: row.display_name,
    legal_name: row.legal_name,
    business_name: row.business_name,
    payment_terms: row.payment_terms,
    rule: row.purchase_tax_rule,
    address: addressLines(row),
  };
}

export interface Registration {
  status: "registered" | "not_registered" | "unknown";
  gst_hst_number: string | null;
}

export async function registrationOn(
  tx: Db,
  companyId: string,
  payeeId: string,
  date: string,
): Promise<Registration | null> {
  return tx.maybeOne<Registration>(sql`
    SELECT status, gst_hst_number FROM payee_tax_registration
    WHERE company_id = ${companyId} AND payee_key = ${payeeId}
      AND daterange(effective_from, effective_to) @> ${date}::date
    ORDER BY effective_from DESC LIMIT 1`);
}

type TaxDecision =
  | { ok: true; code: "HST-ON" | "ZR-FREIGHT" | "NOT-REGISTERED"; rate: string }
  | { ok: false; reason: HoldReason; detail: string; owner: string };

/**
 * Purchase-side tax on a payee's charge (T02): decided from the payee's own registration on the
 * work date and their reviewed rule, never from the customer's tax or the truck.
 */
async function purchaseTax(
  tx: Db,
  companyId: string,
  type: PayeeKind,
  payeeId: string,
  payeeName: string,
  date: string,
): Promise<TaxDecision> {
  const rule = (
    await tx.one<{ r: PurchaseTaxRule }>(sql`
      SELECT purchase_tax_rule AS r FROM ${sql.raw(type)} WHERE company_id = ${companyId} AND id = ${payeeId}`)
  ).r;
  if (rule === "review") {
    return {
      ok: false,
      reason: "purchase_tax_review",
      detail: `The GST/HST treatment of ${payeeName}'s charges is waiting for a tax review (their page → Purchase GST/HST).`,
      owner: "GST/HST reviewer",
    };
  }
  if (rule === "zero_rated_freight") return { ok: true, code: "ZR-FREIGHT", rate: "0" };
  const reg = await registrationOn(tx, companyId, payeeId, date);
  if (!reg || reg.status === "unknown") {
    return {
      ok: false,
      reason: "payee_tax_unknown",
      detail: `${payeeName}'s GST/HST registration on ${formatDate(date)} is not recorded. Record it on their page so the bill shows the right tax.`,
      owner: "Finance (GST/HST setup)",
    };
  }
  if (reg.status === "not_registered") return { ok: true, code: "NOT-REGISTERED", rate: "0" };
  const hst = await tx.maybeOne<{ rate: string }>(sql`
    SELECT rate::text AS rate FROM tax_rate
    WHERE company_id = ${companyId} AND code = 'HST-ON' AND daterange(effective_from, effective_to) @> ${date}::date`);
  if (!hst) {
    return {
      ok: false,
      reason: "tax_rate_missing",
      detail: `No HST rate covers ${formatDate(date)} in Settings → GST/HST.`,
      owner: "Finance (GST/HST setup)",
    };
  }
  return { ok: true, code: "HST-ON", rate: hst.rate };
}

interface ObligationRow {
  id: string;
  workslip_id: string;
  approval_id: string;
  payee_type: PayeeKind;
  driver_id: string | null;
  broker_id: string | null;
  payee_key: string;
  rate_source: Terms["source"] | null;
  payee_rate_id: string | null;
  basis: Terms["basis"] | null;
  rate: string | null;
  net_cents: string | null;
  override_reason: string | null;
  terms_days: number;
  due_date: string;
}

const OBLIGATION_COLUMNS = sql`id, workslip_id, approval_id, payee_type, driver_id, broker_id, payee_key, rate_source,
  payee_rate_id, basis, rate::text AS rate, net_cents, override_reason, terms_days, due_date`;

async function lockObligations(
  tx: Db,
  companyId: string,
  workslipIds: string[],
): Promise<Map<string, ObligationRow>> {
  if (workslipIds.length === 0) return new Map();
  const rows = await tx.many<ObligationRow>(sql`
    SELECT ${OBLIGATION_COLUMNS} FROM payable_obligation
    WHERE company_id = ${companyId} AND workslip_id = ANY(${workslipIds}::uuid[])
    ORDER BY id FOR UPDATE`);
  return new Map(rows.map((r) => [r.workslip_id, r]));
}

async function createObligation(
  tx: Db,
  ctx: Ctx,
  ap: ApprovalRow,
  defaultTerms: number,
): Promise<ObligationRow> {
  const type = payeeTypeOf(ap);
  const payee = await payeeInfo(tx, ctx.companyId, type, payeeIdOf(ap));
  const terms = await rateTerms(tx, ctx.companyId, ap);
  const days = termsDays(payee.payment_terms, defaultTerms);
  const fk = sql.raw(type === "driver" ? "driver_id" : "broker_id");
  // ON CONFLICT: a concurrent command created it first; both then use the same obligation.
  await tx.exec(sql`
    INSERT INTO payable_obligation (company_id, workslip_id, approval_id, payee_type, ${fk}, rate_source, payee_rate_id,
      basis, rate, net_cents, terms_days, due_date, created_by)
    VALUES (${ctx.companyId}, ${ap.workslip_id}, ${ap.id}, ${type}, ${payeeIdOf(ap)}, ${terms?.source ?? null},
      ${terms?.payee_rate_id ?? null}, ${terms?.basis ?? null}, ${terms?.rate ?? null}, ${terms?.net ?? null}, ${days},
      ${addDays(ap.service_date, days)}, ${ctx.userId})
    ON CONFLICT ON CONSTRAINT payable_obligation_one_per_ticket DO NOTHING`);
  return tx.one<ObligationRow>(sql`
    SELECT ${OBLIGATION_COLUMNS} FROM payable_obligation
    WHERE company_id = ${ctx.companyId} AND workslip_id = ${ap.workslip_id} FOR UPDATE`);
}

interface ActiveLine {
  line_id: string;
  bill_id: string;
  bill_status: BillStatus;
  bill_number: string | null;
  on_hold: boolean;
  payee_name: string;
}

async function activeLines(
  tx: Db,
  companyId: string,
  obligationIds: string[],
): Promise<Map<string, ActiveLine>> {
  if (obligationIds.length === 0) return new Map();
  const rows = await tx.many<ActiveLine & { obligation_id: string }>(sql`
    SELECT bl.obligation_id, bl.id AS line_id, b.id AS bill_id, b.status AS bill_status, b.number AS bill_number,
           b.on_hold, coalesce(d.display_name, k.display_name) AS payee_name
    FROM bill_line bl JOIN bill b ON b.id = bl.bill_id
    LEFT JOIN driver d ON d.id = b.driver_id LEFT JOIN broker k ON k.id = b.broker_id
    WHERE bl.company_id = ${companyId} AND bl.status = 'active' AND bl.obligation_id = ANY(${obligationIds}::uuid[])`);
  return new Map(rows.map((r) => [r.obligation_id, r]));
}

async function earlySettlements(tx: Db, companyId: string, obligationIds: string[]): Promise<Set<string>> {
  if (obligationIds.length === 0) return new Set();
  const rows = await tx.many<{ obligation_id: string }>(sql`
    SELECT obligation_id FROM obligation_settlement
    WHERE company_id = ${companyId} AND corrected_at IS NULL AND obligation_id = ANY(${obligationIds}::uuid[])`);
  return new Set(rows.map((r) => r.obligation_id));
}

function obligationTerms(o: ObligationRow): Terms | null {
  if (!o.rate_source || o.net_cents === null) return null;
  return {
    source: o.rate_source,
    payee_rate_id: o.payee_rate_id,
    basis: o.basis!,
    rate: o.rate,
    net: centsOf(o.net_cents),
  };
}

interface NeededHold {
  reason: HoldReason;
  detail: string;
  owner: string;
}

/** Brings the system holds of an obligation in line with what is missing now. Manual holds stay. */
async function syncHolds(tx: Db, ctx: Ctx, o: ObligationRow, needed: NeededHold[]): Promise<boolean> {
  const open = await tx.many<{ id: string; reason: HoldReason }>(sql`
    SELECT id, reason FROM payable_hold WHERE obligation_id = ${o.id} AND resolved_at IS NULL`);
  for (const h of open) {
    if (h.reason !== "manual" && !needed.some((n) => n.reason === h.reason)) {
      await tx.exec(sql`
        UPDATE payable_hold SET resolved_at = now(), resolved_by = ${ctx.userId},
          resolution = 'Cleared: the missing detail was found when the ticket was checked again.'
        WHERE id = ${h.id}`);
    }
  }
  for (const n of needed) {
    if (open.some((h) => h.reason === n.reason)) continue;
    await tx.exec(sql`
      INSERT INTO payable_hold (company_id, obligation_id, reason, detail, owner, created_by)
      VALUES (${ctx.companyId}, ${o.id}, ${n.reason}, ${n.detail}, ${n.owner}, ${ctx.userId})
      ON CONFLICT (obligation_id, reason) WHERE resolved_at IS NULL DO NOTHING`);
  }
  return needed.length > 0 || open.some((h) => h.reason === "manual");
}

/** The open draft for this payee and pay period, created if needed, locked. */
async function openDraft(tx: Db, ctx: Ctx, type: PayeeKind, payeeId: string, today: string): Promise<string> {
  const s = await readBillSettings(tx, ctx.companyId);
  const period = payPeriodFor(today, s.pay_period, s.pay_period_anchor);
  const fk = sql.raw(type === "driver" ? "driver_id" : "broker_id");
  await tx.exec(sql`
    INSERT INTO bill (company_id, payee_type, ${fk}, period_start, period_end)
    VALUES (${ctx.companyId}, ${type}, ${payeeId}, ${period.start}, ${period.end})
    ON CONFLICT (company_id, payee_key, period_start) WHERE status = 'draft' DO NOTHING`);
  const row = await tx.one<{ id: string }>(sql`
    SELECT id FROM bill
    WHERE company_id = ${ctx.companyId} AND payee_key = ${payeeId} AND period_start = ${period.start} AND status = 'draft'
    FOR UPDATE`);
  return row.id;
}

async function insertBillLine(
  tx: Db,
  ctx: Ctx,
  billId: string,
  o: ObligationRow,
  ap: ApprovalRow,
  terms: Terms,
  tax: { code: string; rate: string },
) {
  const amounts = lineAmounts("1", toAmount(terms.net), tax.rate);
  await tx.exec(sql`
    INSERT INTO bill_line (company_id, bill_id, obligation_id, workslip_id, approval_id, workslip_number, ticket_reference,
      service_date, truck_id, unit_number, job_name, quantity, unit_code, basis, rate, net_cents, tax_code, tax_rate,
      tax_cents, gross_cents)
    VALUES (${ctx.companyId}, ${billId}, ${o.id}, ${ap.workslip_id}, ${ap.id}, ${ap.workslip_number}, ${ap.ticket_reference},
      ${ap.service_date}, ${ap.truck_id}, ${ap.unit_number}, ${ap.job_name}, ${ap.quantity}, ${ap.unit_code}, ${terms.basis},
      ${terms.rate}, ${amounts.net}, ${tax.code}, ${tax.rate}, ${amounts.tax}, ${amounts.gross})`);
}

async function withdrawLine(
  tx: Db,
  ctx: Ctx,
  lineId: string,
  billId: string,
  reason: string,
): Promise<boolean> {
  await tx.exec(sql`
    UPDATE bill_line SET status = 'withdrawn', withdrawn_at = now(), withdrawn_by = ${ctx.userId},
      withdrawn_reason = ${reason}
    WHERE id = ${lineId} AND company_id = ${ctx.companyId}`);
  const left = await tx.one<{ n: number }>(sql`
    SELECT count(*)::int AS n FROM bill_line WHERE bill_id = ${billId} AND status = 'active'`);
  await tx.exec(sql`
    UPDATE bill SET revision = revision + 1,
      status = CASE WHEN status = 'draft' AND ${left.n} = 0 THEN 'closed' ELSE status END,
      closed_at = CASE WHEN status = 'draft' AND ${left.n} = 0 THEN now() ELSE closed_at END
    WHERE id = ${billId} AND status = 'draft'`);
  return left.n === 0;
}

// ---------------------------------------------------------------------------------- Eligibility (B01, B04)

export interface ReconcileResult {
  drafted: string[];
  withdrawn: string[];
  held: string[];
  billsOnHold: string[];
  exceptions: string[];
}

/**
 * Re-evaluates the pay side of these tickets after money moved. Safe to replay: the same balances
 * give no new lines, holds or exceptions.
 */
export async function reconcilePayables(
  tx: Db,
  ctx: Ctx,
  workslipIds: Iterable<string>,
  cause: string,
): Promise<ReconcileResult> {
  const ids = [...new Set(workslipIds)].sort();
  const result: ReconcileResult = { drafted: [], withdrawn: [], held: [], billsOnHold: [], exceptions: [] };
  if (ids.length === 0) return result;
  const today = todayIn(ctx.timezone);
  // Lock first, then read: a concurrent change to the same tickets is seen after it commits.
  const obligations = await lockObligations(tx, ctx.companyId, ids);
  const approvals = await liveApprovals(tx, ctx.companyId, ids);
  const coverage = await coverageOf(tx, ctx.companyId, ids);
  let settings: BillSettings | null = null;
  const touchedBills = new Map<string, { added: string[]; withdrawn: string[] }>();
  const touch = (billId: string) => {
    if (!touchedBills.has(billId)) touchedBills.set(billId, { added: [], withdrawn: [] });
    return touchedBills.get(billId)!;
  };

  for (const wsId of ids) {
    const ap = approvals.get(wsId) ?? null;
    const cov = coverage.get(wsId);
    const covered = Boolean(ap && cov?.covered);
    let o = obligations.get(wsId) ?? null;
    if (!o && !covered) continue;
    if (!o && ap) {
      settings ??= await readBillSettings(tx, ctx.companyId);
      o = await createObligation(tx, ctx, ap, settings.payee_terms_days);
    }
    if (!o) continue;
    const line = (await activeLines(tx, ctx.companyId, [o.id])).get(o.id) ?? null;
    const early = (await earlySettlements(tx, ctx.companyId, [o.id])).has(o.id);

    // The ticket was re-approved with a different payee or terms since the obligation was made.
    if (ap && ap.id !== o.approval_id) {
      if (!line && !early) {
        settings ??= await readBillSettings(tx, ctx.companyId);
        const type = payeeTypeOf(ap);
        const payee = await payeeInfo(tx, ctx.companyId, type, payeeIdOf(ap));
        const terms =
          o.rate_source === "override" ? obligationTerms(o) : await rateTerms(tx, ctx.companyId, ap);
        const days = termsDays(payee.payment_terms, settings.payee_terms_days);
        await tx.exec(sql`
          UPDATE payable_obligation SET approval_id = ${ap.id}, payee_type = ${type},
            driver_id = ${ap.driver_id}, broker_id = ${ap.broker_id},
            rate_source = ${terms?.source ?? null}, payee_rate_id = ${terms?.payee_rate_id ?? null},
            basis = ${terms?.basis ?? null}, rate = ${terms?.rate ?? null}, net_cents = ${terms?.net ?? null},
            terms_days = ${days}, due_date = ${addDays(ap.service_date, days)}, updated_at = now()
          WHERE id = ${o.id}`);
        o = (await lockObligations(tx, ctx.companyId, [wsId])).get(wsId)!;
      } else {
        const ins = await tx.maybeOne<{ id: string }>(sql`
          INSERT INTO payable_exception (company_id, obligation_id, bill_id, kind, detail, created_by)
          VALUES (${ctx.companyId}, ${o.id}, ${line?.bill_id ?? null}, 'payee_changed',
            ${`${ap.workslip_number} was approved again with different details after it was billed or paid. Check who should be paid.`},
            ${ctx.userId})
          ON CONFLICT (obligation_id, kind) WHERE resolved_at IS NULL DO NOTHING RETURNING id`);
        if (ins) result.exceptions.push(ap.workslip_number);
        continue;
      }
    }

    const wsNumber =
      ap?.workslip_number ??
      (await tx.one<{ number: string }>(sql`SELECT number FROM workslip WHERE id = ${wsId}`)).number;

    if (covered && ap) {
      if (line || early) continue;
      const type = payeeTypeOf(ap);
      const terms = obligationTerms(o) ?? (await rateTerms(tx, ctx.companyId, ap));
      if (terms && !o.rate_source) {
        await tx.exec(sql`
          UPDATE payable_obligation SET rate_source = ${terms.source}, payee_rate_id = ${terms.payee_rate_id},
            basis = ${terms.basis}, rate = ${terms.rate}, net_cents = ${terms.net}, updated_at = now()
          WHERE id = ${o.id}`);
      }
      const needed: NeededHold[] = [];
      if (!terms) {
        needed.push({
          reason: "missing_rate",
          detail: `No pay rate for ${ap.payee_name} on ${formatDate(ap.service_date)} per ${ap.unit_code}. Add one in Settings → Rates and check again, or set the amount for this ticket.`,
          owner: "Finance (pay rates)",
        });
      }
      const tax = await purchaseTax(tx, ctx.companyId, type, payeeIdOf(ap), ap.payee_name, ap.service_date);
      if (!tax.ok) needed.push({ reason: tax.reason, detail: tax.detail, owner: tax.owner });
      const onHold = await syncHolds(tx, ctx, o, needed);
      if (onHold || !terms || !tax.ok) {
        result.held.push(ap.workslip_number);
        continue;
      }
      const billId = await openDraft(tx, ctx, type, payeeIdOf(ap), today);
      await insertBillLine(tx, ctx, billId, o, ap, terms, tax);
      touch(billId).added.push(ap.workslip_number);
      result.drafted.push(ap.workslip_number);
      continue;
    }

    // Not fully paid any more (or no longer an issued, approved ticket).
    if (!line) continue;
    if (line.bill_status === "draft") {
      await withdrawLine(
        tx,
        ctx,
        line.line_id,
        line.bill_id,
        `Customer payment for ${wsNumber} is no longer complete (${cause}).`,
      );
      touch(line.bill_id).withdrawn.push(wsNumber);
      result.withdrawn.push(wsNumber);
    } else if (line.bill_status === "approved") {
      const upd = await tx.maybeOne<{ id: string }>(sql`
        UPDATE bill SET on_hold = true, held_at = now(),
          hold_reason = ${`Customer payment for ${wsNumber} is no longer complete (${cause}). Do not pay this bill until it is resolved.`}
        WHERE id = ${line.bill_id} AND status = 'approved' AND NOT on_hold RETURNING id`);
      if (upd) {
        result.billsOnHold.push(line.bill_number ?? line.bill_id);
        await audit(tx, {
          companyId: ctx.companyId,
          actorUserId: ctx.userId,
          operation: "bill.hold",
          entityType: "bill",
          entityId: line.bill_id,
          reason: cause,
          details: { workslip: wsNumber },
        });
      }
    } else if (line.bill_status === "settled") {
      const ins = await tx.maybeOne<{ id: string }>(sql`
        INSERT INTO payable_exception (company_id, obligation_id, bill_id, kind, detail, created_by)
        VALUES (${ctx.companyId}, ${o.id}, ${line.bill_id}, 'coverage_lost_after_settlement',
          ${`${line.payee_name} was already paid for ${wsNumber} on ${line.bill_number}, but the customer's payment for it is no longer complete (${cause}). Nothing was recovered or billed again.`},
          ${ctx.userId})
        ON CONFLICT (obligation_id, kind) WHERE resolved_at IS NULL DO NOTHING RETURNING id`);
      if (ins) result.exceptions.push(wsNumber);
    }
  }

  for (const [billId, change] of touchedBills) {
    if (change.added.length) {
      await tx.exec(sql`UPDATE bill SET revision = revision + 1 WHERE id = ${billId} AND status = 'draft'`);
    }
    await audit(tx, {
      companyId: ctx.companyId,
      actorUserId: ctx.userId,
      operation: "bill.lines_changed",
      entityType: "bill",
      entityId: billId,
      reason: cause,
      details: change,
    });
  }
  return result;
}

/** The same check, starting from invoice lines whose money changed. */
export async function reconcileForLines(tx: Db, ctx: Ctx, lineIds: Iterable<string>, cause: string) {
  const ids = [...new Set(lineIds)];
  if (ids.length === 0) return reconcilePayables(tx, ctx, [], cause);
  const rows = await tx.many<{ workslip_id: string }>(sql`
    SELECT DISTINCT workslip_id FROM invoice_line WHERE company_id = ${ctx.companyId} AND id = ANY(${ids}::uuid[])`);
  return reconcilePayables(
    tx,
    ctx,
    rows.map((r) => r.workslip_id),
    cause,
  );
}

/** Re-checks held tickets of one payee, for example after their rate or registration was added. */
export async function recheckPayee(tx: Db, ctx: Ctx, payeeId: string, cause: string) {
  const rows = await tx.many<{ workslip_id: string }>(sql`
    SELECT DISTINCT o.workslip_id FROM payable_obligation o
    JOIN payable_hold h ON h.obligation_id = o.id AND h.resolved_at IS NULL AND h.reason <> 'manual'
    WHERE o.company_id = ${ctx.companyId} AND o.payee_key = ${payeeId}`);
  return reconcilePayables(
    tx,
    ctx,
    rows.map((r) => r.workslip_id),
    cause,
  );
}

// ---------------------------------------------------------------------------------- Agreed pay per ticket

export interface ExpectedPay {
  net: number | null;
  tax: number | null;
  taxCode: string | null;
  billNumber: string | null;
  billStatus: BillStatus | null;
}

/**
 * What the company expects to pay for each ticket: the bill line if there is one, otherwise the
 * agreed terms (obligation or rate in force) and the purchase tax that would apply. Used to
 * compare supplier documents with the proposed bill (B05).
 */
export async function expectedPay(
  tx: Db,
  companyId: string,
  workslipIds: string[],
): Promise<Map<string, ExpectedPay>> {
  const out = new Map<string, ExpectedPay>();
  if (workslipIds.length === 0) return out;
  const lines = await tx.many<{
    workslip_id: string;
    net_cents: string;
    tax_cents: string;
    tax_code: string;
    number: string | null;
    status: BillStatus;
  }>(sql`
    SELECT bl.workslip_id, bl.net_cents, bl.tax_cents, bl.tax_code, b.number, b.status
    FROM bill_line bl JOIN bill b ON b.id = bl.bill_id
    WHERE bl.company_id = ${companyId} AND bl.status = 'active' AND bl.workslip_id = ANY(${workslipIds}::uuid[])`);
  for (const l of lines) {
    out.set(l.workslip_id, {
      net: centsOf(l.net_cents),
      tax: centsOf(l.tax_cents),
      taxCode: l.tax_code,
      billNumber: l.number,
      billStatus: l.status,
    });
  }
  const rest = workslipIds.filter((id) => !out.has(id));
  if (rest.length === 0) return out;
  const approvals = await liveApprovals(tx, companyId, rest);
  const obs = await tx.many<ObligationRow>(sql`
    SELECT ${OBLIGATION_COLUMNS} FROM payable_obligation
    WHERE company_id = ${companyId} AND workslip_id = ANY(${rest}::uuid[])`);
  const byWs = new Map(obs.map((o) => [o.workslip_id, o]));
  for (const [wsId, ap] of approvals) {
    const o = byWs.get(wsId);
    const terms = (o && obligationTerms(o)) ?? (await rateTerms(tx, companyId, ap));
    const tax = await purchaseTax(
      tx,
      companyId,
      payeeTypeOf(ap),
      payeeIdOf(ap),
      ap.payee_name,
      ap.service_date,
    );
    const amounts = terms && tax.ok ? lineAmounts("1", toAmount(terms.net), tax.rate) : null;
    out.set(wsId, {
      net: terms?.net ?? null,
      tax: amounts?.tax ?? null,
      taxCode: tax.ok ? tax.code : null,
      billNumber: null,
      billStatus: null,
    });
  }
  return out;
}

// ---------------------------------------------------------------------------------- What a receipt will do

export interface PayableOutlook {
  payeeType: PayeeKind;
  payeeName: string;
  state: "will_draft" | "held" | "on_bill" | "settled";
  detail: string;
  agreed: number | null;
}

/** For the receipt review (UI03): what full payment of each ticket will do on the pay side. */
export async function payableOutlook(
  tx: Db,
  companyId: string,
  workslipIds: string[],
): Promise<Map<string, PayableOutlook>> {
  const out = new Map<string, PayableOutlook>();
  const approvals = await liveApprovals(tx, companyId, workslipIds);
  const obs = await tx.many<ObligationRow>(sql`
    SELECT ${OBLIGATION_COLUMNS} FROM payable_obligation
    WHERE company_id = ${companyId} AND workslip_id = ANY(${workslipIds}::uuid[])`);
  const byWs = new Map(obs.map((o) => [o.workslip_id, o]));
  const lines = await activeLines(
    tx,
    companyId,
    obs.map((o) => o.id),
  );
  const early = await earlySettlements(
    tx,
    companyId,
    obs.map((o) => o.id),
  );
  for (const [wsId, ap] of approvals) {
    const type = payeeTypeOf(ap);
    const base = { payeeType: type, payeeName: ap.payee_name };
    const o = byWs.get(wsId);
    const line = o ? lines.get(o.id) : undefined;
    if (line) {
      out.set(wsId, { ...base, state: "on_bill", detail: line.bill_number ?? "a draft bill", agreed: null });
      continue;
    }
    if (o && early.has(o.id)) {
      out.set(wsId, { ...base, state: "settled", detail: "", agreed: null });
      continue;
    }
    const manual = o
      ? await tx.maybeOne<{ detail: string }>(sql`
          SELECT detail FROM payable_hold WHERE obligation_id = ${o.id} AND resolved_at IS NULL AND reason = 'manual' LIMIT 1`)
      : null;
    const terms = (o && obligationTerms(o)) ?? (await rateTerms(tx, companyId, ap));
    const tax = await purchaseTax(tx, companyId, type, payeeIdOf(ap), ap.payee_name, ap.service_date);
    if (manual) out.set(wsId, { ...base, state: "held", detail: manual.detail, agreed: terms?.net ?? null });
    else if (!terms) {
      out.set(wsId, {
        ...base,
        state: "held",
        detail: `no pay rate for ${ap.payee_name} on ${formatDate(ap.service_date)}`,
        agreed: null,
      });
    } else if (!tax.ok) out.set(wsId, { ...base, state: "held", detail: tax.detail, agreed: terms.net });
    else out.set(wsId, { ...base, state: "will_draft", detail: "", agreed: terms.net });
  }
  return out;
}

/** For the receipt correction panel: what taking money off each ticket would do to its bill. */
export async function billConsequences(ctx: Ctx, workslipIds: string[], tx: Db = db()) {
  const out = new Map<string, string>();
  if (workslipIds.length === 0 || !canSeeBills(ctx)) return out;
  const rows = await tx.many<{
    workslip_id: string;
    status: BillStatus;
    number: string | null;
    payee_name: string;
    payee_type: PayeeKind;
  }>(sql`
    SELECT bl.workslip_id, b.status, b.number, coalesce(d.display_name, k.display_name) AS payee_name, b.payee_type
    FROM bill_line bl JOIN bill b ON b.id = bl.bill_id
    LEFT JOIN driver d ON d.id = b.driver_id LEFT JOIN broker k ON k.id = b.broker_id
    WHERE bl.company_id = ${ctx.companyId} AND bl.status = 'active' AND bl.workslip_id = ANY(${workslipIds}::uuid[])`);
  for (const r of rows) {
    out.set(
      r.workslip_id,
      r.status === "draft"
        ? `On ${r.payee_name}'s draft ${r.payee_type} bill: taking money off removes it from the draft.`
        : r.status === "approved"
          ? `On approved bill ${r.number}: taking money off puts that bill on hold.`
          : `${r.payee_name} was paid for it on ${r.number}: taking money off opens an exception for finance. Nothing is recovered automatically.`,
    );
  }
  return out;
}

// ---------------------------------------------------------------------------------- Holds (B01)

const reasonSchema = z.object({ reason: reqText("Give a reason.", 500) });

/** Takes a ticket off a draft bill and holds it, with a reason (for example a dispute). */
export async function holdBillLine(
  ctx: Ctx,
  lineId: string,
  input: Record<string, unknown>,
  requestKey?: string | null,
) {
  requirePermission(ctx, "bill.manage");
  if (!isUuid(lineId)) throw notFound("Bill line");
  const data = parseInput(reasonSchema, input);
  return withTx(async (tx) =>
    onceForRequest(
      tx,
      {
        scope: ctx.companyId,
        operation: "bill.hold_line",
        requestKey,
        body: { lineId, ...data },
        actor: ctx.userId,
      },
      async () => {
        const line = await tx.maybeOne<{
          obligation_id: string;
          bill_id: string;
          workslip_number: string;
        }>(sql`
          SELECT obligation_id, bill_id, workslip_number FROM bill_line
          WHERE id = ${lineId} AND company_id = ${ctx.companyId} AND status = 'active'`);
        if (!line) throw notFound("Bill line");
        await tx.exec(sql`SELECT id FROM payable_obligation WHERE id = ${line.obligation_id} FOR UPDATE`);
        const bill = await tx.one<{ status: BillStatus }>(
          sql`SELECT status FROM bill WHERE id = ${line.bill_id} FOR UPDATE`,
        );
        if (bill.status !== "draft")
          throw conflict("Only tickets on a draft bill can be held. Reload the page.");
        await tx.exec(sql`
          INSERT INTO payable_hold (company_id, obligation_id, reason, detail, owner, created_by)
          VALUES (${ctx.companyId}, ${line.obligation_id}, 'manual', ${data.reason}, 'Finance', ${ctx.userId})
          ON CONFLICT (obligation_id, reason) WHERE resolved_at IS NULL DO NOTHING`);
        const closed = await withdrawLine(tx, ctx, lineId, line.bill_id, `Held: ${data.reason}`);
        await audit(tx, {
          companyId: ctx.companyId,
          actorUserId: ctx.userId,
          operation: "bill.hold_line",
          entityType: "bill",
          entityId: line.bill_id,
          reason: data.reason,
          details: { workslip: line.workslip_number },
        });
        return { billId: line.bill_id, closed, workslip: line.workslip_number };
      },
    ),
  );
}

/** Releases a hold the office placed, and checks the ticket again. */
export async function releaseHold(ctx: Ctx, holdId: string, input: Record<string, unknown>) {
  requirePermission(ctx, "bill.manage");
  if (!isUuid(holdId)) throw notFound("Hold");
  const data = parseInput(z.object({ note: reqText("Say what was resolved.", 500) }), input);
  return withTx(async (tx) => {
    const h = await tx.maybeOne<{ obligation_id: string; reason: HoldReason; workslip_id: string }>(sql`
      SELECT h.obligation_id, h.reason, o.workslip_id FROM payable_hold h
      JOIN payable_obligation o ON o.id = h.obligation_id
      WHERE h.id = ${holdId} AND h.company_id = ${ctx.companyId} AND h.resolved_at IS NULL`);
    if (!h) throw notFound("Hold");
    if (h.reason !== "manual") {
      throw validation("This hold clears by itself once the missing detail is recorded. Use Check again.");
    }
    await tx.exec(sql`SELECT id FROM payable_obligation WHERE id = ${h.obligation_id} FOR UPDATE`);
    await tx.exec(sql`
      UPDATE payable_hold SET resolved_at = now(), resolved_by = ${ctx.userId}, resolution = ${data.note}
      WHERE id = ${holdId}`);
    await audit(tx, {
      companyId: ctx.companyId,
      actorUserId: ctx.userId,
      operation: "payable.release_hold",
      entityType: "payable_obligation",
      entityId: h.obligation_id,
      reason: data.note,
      details: {},
    });
    return reconcilePayables(tx, ctx, [h.workslip_id], "hold released");
  });
}

/**
 * Checks tickets again without re-entering any receipt: held tickets, and fully paid tickets that
 * are on no bill (for example paid before bills existed). One ticket, or all.
 */
export async function recheckHolds(ctx: Ctx, input: { obligation_id?: unknown }) {
  requirePermission(ctx, "bill.manage");
  const one =
    typeof input.obligation_id === "string" && isUuid(input.obligation_id) ? input.obligation_id : null;
  return withTx(async (tx) => {
    const held = await tx.many<{ workslip_id: string }>(sql`
      SELECT DISTINCT o.workslip_id FROM payable_obligation o
      JOIN payable_hold h ON h.obligation_id = o.id AND h.resolved_at IS NULL AND h.reason <> 'manual'
      WHERE o.company_id = ${ctx.companyId} ${one ? sql`AND o.id = ${one}` : sql.empty}`);
    const unbilled = one
      ? []
      : await tx.many<{ workslip_id: string }>(sql`
          SELECT il.workslip_id FROM invoice_line il
          JOIN ${appliedSql(ctx.companyId)} ap ON ap.invoice_line_id = il.id
          LEFT JOIN payable_obligation o ON o.workslip_id = il.workslip_id AND o.company_id = il.company_id
          WHERE il.company_id = ${ctx.companyId} AND il.status = 'issued' AND il.gross_cents > 0
            AND ap.applied = il.gross_cents
            AND (o.id IS NULL OR NOT EXISTS (SELECT 1 FROM bill_line bl WHERE bl.obligation_id = o.id AND bl.status = 'active'))`);
    return reconcilePayables(
      tx,
      ctx,
      [...held, ...unbilled].map((r) => r.workslip_id),
      "checked again",
    );
  });
}

/** Sets the pay for one ticket by hand, with a reason (B03: audited override of agreed terms). */
export async function setObligationAmount(ctx: Ctx, obligationId: string, input: Record<string, unknown>) {
  requirePermission(ctx, "bill.manage");
  requirePermission(ctx, "rates.manage");
  if (!isUuid(obligationId)) throw notFound("Ticket pay");
  const data = parseInput(
    z.object({ amount: z.unknown(), reason: reqText("Give a reason for setting the amount by hand.", 500) }),
    input,
  );
  const cents = parseMoneyInput(data.amount);
  if (cents === null || cents === "invalid" || cents <= 0) {
    throw validation("Enter the amount before tax, such as 350.00.", {
      amount: "Enter an amount such as 350.00.",
    });
  }
  return withTx(async (tx) => {
    const o = await tx.maybeOne<ObligationRow>(sql`
      SELECT ${OBLIGATION_COLUMNS} FROM payable_obligation
      WHERE id = ${obligationId} AND company_id = ${ctx.companyId} FOR UPDATE`);
    if (!o) throw notFound("Ticket pay");
    if (
      (await activeLines(tx, ctx.companyId, [o.id])).size ||
      (await earlySettlements(tx, ctx.companyId, [o.id])).size
    ) {
      throw conflict("This ticket is already on a bill or paid. Hold it on its draft bill first.");
    }
    await tx.exec(sql`
      UPDATE payable_obligation SET rate_source = 'override', basis = 'override', payee_rate_id = NULL, rate = NULL,
        net_cents = ${cents}, override_reason = ${data.reason}, updated_at = now()
      WHERE id = ${o.id}`);
    await audit(tx, {
      companyId: ctx.companyId,
      actorUserId: ctx.userId,
      operation: "payable.set_amount",
      entityType: "payable_obligation",
      entityId: o.id,
      reason: data.reason,
      details: { from_cents: o.net_cents === null ? null : centsOf(o.net_cents), to_cents: cents },
    });
    return reconcilePayables(tx, ctx, [o.workslip_id], "amount set by hand");
  });
}

export async function resolveException(ctx: Ctx, exceptionId: string, input: Record<string, unknown>) {
  requirePermission(ctx, "bill.manage");
  if (!isUuid(exceptionId)) throw notFound("Exception");
  const data = parseInput(z.object({ resolution: reqText("Say how this was resolved.", 1000) }), input);
  return withTx(async (tx) => {
    const row = await tx.maybeOne<{ id: string }>(sql`
      UPDATE payable_exception SET resolved_at = now(), resolved_by = ${ctx.userId}, resolution = ${data.resolution}
      WHERE id = ${exceptionId} AND company_id = ${ctx.companyId} AND resolved_at IS NULL RETURNING id`);
    if (!row) throw notFound("Exception");
    await audit(tx, {
      companyId: ctx.companyId,
      actorUserId: ctx.userId,
      operation: "payable.resolve_exception",
      entityType: "payable_exception",
      entityId: exceptionId,
      reason: data.resolution,
      details: {},
    });
  });
}

// ---------------------------------------------------------------------------------- Purchase tax rule (T02)

const ruleSchema = z.object({
  rule: enumField(["standard", "zero_rated_freight", "review"] as const, "Choose a rule."),
  reason: optText(1000),
});

export async function setPurchaseTaxRule(
  ctx: Ctx,
  type: PayeeKind,
  payeeId: string,
  input: Record<string, unknown>,
) {
  requirePermission(ctx, "tax.review");
  if (!isUuid(payeeId)) throw notFound(type === "driver" ? "Driver" : "Broker");
  const data = parseInput(ruleSchema, input);
  if (type === "driver" && data.rule === "zero_rated_freight") {
    throw validation(
      "A driver running a company truck supplies a driver service. Zero-rated freight is for brokers only.",
      {
        rule: "Not available for drivers.",
      },
    );
  }
  if (data.rule !== "standard" && !data.reason) {
    throw validation("Write the reason and where the evidence is kept.", { reason: "Write the reason." });
  }
  return withTx(async (tx) => {
    const table = sql.raw(type);
    const row = await tx.maybeOne<{ purchase_tax_rule: PurchaseTaxRule }>(sql`
      SELECT purchase_tax_rule FROM ${table} WHERE id = ${payeeId} AND company_id = ${ctx.companyId} FOR UPDATE`);
    if (!row) throw notFound(type === "driver" ? "Driver" : "Broker");
    await tx.exec(sql`
      UPDATE ${table} SET purchase_tax_rule = ${data.rule}, purchase_tax_reason = ${data.reason},
        purchase_tax_decided_by = ${ctx.userId}, purchase_tax_decided_on = ${todayIn(ctx.timezone)},
        revision = revision + 1, updated_at = now()
      WHERE id = ${payeeId}`);
    await audit(tx, {
      companyId: ctx.companyId,
      actorUserId: ctx.userId,
      operation: "payee.purchase_tax_rule",
      entityType: type,
      entityId: payeeId,
      reason: data.reason,
      details: { from: row.purchase_tax_rule, to: data.rule },
    });
    return recheckPayee(tx, ctx, payeeId, "purchase GST/HST rule changed");
  });
}

// ---------------------------------------------------------------------------------- Approve (B03)

interface BillRow {
  id: string;
  payee_type: PayeeKind;
  driver_id: string | null;
  broker_id: string | null;
  payee_key: string;
  period_start: string;
  period_end: string;
  status: BillStatus;
  revision: number;
  number: string | null;
  on_hold: boolean;
  approved_by: string | null;
  approved_gross_cents: string | null;
}

/** Locks, in the standard order, the issued lines and obligations of a bill's tickets, then the bill. */
async function lockBill(tx: Db, ctx: Ctx, billId: string): Promise<{ bill: BillRow; workslipIds: string[] }> {
  if (!isUuid(billId)) throw notFound("Bill");
  const ws = await tx.many<{ workslip_id: string }>(sql`
    SELECT workslip_id FROM bill_line WHERE bill_id = ${billId} AND company_id = ${ctx.companyId} AND status = 'active'`);
  const ids = ws.map((w) => w.workslip_id);
  if (ids.length) {
    await tx.exec(sql`
      SELECT id FROM invoice_line WHERE company_id = ${ctx.companyId} AND status = 'issued'
        AND workslip_id = ANY(${ids}::uuid[]) ORDER BY id FOR UPDATE`);
    await lockObligations(tx, ctx.companyId, ids);
  }
  const bill = await tx.maybeOne<BillRow>(sql`
    SELECT id, payee_type, driver_id, broker_id, payee_key, period_start, period_end, status, revision, number, on_hold,
           approved_by, approved_gross_cents
    FROM bill WHERE id = ${billId} AND company_id = ${ctx.companyId} FOR UPDATE`);
  if (!bill) throw notFound("Bill");
  return { bill, workslipIds: ids };
}

/** Every active line still fully paid and free of holds, checked under lock. */
async function assertLinesEligible(tx: Db, ctx: Ctx, billId: string) {
  const lines = await tx.many<{ workslip_id: string; workslip_number: string; obligation_id: string }>(sql`
    SELECT workslip_id, workslip_number, obligation_id FROM bill_line WHERE bill_id = ${billId} AND status = 'active'`);
  const cov = await coverageOf(
    tx,
    ctx.companyId,
    lines.map((l) => l.workslip_id),
  );
  const unpaid = lines.filter((l) => !cov.get(l.workslip_id)?.covered).map((l) => l.workslip_number);
  if (unpaid.length) {
    throw conflict(
      `${unpaid.join(", ")} ${unpaid.length === 1 ? "is" : "are"} no longer fully paid by the customer.`,
    );
  }
  const held = await tx.many<{ workslip_number: string }>(sql`
    SELECT DISTINCT bl.workslip_number FROM bill_line bl
    JOIN payable_hold h ON h.obligation_id = bl.obligation_id AND h.resolved_at IS NULL
    WHERE bl.bill_id = ${billId} AND bl.status = 'active'`);
  if (held.length) throw conflict(`${held.map((h) => h.workslip_number).join(", ")} has an open hold.`);
  return lines;
}

export async function approveBill(
  ctx: Ctx,
  billId: string,
  input: Record<string, unknown>,
  requestKey?: string | null,
) {
  const data = parseInput(z.object({ revision: revisionField }), input);
  return withTx(async (tx) => {
    await requireApprove(tx, ctx);
    return onceForRequest(
      tx,
      {
        scope: ctx.companyId,
        operation: "bill.approve",
        requestKey,
        body: { billId, ...data },
        actor: ctx.userId,
      },
      async () => {
        const { bill } = await lockBill(tx, ctx, billId);
        if (bill.status !== "draft") throw conflict("This bill is no longer a draft. Reload the page.");
        if (bill.revision !== data.revision) {
          throw conflict(
            "Tickets on this bill changed since you opened it. Review the new totals, then approve.",
          );
        }
        const lines = await assertLinesEligible(tx, ctx, bill.id);
        if (lines.length === 0) throw conflict("This draft has no tickets.");
        const totals = await tx.one<{ net: string; tax: string; gross: string }>(sql`
          SELECT sum(net_cents)::bigint AS net, sum(tax_cents)::bigint AS tax, sum(gross_cents)::bigint AS gross
          FROM bill_line WHERE bill_id = ${bill.id} AND status = 'active'`);
        const kind = bill.payee_type === "driver" ? "driver_bill" : "broker_bill";
        const seq = await tx.one<{ prefix: string; value: string; pad: number }>(sql`
          UPDATE document_sequence SET next_value = next_value + 1
          WHERE company_id = ${ctx.companyId} AND kind = ${kind}
          RETURNING prefix, (next_value - 1)::text AS value, pad`);
        const number = `${seq.prefix}${seq.value.padStart(seq.pad, "0")}`;
        const today = todayIn(ctx.timezone);
        const settings = await readBillSettings(tx, ctx.companyId);
        const payee = await payeeInfo(tx, ctx.companyId, bill.payee_type, bill.payee_key);
        const days = termsDays(payee.payment_terms, settings.payee_terms_days);
        const pdf = await billPdf(tx, ctx, bill, number, today, addDays(today, days), payee);
        await tx.exec(sql`
          UPDATE bill SET status = 'approved', number = ${number}, approved_at = now(), approved_by = ${ctx.userId},
            approved_net_cents = ${centsOf(totals.net)}, approved_tax_cents = ${centsOf(totals.tax)},
            approved_gross_cents = ${centsOf(totals.gross)}, terms_days = ${days}, due_date = ${addDays(today, days)},
            pdf_file_id = ${pdf}
          WHERE id = ${bill.id}`);
        await tx.exec(sql`
          INSERT INTO bill_document (company_id, bill_id, file_id, created_by)
          VALUES (${ctx.companyId}, ${bill.id}, ${pdf}, ${ctx.userId})`);
        await audit(tx, {
          companyId: ctx.companyId,
          actorUserId: ctx.userId,
          operation: "bill.approve",
          entityType: "bill",
          entityId: bill.id,
          revision: bill.revision,
          details: {
            number,
            gross_cents: centsOf(totals.gross),
            tickets: lines.map((l) => l.workslip_number),
          },
        });
        return { id: bill.id, number };
      },
    );
  });
}

async function billPdf(
  tx: Db,
  ctx: Ctx,
  bill: BillRow,
  number: string,
  approvedOn: string,
  dueDate: string,
  payee: PayeeInfo,
): Promise<string> {
  const lines = await tx.many<{
    service_date: string;
    ticket_reference: string;
    workslip_number: string;
    unit_number: string;
    job_name: string | null;
    quantity: string;
    unit_code: string;
    basis: string;
    rate: string | null;
    net_cents: string;
    tax_code: string;
    tax_cents: string;
    gross_cents: string;
  }>(sql`
    SELECT service_date, ticket_reference, workslip_number, unit_number, job_name, quantity::text AS quantity, unit_code,
           basis, rate::text AS rate, net_cents, tax_code, tax_cents, gross_cents
    FROM bill_line WHERE bill_id = ${bill.id} AND status = 'active' ORDER BY service_date, workslip_number`);
  const issuer = await issuerNow(tx, ctx.companyId);
  const reg = await registrationOn(tx, ctx.companyId, bill.payee_key, approvedOn);
  const bytes = await renderBillPdf({
    number,
    kind: bill.payee_type,
    periodStart: bill.period_start,
    periodEnd: bill.period_end,
    approvedOn,
    dueDate,
    issuer: {
      name: issuer.legalName,
      secondName: issuer.tradeName,
      addressLines: issuer.address,
      gstNumber: issuer.gstNumber,
    },
    payee: {
      name: payee.legal_name,
      secondName: payee.business_name,
      addressLines: payee.address,
      gstNumber: reg?.status === "registered" ? reg.gst_hst_number : null,
    },
    lines: lines.map((l) => ({
      date: l.service_date,
      ticket: l.ticket_reference,
      workslip: l.workslip_number,
      truck: l.unit_number,
      job: l.job_name,
      quantity: l.basis === "per_unit" ? `${Number(l.quantity)} ${l.unit_code}` : "1 ticket",
      rate: l.rate,
      net: centsOf(l.net_cents),
      taxCode: l.tax_code,
      tax: centsOf(l.tax_cents),
      gross: centsOf(l.gross_cents),
    })),
    logo: await logoBytes(tx, ctx.companyId, issuer.logoFileId),
  });
  const file = prepareGenerated(ctx.companyId, bytes, `${number}.pdf`, "application/pdf");
  await tx.exec(sql`
    INSERT INTO stored_file (id, company_id, storage_key, original_name, content_type, size_bytes, sha256, uploaded_by)
    VALUES (${file.fileId}, ${ctx.companyId}, ${file.storageKey}, ${file.originalName}, ${file.contentType},
            ${file.sizeBytes}, ${file.sha256}, ${ctx.userId})`);
  await writeStoredFile(file.storageKey, bytes);
  return file.fileId;
}

/** The stored pay statement of an approved bill, exactly as approved. */
export async function billDocument(ctx: Ctx, billId: string): Promise<{ bytes: Buffer; filename: string }> {
  requireBillView(ctx);
  if (!isUuid(billId)) throw notFound("Bill");
  const row = await db().maybeOne<{ number: string; storage_key: string }>(sql`
    SELECT b.number, f.storage_key FROM bill b JOIN stored_file f ON f.id = b.pdf_file_id
    WHERE b.id = ${billId} AND b.company_id = ${ctx.companyId}`);
  if (!row) throw notFound("Pay statement");
  return { bytes: await readStoredFile(row.storage_key), filename: `${row.number}.pdf` };
}

/** After the customer's payment is complete again, an approver releases the hold (re-approval). */
export async function releaseBillHold(ctx: Ctx, billId: string, input: Record<string, unknown>) {
  const data = parseInput(z.object({ note: reqText("Say what was checked.", 500) }), input);
  return withTx(async (tx) => {
    await requireApprove(tx, ctx);
    const { bill } = await lockBill(tx, ctx, billId);
    if (bill.status !== "approved" || !bill.on_hold)
      throw conflict("This bill is not on hold. Reload the page.");
    await assertLinesEligible(tx, ctx, bill.id);
    await tx.exec(
      sql`UPDATE bill SET on_hold = false, hold_reason = NULL, held_at = NULL WHERE id = ${bill.id}`,
    );
    await audit(tx, {
      companyId: ctx.companyId,
      actorUserId: ctx.userId,
      operation: "bill.release_hold",
      entityType: "bill",
      entityId: bill.id,
      reason: data.note,
      details: { number: bill.number },
    });
  });
}

/** Documented cancellation of an approved, unpaid bill. Its tickets are checked again. */
export async function cancelBill(ctx: Ctx, billId: string, input: Record<string, unknown>) {
  const data = parseInput(reasonSchema, input);
  return withTx(async (tx) => {
    await requireApprove(tx, ctx);
    const { bill, workslipIds } = await lockBill(tx, ctx, billId);
    if (bill.status !== "approved")
      throw conflict("Only an approved bill that is not paid can be cancelled.");
    const lines = await tx.many<{ id: string }>(sql`
      SELECT id FROM bill_line WHERE bill_id = ${bill.id} AND status = 'active'`);
    for (const l of lines) {
      await tx.exec(sql`
        UPDATE bill_line SET status = 'withdrawn', withdrawn_at = now(), withdrawn_by = ${ctx.userId},
          withdrawn_reason = ${`Bill ${bill.number} cancelled: ${data.reason}`}
        WHERE id = ${l.id}`);
    }
    await tx.exec(sql`
      UPDATE bill SET status = 'cancelled', on_hold = false, hold_reason = NULL, cancelled_at = now(),
        cancelled_by = ${ctx.userId}, cancel_reason = ${data.reason}
      WHERE id = ${bill.id}`);
    await audit(tx, {
      companyId: ctx.companyId,
      actorUserId: ctx.userId,
      operation: "bill.cancel",
      entityType: "bill",
      entityId: bill.id,
      reason: data.reason,
      details: { number: bill.number },
    });
    // Tickets still fully paid go on a new draft; the others wait.
    return reconcilePayables(tx, ctx, workslipIds, `bill ${bill.number} cancelled`);
  });
}

// ---------------------------------------------------------------------------------- Settlement (B03, B05)

const settlementSchema = z.object({
  settled_on: reqDate("Enter the date the payment was made."),
  payment_method_id: reqUuid("Choose how it was paid."),
  reference: optText(100),
  amount: z.unknown(),
  note: optText(500),
});

async function methodName(tx: Db, ctx: Ctx, id: string): Promise<string> {
  const m = await tx.maybeOne<{ name: string }>(sql`
    SELECT name FROM payment_method WHERE id = ${id} AND company_id = ${ctx.companyId}`);
  if (!m) throw validation("Choose how it was paid.", { payment_method_id: "Choose how it was paid." });
  return m.name;
}

function settlementAmount(raw: unknown): number {
  const cents = parseMoneyInput(raw);
  if (cents === null || cents === "invalid" || cents <= 0) {
    throw validation("Enter the amount paid, such as 1,250.00.", { amount: "Enter the amount paid." });
  }
  return cents;
}

/** Records the full payment of an approved bill, made outside the app. Moves no money. */
export async function recordSettlement(
  ctx: Ctx,
  billId: string,
  input: Record<string, unknown>,
  requestKey?: string | null,
) {
  const data = parseInput(settlementSchema, input);
  const amount = settlementAmount(data.amount);
  const today = todayIn(ctx.timezone);
  if (compareDates(data.settled_on, today) > 0) {
    throw validation("The payment date cannot be in the future.", {
      settled_on: "Use today or an earlier date.",
    });
  }
  return withTx(async (tx) => {
    await requireSettle(tx, ctx);
    return onceForRequest(
      tx,
      {
        scope: ctx.companyId,
        operation: "bill.settle",
        requestKey,
        body: { billId, ...data },
        actor: ctx.userId,
      },
      async () => {
        const { bill } = await lockBill(tx, ctx, billId);
        if (bill.status !== "approved")
          throw conflict("Only an approved, unpaid bill can be marked paid. Reload the page.");
        if (bill.on_hold)
          throw conflict("This bill is on hold. Resolve the hold before recording a payment.");
        const p = await policies(tx, ctx.companyId);
        if (p.secondPerson && bill.approved_by === ctx.userId) {
          throw forbidden(
            "In this company the person who approved a bill cannot also record its payment (Settings → Bills).",
          );
        }
        await assertLinesEligible(tx, ctx, bill.id);
        const gross = centsOf(bill.approved_gross_cents);
        if (amount !== gross) {
          throw validation(
            `Record the full amount of the bill, ${formatCents(gross)}. Part payments are not supported.`,
            {
              amount: `Enter ${formatCents(gross)}.`,
            },
          );
        }
        const name = await methodName(tx, ctx, data.payment_method_id);
        const row = await tx.one<{ id: string }>(sql`
          INSERT INTO bill_settlement (company_id, bill_id, settled_on, payment_method_id, method_name, reference,
            amount_cents, note, recorded_by)
          VALUES (${ctx.companyId}, ${bill.id}, ${data.settled_on}, ${data.payment_method_id}, ${name}, ${data.reference},
            ${amount}, ${data.note}, ${ctx.userId})
          RETURNING id`);
        await tx.exec(sql`UPDATE bill SET status = 'settled' WHERE id = ${bill.id}`);
        await audit(tx, {
          companyId: ctx.companyId,
          actorUserId: ctx.userId,
          operation: "bill.settle",
          entityType: "bill",
          entityId: bill.id,
          details: { number: bill.number, amount_cents: amount, settled_on: data.settled_on, method: name },
        });
        return { id: row.id };
      },
    );
  });
}

/** A linked correction of a payment recorded by mistake. The bill is approved and unpaid again. */
export async function correctSettlement(ctx: Ctx, billId: string, input: Record<string, unknown>) {
  const data = parseInput(reasonSchema, input);
  return withTx(async (tx) => {
    await requireSettle(tx, ctx);
    const { bill, workslipIds } = await lockBill(tx, ctx, billId);
    if (bill.status !== "settled") throw conflict("This bill has no payment to correct.");
    await tx.exec(sql`
      UPDATE bill_settlement SET corrected_at = now(), corrected_by = ${ctx.userId}, correction_reason = ${data.reason}
      WHERE bill_id = ${bill.id} AND corrected_at IS NULL`);
    await tx.exec(sql`UPDATE bill SET status = 'approved' WHERE id = ${bill.id}`);
    await audit(tx, {
      companyId: ctx.companyId,
      actorUserId: ctx.userId,
      operation: "bill.correct_settlement",
      entityType: "bill",
      entityId: bill.id,
      reason: data.reason,
      details: { number: bill.number },
    });
    // If the customer's payment fell short meanwhile, the bill goes on hold now.
    return reconcilePayables(tx, ctx, workslipIds, "payment record corrected");
  });
}

const earlySchema = settlementSchema.extend({
  reason: reqText("Say why it was paid before the customer paid.", 500),
});

/** B05: the payee was paid outside the app before the customer paid this ticket. */
export async function recordEarlySettlement(
  ctx: Ctx,
  workslipId: string,
  input: Record<string, unknown>,
  file: File | null,
  requestKey?: string | null,
) {
  if (!isUuid(workslipId)) throw notFound("Workslip");
  const data = parseInput(earlySchema, input);
  const amount = settlementAmount(data.amount);
  if (compareDates(data.settled_on, todayIn(ctx.timezone)) > 0) {
    throw validation("The payment date cannot be in the future.", {
      settled_on: "Use today or an earlier date.",
    });
  }
  const prepared = file ? await prepareUpload(ctx.companyId, file) : null;
  return withTx(async (tx) => {
    await requireSettle(tx, ctx);
    return onceForRequest(
      tx,
      {
        scope: ctx.companyId,
        operation: "payable.early_settle",
        requestKey,
        body: { workslipId, ...data, file: prepared?.sha256 ?? null },
        actor: ctx.userId,
      },
      async () => {
        await tx.exec(sql`
          SELECT id FROM invoice_line WHERE company_id = ${ctx.companyId} AND workslip_id = ${workslipId}
            AND status = 'issued' FOR UPDATE`);
        const ap = (await liveApprovals(tx, ctx.companyId, [workslipId])).get(workslipId);
        if (!ap) throw validation("Only an approved ticket can have a payment recorded against it.");
        let o = (await lockObligations(tx, ctx.companyId, [workslipId])).get(workslipId) ?? null;
        if (!o)
          o = await createObligation(
            tx,
            ctx,
            ap,
            (await readBillSettings(tx, ctx.companyId)).payee_terms_days,
          );
        const line = (await activeLines(tx, ctx.companyId, [o.id])).get(o.id);
        if (line) {
          throw conflict(
            `${ap.workslip_number} is already on ${line.bill_number ?? "a draft bill"}. Record the payment on that bill instead.`,
          );
        }
        if ((await earlySettlements(tx, ctx.companyId, [o.id])).size) {
          throw conflict(`A payment is already recorded for ${ap.workslip_number}.`);
        }
        const name = await methodName(tx, ctx, data.payment_method_id);
        if (prepared) {
          await tx.exec(sql`
            INSERT INTO stored_file (id, company_id, storage_key, original_name, content_type, size_bytes, sha256, uploaded_by)
            VALUES (${prepared.fileId}, ${ctx.companyId}, ${prepared.storageKey}, ${prepared.originalName},
                    ${prepared.contentType}, ${prepared.sizeBytes}, ${prepared.sha256}, ${ctx.userId})`);
        }
        const row = await tx.one<{ id: string }>(sql`
          INSERT INTO obligation_settlement (company_id, obligation_id, settled_on, payment_method_id, method_name,
            reference, amount_cents, reason, evidence_file_id, recorded_by)
          VALUES (${ctx.companyId}, ${o.id}, ${data.settled_on}, ${data.payment_method_id}, ${name}, ${data.reference},
            ${amount}, ${data.reason}, ${prepared?.fileId ?? null}, ${ctx.userId})
          RETURNING id`);
        if (prepared) await writeStoredFile(prepared.storageKey, Buffer.from(await file!.arrayBuffer()));
        // Any hold is moot: nothing will be drafted for a ticket that is already paid.
        await audit(tx, {
          companyId: ctx.companyId,
          actorUserId: ctx.userId,
          operation: "payable.early_settle",
          entityType: "payable_obligation",
          entityId: o.id,
          reason: data.reason,
          details: {
            workslip: ap.workslip_number,
            amount_cents: amount,
            settled_on: data.settled_on,
            method: name,
          },
        });
        return { id: row.id, obligationId: o.id };
      },
    );
  });
}

export async function correctEarlySettlement(ctx: Ctx, settlementId: string, input: Record<string, unknown>) {
  if (!isUuid(settlementId)) throw notFound("Payment");
  const data = parseInput(reasonSchema, input);
  return withTx(async (tx) => {
    await requireSettle(tx, ctx);
    const s = await tx.maybeOne<{ obligation_id: string; workslip_id: string }>(sql`
      SELECT s.obligation_id, o.workslip_id FROM obligation_settlement s
      JOIN payable_obligation o ON o.id = s.obligation_id
      WHERE s.id = ${settlementId} AND s.company_id = ${ctx.companyId} AND s.corrected_at IS NULL`);
    if (!s) throw notFound("Payment");
    await tx.exec(sql`
      SELECT id FROM invoice_line WHERE company_id = ${ctx.companyId} AND workslip_id = ${s.workslip_id}
        AND status = 'issued' FOR UPDATE`);
    await lockObligations(tx, ctx.companyId, [s.workslip_id]);
    await tx.exec(sql`
      UPDATE obligation_settlement SET corrected_at = now(), corrected_by = ${ctx.userId}, correction_reason = ${data.reason}
      WHERE id = ${settlementId}`);
    await audit(tx, {
      companyId: ctx.companyId,
      actorUserId: ctx.userId,
      operation: "payable.correct_early_settlement",
      entityType: "payable_obligation",
      entityId: s.obligation_id,
      reason: data.reason,
      details: {},
    });
    return reconcilePayables(tx, ctx, [s.workslip_id], "early payment corrected");
  });
}

// ---------------------------------------------------------------------------------- Opening balances (L02)

export const OPENING_HOLD_PREFIX = "Opening balance:";

/**
 * Pay for a ticket brought in from the previous system at cutover. A ticket the previous system
 * already paid gets its payment recorded, so it is never proposed again. Any other ticket is held
 * until finance checks the opening balances: nothing is drafted from an unchecked import.
 */
export async function openingObligation(
  tx: Db,
  ctx: Ctx,
  workslipId: string,
  opts: { paidBefore: boolean; paidOn: string; amountCents: number | null; reference: string },
): Promise<{ obligationId: string; settled: boolean }> {
  const ap = (await liveApprovals(tx, ctx.companyId, [workslipId])).get(workslipId);
  if (!ap) throw validation("The opening ticket was not approved.");
  const settings = await readBillSettings(tx, ctx.companyId);
  const o = await createObligation(tx, ctx, ap, settings.payee_terms_days);
  if (opts.paidBefore) {
    const amount = opts.amountCents ?? (o.net_cents === null ? null : centsOf(o.net_cents));
    if (amount === null || amount <= 0) {
      throw validation(
        `${ap.workslip_number}: the previous system paid the ${payeeTypeOf(ap)}, but there is no amount. Fill in payee_paid_amount.`,
      );
    }
    await tx.exec(sql`
      INSERT INTO obligation_settlement (company_id, obligation_id, settled_on, method_name, reference, amount_cents,
        reason, recorded_by)
      VALUES (${ctx.companyId}, ${o.id}, ${opts.paidOn}, 'Previous system', ${opts.reference}, ${amount},
        'Paid in the previous system before cutover (opening balance)', ${ctx.userId})`);
    return { obligationId: o.id, settled: true };
  }
  await tx.exec(sql`
    INSERT INTO payable_hold (company_id, obligation_id, reason, detail, owner, created_by)
    VALUES (${ctx.companyId}, ${o.id}, 'manual',
      ${`${OPENING_HOLD_PREFIX} check this ticket's pay against the previous system. The hold is lifted when the opening balances are marked checked.`},
      'Finance', ${ctx.userId})
    ON CONFLICT (obligation_id, reason) WHERE resolved_at IS NULL DO NOTHING`);
  return { obligationId: o.id, settled: false };
}

/** Lifts the opening-balance holds of these tickets and lets fully paid ones join a draft bill. */
export async function releaseOpeningHolds(tx: Db, ctx: Ctx, workslipIds: string[], resolution: string) {
  if (workslipIds.length === 0) return reconcilePayables(tx, ctx, [], resolution);
  await tx.exec(sql`
    UPDATE payable_hold h SET resolved_at = now(), resolved_by = ${ctx.userId}, resolution = ${resolution}
    FROM payable_obligation o
    WHERE h.obligation_id = o.id AND o.company_id = ${ctx.companyId} AND o.workslip_id = ANY(${workslipIds}::uuid[])
      AND h.reason = 'manual' AND h.resolved_at IS NULL AND h.detail LIKE ${`${OPENING_HOLD_PREFIX}%`}`);
  return reconcilePayables(tx, ctx, workslipIds, resolution);
}
