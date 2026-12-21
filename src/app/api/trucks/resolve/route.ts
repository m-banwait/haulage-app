import { NextResponse } from "next/server";
import { isUuid } from "@/domain/common";
import { resolveAssignment } from "@/domain/truckLookup";
import { isIsoDate, isTime } from "@/lib/dates";
import { db } from "@/lib/db";
import { ctxFromViewer, getViewer } from "@/server/session";

export const dynamic = "force-dynamic";

/** Who is paid for this truck on this date (and time): exactly one driver or broker, or a choice to make. */
export async function GET(req: Request) {
  const viewer = await getViewer();
  const ctx = viewer ? ctxFromViewer(viewer) : null;
  if (!ctx) return NextResponse.json({ status: "none", message: "Sign in first." }, { status: 401 });
  const p = new URL(req.url).searchParams;
  const truckId = p.get("truckId");
  const date = p.get("date");
  const time = p.get("time");
  const chosen = p.get("assignmentId");
  if (!truckId || !isUuid(truckId) || !isIsoDate(date)) {
    return NextResponse.json({ status: "none", message: "Choose a truck and service date." });
  }
  const r = await resolveAssignment(db(), ctx, {
    truckId,
    serviceDate: date,
    startTime: isTime(time) ? time : null,
    chosenAssignmentId: chosen && isUuid(chosen) ? chosen : null,
  });
  const out =
    r.status === "resolved"
      ? {
          status: r.status,
          via: r.via,
          assignmentId: r.option.assignment_id,
          type: r.option.assignment_type,
          payee: r.option.payee_name,
          label: r.option.label,
        }
      : r.status === "ambiguous"
        ? {
            status: r.status,
            message: r.message,
            options: r.options.map((o) => ({ id: o.assignment_id, label: o.label, type: o.assignment_type })),
          }
        : { status: r.status, message: r.message };
  return NextResponse.json(out, { headers: { "cache-control": "no-store" } });
}
