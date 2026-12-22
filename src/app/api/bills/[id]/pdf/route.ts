import { billDocument } from "@/domain/payables";
import { pdfResponse, routeCtx, routeError } from "@/server/documentRoutes";

export const dynamic = "force-dynamic";

/** B02/B03: the payee's pay statement, exactly as approved. Add ?download=1 to save it. */
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const ctx = await routeCtx();
  if (ctx instanceof Response) return ctx;
  const { id } = await params;
  try {
    const doc = await billDocument(ctx, id);
    return pdfResponse(doc.bytes, doc.filename, new URL(req.url).searchParams.has("download"), true);
  } catch (err) {
    return routeError(err);
  }
}
