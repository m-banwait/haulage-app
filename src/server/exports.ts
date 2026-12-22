import { z } from "zod";
import { db, sql, withTx, type Db } from "@/lib/db";
import { audit } from "./audit";
import { can, requirePermission, type Ctx } from "./context";
import { forbidden } from "./errors";
import { parseInput } from "./validation";

/**
 * Downloads (v1.0 · Settings → Exports). A financial export follows the same permission as its
 * screen, and, when the company limits exports to Administrators, also needs that role.
 */

export type ExportPolicy = "viewers" | "administrators";

export const EXPORT_POLICY_LABEL: Record<ExportPolicy, string> = {
  viewers: "Anyone who can see a report can download it",
  administrators: "Only Administrators download financial files",
};

export async function exportPolicy(companyId: string, tx: Db = db()): Promise<ExportPolicy> {
  const row = await tx.maybeOne<{ export_policy: ExportPolicy }>(
    sql`SELECT export_policy FROM company WHERE id = ${companyId}`,
  );
  return row?.export_policy ?? "viewers";
}

export async function setExportPolicy(ctx: Ctx, input: Record<string, unknown>) {
  requirePermission(ctx, "company.configure");
  const data = parseInput(
    z.object({ export_policy: z.enum(["viewers", "administrators"], { error: "Choose who may download." }) }),
    input,
  );
  return withTx(async (tx) => {
    const before = await exportPolicy(ctx.companyId, tx);
    if (before === data.export_policy) return;
    await tx.exec(sql`UPDATE company SET export_policy = ${data.export_policy} WHERE id = ${ctx.companyId}`);
    await audit(tx, {
      companyId: ctx.companyId,
      actorUserId: ctx.userId,
      operation: "company.export_policy",
      entityType: "company",
      entityId: ctx.companyId,
      details: { from: before, to: data.export_policy },
    });
  });
}

/** True when this person may download financial files (CSV, PDF packages) in this company. */
export async function canExportFinancial(ctx: Ctx, tx: Db = db()): Promise<boolean> {
  if (can(ctx, "company.configure")) return true;
  return (await exportPolicy(ctx.companyId, tx)) === "viewers";
}

export async function requireFinancialExport(ctx: Ctx, tx: Db = db()): Promise<void> {
  if (!(await canExportFinancial(ctx, tx))) {
    throw forbidden(
      "In this company only Administrators can download financial files. An Administrator can change this in Settings → Exports.",
    );
  }
}

/** One CSV cell, safe for spreadsheets (formula injection guard; plain numbers stay numbers). */
export function csvCell(v: string | number | null | undefined): string {
  let s = v === null || v === undefined ? "" : String(v);
  if (/^[=+\-@\t\r]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export const csvMoney = (cents: number | null | undefined) =>
  cents === null || cents === undefined ? "" : (cents / 100).toFixed(2);

export function csvText(rows: Array<Array<string | number | null | undefined>>): string {
  return "\ufeff" + rows.map((r) => r.map(csvCell).join(",")).join("\r\n") + "\r\n";
}

export function csvResponse(body: string, filename: string): Response {
  return new Response(body, {
    headers: {
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": `attachment; filename="${filename.replace(/[^\w.-]+/g, "-")}"`,
      "cache-control": "private, no-store",
      "x-content-type-options": "nosniff",
    },
  });
}
