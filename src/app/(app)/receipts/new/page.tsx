import { listCustomers } from "@/domain/directory";
import { listPaymentMethods, openTickets } from "@/domain/receipts";
import { todayIn } from "@/lib/dates";
import { ReceiptEntry } from "@/components/receipt-entry";
import { Forbidden, PageHeader } from "@/components/ui";
import { can } from "@/server/context";
import { readParams, type SearchParams } from "@/server/page";
import { requireCtx } from "@/server/session";

export const metadata = { title: "Record receipt" };

/** UI03 Record receipt (R01–R02). */
export default async function NewReceiptPage({ searchParams }: { searchParams: SearchParams }) {
  const ctx = await requireCtx();
  if (!can(ctx, "receipt.post")) return <Forbidden what="recording receipts" />;
  const params = await readParams(searchParams);
  const [customers, methods] = await Promise.all([
    listCustomers(ctx, { status: "all" }),
    listPaymentMethods(ctx, { activeOnly: true }),
  ]);
  const initial = customers.find((c) => c.id === params.customer) ?? null;
  const tickets = initial ? await openTickets(ctx, initial.id) : [];

  return (
    <>
      <PageHeader
        crumbs={[{ href: "/receipts", label: "Receipts" }]}
        title="Record receipt"
        subtitle="Enter the payment, then type what it pays on each ticket. Nothing is spread across an invoice by itself."
      />
      <ReceiptEntry
        mode={{
          kind: "post",
          customers: customers.map((c) => ({ id: c.id, name: c.name })),
          methods: methods.map((m) => ({ id: m.id, name: m.name })),
          today: todayIn(ctx.timezone),
        }}
        initialCustomerId={initial?.id ?? null}
        initialTickets={tickets}
        initialSearch={params.q ?? ""}
      />
    </>
  );
}
