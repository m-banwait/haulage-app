import { Plus } from "lucide-react";
import Link from "next/link";
import { listCustomers } from "@/domain/directory";
import { listReceipts, TREATMENT_LABEL, type ReceiptFilters } from "@/domain/receipts";
import { formatDate } from "@/lib/dates";
import { formatCents } from "@/lib/money";
import { ReceiptStatusBadge } from "@/components/receipt-parts";
import { EmptyState, Forbidden, PageHeader, Tabs, withParams } from "@/components/ui";
import { can } from "@/server/context";
import { readParams, type SearchParams } from "@/server/page";
import { requireCtx } from "@/server/session";

export const metadata = { title: "Receipts" };

const VIEWS = ["all", "unapplied", "review", "reversed"] as const;
type View = (typeof VIEWS)[number];

/** R01–R03: money received from customers, with the queue of money still to apply. */
export default async function ReceiptsPage({ searchParams }: { searchParams: SearchParams }) {
  const ctx = await requireCtx();
  if (!can(ctx, "receipt.post") && !can(ctx, "receipt.reverse")) return <Forbidden what="receipts" />;
  const params = await readParams(searchParams);
  const view: View = (VIEWS as readonly string[]).includes(params.view ?? "") ? (params.view as View) : "all";
  const base: ReceiptFilters = { customerId: params.customer, from: params.from, to: params.to, q: params.q };
  const [all, unapplied, review, reversed, customers] = await Promise.all([
    listReceipts(ctx, base),
    listReceipts(ctx, { ...base, view: "unapplied" }),
    listReceipts(ctx, { ...base, view: "review" }),
    listReceipts(ctx, { ...base, view: "reversed" }),
    listCustomers(ctx, { status: "all" }),
  ]);
  const rows =
    view === "unapplied" ? unapplied : view === "review" ? review : view === "reversed" ? reversed : all;
  const hasFilters = Boolean(params.customer || params.from || params.to || params.q);
  const tabs = [
    { key: "all", label: "All receipts", count: all.length },
    { key: "unapplied", label: "Unapplied money", count: unapplied.length },
    { key: "review", label: "Needs a decision", count: review.length },
    { key: "reversed", label: "Reversed", count: reversed.length },
  ];
  const totals = rows.reduce(
    (t, r) => ({
      amount: t.amount + (r.status === "posted" ? r.amount : 0),
      applied: t.applied + r.applied,
      unapplied: t.unapplied + r.unapplied,
    }),
    { amount: 0, applied: 0, unapplied: 0 },
  );

  return (
    <>
      <PageHeader
        title="Receipts"
        subtitle="Money received from customers and the tickets it pays. A receipt never changes; corrections are recorded beside it."
        actions={
          can(ctx, "receipt.post") ? (
            <Link className="btn btn-primary" href="/receipts/new">
              <Plus size={16} aria-hidden /> Record receipt
            </Link>
          ) : null
        }
      />

      <form className="card filters" method="get" action="/receipts" aria-label="Filter receipts">
        <input type="hidden" name="view" value={view} />
        <div className="field">
          <label htmlFor="f-q">Number, reference or customer</label>
          <input id="f-q" type="search" name="q" defaultValue={params.q} />
        </div>
        <div className="field">
          <label htmlFor="f-customer">Customer</label>
          <select id="f-customer" name="customer" defaultValue={params.customer ?? ""}>
            <option value="">All customers</option>
            {customers.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label htmlFor="f-from">Received from</label>
          <input id="f-from" type="date" name="from" defaultValue={params.from} />
        </div>
        <div className="field">
          <label htmlFor="f-to">to</label>
          <input id="f-to" type="date" name="to" defaultValue={params.to} />
        </div>
        <div className="row">
          <button className="btn btn-primary" type="submit">
            Apply
          </button>
          {hasFilters ? (
            <Link className="btn btn-ghost" href={`/receipts?view=${view}`}>
              Clear
            </Link>
          ) : null}
        </div>
      </form>

      <Tabs
        current={view}
        tabs={tabs.map((t) => ({ ...t, href: withParams("/receipts", params, { view: t.key }) }))}
      />

      {view === "review" ? (
        <p className="small">
          Money not yet applied to a ticket needs a decision by a tax reviewer before the GST/HST period is
          closed: an advance for future work (its HST is reported when received), a deposit, or an
          overpayment.
        </p>
      ) : view === "unapplied" ? (
        <p className="small">
          Open a receipt and choose “Apply money” to put its unapplied money on tickets.
        </p>
      ) : null}

      <section className="card flush" aria-label={tabs.find((t) => t.key === view)!.label}>
        {rows.length === 0 ? (
          hasFilters ? (
            <EmptyState
              title="No receipts match these filters"
              action={<Link href={`/receipts?view=${view}`}>Clear filters</Link>}
            />
          ) : view === "all" ? (
            <EmptyState
              title="No receipts yet"
              action={
                can(ctx, "receipt.post") ? (
                  <Link className="btn btn-primary" href="/receipts/new">
                    Record receipt
                  </Link>
                ) : null
              }
            >
              When a customer pays, record the money here and apply it to the tickets it pays.
            </EmptyState>
          ) : (
            <EmptyState
              title={
                view === "unapplied"
                  ? "All money received is applied"
                  : view === "review"
                    ? "Nothing needs a decision"
                    : "No reversed receipts"
              }
            />
          )
        ) : (
          <div className="table-wrap tall">
            <table>
              <thead>
                <tr>
                  <th scope="col">Receipt</th>
                  <th scope="col">Received</th>
                  <th scope="col">Customer</th>
                  <th scope="col">Method · reference</th>
                  <th scope="col">Status</th>
                  <th scope="col" className="num">
                    Amount (CAD)
                  </th>
                  <th scope="col" className="num">
                    Applied
                  </th>
                  <th scope="col" className="num">
                    Unapplied
                  </th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.id}>
                    <td className="nowrap">
                      <Link href={`/receipts/${r.id}`}>{r.number}</Link>
                    </td>
                    <td className="nowrap">{formatDate(r.received_on)}</td>
                    <td>
                      <Link href={`/customers/${r.customer_id}`}>{r.customer_name}</Link>
                    </td>
                    <td>
                      {r.method_name}
                      {r.reference ? <div className="meta">{r.reference}</div> : null}
                    </td>
                    <td>
                      <ReceiptStatusBadge status={r.status} unapplied={r.unapplied} />
                      {r.unapplied > 0 && r.unapplied_treatment !== "review" ? (
                        <div className="meta">{TREATMENT_LABEL[r.unapplied_treatment].split(" (")[0]}</div>
                      ) : null}
                    </td>
                    <td className="num">
                      {r.status === "reversed" ? <s>{formatCents(r.amount)}</s> : formatCents(r.amount)}
                    </td>
                    <td className="num">{formatCents(r.applied)}</td>
                    <td className="num">
                      {r.unapplied > 0 ? <strong>{formatCents(r.unapplied)}</strong> : formatCents(0)}
                    </td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr>
                  <td colSpan={5}>
                    {rows.length} receipt{rows.length === 1 ? "" : "s"}
                    {view !== "reversed" && rows.some((r) => r.status === "reversed")
                      ? " (reversed amounts not counted)"
                      : ""}
                  </td>
                  <td className="num">{formatCents(totals.amount)}</td>
                  <td className="num">{formatCents(totals.applied)}</td>
                  <td className="num">{formatCents(totals.unapplied)}</td>
                </tr>
              </tfoot>
            </table>
          </div>
        )}
      </section>
      <p className="meta">
        Amounts in Canadian dollars, by the date the money was received. Balances by customer and aging are in
        Reports → Receipts.
      </p>
    </>
  );
}
