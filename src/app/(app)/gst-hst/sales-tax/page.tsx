import { redirect } from "next/navigation";
import { canSeeReturns, periodOptions } from "@/domain/taxReturns";
import { compareDates, todayIn } from "@/lib/dates";
import { Forbidden } from "@/components/ui";
import { readParams, type SearchParams } from "@/server/page";
import { requireCtx } from "@/server/session";

export const metadata = { title: "Sales tax register" };

/** The v0.2 sales tax register now lives in each return's Sales tab (UI05). Old links land there. */
export default async function SalesTaxRegisterPage({ searchParams }: { searchParams: SearchParams }) {
  const ctx = await requireCtx();
  if (!canSeeReturns(ctx)) return <Forbidden what="the sales tax register" />;
  const sp = await readParams(searchParams);
  const today = todayIn(ctx.timezone);
  const periods = await periodOptions(ctx);
  const chosen =
    periods.find((p) => p.id === sp.period) ??
    periods.find((p) => compareDates(p.start_date, today) <= 0 && compareDates(p.end_date, today) >= 0) ??
    periods.find((p) => compareDates(p.start_date, today) <= 0) ??
    periods[periods.length - 1];
  redirect(chosen ? `/gst-hst/${chosen.id}?tab=sales` : "/gst-hst");
}
