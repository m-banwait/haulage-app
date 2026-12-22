import Link from "next/link";
import { updateWorkslipAction } from "@/app/actions/workslips";
import { getWorkslip } from "@/domain/workslips";
import { todayIn } from "@/lib/dates";
import { Forbidden, Notice, PageHeader, StatusBadge } from "@/components/ui";
import { WorkslipForm } from "@/components/workslip-form";
import { can } from "@/server/context";
import { loadOr404, readParams, type SearchParams } from "@/server/page";
import { requireCtx } from "@/server/session";
import { loadWorkslipLists } from "@/server/workslipLists";

export const metadata = { title: "Edit workslip" };

export default async function EditWorkslipPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: SearchParams;
}) {
  const ctx = await requireCtx();
  const { id } = await params;
  const sp = await readParams(searchParams);
  const ws = await loadOr404(getWorkslip(ctx, id));
  if (!can(ctx, "workslip.enter")) return <Forbidden what="workslip editing" />;
  const editable = ["draft", "in_review", "needs_correction"].includes(ws.status);
  const today = todayIn(ctx.timezone);
  const r = ws.current;
  const { lists, trucks } = await loadWorkslipLists(ctx, r.service_date ?? today);
  return (
    <>
      <PageHeader
        title={
          <>
            Edit {ws.number} <StatusBadge status={ws.status} />
          </>
        }
        subtitle="Saving keeps the earlier version in the history. The reviewer sees exactly what changed."
        crumbs={[
          { href: "/workslips", label: "Workslips" },
          { href: `/workslips/${ws.id}`, label: ws.number },
        ]}
      />
      {sp.from_sheet ? (
        <Notice tone="ok">
          New draft created from the same sheet. Shared details and evidence were copied — enter this
          ticket&apos;s own number, truck and quantity.
        </Notice>
      ) : null}
      {!editable ? (
        <Notice tone="warn" title="This workslip cannot be edited">
          {ws.status === "approved"
            ? "It is approved. A reviewer can withdraw the approval with a reason first."
            : "It was rejected."}{" "}
          <Link href={`/workslips/${ws.id}`}>Back to {ws.number}</Link>
        </Notice>
      ) : (
        <div className="card">
          <WorkslipForm
            action={updateWorkslipAction}
            mode="edit"
            workslipId={ws.id}
            revision={ws.revision}
            today={today}
            lists={lists}
            initialTrucks={trucks}
            values={{
              source: r.source,
              ticket_issuer: r.ticket_issuer,
              ticket_number: r.ticket_number,
              internal_reference: r.internal_reference,
              internal_reference_reason: r.internal_reference_reason,
              service_date: r.service_date,
              start_time: r.start_time,
              end_date: r.end_date,
              end_time: r.end_time,
              break_minutes: r.break_minutes,
              customer_id: r.customer_id,
              job_id: r.job_id,
              pickup_site_id: r.pickup_site_id,
              pickup_location: r.pickup_site_id ? null : r.pickup,
              dropoff_site_id: r.dropoff_site_id,
              dropoff_location: r.dropoff_site_id ? null : r.dropoff,
              material_id: r.material_id,
              truck_id: r.truck_id,
              assignment_id: r.assignment_id,
              driver_id: r.driver_id,
              driver_source: r.driver_source,
              paper_driver_name: r.paper_driver_name,
              billing_basis: r.billing_basis,
              quantity: r.quantity_written ?? r.quantity,
              unit_id: r.unit_id,
              notes: r.notes,
            }}
          />
        </div>
      )}
    </>
  );
}
