import { RETURN_DOCS, returnDocument, type ReturnDoc } from "@/domain/taxReturnExports";
import { routeCtx, routeError } from "@/server/documentRoutes";
import { requireFinancialExport } from "@/server/exports";

export const dynamic = "force-dynamic";

/**
 * GST/HST return exports: summary.pdf, detail.csv and package.zip. A locked period serves the
 * approved version's stored files; an open period serves a preview marked "PREVIEW - NOT FILED".
 * Same access as the screen.
 */
export async function GET(req: Request, { params }: { params: Promise<{ periodId: string; doc: string }> }) {
  const ctx = await routeCtx();
  if (ctx instanceof Response) return ctx;
  const { periodId, doc } = await params;
  if (!RETURN_DOCS.includes(doc as ReturnDoc)) return new Response("Not found", { status: 404 });
  try {
    await requireFinancialExport(ctx);
    const url = new URL(req.url);
    const r = await returnDocument(ctx, periodId, doc as ReturnDoc, url.searchParams.get("version"));
    const download = doc !== "summary.pdf" || url.searchParams.get("download") === "1";
    const safe = r.filename.replace(/[^\w.-]+/g, "-");
    return new Response(new Uint8Array(r.bytes), {
      headers: {
        "content-type": r.contentType,
        "content-length": String(r.bytes.length),
        "content-disposition": `${download ? "attachment" : "inline"}; filename="${safe}"`,
        "cache-control": r.fixed ? "private, max-age=3600" : "private, no-store",
        "x-content-type-options": "nosniff",
        "cross-origin-resource-policy": "same-origin",
      },
    });
  } catch (err) {
    return routeError(err);
  }
}
