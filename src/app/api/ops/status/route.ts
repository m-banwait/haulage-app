import { createHash, timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import { opsStatus } from "@/domain/ops";

export const dynamic = "force-dynamic";

const digest = (v: string) => createHash("sha256").update(v).digest();

/**
 * C02 · Status for monitoring: database, migrations, backups and unresolved financial exceptions
 * (counts only). Off unless OPS_TOKEN is set; callers send "Authorization: Bearer <OPS_TOKEN>".
 * Answers 503 when something needs attention, so a plain uptime monitor can alert on it.
 */
export async function GET(request: Request) {
  const token = process.env.OPS_TOKEN ?? "";
  if (token.length < 24) return new NextResponse(null, { status: 404 });
  const sent = (request.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
  if (!timingSafeEqual(digest(sent), digest(token))) {
    return NextResponse.json({ ok: false, message: "Not authorized" }, { status: 401 });
  }
  const status = await opsStatus();
  return NextResponse.json(status, {
    status: status.ok ? 200 : 503,
    headers: { "cache-control": "no-store" },
  });
}
