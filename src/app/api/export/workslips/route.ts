import { listWorkslips, STATUS_LABEL } from "@/domain/workslips";
import { formatDateTime, todayIn } from "@/lib/dates";
import { can } from "@/server/context";
import { parseRegisterFilters } from "@/server/register";
import { ctxFromViewer, getViewer } from "@/server/session";

export const dynamic = "force-dynamic";

function csvCell(v: unknown): string {
  if (v === null || v === undefined) return "";
  let s = v instanceof Date ? v.toISOString() : String(v);
  // Spreadsheet formula injection guard.
  if (/^[=+\-@\t\r]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** CSV of the work register. Same filters and permissions as the screen. */
export async function GET(req: Request) {
  const viewer = await getViewer();
  const ctx = viewer ? ctxFromViewer(viewer) : null;
  if (!ctx) return new Response("Sign in first.", { status: 401 });
  if (!can(ctx, "reports.view")) return new Response("You do not have access to exports.", { status: 403 });
  const p = Object.fromEntries(new URL(req.url).searchParams.entries());
  const rows = await listWorkslips(ctx, parseRegisterFilters(p), { sort: p.sort, dir: p.dir });
  const header = [
    "workslip",
    "status",
    "service_date",
    "ticket_issuer",
    "ticket_number",
    "customer",
    "job",
    "unit_number",
    "assignment_type",
    "driver_or_broker",
    "pickup",
    "dropoff",
    "material",
    "billing_basis",
    "quantity_written",
    "unit_written",
    "hours",
    "tonnes",
    "loads",
    "hours_mismatch",
    "entered_by",
    "approved_by",
    "approved_at",
  ];
  const lines = [
    `# Work register for ${ctx.companyName}. Date basis: service date (${ctx.timezone}). Exported ${formatDateTime(new Date(), ctx.timezone)}.`,
    header.join(","),
    ...rows.map((r) =>
      [
        r.number,
        STATUS_LABEL[r.status],
        r.service_date,
        r.ticket_issuer,
        r.ticket_number,
        r.customer_name,
        r.job_name,
        r.unit_number,
        r.assignment_type,
        r.payee_name,
        r.pickup,
        r.dropoff,
        r.material_name,
        r.billing_basis,
        r.quantity,
        r.unit_code,
        r.hours,
        r.tonnes,
        r.loads,
        r.hours_mismatch ? "yes" : "",
        r.created_by_name,
        r.approved_by_name,
        r.approved_at ? formatDateTime(r.approved_at, ctx.timezone) : "",
      ]
        .map(csvCell)
        .join(","),
    ),
  ];
  const name = `workslips-${todayIn(ctx.timezone)}.csv`;
  return new Response("\uFEFF" + lines.join("\r\n") + "\r\n", {
    headers: {
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": `attachment; filename="${name}"`,
      "cache-control": "no-store",
    },
  });
}
