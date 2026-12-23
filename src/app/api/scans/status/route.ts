import { NextResponse } from "next/server";
import { isUuid } from "@/domain/common";
import { SCAN_STATUS_LABEL, type ScanStatus } from "@/domain/scans";
import { db, sql } from "@/lib/db";
import { can } from "@/server/context";
import { routeCtx } from "@/server/documentRoutes";

export const dynamic = "force-dynamic";

/** Where each just-uploaded scan has got to, for the intake page. */
export async function GET(req: Request) {
  const ctx = await routeCtx();
  if (ctx instanceof Response) return NextResponse.json({ scans: [] }, { status: 401 });
  if (!can(ctx, "workslip.enter")) return NextResponse.json({ scans: [] }, { status: 403 });
  const ids = (new URL(req.url).searchParams.get("ids") ?? "").split(",").filter(isUuid).slice(0, 50);
  if (ids.length === 0) return NextResponse.json({ scans: [] });
  const rows = await db().many<{
    id: string;
    number: string;
    status: ScanStatus;
    error: string | null;
    drafts: number;
  }>(sql`
    SELECT s.id, s.number, s.status, s.error,
      (SELECT count(*)::int FROM scan_ticket t WHERE t.submission_id = s.id AND t.status = 'draft_created') AS drafts
    FROM scan_submission s WHERE s.company_id = ${ctx.companyId} AND s.id = ANY(${ids}::uuid[])`);
  return NextResponse.json(
    { scans: rows.map((r) => ({ ...r, label: SCAN_STATUS_LABEL[r.status] })) },
    { headers: { "cache-control": "no-store" } },
  );
}
