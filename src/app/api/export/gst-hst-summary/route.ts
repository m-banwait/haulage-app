import { summaryCsv } from "@/domain/gstReports";
import { routeCtx, routeError } from "@/server/documentRoutes";
import { requireFinancialExport } from "@/server/exports";

export const dynamic = "force-dynamic";

/** CSV with one row per GST/HST reporting period (same access as the screen). */
export async function GET() {
  const ctx = await routeCtx();
  if (ctx instanceof Response) return ctx;
  try {
    await requireFinancialExport(ctx);
    const r = await summaryCsv(ctx);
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
