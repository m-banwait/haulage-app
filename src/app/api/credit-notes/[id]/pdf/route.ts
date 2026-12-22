import { storedDocument } from "@/domain/invoices";
import { pdfResponse, routeCtx, routeError } from "@/server/documentRoutes";

export const dynamic = "force-dynamic";

/** The exact stored copy of a credit note. Add ?download=1 to save it. */
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const ctx = await routeCtx();
  if (ctx instanceof Response) return ctx;
  const { id } = await params;
  try {
    const doc = await storedDocument(ctx, "credit_note", id);
    return pdfResponse(doc.bytes, doc.filename, new URL(req.url).searchParams.has("download"), true);
  } catch (err) {
    return routeError(err);
  }
}
