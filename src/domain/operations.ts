import { z } from "zod";
import { db, sql, withTx, type Db } from "@/lib/db";
import { audit } from "@/server/audit";
import { requirePermission, type Ctx } from "@/server/context";
import { notFound } from "@/server/errors";
import { onceForRequest } from "@/server/idempotency";
import { optDate, optText, optUuid, parseInput, reqText, reqUuid, revisionField } from "@/server/validation";
import { isUuid, updateWithRevision } from "./common";

/** Sites, jobs (projects), materials and units used on workslips (F02). */

export interface SiteRow {
  id: string;
  name: string;
  address: string | null;
  /** Province code, or XX for outside Canada. Decides the place of supply for GST/HST. */
  province: string;
  notes: string | null;
  status: "active" | "archived";
  revision: number;
}

/** Provinces and territories for sites; XX means outside Canada. */
export const SITE_PROVINCES = [
  { value: "ON", label: "Ontario" },
  { value: "QC", label: "Quebec" },
  { value: "MB", label: "Manitoba" },
  { value: "AB", label: "Alberta" },
  { value: "BC", label: "British Columbia" },
  { value: "NB", label: "New Brunswick" },
  { value: "NL", label: "Newfoundland and Labrador" },
  { value: "NS", label: "Nova Scotia" },
  { value: "NT", label: "Northwest Territories" },
  { value: "NU", label: "Nunavut" },
  { value: "PE", label: "Prince Edward Island" },
  { value: "SK", label: "Saskatchewan" },
  { value: "YT", label: "Yukon" },
  { value: "XX", label: "Outside Canada" },
] as const;

export interface JobRow {
  id: string;
  customer_id: string;
  customer_name: string;
  code: string | null;
  name: string;
  description: string | null;
  pickup_site_id: string | null;
  dropoff_site_id: string | null;
  pickup_site_name: string | null;
  dropoff_site_name: string | null;
  start_date: string | null;
  end_date: string | null;
  status: "active" | "archived";
  revision: number;
}

export interface MaterialRow {
  id: string;
  name: string;
  code: string | null;
  status: "active" | "archived";
}

export interface UnitRow {
  id: string;
  code: string;
  label: string;
  kind: "time" | "weight" | "count";
  to_base: string;
  status: "active" | "archived";
}

export async function listSites(ctx: Ctx, includeArchived = false, tx: Db = db()) {
  return tx.many<SiteRow>(sql`
    SELECT id, name, address, province, notes, status, revision FROM site
    WHERE company_id = ${ctx.companyId} ${includeArchived ? sql.empty : sql`AND status = 'active'`}
    ORDER BY status, name`);
}

export async function listJobs(
  ctx: Ctx,
  opts: { includeArchived?: boolean; customerId?: string | null } = {},
  tx: Db = db(),
) {
  return tx.many<JobRow>(sql`
    SELECT j.id, j.customer_id, c.name AS customer_name, j.code, j.name, j.description, j.pickup_site_id,
           j.dropoff_site_id, ps.name AS pickup_site_name, ds.name AS dropoff_site_name, j.start_date, j.end_date,
           j.status, j.revision
    FROM job j JOIN customer c ON c.id = j.customer_id
    LEFT JOIN site ps ON ps.id = j.pickup_site_id LEFT JOIN site ds ON ds.id = j.dropoff_site_id
    WHERE j.company_id = ${ctx.companyId}
      ${opts.includeArchived ? sql.empty : sql`AND j.status = 'active'`}
      ${opts.customerId && isUuid(opts.customerId) ? sql`AND j.customer_id = ${opts.customerId}` : sql.empty}
    ORDER BY j.status, c.name, j.name`);
}

export async function listMaterials(ctx: Ctx, includeArchived = false, tx: Db = db()) {
  return tx.many<MaterialRow>(sql`
    SELECT id, name, code, status FROM material
    WHERE company_id = ${ctx.companyId} ${includeArchived ? sql.empty : sql`AND status = 'active'`}
    ORDER BY status, name`);
}

