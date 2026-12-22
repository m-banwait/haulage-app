import { createHash } from "node:crypto";
import { formatDate, formatDateTime } from "@/lib/dates";
import { db, sql, type Db } from "@/lib/db";
import { LINE_KEYS, LINE_LABEL, OUTSIDE_KIND } from "@/lib/gstReturn";
import { formatCents } from "@/lib/money";
import type { Ctx } from "@/server/context";
import { notFound, validation } from "@/server/errors";
import { readStoredFile } from "@/server/storage";
import { dollars, renderReturnSummaryPdf } from "@/server/taxReturnDocuments";
import { unzip, zip, type ZipEntry } from "@/server/zip";
import { issuerNow, logoBytes } from "./documentParties";
import {
  approveReturn,
  evidenceIndex,
  FILING_METHOD_LABEL,
  getWorksheet,
  outsideCompare,
  outsideEntries,
  purchaseRows,
  requireReturnView,
  RETURNS_OFF,
  salesRows,
  type EvidenceItem,
  type ReturnVersion,
  type Worksheet,
} from "./taxReturns";

/** T07 exports: the PDF summary, the CSV detail and the accountant package (ZIP). */

export type ReturnDoc = "summary.pdf" | "detail.csv" | "package.zip";
export const RETURN_DOCS: ReturnDoc[] = ["summary.pdf", "detail.csv", "package.zip"];

const PREVIEW = "PREVIEW - NOT FILED";

