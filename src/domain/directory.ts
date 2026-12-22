import { z } from "zod";
import { todayIn } from "@/lib/dates";
import { db, sql, withTx, type Db } from "@/lib/db";
import { audit } from "@/server/audit";
import { requirePermission, type Ctx } from "@/server/context";
import { notFound, validation } from "@/server/errors";
import { onceForRequest } from "@/server/idempotency";
import {
  enumField,
  optDate,
  optText,
  parseInput,
  reqDate,
  reqText,
  revisionField,
} from "@/server/validation";
import { isUuid, likePattern, lockRow, updateWithRevision } from "./common";
import { recheckPayee } from "./payables";

const address = {
  email: optText(200),
  phone: optText(40),
  address_line1: optText(),
  address_line2: optText(),
  city: optText(100),
  province: z.preprocess(
    (v) => (typeof v === "string" && v.trim() ? v.trim().toUpperCase() : null),
    z.string().length(2, "Use the 2-letter province code, e.g. ON.").nullable(),
  ),
  postal_code: optText(12),
};

// ---------------------------------------------------------------------------
// Customers
// ---------------------------------------------------------------------------
const customerSchema = z.object({
  name: reqText("Enter the customer name."),
  legal_name: optText(),
  contact_name: optText(120),
  ...address,
  notes: optText(2000),
});

export interface CustomerRow {
  id: string;
  name: string;
  legal_name: string | null;
  contact_name: string | null;
  email: string | null;
  phone: string | null;
  address_line1: string | null;
  address_line2: string | null;
  city: string | null;
  province: string | null;
  postal_code: string | null;
  notes: string | null;
  status: "active" | "archived";
  revision: number;
  job_count: number;
  last_work_date: string | null;
}

export async function listCustomers(
  ctx: Ctx,
  filters: { q?: string | null; status?: string | null } = {},
  tx: Db = db(),
): Promise<CustomerRow[]> {
  const pattern = likePattern(filters.q);
  const status = filters.status === "archived" ? "archived" : filters.status === "all" ? null : "active";
  return tx.many<CustomerRow>(sql`
    SELECT c.*, (SELECT count(*)::int FROM job j WHERE j.customer_id = c.id AND j.status = 'active') AS job_count,
           (SELECT max(r.service_date) FROM workslip w
              JOIN workslip_revision r ON r.workslip_id = w.id AND r.revision_no = w.current_revision_no
             WHERE w.company_id = c.company_id AND r.customer_id = c.id AND w.status <> 'rejected') AS last_work_date
    FROM customer c
    WHERE c.company_id = ${ctx.companyId}
      ${status ? sql`AND c.status = ${status}` : sql.empty}
      ${pattern ? sql`AND (c.name ILIKE ${pattern} OR c.legal_name ILIKE ${pattern} OR c.contact_name ILIKE ${pattern})` : sql.empty}
    ORDER BY c.name`);
}

export async function getCustomer(ctx: Ctx, id: string, tx: Db = db()): Promise<CustomerRow> {
  if (!isUuid(id)) throw notFound("Customer");
  const row = await tx.maybeOne<CustomerRow>(sql`
    SELECT c.*, 0 AS job_count, NULL AS last_work_date FROM customer c
    WHERE c.id = ${id} AND c.company_id = ${ctx.companyId}`);
  if (!row) throw notFound("Customer");
  return row;
}

export async function createCustomer(ctx: Ctx, input: Record<string, unknown>, requestKey?: string | null) {
  requirePermission(ctx, "directory.manage");
  const data = parseInput(customerSchema, input);
  return withTx((tx) =>
    onceForRequest(
      tx,
      { scope: ctx.companyId, operation: "customer.create", requestKey, body: data, actor: ctx.userId },
      async () => {
        const row = await tx.one<{ id: string }>(sql`
        INSERT INTO customer (company_id, name, legal_name, contact_name, email, phone, address_line1, address_line2,
                              city, province, postal_code, notes, created_by)
        VALUES (${ctx.companyId}, ${data.name}, ${data.legal_name}, ${data.contact_name}, ${data.email}, ${data.phone},
                ${data.address_line1}, ${data.address_line2}, ${data.city}, ${data.province}, ${data.postal_code},
                ${data.notes}, ${ctx.userId})
        RETURNING id`);
        await audit(tx, {
          companyId: ctx.companyId,
          actorUserId: ctx.userId,
          operation: "customer.create",
          entityType: "customer",
          entityId: row.id,
          revision: 1,
          details: { name: data.name },
        });
        return { id: row.id };
      },
    ),
  );
}

