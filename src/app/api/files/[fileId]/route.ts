import { isUuid } from "@/domain/common";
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
