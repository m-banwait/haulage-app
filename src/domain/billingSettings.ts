import { z } from "zod";
import { todayIn } from "@/lib/dates";
import { db, sql, withTx, type Db } from "@/lib/db";
import { audit, diff } from "@/server/audit";
import { requirePermission, type Ctx } from "@/server/context";
import { conflict, notFound, validation } from "@/server/errors";
import { enumField, optInt, optText, parseInput, revisionField } from "@/server/validation";
import { isUuid } from "./common";

/** Settings → Invoicing and each customer's billing terms and sales tax rule (T02). */

export type TaxTreatment = "standard" | "zero_rated_freight" | "exempt" | "review";

export const TAX_TREATMENT_LABEL: Record<TaxTreatment, string> = {
  standard: "Taxable in Ontario (HST)",
  zero_rated_freight: "Zero-rated freight (reviewed)",
  exempt: "Exempt (documented)",
  review: "Needs tax review",
};

export interface BillingSettings {
  default_terms_days: number;
  invoice_note: string | null;
  revision: number;
  invoice_prefix: string;
  invoice_next: number;
  credit_prefix: string;
  credit_next: number;
}

export async function getBillingSettings(ctx: Ctx, tx: Db = db()): Promise<BillingSettings> {
  requirePermission(ctx, "invoice.manage");
  return readBillingSettings(tx, ctx.companyId);
}

/** Without a permission check: for issuing, where the caller has already been checked. */
export async function readBillingSettings(tx: Db, companyId: string): Promise<BillingSettings> {
  const row = await tx.maybeOne<BillingSettings>(sql`
    SELECT b.default_terms_days, b.invoice_note, b.revision,
           i.prefix AS invoice_prefix, i.next_value::int AS invoice_next,
           c.prefix AS credit_prefix, c.next_value::int AS credit_next
    FROM billing_settings b
    JOIN document_sequence i ON i.company_id = b.company_id AND i.kind = 'invoice'
    JOIN document_sequence c ON c.company_id = b.company_id AND c.kind = 'credit_note'
    WHERE b.company_id = ${companyId}`);
  if (!row) throw notFound("Invoice settings");
  return row;
}

const PREFIX_RE = /^[A-Za-z0-9][A-Za-z0-9\-/]{0,11}$/;
const prefixField = (label: string) =>
  z.preprocess(
    (v) => (typeof v === "string" ? v.trim() : v),
    z.string().regex(PREFIX_RE, `Use up to 12 letters, digits, - or / for the ${label}.`),
  );
const nextField = z.preprocess(
  (v) => (typeof v === "string" ? Number(v.trim().replace(/,/g, "")) : v),
  z
    .number({ error: "Enter a whole number." })
    .int("Enter a whole number.")
    .min(1, "Start at 1 or more.")
    .max(99_999_999, "That number is too large."),
);

const settingsSchema = z.object({
  default_terms_days: z.preprocess(
    (v) => (typeof v === "string" && v.trim() !== "" ? Number(v) : v),
    z
      .number({ error: "Enter the number of days." })
      .int()
      .min(0, "0 or more days.")
      .max(365, "Up to 365 days."),
  ),
  invoice_note: optText(500),
  invoice_prefix: prefixField("invoice prefix"),
  invoice_next: nextField,
  credit_prefix: prefixField("credit note prefix"),
  credit_next: nextField,
  revision: revisionField,
});

/** Highest number already used with this prefix, so a new starting number never repeats one. */
async function highestUsed(tx: Db, companyId: string, table: "invoice" | "credit_note", prefix: string) {
  const row = await tx.one<{ n: string | null }>(sql`
    SELECT max(substring(number FROM ${prefix.length + 1})::bigint)::text AS n
    FROM ${sql.raw(table)}
    WHERE company_id = ${companyId} AND number IS NOT NULL AND left(number, ${prefix.length}) = ${prefix}
      AND substring(number FROM ${prefix.length + 1}) ~ '^[0-9]{1,15}$'`);
  return row.n ? Number(row.n) : 0;
}

