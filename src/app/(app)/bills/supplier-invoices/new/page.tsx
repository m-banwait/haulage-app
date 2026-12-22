import { listPayees } from "@/domain/directory";
import { todayIn } from "@/lib/dates";
import { SupplierDocForm } from "@/components/supplier-doc-form";
import { Forbidden, PageHeader } from "@/components/ui";
import { can } from "@/server/context";
import { readParams, type SearchParams } from "@/server/page";
import { requireCtx } from "@/server/session";

export const metadata = { title: "Record a supplier invoice" };

/** T04/B05: a driver's or broker's own invoice, credit note or debit note, recorded when it arrives. */
export default async function NewSupplierDocPage({ searchParams }: { searchParams: SearchParams }) {
  const ctx = await requireCtx();
  if (!can(ctx, "bill.manage")) return <Forbidden what="recording supplier invoices" />;
  const sp = await readParams(searchParams);
  const type = sp.type === "broker" ? "broker" : "driver";
  const [drivers, brokers] = await Promise.all([
    listPayees(ctx, "driver", { status: "all" }),
    listPayees(ctx, "broker", { status: "all" }),
  ]);
  const shape = (list: typeof drivers) => list.map((p) => ({ id: p.id, name: p.display_name }));
  return (
    <>
      <PageHeader
        crumbs={[
          { href: `/bills/${type}?tab=supplier`, label: type === "driver" ? "Driver bills" : "Broker bills" },
        ]}
        title="Record a supplier invoice"
        subtitle="Record it when it arrives, whether or not the customer has paid. It is compared ticket by ticket with the proposed bill and supports the input tax credit; it does not change the bill."
      />
      <SupplierDocForm
        payees={{ driver: shape(drivers), broker: shape(brokers) }}
        initialType={type}
        initialPayee={sp.payee ?? null}
        today={todayIn(ctx.timezone)}
      />
    </>
  );
}
