import { createHash } from "node:crypto";
import { todayIn } from "@/lib/dates";
import { sql, withTx, type Db } from "@/lib/db";
import { audit } from "@/server/audit";
import { requirePermission, type Ctx } from "@/server/context";
import { csvText } from "@/server/exports";
import { zip, type ZipEntry } from "@/server/zip";

/**
 * L04 · A dated export of everything this company keeps: one CSV per table (every table with a
 * company column), read in one consistent snapshot, plus a manifest with row counts and SHA-256
 * fingerprints. Sign-ins, sessions and request logs are left out. Stored PDFs and attachments are
 * in the backup, not here; their fingerprints are in stored_file.csv.
 */

// company_secret: encrypted API keys never leave the app, not even encrypted.
const SKIP = /^(request_log|session|account|verification|auth_|company_secret)/;

function cell(v: unknown): string | number | null {
  if (v === null || v === undefined) return null;
  if (v instanceof Date) return v.toISOString();
  if (Buffer.isBuffer(v)) return `base64:${v.toString("base64")}`;
  if (typeof v === "object") return JSON.stringify(v);
  if (typeof v === "boolean") return v ? "true" : "false";
  return v as string | number;
}

export async function companyDataExport(
  ctx: Ctx,
): Promise<{ fileName: string; data: Buffer; tables: number; rows: number }> {
  requirePermission(ctx, "company.configure");
  const today = todayIn(ctx.timezone);
  const result = await withTx(async (tx: Db) => {
    // One snapshot for every table, so the files agree with each other.
    await tx.exec(sql`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY`);
    const tables = await tx.many<{ table_name: string; has_id: boolean }>(sql`
      SELECT c.table_name, EXISTS (
               SELECT 1 FROM information_schema.columns x
               WHERE x.table_schema = 'public' AND x.table_name = c.table_name AND x.column_name = 'id') AS has_id
      FROM information_schema.columns c
      JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name
      WHERE c.table_schema = 'public' AND c.column_name = 'company_id' AND t.table_type = 'BASE TABLE'
      ORDER BY c.table_name`);
    const entries: ZipEntry[] = [];
    const manifest: Array<{ file: string; rows: number; sha256: string }> = [];
    const add = (name: string, rows: Array<Record<string, unknown>>) => {
      const cols = rows.length ? Object.keys(rows[0]!) : [];
      const body = Buffer.from(csvText([cols, ...rows.map((r) => cols.map((c) => cell(r[c])))]), "utf8");
      entries.push({ name, data: body });
      manifest.push({
        file: name,
        rows: rows.length,
        sha256: createHash("sha256").update(body).digest("hex"),
      });
    };
    add(
      "company.csv",
      await tx.many<Record<string, unknown>>(sql`SELECT * FROM company WHERE id = ${ctx.companyId}`),
    );
    add(
      "people.csv",
      await tx.many<Record<string, unknown>>(sql`
        SELECT m.id AS membership_id, u.name, u.email, m.status,
               coalesce(array_agg(r.role ORDER BY r.role) FILTER (WHERE r.role IS NOT NULL), '{}') AS roles
        FROM membership m JOIN auth_user u ON u.id = m.user_id LEFT JOIN membership_role r ON r.membership_id = m.id
        WHERE m.company_id = ${ctx.companyId} GROUP BY m.id, u.name, u.email ORDER BY u.name`),
    );
    for (const t of tables) {
      if (SKIP.test(t.table_name)) continue;
      const name = sql.raw(`"${t.table_name.replace(/"/g, "")}"`);
      const rows = await tx.many<Record<string, unknown>>(
        sql`SELECT * FROM ${name} WHERE company_id = ${ctx.companyId} ${t.has_id ? sql`ORDER BY id` : sql.empty}`,
      );
      add(`tables/${t.table_name}.csv`, rows);
    }
    const info = {
      company: ctx.companyName,
      exported_on: today,
      exported_at: new Date().toISOString(),
      exported_by: ctx.userName,
      note: "One CSV per table, read in one consistent snapshot. PDFs and attachments are in the backup; their SHA-256 fingerprints are in tables/stored_file.csv.",
      files: manifest,
    };
    entries.unshift({ name: "manifest.json", data: Buffer.from(JSON.stringify(info, null, 2), "utf8") });
    return {
      fileName: `company-data-${today}.zip`,
      data: zip(entries),
      tables: manifest.length,
      rows: manifest.reduce((s, m) => s + m.rows, 0),
    };
  });
  await withTx((tx) =>
    audit(tx, {
      companyId: ctx.companyId,
      actorUserId: ctx.userId,
      operation: "company.data_export",
      entityType: "company",
      entityId: ctx.companyId,
      details: { exported_on: today, files: result.tables, rows: result.rows },
    }),
  );
  return result;
}