export async function updateCustomer(ctx: Ctx, id: string, input: Record<string, unknown>) {
  requirePermission(ctx, "directory.manage");
  const data = parseInput(customerSchema.extend({ revision: revisionField }), input);
  const { revision, ...fields } = data;
  return withTx((tx) => updateWithRevision(tx, ctx, "customer", id, revision, fields, "customer.update"));
}

// ---------------------------------------------------------------------------
// Drivers (independent contractors) and brokers
// ---------------------------------------------------------------------------
const driverSchema = z.object({
  legal_name: reqText("Enter the driver's legal name."),
  display_name: optText(120),
  business_name: optText(),
  ...address,
  payment_terms: optText(500),
  notes: optText(2000),
});

const brokerSchema = z.object({
  legal_name: reqText("Enter the broker's legal name."),
  display_name: optText(120),
  contact_name: optText(120),
  ...address,
  payment_terms: optText(500),
  notes: optText(2000),
});

export type PayeeType = "driver" | "broker";

export interface PayeeRow {
  id: string;
  legal_name: string;
  display_name: string;
  business_name?: string | null;
  contact_name?: string | null;
  email: string | null;
  phone: string | null;
  address_line1: string | null;
  address_line2: string | null;
  city: string | null;
  province: string | null;
  postal_code: string | null;
  payment_terms: string | null;
  notes: string | null;
  status: "active" | "archived";
  revision: number;
  tax_status: "registered" | "not_registered" | "unknown" | null;
  gst_hst_number: string | null;
  tax_verified_on: string | null;
  current_trucks: string | null;
  truck_count?: number;
}

export async function listPayees(
  ctx: Ctx,
  type: PayeeType,
  filters: { q?: string | null; status?: string | null } = {},
  tx: Db = db(),
): Promise<PayeeRow[]> {
  const table = sql.raw(type);
  const fk = sql.raw(type === "driver" ? "driver_id" : "broker_id");
  const pattern = likePattern(filters.q);
  const status = filters.status === "archived" ? "archived" : filters.status === "all" ? null : "active";
  const today = todayIn(ctx.timezone);
  return tx.many<PayeeRow>(sql`
    SELECT p.*, reg.status AS tax_status, reg.gst_hst_number, reg.verified_on AS tax_verified_on,
      (SELECT string_agg(DISTINCT un.unit_number, ', ' ORDER BY un.unit_number)
         FROM (SELECT a.truck_id FROM truck_assignment a WHERE a.${fk} = p.id AND a.valid_during @> now()
               ${type === "driver" ? sql`UNION SELECT x.truck_id FROM truck_day_driver x WHERE x.driver_id = p.id AND x.work_date = ${today}::date AND x.removed_at IS NULL` : sql.empty}) a
         JOIN truck_unit_number un ON un.truck_id = a.truck_id AND daterange(un.valid_from, un.valid_to) @> ${today}::date
        ) AS current_trucks
      ${type === "broker" ? sql`, (SELECT count(*)::int FROM truck t WHERE t.broker_id = p.id AND t.status = 'active') AS truck_count` : sql.empty}
    FROM ${table} p
    LEFT JOIN payee_tax_registration reg ON reg.${fk} = p.id
      AND daterange(reg.effective_from, reg.effective_to) @> ${today}::date
    WHERE p.company_id = ${ctx.companyId}
      ${status ? sql`AND p.status = ${status}` : sql.empty}
      ${pattern ? sql`AND (p.legal_name ILIKE ${pattern} OR p.display_name ILIKE ${pattern})` : sql.empty}
    ORDER BY p.display_name`);
}

export async function getPayee(ctx: Ctx, type: PayeeType, id: string, tx: Db = db()): Promise<PayeeRow> {
  const rows = await listPayees(ctx, type, { status: "all" }, tx);
  const row = isUuid(id) ? rows.find((r) => r.id === id) : undefined;
  if (!row) throw notFound(type === "driver" ? "Driver" : "Broker");
  return row;
}

