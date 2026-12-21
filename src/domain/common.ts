import { sql, type Db } from "@/lib/db";
import { audit, diff } from "@/server/audit";
import type { Ctx } from "@/server/context";
import { conflict, notFound } from "@/server/errors";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(v: unknown): v is string {
  return typeof v === "string" && UUID_RE.test(v);
}

/** Tables with (id, company_id, revision) that the office edits directly. Names are fixed in code. */
export type EditableTable = "customer" | "driver" | "broker" | "site" | "job" | "truck";

const LABELS: Record<EditableTable, string> = {
  customer: "Customer",
  driver: "Driver",
  broker: "Broker",
  site: "Site",
  job: "Job",
  truck: "Truck",
};

export async function lockRow<T extends { revision: number }>(
  tx: Db,
  table: EditableTable,
  ctx: Ctx,
  id: string,
): Promise<T> {
  if (!isUuid(id)) throw notFound(LABELS[table]);
  const row = await tx.maybeOne<T>(
    sql`SELECT * FROM ${sql.raw(table)} WHERE id = ${id} AND company_id = ${ctx.companyId} FOR UPDATE`,
  );
  if (!row) throw notFound(LABELS[table]);
  return row;
}

/**
 * Updates the given columns with an optimistic revision check and writes the change history.
 * Column names come from validated schemas in code, never from user input.
 */
export async function updateWithRevision(
  tx: Db,
  ctx: Ctx,
  table: EditableTable,
  id: string,
  expectedRevision: number,
  fields: Record<string, unknown>,
  operation: string,
): Promise<number> {
  const before = await lockRow<Record<string, unknown> & { revision: number }>(tx, table, ctx, id);
  if (before.revision !== expectedRevision) {
    throw conflict(
      `Someone else changed this ${LABELS[table].toLowerCase()} after you opened it. Reload to see the latest version.`,
    );
  }
  const changes = diff(before, fields);
  if (Object.keys(changes).length === 0) return before.revision;
  const sets = Object.entries(fields).map(([col, value]) => sql`${sql.raw(col)} = ${value}`);
  const hasUpdatedAt = "updated_at" in before;
  await tx.exec(sql`
    UPDATE ${sql.raw(table)} SET ${sql.join(sets)}, revision = revision + 1
      ${hasUpdatedAt ? sql`, updated_at = now()` : sql.empty}
    WHERE id = ${id} AND company_id = ${ctx.companyId}`);
  await audit(tx, {
    companyId: ctx.companyId,
    actorUserId: ctx.userId,
    operation,
    entityType: table,
    entityId: id,
    revision: before.revision + 1,
    details: changes,
  });
  return before.revision + 1;
}

/** Turns a free-text search into a safe ILIKE pattern. */
export function likePattern(q: string | null | undefined): string | null {
  const t = (q ?? "").trim();
  if (!t) return null;
  return `%${t.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
}
