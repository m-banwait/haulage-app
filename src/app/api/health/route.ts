import { NextResponse } from "next/server";
import { db, sql } from "@/lib/db";

export const dynamic = "force-dynamic";

/** Used by Docker and the load balancer: the app is up and can reach the database. */
export async function GET() {
  try {
    await db().one(sql`SELECT 1 AS ok`);
    return NextResponse.json({ ok: true });
  } catch {
    return NextResponse.json({ ok: false, message: "Database unavailable" }, { status: 503 });
  }
}
