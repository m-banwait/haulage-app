import { anyMoney, fleetCsv, fleetReport, fleetRights, parseFleetFilters } from "@/domain/fleetReport";
import { routeCtx, routeError } from "@/server/documentRoutes";
import { csvResponse, requireFinancialExport } from "@/server/exports";

export const dynamic = "force-dynamic";

/** FL04 · The fleet comparison as CSV: same filters, rows, totals and checks as the screen. */
export async function GET(req: Request) {
  const ctx = await routeCtx();
  if (ctx instanceof Response) return ctx;
  try {
    const params = Object.fromEntries(new URL(req.url).searchParams.entries());
    const f = parseFleetFilters(ctx, params);
    if (anyMoney(fleetRights(ctx))) await requireFinancialExport(ctx);
    const report = await fleetReport(ctx, f);
    const name = f.view === "activity" ? "fleet-activity" : "fleet-comparison";
    return csvResponse(fleetCsv(report, ctx.timezone), `${name}-${f.from}-to-${f.to}.csv`);
  } catch (err) {
    return routeError(err);
  }
}
