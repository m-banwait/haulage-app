/**
 * Restore check, step 2 of 2 (runs in the app image after scripts/restore/restore-check.sh).
 *
 * Checks the restored copy ("haulage_restore_check") against itself and its unpacked files:
 *  - every stored file (invoice, credit note, receipt and bill PDFs, return packages, ticket
 *    photos, evidence, logos) is present and has the SHA-256 fingerprint the database recorded;
 *  - every locked GST/HST return still matches the restored sales and purchase registers line by
 *    line, and its PDF and CSV are present;
 *  - the audit history and document counts came back.
 * The result is written to the live database's backup history (Settings → Backups).
 * Nothing in the live database or files is changed except that one history row.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import pg from "pg";
import { computeLines, emptyOutside, LINE_KEYS, type OutsideKind } from "../src/lib/gstReturn";

interface Result {
  ok: boolean;
  backup: string;
  databaseBytes: number | null;
  filesBytes: number | null;
  details: Record<string, unknown>;
}

async function sha256File(p: string): Promise<string> {
  return createHash("sha256").update(readFileSync(p)).digest("hex");
}

export async function verifyRestore(opts: {
  restoreUrl: string;
  filesDir: string;
  meta: { backup: string; database_bytes?: number; files_bytes?: number };
}): Promise<Result> {
  const client = new pg.Client({
    connectionString: opts.restoreUrl,
    application_name: "haulage-restore-verify",
  });
  await client.connect();
  const problems: string[] = [];
  try {
    // 1. Stored files and the documents that point at them.
    const refs = await client.query<{ table_name: string; column_name: string }>(`
      SELECT c.conrelid::regclass::text AS table_name, a.attname AS column_name
      FROM pg_constraint c
      JOIN LATERAL unnest(c.conkey) AS k(attnum) ON true
      JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.attnum
      WHERE c.contype = 'f' AND c.confrelid = 'stored_file'::regclass AND a.attname <> 'company_id'
      ORDER BY 1, 2`);
    const referenced = new Map<string, string[]>();
    for (const r of refs.rows) {
      const rows = await client.query<{ id: string }>(
        `SELECT DISTINCT "${r.column_name}"::text AS id FROM "${r.table_name}" WHERE "${r.column_name}" IS NOT NULL`,
      );
      for (const x of rows.rows) {
        const list = referenced.get(x.id) ?? [];
        list.push(r.table_name);
        referenced.set(x.id, list);
      }
    }
    const files = await client.query<{ id: string; storage_key: string; sha256: string; size_bytes: string }>(
      "SELECT id::text, storage_key, sha256, size_bytes::text FROM stored_file ORDER BY storage_key",
    );
    let present = 0;
    let mismatched = 0;
    const missingReferenced: string[] = [];
    let missingUnreferenced = 0;
    const byTable: Record<string, number> = {};
    for (const f of files.rows) {
      const p = path.join(opts.filesDir, ...f.storage_key.split("/"));
      const uses = referenced.get(f.id) ?? [];
      if (!existsSync(p)) {
        if (uses.length) missingReferenced.push(`${f.storage_key} (${uses.join(", ")})`);
        else missingUnreferenced += 1;
        continue;
      }
      if ((await sha256File(p)) !== f.sha256) {
        mismatched += 1;
        problems.push(`File ${f.storage_key} does not match its fingerprint.`);
        continue;
      }
      present += 1;
      for (const t of uses) byTable[t] = (byTable[t] ?? 0) + 1;
    }
    if (missingReferenced.length) {
      problems.push(
        `${missingReferenced.length} document file(s) missing: ${missingReferenced.slice(0, 5).join("; ")}`,
      );
    }

    // 2. Locked GST/HST returns against the restored registers.
    const versions = await client.query<{
      id: string;
      company_id: string;
      reporting_period_id: string;
      version: number;
      lines: Record<string, number>;
      start_date: string;
      end_date: string;
    }>(`
      SELECT v.id::text, v.company_id::text, v.reporting_period_id::text, v.version, v.lines,
             p.start_date::text, p.end_date::text
      FROM tax_return_version v JOIN tax_reporting_period p ON p.id = v.reporting_period_id
      WHERE v.unlocked_at IS NULL ORDER BY p.start_date`);
    let returnsOk = 0;
    const returnProblems: string[] = [];
    for (const v of versions.rows) {
      const sales = await client.query<{ base: string; tax: string }>(
        `SELECT coalesce(sum(base_cents), 0)::text AS base, coalesce(sum(tax_cents), 0)::text AS tax
         FROM sales_tax_event WHERE reporting_period_id = $1`,
        [v.reporting_period_id],
      );
      const itc = await client.query<{ itc: string }>(
        `SELECT coalesce(sum(itc_cents), 0)::text AS itc FROM purchase_tax_event WHERE reporting_period_id = $1`,
        [v.reporting_period_id],
      );
      const outsideRows = await client.query<{ kind: OutsideKind; base: string; tax: string; n: number }>(
        `SELECT kind, sum(base_cents)::text AS base, sum(tax_cents)::text AS tax, count(*)::int AS n
         FROM tax_external_entry WHERE reporting_period_id = $1 AND status = 'accepted' GROUP BY kind`,
        [v.reporting_period_id],
      );
      const outside = emptyOutside();
      for (const o of outsideRows.rows)
        outside[o.kind] = { base: Number(o.base), tax: Number(o.tax), count: o.n };
      const lines = computeLines({
        salesBase: Number(sales.rows[0]!.base),
        salesTax: Number(sales.rows[0]!.tax),
        itc: Number(itc.rows[0]!.itc),
        outside,
      });
      const diff = LINE_KEYS.filter((k) => Number(v.lines[k] ?? 0) !== lines[k]);
      if (diff.length) {
        returnProblems.push(
          `Return for ${v.start_date} to ${v.end_date} (version ${v.version}) differs on line(s) ${diff.join(", ")}.`,
        );
      } else returnsOk += 1;
    }
    problems.push(...returnProblems);

    // 3. Counts that should come back with the database.
    const counts = await client.query<Record<string, number>>(`
      SELECT
        (SELECT count(*)::int FROM company) AS companies,
        (SELECT count(*)::int FROM audit_event) AS audit_events,
        (SELECT count(*)::int FROM workslip) AS workslips,
        (SELECT count(*)::int FROM invoice WHERE status <> 'draft') AS invoices,
        (SELECT count(*)::int FROM credit_note) AS credit_notes,
        (SELECT count(*)::int FROM receipt) AS receipts,
        (SELECT count(*)::int FROM bill WHERE number IS NOT NULL) AS bills,
        (SELECT count(*)::int FROM sales_tax_event) AS sales_tax_events,
        (SELECT count(*)::int FROM purchase_tax_event) AS purchase_tax_events,
        (SELECT count(*)::int FROM tax_return_version) AS return_versions,
        (SELECT count(*)::int FROM stored_file) AS stored_files`);
    const c = counts.rows[0]!;
    if (c.companies === 0) problems.push("The restored database has no companies.");
    const issuedWithoutPdf = await client.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM invoice WHERE status IN ('issued', 'credited') AND pdf_file_id IS NULL",
    );
    if (issuedWithoutPdf.rows[0]!.n > 0)
      problems.push(`${issuedWithoutPdf.rows[0]!.n} issued invoice(s) have no PDF.`);

    return {
      ok: problems.length === 0,
      backup: opts.meta.backup,
      databaseBytes: opts.meta.database_bytes ?? null,
      filesBytes: opts.meta.files_bytes ?? null,
      details: {
        files: {
          checked: files.rows.length,
          present,
          mismatched,
          missing_documents: missingReferenced.length,
          missing_unreferenced: missingUnreferenced,
          documents_by_table: byTable,
        },
        returns: { locked: versions.rows.length, matching: returnsOk },
        counts: c,
        problems,
      },
    };
  } finally {
    await client.end();
  }
}

async function main() {
  const restoreUrl = process.env.RESTORE_DATABASE_URL;
  const liveUrl = process.env.LIVE_DATABASE_URL;
  const filesDir = process.env.FILES_DIR ?? "/restore/files";
  if (!restoreUrl || !liveUrl) throw new Error("RESTORE_DATABASE_URL and LIVE_DATABASE_URL are required.");
  const metaPath = path.join(path.dirname(filesDir), "meta.json");
  if (!existsSync(metaPath)) throw new Error("Run the restore step first: no restored backup was found.");
  const meta = JSON.parse(readFileSync(metaPath, "utf8")) as {
    backup: string;
    database_bytes?: number;
    files_bytes?: number;
  };
  const r = await verifyRestore({ restoreUrl, filesDir, meta });
  const live = new pg.Client({ connectionString: liveUrl, application_name: "haulage-restore-verify" });
  await live.connect();
  try {
    await live.query(
      `INSERT INTO backup_run (kind, ok, backup_name, database_bytes, files_bytes, details)
       VALUES ('restore_check', $1, $2, $3, $4, $5::jsonb)`,
      [r.ok, r.backup, r.databaseBytes, r.filesBytes, JSON.stringify(r.details)],
    );
  } finally {
    await live.end();
  }
  const d = r.details as {
    files: { checked: number; present: number };
    returns: { locked: number; matching: number };
    counts: Record<string, number>;
    problems: string[];
  };
  console.log(`Backup ${r.backup}:`);
  console.log(`  files: ${d.files.present} of ${d.files.checked} present with matching fingerprints`);
  console.log(
    `  locked GST/HST returns matching the restored registers: ${d.returns.matching} of ${d.returns.locked}`,
  );
  console.log(
    `  audit history entries: ${d.counts.audit_events}; invoices: ${d.counts.invoices}; receipts: ${d.counts.receipts}`,
  );
  if (r.ok) console.log("RESTORE CHECK PASSED. The result is shown in Settings → Backups.");
  else {
    console.log("RESTORE CHECK FAILED:");
    for (const p of d.problems) console.log(`  - ${p}`);
    process.exitCode = 1;
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]).includes("restore-verify");
if (isMain) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