export async function createPayee(
  ctx: Ctx,
  type: PayeeType,
  input: Record<string, unknown>,
  requestKey?: string | null,
) {
  requirePermission(ctx, "directory.manage");
  const data = type === "driver" ? parseInput(driverSchema, input) : parseInput(brokerSchema, input);
  const displayName = data.display_name || data.legal_name;
  return withTx((tx) =>
    onceForRequest(
      tx,
      { scope: ctx.companyId, operation: `${type}.create`, requestKey, body: data, actor: ctx.userId },
      async () => {
        const common = sql`${ctx.companyId}, ${data.legal_name}, ${displayName}, ${data.email}, ${data.phone},
        ${data.address_line1}, ${data.address_line2}, ${data.city}, ${data.province}, ${data.postal_code},
        ${data.payment_terms}, ${data.notes}, ${ctx.userId}`;
        const row =
          type === "driver"
            ? await tx.one<{ id: string }>(sql`
              INSERT INTO driver (company_id, legal_name, display_name, email, phone, address_line1, address_line2, city,
                                  province, postal_code, payment_terms, notes, created_by, business_name)
              VALUES (${common}, ${"business_name" in data ? data.business_name : null}) RETURNING id`)
            : await tx.one<{ id: string }>(sql`
              INSERT INTO broker (company_id, legal_name, display_name, email, phone, address_line1, address_line2, city,
                                  province, postal_code, payment_terms, notes, created_by, contact_name)
              VALUES (${common}, ${"contact_name" in data ? data.contact_name : null}) RETURNING id`);
        await audit(tx, {
          companyId: ctx.companyId,
          actorUserId: ctx.userId,
          operation: `${type}.create`,
          entityType: type,
          entityId: row.id,
          revision: 1,
          details: { legal_name: data.legal_name },
        });
        return { id: row.id };
      },
    ),
  );
}

export async function updatePayee(ctx: Ctx, type: PayeeType, id: string, input: Record<string, unknown>) {
  requirePermission(ctx, "directory.manage");
  const schema = (type === "driver" ? driverSchema : brokerSchema).extend({ revision: revisionField });
  const data = parseInput(schema, input) as Record<string, unknown> & {
    revision: number;
    legal_name: string;
    display_name: string | null;
  };
  const { revision, ...fields } = data;
  fields.display_name = data.display_name || data.legal_name;
  return withTx((tx) => updateWithRevision(tx, ctx, type, id, revision, fields, `${type}.update`));
}

/** Archive or reactivate a customer, driver or broker. History stays intact. */
export async function setDirectoryStatus(
  ctx: Ctx,
  table: "customer" | "driver" | "broker",
  id: string,
  input: { status: unknown; revision: unknown },
) {
  requirePermission(ctx, "directory.manage");
  const data = parseInput(
    z.object({ status: z.enum(["active", "archived"]), revision: revisionField }),
    input,
  );
  return withTx(async (tx) => {
    if (data.status === "archived" && table !== "customer") {
      const live = await tx.one<{ n: number }>(sql`
        SELECT count(*)::int AS n FROM truck_assignment
        WHERE company_id = ${ctx.companyId} AND ${sql.raw(table === "driver" ? "driver_id" : "broker_id")} = ${id}
          AND (upper(valid_during) IS NULL OR upper(valid_during) > now())`);
      if (live.n > 0) {
        throw validation(
          `This ${table} still has a current or future truck assignment. End it in the truck's Assignments tab first.`,
        );
      }
      if (table === "driver") {
        const days = await tx.one<{ n: number }>(sql`
          SELECT count(*)::int AS n FROM truck_day_driver
          WHERE company_id = ${ctx.companyId} AND driver_id = ${id} AND removed_at IS NULL
            AND work_date >= ${todayIn(ctx.timezone)}::date`);
        if (days.n > 0) {
          throw validation(
            `This driver is still set on a truck for ${days.n} day${days.n === 1 ? "" : "s"} from today. Remove them in the truck's Drivers tab first.`,
          );
        }
      }
    }
    await updateWithRevision(
      tx,
      ctx,
      table,
      id,
      data.revision,
      { status: data.status },
      `${table}.${data.status === "archived" ? "archive" : "reactivate"}`,
    );
  });
}

