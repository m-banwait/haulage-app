import { NextResponse } from "next/server";
import { duplicateOf, SCAN_STATUS_LABEL, submitScan } from "@/domain/scans";
import { failure, fileOf, requestKeyOf } from "@/server/action";
import { routeCtx } from "@/server/documentRoutes";
import { scanMaxBytes } from "@/server/scanFiles";

export const dynamic = "force-dynamic";

/**
 * v1.1 · S01 upload of one scanned file (the intake page sends each file separately so a slow
 * connection shows progress per file and one bad file does not stop the rest).
 */
export async function POST(req: Request) {
  const origin = req.headers.get("origin");
  if (origin && new URL(origin).host !== new URL(req.url).host && origin !== new URL(req.url).origin)
    return NextResponse.json({ ok: false, message: "Upload from the app's own page." }, { status: 403 });
  const ctx = await routeCtx();
  if (ctx instanceof Response)
    return NextResponse.json({ ok: false, message: "Your session ended. Sign in again." }, { status: 401 });
  const limit = scanMaxBytes();
  const declared = Number(req.headers.get("content-length") ?? 0);
  if (declared > limit + 1024 * 1024) {
    return NextResponse.json(
      {
        ok: false,
        message: `This file is larger than ${Math.round(limit / 1024 / 1024)} MB. Scan at a lower resolution or split the PDF.`,
      },
      { status: 413 },
    );
  }
  let fd: FormData;
  try {
    fd = await req.formData();
  } catch {
    return NextResponse.json(
      { ok: false, message: "The upload did not arrive complete. Try again." },
      { status: 400 },
    );
  }
  const file = fileOf(fd);
  if (!file) return NextResponse.json({ ok: false, message: "Choose a file to upload." }, { status: 400 });
  if (file.size > limit) {
    return NextResponse.json(
      {
        ok: false,
        message: `This file is larger than ${Math.round(limit / 1024 / 1024)} MB. Scan at a lower resolution or split the PDF.`,
      },
      { status: 413 },
    );
  }
  try {
    const res = await submitScan(
      ctx,
      {
        name: file.name || "scan",
        bytes: Buffer.from(await file.arrayBuffer()),
        rotation: fd.get("rotation"),
        capture: fd.get("capture"),
        note: fd.get("note"),
        allow_duplicate: fd.get("allow_duplicate"),
      },
      { requestKey: requestKeyOf(fd) },
    );
    return NextResponse.json({ ok: true, ...res, label: SCAN_STATUS_LABEL[res.status] });
  } catch (err) {
    // An identical file is already in the app: nothing was stored, and the page asks first.
    const duplicate = duplicateOf(err);
    if (duplicate)
      return NextResponse.json(
        { ok: false, code: "duplicate_file", message: (err as Error).message, duplicate },
        { status: 409 },
      );
    const r = failure(err);
    return NextResponse.json(r, { status: r.ok ? 200 : r.code === "error" ? 500 : 409 });
  }
}
