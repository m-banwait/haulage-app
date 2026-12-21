import { createWorkslipAction } from "@/app/actions/workslips";
import { isUuid } from "@/domain/common";
import { todayIn } from "@/lib/dates";
import { Forbidden, PageHeader } from "@/components/ui";
import { WorkslipForm } from "@/components/workslip-form";
import { can } from "@/server/context";
import { readParams, type SearchParams } from "@/server/page";
import { requireCtx } from "@/server/session";
import { loadWorkslipLists } from "@/server/workslipLists";

export const metadata = { title: "New workslip" };

export default async function NewWorkslipPage({ searchParams }: { searchParams: SearchParams }) {
  const ctx = await requireCtx();
  if (!can(ctx, "workslip.enter")) return <Forbidden what="workslip entry" />;
  const params = await readParams(searchParams);
  const today = todayIn(ctx.timezone);
  const date = params.date && /^\d{4}-\d{2}-\d{2}$/.test(params.date) ? params.date : today;
  const { lists, trucks } = await loadWorkslipLists(ctx, date);
  const truckId =
    params.truckId && isUuid(params.truckId) && trucks.some((t) => t.truck_id === params.truckId)
      ? params.truckId
      : null;
  return (
    <>
      <PageHeader
        title="New workslip"
        subtitle="One separately payable ticket per workslip. A photo is optional — you can attach it later."
        crumbs={[{ href: "/workslips", label: "Workslips" }]}
      />
      <div className="card">
        <WorkslipForm
          action={createWorkslipAction}
          mode="create"
          values={{ service_date: date, truck_id: truckId }}
          lists={lists}
          initialTrucks={trucks}
          today={today}
        />
      </div>
    </>
  );
}
