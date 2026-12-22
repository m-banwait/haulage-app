import { defaultStatementRange, statementPdf } from "@/domain/collections";
import { isIsoDate } from "@/lib/dates";
import { pdfResponse, routeCtx, routeError } from "@/server/documentRoutes";

export const dynamic = "force-dynamic";

/** R04: a customer statement for a date range, made fresh each time (?from=&to=). */
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const ctx = await routeCtx();
  if (ctx instanceof Response) return ctx;
  const { id } = await params;
  const url = new URL(req.url);
  const d = defaultStatementRange(ctx);
  const from = url.searchParams.get("from");
  const to = url.searchParams.get("to");
  try {
    const doc = await statementPdf(ctx, id, {
      from: isIsoDate(from) ? from : d.from,
      to: isIsoDate(to) ? to : d.to,
    });
    return pdfResponse(doc.bytes, doc.filename, url.searchParams.has("download"), false);
  } catch (err) {
    return routeError(err);
  }
}