export async function updateBillingSettings(ctx: Ctx, input: Record<string, unknown>) {
  requirePermission(ctx, "invoice.manage");
  const data = parseInput(settingsSchema, input);
  return withTx(async (tx) => {
    const before = await tx.one<BillingSettings>(sql`
      SELECT b.default_terms_days, b.invoice_note, b.revision,
             i.prefix AS invoice_prefix, i.next_value::int AS invoice_next,
             c.prefix AS credit_prefix, c.next_value::int AS credit_next
      FROM billing_settings b
      JOIN document_sequence i ON i.company_id = b.company_id AND i.kind = 'invoice'
      JOIN document_sequence c ON c.company_id = b.company_id AND c.kind = 'credit_note'
      WHERE b.company_id = ${ctx.companyId} FOR UPDATE OF b, i, c`);
    if (before.revision !== data.revision) {
      throw conflict("Someone else changed the invoice settings. Reload to see their changes.");
    }
    if (data.invoice_prefix === data.credit_prefix) {
      throw validation("Invoices and credit notes need different prefixes.", {
        credit_prefix: "Use a different prefix from invoices.",
      });
    }
    const usedInvoice = await highestUsed(tx, ctx.companyId, "invoice", data.invoice_prefix);
    if (data.invoice_next <= usedInvoice) {
      const msg = `${data.invoice_prefix}${usedInvoice} is already used. Start at ${usedInvoice + 1} or higher.`;
      throw validation(msg, { invoice_next: msg });
    }
    const usedCredit = await highestUsed(tx, ctx.companyId, "credit_note", data.credit_prefix);
    if (data.credit_next <= usedCredit) {
      const msg = `${data.credit_prefix}${usedCredit} is already used. Start at ${usedCredit + 1} or higher.`;
      throw validation(msg, { credit_next: msg });
    }
    await tx.exec(sql`
      UPDATE billing_settings SET default_terms_days = ${data.default_terms_days}, invoice_note = ${data.invoice_note},
        revision = revision + 1, updated_at = now(), updated_by = ${ctx.userId}
      WHERE company_id = ${ctx.companyId}`);
    await tx.exec(sql`
      UPDATE document_sequence SET prefix = ${data.invoice_prefix}, next_value = ${data.invoice_next}
      WHERE company_id = ${ctx.companyId} AND kind = 'invoice'`);
    await tx.exec(sql`
      UPDATE document_sequence SET prefix = ${data.credit_prefix}, next_value = ${data.credit_next}
      WHERE company_id = ${ctx.companyId} AND kind = 'credit_note'`);
    const { revision: _r, ...after } = data;
    await audit(tx, {
      companyId: ctx.companyId,
      actorUserId: ctx.userId,
      operation: "billing_settings.update",
      entityType: "billing_settings",
      entityId: ctx.companyId,
      revision: before.revision + 1,
      details: diff(before as unknown as Record<string, unknown>, after),
    });
  });
}

// ---------------------------------------------------------------------------- Customers

export interface CustomerBilling {
  payment_terms_days: number | null;
  tax_treatment: TaxTreatment;
  tax_treatment_reason: string | null;
  tax_treatment_evidence: string | null;
  tax_carrier_roles: string | null;
  tax_reviewed_by_name: string | null;
  tax_reviewed_on: string | null;
}

export async function getCustomerBilling(
  ctx: Ctx,
  customerId: string,
  tx: Db = db(),
): Promise<CustomerBilling> {
  if (!isUuid(customerId)) throw notFound("Customer");
  const row = await tx.maybeOne<CustomerBilling>(sql`
    SELECT c.payment_terms_days, c.tax_treatment, c.tax_treatment_reason, c.tax_treatment_evidence,
           c.tax_carrier_roles, u.name AS tax_reviewed_by_name, c.tax_reviewed_on
    FROM customer c LEFT JOIN auth_user u ON u.id = c.tax_reviewed_by
    WHERE c.company_id = ${ctx.companyId} AND c.id = ${customerId}`);
  if (!row) throw notFound("Customer");
  return row;
}

