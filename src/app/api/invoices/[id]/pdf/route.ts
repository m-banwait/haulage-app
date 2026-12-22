import { getInvoice, previewPdf, storedDocument } from "@/domain/invoices";
import { pdfResponse, routeCtx, routeError } from "@/server/documentRoutes";

export const dynamic = "force-dynamic";

/**
 * An issued invoice: the exact stored copy, every time. A draft: a fresh preview marked
 * "not issued". Add ?download=1 to save it instead of opening it.
 */
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const ctx = await routeCtx();
  if (ctx instanceof Response) return ctx;
  const { id } = await params;
  const download = new URL(req.url).searchParams.has("download");
  try {
    const inv = await getInvoice(ctx, id);
    if (inv.invoice.status === "draft") {
      return pdfResponse(await previewPdf(ctx, id), "Invoice-preview.pdf", download, false);
    }
    if (inv.invoice.status === "discarded") return new Response("This draft was discarded.", { status: 404 });
    const doc = await storedDocument(ctx, "invoice", id);
    return pdfResponse(doc.bytes, doc.filename, download, true);
  } catch (err) {
    return routeError(err);
  }
}
