import { z } from "zod";
import Decimal from "decimal.js";
import { db, sql, withTx, type Db } from "@/lib/db";
import { audit } from "@/server/audit";
import { requirePermission, type Ctx } from "@/server/context";
import { validation } from "@/server/errors";
import { onceForRequest } from "@/server/idempotency";
import { checkbox, enumField, optText, optUuid, parseInput, reqDate, reqUuid } from "@/server/validation";
import { isUuid } from "./common";
import { recheckPayee } from "./payables";

/**
 * Effective-dated customer prices and driver/broker pay rates (F02). Restricted: reading needs
 * rates.view, changing needs rates.manage. Versions are never edited in place — adding a version
 * ends the open one the day before the new one starts, so past work is never silently repriced.
 */

const RATE_RE = /^\d{1,10}(\.\d{1,4})?$/;
const rateField = z.preprocess(
  (v) => (typeof v === "string" ? v.trim().replace(/[$,]/g, "") : v),
  z
    .string({ error: "Enter the rate." })
    .regex(RATE_RE, "Enter an amount such as 125 or 14.50 (up to 4 decimals)."),
);

export interface CustomerRateRow {
  id: string;
  customer_id: string;
  customer_name: string;
  job_id: string | null;
  job_name: string | null;
  material_id: string | null;
  material_name: string | null;
  unit_id: string;
  unit_code: string;
  unit_label: string;
  rate: string;
  currency: string;
  tax_inclusive: boolean;
  effective_from: string;
  effective_to: string | null;
  reason: string | null;
  created_by_name: string | null;
  created_at: string;
}

export interface PayeeRateRow {
  id: string;
  payee_type: "driver" | "broker";
  payee_id: string;
  payee_name: string;
  basis: "per_unit" | "flat_ticket";
  unit_id: string | null;
  unit_code: string | null;
  unit_label: string | null;
  rate: string;
  currency: string;
  effective_from: string;
  effective_to: string | null;
  reason: string | null;
  created_by_name: string | null;
  created_at: string;
}

export async function listCustomerRates(
  ctx: Ctx,
  filters: { customerId?: string | null } = {},
  tx: Db = db(),
) {
  requirePermission(ctx, "rates.view");
  return tx.many<CustomerRateRow>(sql`
    SELECT r.id, r.customer_id, c.name AS customer_name, r.job_id, j.name AS job_name, r.material_id, m.name AS material_name,
           r.unit_id, u.code AS unit_code, u.label AS unit_label, r.rate, r.currency, r.tax_inclusive, r.effective_from,
           r.effective_to, r.reason, cu.name AS created_by_name, r.created_at
    FROM customer_rate r
    JOIN customer c ON c.id = r.customer_id
    JOIN unit_of_measure u ON u.id = r.unit_id
    LEFT JOIN job j ON j.id = r.job_id
    LEFT JOIN material m ON m.id = r.material_id
    LEFT JOIN auth_user cu ON cu.id = r.created_by
    WHERE r.company_id = ${ctx.companyId}
      ${filters.customerId && isUuid(filters.customerId) ? sql`AND r.customer_id = ${filters.customerId}` : sql.empty}
    ORDER BY c.name, j.name NULLS FIRST, m.name NULLS FIRST, u.code, r.effective_from DESC`);
}

export async function listPayeeRates(
  ctx: Ctx,
  filters: { payeeType?: "driver" | "broker"; payeeId?: string | null } = {},
  tx: Db = db(),
) {
  requirePermission(ctx, "rates.view");
  return tx.many<PayeeRateRow>(sql`
    SELECT r.id, r.payee_type, coalesce(r.driver_id, r.broker_id) AS payee_id,
           coalesce(d.display_name, b.display_name) AS payee_name, r.basis, r.unit_id, u.code AS unit_code,
           u.label AS unit_label, r.rate, r.currency, r.effective_from, r.effective_to, r.reason,
           cu.name AS created_by_name, r.created_at
    FROM payee_rate r
    LEFT JOIN driver d ON d.id = r.driver_id
    LEFT JOIN broker b ON b.id = r.broker_id
    LEFT JOIN unit_of_measure u ON u.id = r.unit_id
    LEFT JOIN auth_user cu ON cu.id = r.created_by
    WHERE r.company_id = ${ctx.companyId}
      ${filters.payeeType ? sql`AND r.payee_type = ${filters.payeeType}` : sql.empty}
      ${filters.payeeId && isUuid(filters.payeeId) ? sql`AND coalesce(r.driver_id, r.broker_id) = ${filters.payeeId}` : sql.empty}
    ORDER BY r.payee_type, payee_name, u.code NULLS LAST, r.effective_from DESC`);
}

