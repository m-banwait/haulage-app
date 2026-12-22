import { AGING_BUCKETS, AGING_LABEL, agingAsOf } from "@/domain/collections";
import { isIsoDate, todayIn } from "@/lib/dates";
import { routeCtx, routeError } from "@/server/documentRoutes";
import { requireFinancialExport } from "@/server/exports";

export const dynamic = "force-dynamic";

/** CSV of customer balances and aging on a date (same access and figures as the screen). */
export async function GET(req: Request) {
  const ctx = await routeCtx();
  if (ctx instanceof Response) return ctx;
  const raw = new URL(req.url).searchParams.get("as_of");
  const today = todayIn(ctx.timezone);
  const asOf = isIsoDate(raw) && raw <= today ? raw : today;
  try {
    await requireFinancialExport(ctx);
    const aging = await agingAsOf(ctx, asOf);
    const esc = (v: string) => {
      let s = v;
      if (/^[=+\-@\t\r]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s)) s = `'${s}`;
      return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const money = (c: number) => (c / 100).toFixed(2);
    const header = [
      "Customer",
      ...AGING_BUCKETS.map((b) => AGING_LABEL[b]),
      "Open invoices",
      "Unapplied",
      "Balance",
    ];
    const lines = aging.rows.map((r) =>
      [
        r.customer_name,
        ...AGING_BUCKETS.map((b) => money(r.buckets[b])),
        money(r.open),
        money(-r.unapplied),
        money(r.balance),
      ]
        .map(esc)
        .join(","),
    );
    const t = aging.totals;
    lines.push(
      [
        "Total",
        ...AGING_BUCKETS.map((b) => money(t.buckets[b])),
        money(t.open),
        money(-t.unapplied),
        money(t.balance),
      ]
        .map(esc)
        .join(","),
    );
    return new Response("\ufeff" + [header.map(esc).join(","), ...lines].join("\r\n") + "\r\n", {
      headers: {
        "content-type": "text/csv; charset=utf-8",
        "content-disposition": `attachment; filename="aging-${asOf}.csv"`,
        "cache-control": "private, no-store",
        "x-content-type-options": "nosniff",
      },
    });
  } catch (err) {
    return routeError(err);
  }
}
