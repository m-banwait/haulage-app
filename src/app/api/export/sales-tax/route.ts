import { registerCsv, salesTaxRegister } from "@/domain/billingReports";
import { routeCtx, routeError } from "@/server/documentRoutes";
import { requireFinancialExport } from "@/server/exports";

export const dynamic = "force-dynamic";

/** CSV of the sales tax register for one reporting period (same access as the screen). */
export async function GET(req: Request) {
  const ctx = await routeCtx();
  if (ctx instanceof Response) return ctx;
  const period = new URL(req.url).searchParams.get("period") ?? "";
  try {
    await requireFinancialExport(ctx);
    const reg = await salesTaxRegister(ctx, period);
    const name = `sales-tax-register-${reg.period.start_date}-to-${reg.period.end_date}.csv`;
    return new Response("\ufeff" + registerCsv(reg), {
      headers: {
        "content-type": "text/csv; charset=utf-8",
        "content-disposition": `attachment; filename="${name}"`,
        "cache-control": "private, no-store",
        "x-content-type-options": "nosniff",
      },
    });
  } catch (err) {
    return routeError(err);
  }
}