const customerRateSchema = z.object({
  customer_id: reqUuid("Choose the customer."),
  job_id: optUuid,
  material_id: optUuid,
  unit_id: reqUuid("Choose the unit."),
  rate: rateField,
  tax_inclusive: checkbox,
  effective_from: reqDate("Enter the date this rate starts."),
  reason: optText(300),
});

export async function addCustomerRate(ctx: Ctx, input: Record<string, unknown>, requestKey?: string | null) {
  requirePermission(ctx, "rates.manage");
  const data = parseInput(customerRateSchema, input);
  return withTx((tx) =>
    onceForRequest(
      tx,
      { scope: ctx.companyId, operation: "customer_rate.add", requestKey, body: data, actor: ctx.userId },
      async () => {
        const scopeKey = `${data.customer_id}:${data.job_id ?? "*"}:${data.material_id ?? "*"}:${data.unit_id}`;
        const ended = await tx.many<{ id: string }>(sql`
        UPDATE customer_rate SET effective_to = ${data.effective_from}
        WHERE company_id = ${ctx.companyId} AND scope_key = ${scopeKey}
          AND effective_to IS NULL AND effective_from < ${data.effective_from}
        RETURNING id`);
        const row = await tx.one<{ id: string }>(sql`
        INSERT INTO customer_rate (company_id, customer_id, job_id, material_id, unit_id, rate, tax_inclusive,
                                   effective_from, reason, created_by)
        VALUES (${ctx.companyId}, ${data.customer_id}, ${data.job_id}, ${data.material_id}, ${data.unit_id},
                ${data.rate}, ${data.tax_inclusive}, ${data.effective_from}, ${data.reason}, ${ctx.userId})
        RETURNING id`);
        await audit(tx, {
          companyId: ctx.companyId,
          actorUserId: ctx.userId,
          operation: "customer_rate.add",
          entityType: "customer_rate",
          entityId: row.id,
          reason: data.reason,
          details: { ...data, ended_previous: ended.map((e) => e.id) },
        });
        return { id: row.id };
      },
    ),
  );
}

const payeeRateSchema = z.object({
  payee_type: enumField(["driver", "broker"] as const, "Choose driver or broker."),
  payee_id: reqUuid("Choose the driver or broker."),
  basis: enumField(["per_unit", "flat_ticket"] as const, "Choose how the rate applies."),
  unit_id: optUuid,
  rate: rateField,
  effective_from: reqDate("Enter the date this rate starts."),
  reason: optText(300),
});

export async function addPayeeRate(ctx: Ctx, input: Record<string, unknown>, requestKey?: string | null) {
  requirePermission(ctx, "rates.manage");
  const data = parseInput(payeeRateSchema, input);
  if (data.basis === "per_unit" && !data.unit_id) {
    throw validation("Choose the unit this rate is paid per.", {
      unit_id: "Choose the unit this rate is paid per.",
    });
  }
  if (data.basis === "flat_ticket") data.unit_id = null;
  return withTx((tx) =>
    onceForRequest(
      tx,
      { scope: ctx.companyId, operation: "payee_rate.add", requestKey, body: data, actor: ctx.userId },
      async () => {
        const scopeKey = `${data.payee_id}:${data.unit_id ?? "flat"}`;
        const ended = await tx.many<{ id: string }>(sql`
        UPDATE payee_rate SET effective_to = ${data.effective_from}
        WHERE company_id = ${ctx.companyId} AND scope_key = ${scopeKey}
          AND effective_to IS NULL AND effective_from < ${data.effective_from}
        RETURNING id`);
        const fk = sql.raw(data.payee_type === "driver" ? "driver_id" : "broker_id");
        const row = await tx.one<{ id: string }>(sql`
        INSERT INTO payee_rate (company_id, payee_type, ${fk}, basis, unit_id, rate, effective_from, reason, created_by)
        VALUES (${ctx.companyId}, ${data.payee_type}, ${data.payee_id}, ${data.basis}, ${data.unit_id}, ${data.rate},
                ${data.effective_from}, ${data.reason}, ${ctx.userId})
        RETURNING id`);
        await audit(tx, {
          companyId: ctx.companyId,
          actorUserId: ctx.userId,
          operation: "payee_rate.add",
          entityType: "payee_rate",
          entityId: row.id,
          reason: data.reason,
          details: { ...data, ended_previous: ended.map((e) => e.id) },
        });
        // Fully paid tickets held for a missing rate can now go on a bill.
        const r = await recheckPayee(tx, ctx, data.payee_id, "pay rate added");
        return { id: row.id, drafted: r.drafted.length };
      },
    ),
  );
}

