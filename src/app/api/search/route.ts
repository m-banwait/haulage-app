import { NextResponse } from "next/server";
import { search } from "@/domain/search";
import { ctxFromViewer, getViewer } from "@/server/session";

export const dynamic = "force-dynamic";

/** Search inside the active company only. */
export async function GET(req: Request) {
  const viewer = await getViewer();
  const ctx = viewer ? ctxFromViewer(viewer) : null;
  if (!ctx) return NextResponse.json({ results: [], message: "Sign in first." }, { status: 401 });
  const q = new URL(req.url).searchParams.get("q") ?? "";
  const results = await search(ctx, q.slice(0, 100));
  return NextResponse.json({ results }, { headers: { "cache-control": "no-store" } });
}