// ---------------------------------------------------------------------------
// Contractor GST/HST registration records (T01)
// ---------------------------------------------------------------------------
export interface TaxRegistrationRow {
  id: string;
  status: "registered" | "not_registered" | "unknown";
  gst_hst_number: string | null;
  effective_from: string;
  effective_to: string | null;
  verified_on: string | null;
  transaction_date_checked: string | null;
  verification_method: string | null;
  evidence_note: string | null;
  created_by_name: string | null;
  created_at: string;
}

export async function listTaxRegistrations(ctx: Ctx, type: PayeeType, payeeId: string, tx: Db = db()) {
  if (!isUuid(payeeId)) return [];
  const fk = sql.raw(type === "driver" ? "driver_id" : "broker_id");
  return tx.many<TaxRegistrationRow>(sql`
    SELECT r.id, r.status, r.gst_hst_number, r.effective_from, r.effective_to, r.verified_on,
           r.transaction_date_checked, r.verification_method, r.evidence_note, u.name AS created_by_name, r.created_at
    FROM payee_tax_registration r LEFT JOIN auth_user u ON u.id = r.created_by
    WHERE r.company_id = ${ctx.companyId} AND r.${fk} = ${payeeId}
    ORDER BY r.effective_from DESC`);
}

const taxRegSchema = z.object({
  status: enumField(["registered", "not_registered", "unknown"] as const, "Choose the registration status."),
  gst_hst_number: z.preprocess(
    (v) => (typeof v === "string" && v.trim() ? v.replace(/\s+/g, "").toUpperCase() : null),
    z.string().nullable(),
  ),
  effective_from: reqDate("Enter the date this status applies from."),
  verified_on: optDate,
  transaction_date_checked: optDate,
  verification_method: optText(200),
  evidence_note: optText(1000),
});

/**
 * Adds a dated registration record. An open-ended earlier record is ended the day the new one
 * starts, so history is never overwritten.
 */
export async function addTaxRegistration(
  ctx: Ctx,
  type: PayeeType,
  payeeId: string,
  input: Record<string, unknown>,
  requestKey?: string | null,
) {
  requirePermission(ctx, "tax.configure");
  const data = parseInput(taxRegSchema, input);
  if (data.status === "registered" && !data.gst_hst_number) {
    throw validation("Enter the GST/HST number for a registered supplier.", {
      gst_hst_number: "Enter the GST/HST number for a registered supplier.",
    });
  }
  if (data.status !== "registered") data.gst_hst_number = null;
  return withTx(async (tx) => {
    await lockRow(tx, type, ctx, payeeId);
    return onceForRequest(
      tx,
      {
        scope: ctx.companyId,
        operation: "tax_registration.add",
        requestKey,
        body: { type, payeeId, ...data },
        actor: ctx.userId,
      },
      async () => {
        const fk = sql.raw(type === "driver" ? "driver_id" : "broker_id");
        await tx.exec(sql`
          UPDATE payee_tax_registration SET effective_to = ${data.effective_from}
          WHERE company_id = ${ctx.companyId} AND ${fk} = ${payeeId}
            AND effective_to IS NULL AND effective_from < ${data.effective_from}`);
        const row = await tx.one<{ id: string }>(sql`
          INSERT INTO payee_tax_registration (company_id, payee_type, ${fk}, status, gst_hst_number, effective_from,
            verified_on, transaction_date_checked, verification_method, evidence_note, created_by)
          VALUES (${ctx.companyId}, ${type}, ${payeeId}, ${data.status}, ${data.gst_hst_number}, ${data.effective_from},
            ${data.verified_on}, ${data.transaction_date_checked}, ${data.verification_method}, ${data.evidence_note}, ${ctx.userId})
          RETURNING id`);
        await audit(tx, {
          companyId: ctx.companyId,
          actorUserId: ctx.userId,
          operation: "tax_registration.add",
          entityType: type,
          entityId: payeeId,
          details: {
            status: data.status,
            gst_hst_number: data.gst_hst_number,
            effective_from: data.effective_from,
            verified_on: data.verified_on,
          },
        });
        // Fully paid tickets held for an unknown registration can now go on a bill.
        const r = await recheckPayee(tx, ctx, payeeId, "GST/HST registration recorded");
        return { id: row.id, drafted: r.drafted.length };
      },
    );
  });
}