export async function updateCustomerTerms(ctx: Ctx, customerId: string, input: Record<string, unknown>) {
  requirePermission(ctx, "invoice.manage");
  const data = parseInput(z.object({ payment_terms_days: optInt(0, 365) }), input);
  if (!isUuid(customerId)) throw notFound("Customer");
  return withTx(async (tx) => {
    const before = await tx.maybeOne<{ payment_terms_days: number | null }>(sql`
      SELECT payment_terms_days FROM customer WHERE company_id = ${ctx.companyId} AND id = ${customerId} FOR UPDATE`);
    if (!before) throw notFound("Customer");
    await tx.exec(sql`
      UPDATE customer SET payment_terms_days = ${data.payment_terms_days}, updated_at = now()
      WHERE company_id = ${ctx.companyId} AND id = ${customerId}`);
    await audit(tx, {
      companyId: ctx.companyId,
      actorUserId: ctx.userId,
      operation: "customer.terms",
      entityType: "customer",
      entityId: customerId,
      details: diff(before, data),
    });
  });
}

const taxRuleSchema = z.object({
  tax_treatment: enumField(
    ["standard", "zero_rated_freight", "exempt", "review"] as const,
    "Choose how sales to this customer are taxed.",
  ),
  tax_treatment_reason: optText(1000),
  tax_treatment_evidence: optText(1000),
  tax_carrier_roles: optText(1000),
});

/**
 * T02: the reviewed tax treatment for sales to this customer. Ordinary Ontario work is taxable.
 * Zero-rating or exemption needs a written reason and evidence, and is recorded as reviewed by
 * the person saving it. The rate is never chosen from the truck, the address or a broker label.
 */
export async function updateCustomerTaxRule(ctx: Ctx, customerId: string, input: Record<string, unknown>) {
  requirePermission(ctx, "tax.configure");
  const data = parseInput(taxRuleSchema, input);
  if (!isUuid(customerId)) throw notFound("Customer");
  const documented = data.tax_treatment === "zero_rated_freight" || data.tax_treatment === "exempt";
  if (documented) {
    const errors: Record<string, string> = {};
    if (!data.tax_treatment_reason) errors.tax_treatment_reason = "Explain why this treatment applies.";
    if (!data.tax_treatment_evidence) {
      errors.tax_treatment_evidence = "Name the contract and supporting documents you relied on.";
    }
    if (data.tax_treatment === "zero_rated_freight" && !data.tax_carrier_roles) {
      errors.tax_carrier_roles =
        "Describe the continuous freight movement: the carriers, their roles and who invoices the shipper.";
    }
    if (Object.keys(errors).length) {
      throw validation("This treatment needs a documented reason and evidence.", errors);
    }
  }
  return withTx(async (tx) => {
    const before = await tx.maybeOne<Record<string, unknown>>(sql`
      SELECT tax_treatment, tax_treatment_reason, tax_treatment_evidence, tax_carrier_roles
      FROM customer WHERE company_id = ${ctx.companyId} AND id = ${customerId} FOR UPDATE`);
    if (!before) throw notFound("Customer");
    const keep = documented || data.tax_treatment === "review";
    await tx.exec(sql`
      UPDATE customer SET tax_treatment = ${data.tax_treatment},
        tax_treatment_reason = ${keep ? data.tax_treatment_reason : null},
        tax_treatment_evidence = ${documented ? data.tax_treatment_evidence : null},
        tax_carrier_roles = ${data.tax_treatment === "zero_rated_freight" ? data.tax_carrier_roles : null},
        tax_reviewed_by = ${documented ? ctx.userId : null},
        tax_reviewed_on = ${documented ? todayIn(ctx.timezone) : null},
        updated_at = now()
      WHERE company_id = ${ctx.companyId} AND id = ${customerId}`);
    await audit(tx, {
      companyId: ctx.companyId,
      actorUserId: ctx.userId,
      operation: "customer.tax_rule",
      entityType: "customer",
      entityId: customerId,
      details: diff(before, data),
    });
  });
}
