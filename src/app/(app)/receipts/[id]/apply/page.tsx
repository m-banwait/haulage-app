import Link from "next/link";
import { getReceipt, openTickets } from "@/domain/receipts";
import { ReceiptEntry } from "@/components/receipt-entry";
import { Forbidden, Notice, PageHeader } from "@/components/ui";
import { can } from "@/server/context";
import { loadOr404 } from "@/server/page";
import { requireCtx } from "@/server/session";

export const metadata = { title: "Apply money" };

/** R02: apply a receipt's unapplied money to tickets later. */
export default async function ApplyReceiptPage({ params }: { params: Promise<{ id: string }> }) {
  const ctx = await requireCtx();
  if (!can(ctx, "receipt.post")) return <Forbidden what="applying receipts" />;
  const { id } = await params;
  const d = await loadOr404(getReceipt(ctx, id));
  const r = d.receipt;
  const header = (
    <PageHeader
      crumbs={[
        { href: "/receipts", label: "Receipts" },
        { href: `/receipts/${r.id}`, label: r.number },
      ]}
      title={`Apply money from ${r.number}`}
      subtitle={`${r.customer_name} · type what the unapplied money pays on each ticket.`}
    />
  );
  if (r.status !== "posted" || r.unapplied <= 0) {
    return (
      <>
        {header}
        <Notice tone="info">
          {r.status === "reversed" ? `${r.number} was reversed.` : `All of ${r.number} is already applied.`}{" "}
          <Link href={`/receipts/${r.id}`}>Back to the receipt</Link>
        </Notice>
      </>
    );
  }
  const tickets = await openTickets(ctx, r.customer_id);
  return (
    <>
      {header}
      <ReceiptEntry
        mode={{
          kind: "apply",
          receipt: {
            id: r.id,
            number: r.number,
            customerName: r.customer_name,
            receivedOn: r.received_on,
            unapplied: r.unapplied,
          },
        }}
        initialCustomerId={r.customer_id}
        initialTickets={tickets}
      />
    </>
  );
}
