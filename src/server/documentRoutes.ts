import type { Ctx } from "./context";
import { toAppError } from "./errors";
import { ctxFromViewer, getViewer } from "./session";

/** The signed-in person's context for a file route, or the response to send instead. */
export async function routeCtx(): Promise<Ctx | Response> {
  const viewer = await getViewer();
  const ctx = viewer ? ctxFromViewer(viewer) : null;
  return ctx ?? new Response("Sign in first.", { status: 401 });
}

export function routeError(err: unknown): Response {
  const e = toAppError(err);
  if (e.code === "not_found") return new Response("Not found", { status: 404 });
  if (e.code === "forbidden")
    return new Response(e.message || "You do not have access to this document.", { status: 403 });
  if (e.code === "validation" || e.code === "conflict") return new Response(e.message, { status: 409 });
  console.error(err);
  return new Response("The document could not be produced. Try again.", { status: 500 });
}

/** A PDF for the browser. Issued documents never change, so the browser may keep them. */
export function pdfResponse(bytes: Buffer, filename: string, download: boolean, fixed: boolean): Response {
  const safe = filename.replace(/[^\w.-]+/g, "-");
  return new Response(new Uint8Array(bytes), {
    headers: {
      "content-type": "application/pdf",
      "content-length": String(bytes.length),
      "content-disposition": `${download ? "attachment" : "inline"}; filename="${safe}"`,
      "cache-control": fixed ? "private, max-age=3600" : "private, no-store",
      "x-content-type-options": "nosniff",
      "cross-origin-resource-policy": "same-origin",
    },
  });
}
