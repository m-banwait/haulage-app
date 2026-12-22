import { companyDataExport } from "@/domain/dataExport";
import { routeCtx, routeError } from "@/server/documentRoutes";

export const dynamic = "force-dynamic";

/** L04 · Every record of this company as CSV files in a dated ZIP (Administrators only). */
export async function GET() {
  const ctx = await routeCtx();
  if (ctx instanceof Response) return ctx;
  try {
    const r = await companyDataExport(ctx);
    return new Response(new Uint8Array(r.data), {
      headers: {
        "content-type": "application/zip",
        "content-disposition": `attachment; filename="${r.fileName}"`,
        "cache-control": "private, no-store",
        "x-content-type-options": "nosniff",
      },
    });
  } catch (err) {
    return routeError(err);
  }
}