function cell(v: string | number | null | undefined): string {
  let s = v === null || v === undefined ? "" : String(v);
  // Spreadsheet formula guard (plain numbers such as -12.00 stay numbers).
  if (/^[=+\-@\t\r]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
const money = (c: number) => (c / 100).toFixed(2);
const row = (cells: Array<string | number | null | undefined>) => cells.map(cell).join(",");

export const DETAIL_HEADER = [
  "section",
  "line",
  "source_type",
  "source_id",
  "document",
  "date",
  "party",
  "tax_code",
  "amount_before_tax",
  "gst_hst",
  "input_tax_credit",
  "amount",
  "review",
  "note",
];

/** Machine-readable detail: return lines, every source entry with its ID, control totals and notes. */
async function detailCsv(tx: Db, ctx: Ctx, w: Worksheet, status: string): Promise<string> {
  const [sales, purchases, outside] = await Promise.all([
    salesRows(ctx, w.period.id, {}, tx),
    purchaseRows(ctx, w.period.id, {}, tx),
    outsideEntries(ctx, w.period.id, tx),
  ]);
  const out: string[] = [DETAIL_HEADER.join(",")];
  for (const key of LINE_KEYS) {
    out.push(
      row([
        "RETURN",
        key,
        "line",
        "",
        "",
        "",
        "",
        "",
        "",
        "",
        "",
        money(w.lines[key]),
        "",
        `${LINE_LABEL[key]}${key === "101" ? ` (reported as ${dollars(w.lines["101"])})` : ""} - ${status}`,
      ]),
    );
  }
  for (const s of sales) {
    out.push(
      row([
        "SALES",
        "101/103",
        s.event_type,
        s.id,
        s.document_number,
        s.tax_date,
        s.customer_name,
        s.tax_code,
        money(s.base_cents),
        money(s.tax_cents),
        "",
        "",
        s.review_note
          ? `Reviewed by ${s.reviewed_by_name}: ${s.review_note}`
          : s.flagged
            ? "Needs review"
            : "",
        [
          s.workslip_number,
          s.ticket_reference,
          s.unit_number ? `truck ${s.unit_number}` : null,
          s.trigger_note,
        ]
          .filter(Boolean)
          .join(" | "),
      ]),
    );
  }
  for (const p of purchases) {
    out.push(
      row([
        "PURCHASES",
        "106",
        p.event_type,
        p.id,
        p.document_number,
        p.tax_date,
        p.payee_name,
        "",
        money(p.base_cents),
        money(p.tax_cents),
        money(p.itc_cents),
        "",
        p.review_note
          ? `Reviewed by ${p.reviewed_by_name}: ${p.review_note}`
          : p.flagged
            ? "Needs review"
            : "",
        p.note,
      ]),
    );
  }
  for (const x of outside) {
    out.push(
      row([
        "OUTSIDE",
        OUTSIDE_KIND[x.kind].line,
        x.kind,
        x.id,
        x.reference,
        x.entry_date,
        "",
        "",
        money(x.base_cents),
        money(x.tax_cents),
        "",
        "",
        x.status === "accepted"
          ? `Accepted by ${x.reviewed_by_name}`
          : x.status === "withdrawn"
            ? `Withdrawn (not counted): ${x.withdrawn_reason}`
            : "Waiting for review (not counted)",
        [x.description, x.evidence_note, x.evidence_file_name ? `file ${x.evidence_file_name}` : null]
          .filter(Boolean)
          .join(" | "),
      ]),
    );
  }
  const compare = outsideCompare(w.totals);
  const control: Array<[string, string]> = [
    ["sales_entries", String(w.totals.sales.count)],
    ["sales_amount_before_tax", money(w.totals.sales.base)],
    ["sales_gst_hst", money(w.totals.sales.tax)],
    ["purchase_entries", String(w.totals.purchases.count)],
    ["input_tax_credits", money(w.totals.purchases.itc)],
    ["outside_entries_accepted", String(outside.filter((x) => x.status === "accepted").length)],
    ["outside_records", w.period.outside_status],
    ["outside_other_sales", money(compare.sales)],
    ["outside_other_sales_gst_hst", money(compare.tax)],
    ["outside_other_itc", money(compare.itc)],
  ];
  if (w.period.outside_status === "reconciled") {
    control.push(
      ["books_other_sales", money(w.period.outside_books_sales_cents ?? 0)],
      ["books_other_sales_gst_hst", money(w.period.outside_books_tax_cents ?? 0)],
      ["books_other_itc", money(w.period.outside_books_itc_cents ?? 0)],
    );
  }
  for (const [k, v] of control)
    out.push(row(["CONTROL", "", k, "", "", "", "", "", "", "", "", v, "", status]));
  for (const n of [...w.blockers, ...w.warnings]) {
    out.push(row(["NOTE", "", n.key, "", "", "", "", "", "", "", "", "", "", n.message]));
  }
  return out.join("\r\n");
}

async function renderFiles(
  tx: Db,
  ctx: Ctx,
  w: Worksheet,
  opts: { preview: boolean; version: number | null; approvedBy: string | null; approvedAt: Date | null },
): Promise<{ pdf: Buffer; csv: string }> {
  const issuer = await issuerNow(tx, ctx.companyId);
  const status = opts.preview ? PREVIEW : `Approved version ${opts.version}`;
  const compare = outsideCompare(w.totals);
  const lines = opts.preview ? w.live : w.lines;
  const sheet = opts.preview ? { ...w, lines } : w;
  const [pdf, csv] = await Promise.all([
    renderReturnSummaryPdf({
      preview: opts.preview,
      version: opts.version,
      approvedBy: opts.approvedBy,
      approvedAt: opts.approvedAt ? formatDateTime(opts.approvedAt, ctx.timezone) : null,
      issuer: {
        name: issuer.legalName,
        secondName: issuer.tradeName,
        addressLines: issuer.address,
        gstNumber: issuer.gstNumber,
      },
      logo: await logoBytes(tx, ctx.companyId, issuer.logoFileId),
      account: w.profile.gst_hst_account,
      period: {
        start: w.period.start_date,
        end: w.period.end_date,
        frequency: w.period.frequency,
        filingDue: w.period.filing_due_date,
        paymentDue: w.period.payment_due_date,
      },
      lines,
      nil: LINE_KEYS.every((k) => lines[k] === 0),
      sources: {
        salesCount: w.totals.sales.count,
        salesBase: w.totals.sales.base,
        salesTax: w.totals.sales.tax,
        purchaseCount: w.totals.purchases.count,
        itc: w.totals.purchases.itc,
        outside: w.totals.outside,
      },
      outside: {
        status: w.period.outside_status,
        books: {
          sales: w.period.outside_books_sales_cents,
          tax: w.period.outside_books_tax_cents,
          itc: w.period.outside_books_itc_cents,
        },
        entries: compare,
        by: w.period.outside_by_name,
      },
      notes: [...w.blockers, ...w.warnings].map((n) => n.message),
      keepUntil: w.keepUntil,
      generatedAt: formatDateTime(new Date(), ctx.timezone),
    }),
    detailCsv(tx, ctx, sheet, status),
  ]);
  return { pdf, csv };
}

/** Approve and lock (T07): stores the PDF and CSV made from the worksheet exactly as approved. */
export async function approveAndLock(
  ctx: Ctx,
  periodId: string,
  input: Record<string, unknown>,
  requestKey?: string | null,
) {
  return approveReturn(
    ctx,
    periodId,
    input,
    (w, version, _evidence, tx) =>
      renderFiles(tx, ctx, w, { preview: false, version, approvedBy: ctx.userName, approvedAt: new Date() }),
    requestKey,
  );
}

function evidenceCsv(items: Array<EvidenceItem & { included_as: string | null }>): string {
  return [
    row(["type", "id", "document", "date", "file_name", "sha256", "included_as", "note"]),
    ...items.map((e) =>
      row([e.type, e.id, e.document, e.date, e.file_name, e.sha256, e.included_as ?? "", e.note]),
    ),
  ].join("\r\n");
}

async function storedBytes(tx: Db, companyId: string, fileId: string): Promise<Buffer | null> {
  const f = await tx.maybeOne<{ storage_key: string }>(sql`
    SELECT storage_key FROM stored_file WHERE company_id = ${companyId} AND id = ${fileId}`);
  if (!f) return null;
  try {
    return await readStoredFile(f.storage_key);
  } catch {
    return null;
  }
}

const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const safe = (s: string) => s.replace(/[^\w.\- ()]+/g, "_").slice(0, 80);

async function buildPackage(
  tx: Db,
  ctx: Ctx,
  w: Worksheet,
  version: ReturnVersion | null,
  pdf: Buffer,
  csv: Buffer,
  evidence: EvidenceItem[],
): Promise<Buffer> {
  const entries: ZipEntry[] = [
    { name: "gst-hst-return-summary.pdf", data: pdf },
    { name: "gst-hst-return-detail.csv", data: csv },
  ];
  const indexed: Array<EvidenceItem & { included_as: string | null }> = [];
  for (const e of evidence) {
    let included: string | null = null;
    if (e.file_id) {
      const bytes = await storedBytes(tx, ctx.companyId, e.file_id);
      if (bytes) {
        included = `evidence/${e.type}-${safe(e.document)}-${safe(e.file_name ?? "file")}`;
        entries.push({ name: included, data: bytes });
      } else {
        included = "MISSING - restore the file from a backup";
      }
    }
    indexed.push({ ...e, included_as: included });
  }
  entries.push({ name: "evidence-index.csv", data: Buffer.from(`\ufeff${evidenceCsv(indexed)}`, "utf8") });
  const status = version
    ? `Approved and locked, version ${version.version}, by ${version.approved_by_name} on ${formatDateTime(version.approved_at, ctx.timezone)}`
    : PREVIEW;
  const filing = version && w.filing && w.current?.id === version.id ? w.filing : null;
  const readme = [
    `GST/HST working papers - ${w.profile.legal_name}`,
    `GST/HST program account: ${w.profile.gst_hst_account ?? "not recorded"}`,
    `Reporting period: ${formatDate(w.period.start_date)} to ${formatDate(w.period.end_date)} (${w.period.frequency})`,
    "Method: regular method",
    `Status: ${status}`,
    filing
      ? `Filing: filed on ${formatDate(filing.filed_on)} by ${FILING_METHOD_LABEL[filing.method]}, confirmation ${filing.confirmation} (recorded by ${filing.recorded_by_name})`
      : "Filing: not recorded as filed in the app",
    `Return due ${formatDate(w.period.filing_due_date)}; payment due ${formatDate(w.period.payment_due_date)}.`,
    "",
    "The app prepares these papers from its own records and the outside entries listed in the detail CSV.",
    "It does not file returns or move money.",
    "",
    "Return lines",
    ...LINE_KEYS.map(
      (k) =>
        `  ${k.padEnd(5)} ${LINE_LABEL[k].replace("−", "-").padEnd(55)} ${k === "101" ? `${dollars(w.lines["101"])} (exact ${formatCents(w.lines["101"])})` : formatCents(w.lines[k])}`,
    ),
    "",
    "Files",
    `  gst-hst-return-summary.pdf   sha256 ${sha(pdf)}`,
    `  gst-hst-return-detail.csv    sha256 ${sha(csv)}`,
    "  evidence-index.csv           every source document, its file and fingerprint (sha256)",
    "  evidence/                    copies of the source files listed in the index",
    "",
    `Keep these records until at least ${formatDate(w.keepUntil)} (${w.profile.retention_years} years after the end of the fiscal year).`,
    `Package made on ${formatDateTime(new Date(), ctx.timezone)}.`,
  ].join("\r\n");
  entries.unshift({ name: "README.txt", data: Buffer.from(readme, "utf8") });
  return zip(entries);
}

/**
 * One export of a period: the approved version's stored files when the period is locked (or a
 * version is asked for), otherwise a preview marked "PREVIEW - NOT FILED".
 */
export async function returnDocument(
  ctx: Ctx,
  periodId: string,
  doc: ReturnDoc,
  versionParam: string | null,
  tx: Db = db(),
): Promise<{ bytes: Buffer; filename: string; contentType: string; fixed: boolean }> {
  requireReturnView(ctx);
  const w = await getWorksheet(ctx, periodId, tx);
  const wanted = versionParam && /^\d+$/.test(versionParam) ? Number(versionParam) : null;
  const version = wanted !== null ? w.versions.find((v) => v.version === wanted) : w.current;
  if (wanted !== null && !version) throw notFound("Return version");
  const stamp = `${w.period.start_date}-to-${w.period.end_date}`;
  const contentType =
    doc === "summary.pdf"
      ? "application/pdf"
      : doc === "detail.csv"
        ? "text/csv; charset=utf-8"
        : "application/zip";
  if (version && (wanted !== null || w.period.status === "locked")) {
    const pdf = await storedBytes(tx, ctx.companyId, version.pdf_file_id);
    const csv = await storedBytes(tx, ctx.companyId, version.csv_file_id);
    if (!pdf || !csv) throw new Error("The stored return files are missing. Restore them from a backup.");
    const name = `gst-hst-return-${stamp}-v${version.version}`;
    if (doc === "summary.pdf") return { bytes: pdf, filename: `${name}.pdf`, contentType, fixed: true };
    if (doc === "detail.csv") return { bytes: csv, filename: `${name}-detail.csv`, contentType, fixed: true };
    const bytes = await buildPackage(tx, ctx, w, version, pdf, csv, version.evidence);
    return { bytes, filename: `${name}-accountant-package.zip`, contentType, fixed: false };
  }
  if (w.profile.return_mode !== "app") throw validation(RETURNS_OFF);
  const { pdf, csv } = await renderFiles(tx, ctx, w, {
    preview: true,
    version: null,
    approvedBy: null,
    approvedAt: null,
  });
  const name = `gst-hst-return-${stamp}-PREVIEW-not-filed`;
  const csvBytes = Buffer.from(`\ufeff${csv}`, "utf8");
  if (doc === "summary.pdf") return { bytes: pdf, filename: `${name}.pdf`, contentType, fixed: false };
  if (doc === "detail.csv")
    return { bytes: csvBytes, filename: `${name}-detail.csv`, contentType, fixed: false };
  const evidence = await evidenceIndex(tx, ctx.companyId, w.period.id);
  const bytes = await buildPackage(tx, ctx, w, null, pdf, csvBytes, evidence);
  return { bytes, filename: `${name}-accountant-package.zip`, contentType, fixed: false };
}

export { unzip };
