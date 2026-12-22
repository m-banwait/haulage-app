import { isUuid } from "@/domain/common";
import { canSeeReturns } from "@/domain/taxReturns";
import { db, sql } from "@/lib/db";
import { readStoredFile } from "@/server/storage";
import { ctxFromViewer, getViewer } from "@/server/session";

export const dynamic = "force-dynamic";

/** Evidence download. Only members of the file's company, in that company, can open it. */
export async function GET(req: Request, { params }: { params: Promise<{ fileId: string }> }) {
  const viewer = await getViewer();
  const ctx = viewer ? ctxFromViewer(viewer) : null;
  if (!ctx) return new Response("Sign in first.", { status: 401 });
  const { fileId } = await params;
  if (!isUuid(fileId)) return new Response("Not found", { status: 404 });
  const file = await db().maybeOne<{ storage_key: string; original_name: string; content_type: string }>(sql`
    SELECT storage_key, original_name, content_type FROM stored_file
    WHERE id = ${fileId} AND company_id = ${ctx.companyId}`);
  if (!file) return new Response("Not found in the current company.", { status: 404 });
  // GST/HST working papers and outside-entry evidence are tax detail: tax roles only.
  const taxFile = await db().maybeOne<{ ok: number }>(sql`
    SELECT 1 AS ok FROM tax_return_version WHERE company_id = ${ctx.companyId} AND ${fileId} IN (pdf_file_id, csv_file_id)
    UNION ALL SELECT 1 FROM tax_external_import WHERE company_id = ${ctx.companyId} AND file_id = ${fileId}
    UNION ALL SELECT 1 FROM tax_external_entry WHERE company_id = ${ctx.companyId} AND evidence_file_id = ${fileId}
    LIMIT 1`);
  if (taxFile && !canSeeReturns(ctx))
    return new Response("You do not have access to this file.", { status: 403 });
  let bytes: Buffer;
  try {
    bytes = await readStoredFile(file.storage_key);
  } catch {
    return new Response("The stored file is missing. Restore it from a backup.", { status: 410 });
  }
  const download = new URL(req.url).searchParams.get("download") === "1";
  const safeName = file.original_name.replace(/[^\w.\- ]+/g, "_");
  return new Response(new Uint8Array(bytes), {
    headers: {
      "content-type": file.content_type,
      "content-length": String(bytes.length),
      "content-disposition": `${download ? "attachment" : "inline"}; filename="${safeName}"; filename*=UTF-8''${encodeURIComponent(file.original_name)}`,
      "cache-control": "private, no-store",
      "x-content-type-options": "nosniff",
    },
  });
}