export async function listUnits(ctx: Ctx, includeArchived = false, tx: Db = db()) {
  return tx.many<UnitRow>(sql`
    SELECT id, code, label, kind, to_base, status FROM unit_of_measure
    WHERE company_id = ${ctx.companyId} ${includeArchived ? sql.empty : sql`AND status = 'active'`}
    ORDER BY CASE kind WHEN 'time' THEN 1 WHEN 'weight' THEN 2 ELSE 3 END, to_base DESC, code`);
}

const siteSchema = z.object({
  name: reqText("Enter the site name."),
  address: optText(300),
  province: z.preprocess(
    (v) => (v === undefined || v === null || v === "" ? "ON" : v),
    z.enum(SITE_PROVINCES.map((p) => p.value) as [string, ...string[]], { error: "Choose the province." }),
  ),
  notes: optText(1000),
});

export async function createSite(ctx: Ctx, input: Record<string, unknown>, requestKey?: string | null) {
  requirePermission(ctx, "directory.manage");
  const data = parseInput(siteSchema, input);
  return withTx((tx) =>
    onceForRequest(
      tx,
      { scope: ctx.companyId, operation: "site.create", requestKey, body: data, actor: ctx.userId },
      async () => {
        const row = await tx.one<{ id: string }>(sql`
        INSERT INTO site (company_id, name, address, province, notes, created_by)
        VALUES (${ctx.companyId}, ${data.name}, ${data.address}, ${data.province}, ${data.notes}, ${ctx.userId}) RETURNING id`);
        await audit(tx, {
          companyId: ctx.companyId,
          actorUserId: ctx.userId,
          operation: "site.create",
          entityType: "site",
          entityId: row.id,
          revision: 1,
          details: data,
        });
        return { id: row.id };
      },
    ),
  );
}

export async function updateSite(ctx: Ctx, id: string, input: Record<string, unknown>) {
  requirePermission(ctx, "directory.manage");
  const data = parseInput(
    siteSchema.extend({ status: z.enum(["active", "archived"]), revision: revisionField }),
    input,
  );
  const { revision, ...fields } = data;
  return withTx((tx) => updateWithRevision(tx, ctx, "site", id, revision, fields, "site.update"));
}

const jobSchema = z.object({
  customer_id: reqUuid("Choose the customer."),
  code: optText(40),
  name: reqText("Enter the job name."),
  description: optText(1000),
  pickup_site_id: optUuid,
  dropoff_site_id: optUuid,
  start_date: optDate,
  end_date: optDate,
});

export async function createJob(ctx: Ctx, input: Record<string, unknown>, requestKey?: string | null) {
  requirePermission(ctx, "directory.manage");
  const data = parseInput(jobSchema, input);
  return withTx((tx) =>
    onceForRequest(
      tx,
      { scope: ctx.companyId, operation: "job.create", requestKey, body: data, actor: ctx.userId },
      async () => {
        const row = await tx.one<{ id: string }>(sql`
        INSERT INTO job (company_id, customer_id, code, name, description, pickup_site_id, dropoff_site_id, start_date, end_date, created_by)
        VALUES (${ctx.companyId}, ${data.customer_id}, ${data.code}, ${data.name}, ${data.description},
                ${data.pickup_site_id}, ${data.dropoff_site_id}, ${data.start_date}, ${data.end_date}, ${ctx.userId})
        RETURNING id`);
        await audit(tx, {
          companyId: ctx.companyId,
          actorUserId: ctx.userId,
          operation: "job.create",
          entityType: "job",
          entityId: row.id,
          revision: 1,
          details: data,
        });
        return { id: row.id };
      },
    ),
  );
}

export async function updateJob(ctx: Ctx, id: string, input: Record<string, unknown>) {
  requirePermission(ctx, "directory.manage");
  const data = parseInput(
    jobSchema.extend({ status: z.enum(["active", "archived"]), revision: revisionField }),
    input,
  );
  const { revision, ...fields } = data;
  return withTx((tx) => updateWithRevision(tx, ctx, "job", id, revision, fields, "job.update"));
}

