import { NextResponse } from "next/server";
import { listTruckOptions } from "@/domain/truckLookup";
import { isIsoDate } from "@/lib/dates";
import { ctxFromViewer, getViewer } from "@/server/session";

export const dynamic = "force-dynamic";

/** Trucks with a unit number valid on the service date (own fleet and each broker's fleet). */
export async function GET(req: Request) {
  const viewer = await getViewer();
  const ctx = viewer ? ctxFromViewer(viewer) : null;
  if (!ctx) return NextResponse.json({ options: [] }, { status: 401 });
  const date = new URL(req.url).searchParams.get("date");
  if (!isIsoDate(date)) return NextResponse.json({ options: [] }, { status: 400 });
  const options = await listTruckOptions(ctx, date);
  return NextResponse.json({ options }, { headers: { "cache-control": "no-store" } });
}