/**
 * The agreement version that applies to a ticket on its service date. Most specific customer
 * rate wins (job + material, then job, then material, then customer-wide). Returns null when
 * missing — a missing rate never blocks capture or approval; it is shown as unresolved.
 */
export async function findCustomerRateId(
  tx: Db,
  companyId: string,
  q: { customerId: string; jobId: string | null; materialId: string | null; unitId: string; date: string },
): Promise<string | null> {
  const row = await tx.maybeOne<{ id: string }>(sql`
    SELECT id FROM customer_rate
    WHERE company_id = ${companyId} AND customer_id = ${q.customerId} AND unit_id = ${q.unitId}
      AND daterange(effective_from, effective_to) @> ${q.date}::date
      AND (job_id IS NULL OR job_id = ${q.jobId}) AND (material_id IS NULL OR material_id = ${q.materialId})
    ORDER BY (job_id IS NOT NULL) DESC, (material_id IS NOT NULL) DESC
    LIMIT 1`);
  return row?.id ?? null;
}

export async function findPayeeRateId(
  tx: Db,
  companyId: string,
  q: { driverId: string | null; brokerId: string | null; unitId: string; date: string },
): Promise<string | null> {
  const payeeId = q.driverId ?? q.brokerId;
  if (!payeeId) return null;
  const row = await tx.maybeOne<{ id: string }>(sql`
    SELECT id FROM payee_rate
    WHERE company_id = ${companyId} AND coalesce(driver_id, broker_id) = ${payeeId}
      AND daterange(effective_from, effective_to) @> ${q.date}::date
      AND (unit_id = ${q.unitId} OR basis = 'flat_ticket')
    ORDER BY (basis = 'per_unit') DESC
    LIMIT 1`);
  return row?.id ?? null;
}

export function formatRate(rate: string, unitCode?: string | null): string {
  const d = new Decimal(rate);
  const fixed = d.decimalPlaces() <= 2 ? d.toFixed(2) : d.toFixed(4).replace(/0{1,2}$/, "");
  const [whole, frac] = fixed.split(".");
  const money = `${whole!.replace(/\B(?=(\d{3})+(?!\d))/g, ",")}${frac ? `.${frac}` : ""}`;
  return unitCode ? `$${money} / ${unitCode}` : `$${money} per ticket`;
}

/** The rate versions recorded on an approval (restricted to people who can see rates). */
export async function approvalRates(
  ctx: Ctx,
  ids: { customerRateId: string | null; payeeRateId: string | null },
  tx: Db = db(),
) {
  requirePermission(ctx, "rates.view");
  const [customer, payee] = await Promise.all([
    ids.customerRateId
      ? tx.maybeOne<{
          rate: string;
          unit_code: string;
          effective_from: string;
          effective_to: string | null;
        }>(sql`
          SELECT r.rate, u.code AS unit_code, r.effective_from, r.effective_to FROM customer_rate r
          JOIN unit_of_measure u ON u.id = r.unit_id WHERE r.id = ${ids.customerRateId} AND r.company_id = ${ctx.companyId}`)
      : Promise.resolve(null),
    ids.payeeRateId
      ? tx.maybeOne<{
          rate: string;
          unit_code: string | null;
          basis: string;
          effective_from: string;
          effective_to: string | null;
        }>(sql`
          SELECT r.rate, u.code AS unit_code, r.basis, r.effective_from, r.effective_to FROM payee_rate r
          LEFT JOIN unit_of_measure u ON u.id = r.unit_id WHERE r.id = ${ids.payeeRateId} AND r.company_id = ${ctx.companyId}`)
      : Promise.resolve(null),
  ]);
  return { customer, payee };
}