export async function getJob(ctx: Ctx, id: string, tx: Db = db()): Promise<JobRow> {
  const rows = await listJobs(ctx, { includeArchived: true }, tx);
  const row = rows.find((r) => r.id === id);
  if (!row) throw notFound("Job");
  return row;
}

const materialSchema = z.object({ name: reqText("Enter the material name."), code: optText(40) });

export async function createMaterial(ctx: Ctx, input: Record<string, unknown>, requestKey?: string | null) {
  requirePermission(ctx, "directory.manage");
  const data = parseInput(materialSchema, input);
  return withTx((tx) =>
    onceForRequest(
      tx,
      { scope: ctx.companyId, operation: "material.create", requestKey, body: data, actor: ctx.userId },
      async () => {
        const row = await tx.one<{ id: string }>(sql`
        INSERT INTO material (company_id, name, code, created_by) VALUES (${ctx.companyId}, ${data.name}, ${data.code}, ${ctx.userId})
        RETURNING id`);
        await audit(tx, {
          companyId: ctx.companyId,
          actorUserId: ctx.userId,
          operation: "material.create",
          entityType: "material",
          entityId: row.id,
          details: data,
        });
        return { id: row.id };
      },
    ),
  );
}

/** Archive/reactivate a material or unit (these lists have no other editable fields in v0.1). */
export async function setListItemStatus(
  ctx: Ctx,
  table: "material" | "unit_of_measure",
  id: string,
  status: "active" | "archived",
) {
  requirePermission(ctx, "directory.manage");
  if (!isUuid(id)) throw notFound("Item");
  return withTx(async (tx) => {
    const n = await tx.exec(sql`
      UPDATE ${sql.raw(table)} SET status = ${status} WHERE id = ${id} AND company_id = ${ctx.companyId}`);
    if (n === 0) throw notFound("Item");
    await audit(tx, {
      companyId: ctx.companyId,
      actorUserId: ctx.userId,
      operation: `${table}.${status}`,
      entityType: table,
      entityId: id,
    });
  });
}

const unitSchema = z.object({
  code: z.preprocess(
    (v) => (typeof v === "string" ? v.trim() : v),
    z
      .string()
      .min(1, "Enter a short code, for example yd3.")
      .max(12, "Use at most 12 characters.")
      .regex(/^[A-Za-z0-9.\-/³]+$/, "Use letters, digits, dots, dashes or slashes."),
  ),
  label: reqText("Enter the unit name.", 60),
  kind: z.enum(["time", "weight", "count"], { error: "Choose what the unit measures." }),
  to_base: z.preprocess(
    (v) => (typeof v === "string" ? v.trim().replace(/,/g, "") : v),
    z
      .string()
      .regex(/^\d{1,9}(\.\d{1,10})?$/, "Enter a positive number such as 0.90718474.")
      .refine((s) => Number(s) > 0, "Must be more than zero."),
  ),
});

/** Adds a unit of measure. Each unit converts to hours, metric tonnes or loads; the factor is never guessed. */
export async function createUnit(ctx: Ctx, input: Record<string, unknown>, requestKey?: string | null) {
  requirePermission(ctx, "directory.manage");
  const data = parseInput(unitSchema, input);
  return withTx((tx) =>
    onceForRequest(
      tx,
      { scope: ctx.companyId, operation: "unit.create", requestKey, body: data, actor: ctx.userId },
      async () => {
        const row = await tx.one<{ id: string }>(sql`
        INSERT INTO unit_of_measure (company_id, code, label, kind, to_base)
        VALUES (${ctx.companyId}, ${data.code}, ${data.label}, ${data.kind}, ${data.to_base}) RETURNING id`);
        await audit(tx, {
          companyId: ctx.companyId,
          actorUserId: ctx.userId,
          operation: "unit.create",
          entityType: "unit_of_measure",
          entityId: row.id,
          details: data,
        });
        return { id: row.id };
      },
    ),
  );
}
