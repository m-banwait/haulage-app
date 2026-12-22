import { receiptDocument } from "@/domain/receipts";
import { pdfResponse, routeCtx, routeError } from "@/server/documentRoutes";

export const dynamic = "force-dynamic";

/**
 * R04: the customer receipt exactly as stored. The newest version by default; ?version=1 for an
 * earlier one. Add ?download=1 to save it instead of opening it.
 */
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const ctx = await routeCtx();
  if (ctx instanceof Response) return ctx;
  const { id } = await params;
  const url = new URL(req.url);
  const v = Number(url.searchParams.get("version"));
  const version = Number.isInteger(v) && v > 0 ? v : null;
  try {
    const doc = await receiptDocument(ctx, id, version);
    // A numbered version never changes; "the newest" does when the receipt is corrected.
    return pdfResponse(doc.bytes, doc.filename, url.searchParams.has("download"), version !== null);
  } catch (err) {
    return routeError(err);
  }
}
