import { listAudit } from "@/domain/reports";
import { isIsoDate, todayIn } from "@/lib/dates";
import { routeCtx, routeError } from "@/server/documentRoutes";
import { csvResponse, csvText, requireFinancialExport } from "@/server/exports";

export const dynamic = "force-dynamic";

/** The change history (or configuration history) as CSV, with the screen's filters. */
export async function GET(req: Request) {
  const ctx = await routeCtx();
  if (ctx instanceof Response) return ctx;
  try {
    const p = new URL(req.url).searchParams;
    await requireFinancialExport(ctx);
    const configuration = p.get("config") === "1";
    const from = p.get("from");
    const to = p.get("to");
    const rows = await listAudit(ctx, {
      entityType: p.get("type"),
      q: p.get("q"),
      entityId: p.get("entity"),
      from: isIsoDate(from) ? from : null,
      to: isIsoDate(to) ? to : null,
      configuration,
      limit: 20000,
    });
    const body = csvText([
      ["When (UTC)", "Who", "Action", "Record type", "Record ID", "Version", "Reason", "Details"],
      ...rows.map((r) => [
        new Date(r.created_at).toISOString(),
        r.actor_name ?? "System",
        r.operation,
        r.entity_type,
        r.entity_id,
        r.revision,
        r.reason,
        JSON.stringify(r.details ?? {}),
      ]),
    ]);
    const kind = configuration ? "configuration-history" : "change-history";
    return csvResponse(body, `${kind}-${todayIn(ctx.timezone)}.csv`);
  } catch (err) {
    return routeError(err);
  }
}
