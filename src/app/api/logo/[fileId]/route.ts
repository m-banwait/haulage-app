import { isUuid } from "@/domain/common";
import { getCompanyLogoFile } from "@/domain/companies";
import { db } from "@/lib/db";
import { readStoredFile } from "@/server/storage";
import { ctxFromViewer, getViewer } from "@/server/session";

export const dynamic = "force-dynamic";

/**
 * The company logo for the menu. Only members of the company in use can load it, and only while
 * the file is that company's current logo. A new upload gets a new address, so browsers may keep it.
 */
export async function GET(_req: Request, { params }: { params: Promise<{ fileId: string }> }) {
  const viewer = await getViewer();
  const ctx = viewer ? ctxFromViewer(viewer) : null;
  if (!ctx) return new Response("Sign in first.", { status: 401 });
  const { fileId } = await params;
  if (!isUuid(fileId)) return new Response("Not found", { status: 404 });
  const file = await getCompanyLogoFile(db(), ctx, fileId);
  if (!file) return new Response("Not found", { status: 404 });
  let bytes: Buffer;
  try {
    bytes = await readStoredFile(file.storage_key);
  } catch {
    return new Response("The logo file is missing. Upload it again in Settings.", { status: 410 });
  }
  return new Response(new Uint8Array(bytes), {
    headers: {
      "content-type": file.content_type,
      "content-length": String(bytes.length),
      "content-disposition": "inline",
      "cache-control": "private, max-age=31536000, immutable",
      "x-content-type-options": "nosniff",
      "cross-origin-resource-policy": "same-origin",
    },
  });
}
