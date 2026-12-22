import Link from "next/link";
import { createInvoiceAction } from "@/app/actions/invoices";
import { unbilledByCustomer } from "@/domain/billingReports";
import { listCustomers } from "@/domain/directory";
import { listInvoices } from "@/domain/invoices";
import { formatDate } from "@/lib/dates";
import { ActionForm, SelectField, SubmitButton } from "@/components/forms";
import { EmptyState, Forbidden, PageHeader } from "@/components/ui";
import { can } from "@/server/context";
import { readParams, type SearchParams } from "@/server/page";
import { requireCtx } from "@/server/session";

export const metadata = { title: "New invoice" };

export default async function NewInvoicePage({ searchParams }: { searchParams: SearchParams }) {
  const ctx = await requireCtx();
  if (!can(ctx, "invoice.manage")) return <Forbidden what="invoices" />;
  const params = await readParams(searchParams);
  const [customers, unbilled, drafts] = await Promise.all([
    listCustomers(ctx, { status: "active" }),
    unbilledByCustomer(ctx),
    listInvoices(ctx, { status: "draft" }),
  ]);
  const waiting = new Map(unbilled.map((u) => [u.customer_id, u.tickets - u.on_drafts]));
  const options = customers
    .map((c) => {
      const n = waiting.get(c.id) ?? 0;
      return {
        value: c.id,
        label: `${c.name} — ${n === 0 ? "no approved tickets waiting" : `${n} approved ticket${n === 1 ? "" : "s"} to invoice`}`,
        n,
      };
    })
    .sort((a, b) => (b.n > 0 ? 1 : 0) - (a.n > 0 ? 1 : 0) || a.label.localeCompare(b.label));

  return (
    <>
      <PageHeader
        crumbs={[{ href: "/invoices", label: "Invoices" }]}
        title="New invoice"
        subtitle="Choose the customer. Next you tick the approved tickets to bill; nothing is numbered until you issue it."
      />
      <div className="grid grid-main-side">
        <section className="card" aria-labelledby="customer-h">
          <h2 id="customer-h">Customer</h2>
          {customers.length === 0 ? (
            <EmptyState
              title="No customers yet"
              action={
                <Link className="btn btn-primary" href="/customers/new">
                  Add a customer
                </Link>
              }
            />
          ) : (
            <ActionForm action={createInvoiceAction} className="stack-form">
              <SelectField
                name="customer_id"
                label="Bill to"
                required
                options={options.map(({ value, label }) => ({ value, label }))}
                defaultValue={params.customer ?? null}
                placeholder="Choose a customer"
                hint="One invoice holds one customer's tickets. Archived customers are not listed."
              />
              <div className="form-actions">
                <SubmitButton pendingLabel="Starting…">Start invoice</SubmitButton>
                <Link className="btn btn-ghost" href="/invoices">
                  Cancel
                </Link>
              </div>
            </ActionForm>
          )}
        </section>
        <aside className="card" aria-labelledby="drafts-h">
          <h2 id="drafts-h">Drafts in progress</h2>
          {drafts.length === 0 ? (
            <p className="meta">No drafts. Tickets on a draft are reserved so no one else can bill them.</p>
          ) : (
            <ul className="plain-list">
              {drafts.map((d) => (
                <li key={d.id}>
                  <Link href={`/invoices/${d.id}`}>{d.customer_name}</Link>{" "}
                  <span className="meta">
                    · {d.line_count} ticket{d.line_count === 1 ? "" : "s"} · started by {d.created_by_name}{" "}
                    {formatDate(d.created_at.toISOString().slice(0, 10))}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </aside>
      </div>
    </>
  );
}
