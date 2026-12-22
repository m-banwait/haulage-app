import { NextResponse } from "next/server";
import { isUuid } from "@/domain/common";
import { resolveAssignment, suggestDriver } from "@/domain/truckLookup";
import { isIsoDate, isTime } from "@/lib/dates";
import { db, sql } from "@/lib/db";
import { ctxFromViewer, getViewer } from "@/server/session";

export const dynamic = "force-dynamic";

/**
 * Who is paid for this truck on this date (and time). Brokered trucks: exactly one broker, or a
 * shift to choose. Company trucks: the suggested driver (set for the day, else the default); the
 * ticket can name any other driver.
 */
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
  const q = {
    truckId,
    serviceDate: date,
    startTime: isTime(time) ? time : null,
    chosenAssignmentId: chosen && isUuid(chosen) ? chosen : null,
  };
  const truck = await db().maybeOne<{ ownership: "own" | "brokered" }>(sql`
    SELECT ownership FROM truck WHERE id = ${truckId} AND company_id = ${ctx.companyId}`);
  if (!truck) return NextResponse.json({ status: "none", message: "Choose a truck from your fleet." });
  if (truck.ownership === "own") {
    const s = await suggestDriver(db(), ctx, q);
    const d = s.defaults;
    const def = d.status === "resolved" ? d.option : null;
    return NextResponse.json(
      {
        status: "drivered",
        suggested: s.suggested
          ? {
              driverId: s.suggested.driver_id,
              name: s.suggested.name,
              source: s.suggested.source,
              label:
                s.suggested.source === "day"
                  ? (s.day?.note ?? "")
                  : def && d.status === "resolved" && d.via !== "only"
                    ? def.label
                    : "",
            }
          : null,
        defaultName: def?.payee_name ?? null,
        message:
          d.status === "ambiguous"
            ? `The truck's default driver changed during ${date} (${d.options.map((o) => o.label).join("; ")}). Enter the start time, or`
            : null,
      },
      { headers: { "cache-control": "no-store" } },
    );
  }
  const r = await resolveAssignment(db(), ctx, q);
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
