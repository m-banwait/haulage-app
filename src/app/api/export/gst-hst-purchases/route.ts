import { purchasesCsv } from "@/domain/gstReports";
import { routeCtx, routeError } from "@/server/documentRoutes";
import { requireFinancialExport } from "@/server/exports";

export const dynamic = "force-dynamic";

/** CSV of the input tax credits recorded in one reporting period (same access as the screen). */
export async function GET(req: Request) {
  const ctx = await routeCtx();
  if (ctx instanceof Response) return ctx;
  const period = new URL(req.url).searchParams.get("period") ?? "";
  try {
    await requireFinancialExport(ctx);
    const r = await purchasesCsv(ctx, period);
    return new Response(r.text, {
      headers: {
        "content-type": "text/csv; charset=utf-8",
        "content-disposition": `attachment; filename="${r.filename}"`,
        "cache-control": "private, no-store",
        "x-content-type-options": "nosniff",
      },
    });
  } catch (err) {
    return routeError(err);
  }
}
