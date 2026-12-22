import { Plus } from "lucide-react";
import Link from "next/link";
import { unbilledByCustomer } from "@/domain/billingReports";
import { invoiceCollections } from "@/domain/collections";
import { listCustomers } from "@/domain/directory";
import { listCreditNotes, listInvoices, type InvoiceStatus } from "@/domain/invoices";
import { addDays, compareDates, formatDate, instantToZoned, todayIn } from "@/lib/dates";
import { formatCents, sumAmounts } from "@/lib/money";
import { InvoiceStatusBadge } from "@/components/invoice-parts";
import { CollectionBadge } from "@/components/receipt-parts";
import { Badge, Dash, EmptyState, Forbidden, Notice, PageHeader, Tabs, withParams } from "@/components/ui";
import { can } from "@/server/context";
import { readParams, type SearchParams } from "@/server/page";
import { requireCtx } from "@/server/session";

export const metadata = { title: "Invoices" };

const VIEWS = ["draft", "issued", "credited", "credit_notes", "unbilled"] as const;
type View = (typeof VIEWS)[number];

export default async function InvoicesPage({ searchParams }: { searchParams: SearchParams }) {
  const ctx = await requireCtx();
  if (!can(ctx, "invoice.manage")) return <Forbidden what="invoices" />;
  const params = await readParams(searchParams);
  const view: View = (VIEWS as readonly string[]).includes(params.view ?? "")
    ? (params.view as View)
    : "issued";
  const filters = { customerId: params.customer, from: params.from, to: params.to };
  const [drafts, issued, credited, credits, unbilled, customers] = await Promise.all([
    listInvoices(ctx, { ...filters, status: "draft" }),
    listInvoices(ctx, { ...filters, status: "issued" }),
    listInvoices(ctx, { ...filters, status: "credited" }),
    listCreditNotes(ctx, filters),
    unbilledByCustomer(ctx),
    listCustomers(ctx, { status: "all" }),
  ]);
  const today = todayIn(ctx.timezone);
  const unbilledTickets = unbilled.reduce((s, r) => s + r.tickets - r.on_drafts, 0);
  const rows = view === "draft" ? drafts : view === "issued" ? issued : view === "credited" ? credited : [];
  const hasFilters = Boolean(params.customer || params.from || params.to);
  const money =
    view === "issued"
      ? await invoiceCollections(
          ctx,
          rows.map((r) => r.id),
        )
      : {};
  const showMoney = view === "issued" && (can(ctx, "receipt.post") || can(ctx, "receipt.reverse"));
  const tabs = [
    { key: "draft", label: "Drafts", count: drafts.length },
    { key: "issued", label: "Issued", count: issued.length },
    { key: "credited", label: "Credited", count: credited.length },
    { key: "credit_notes", label: "Credit notes", count: credits.length },
    { key: "unbilled", label: "Approved, not invoiced", count: unbilledTickets },
  ];

  return (
    <>
      {params.done === "discarded" ? (
        <Notice tone="ok">Draft discarded. Its tickets are free to invoice again.</Notice>
      ) : null}
      <PageHeader
        title="Invoices"
        subtitle="Customer invoices built from approved workslips. One line per ticket; issued invoices never change."
        actions={
          <Link className="btn btn-primary" href="/invoices/new">
            <Plus size={16} aria-hidden /> New invoice
          </Link>
        }
      />

      {view !== "unbilled" ? (
        <form className="card filters" method="get" action="/invoices" aria-label="Filter invoices">
          <input type="hidden" name="view" value={view} />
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
            <label htmlFor="f-from">
              {view === "credit_notes" ? "Credit date from" : "Invoice date from"}
            </label>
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
              <Link className="btn btn-ghost" href={`/invoices?view=${view}`}>
                Clear
              </Link>
            ) : null}
          </div>
        </form>
      ) : null}

      <Tabs
        current={view}
        tabs={tabs.map((t) => ({ ...t, href: withParams("/invoices", params, { view: t.key, done: null }) }))}
      />

      {view === "unbilled" ? (
        <section className="card flush" aria-label="Approved work not yet invoiced">
          {unbilled.length === 0 ? (
            <EmptyState title="Every approved ticket is on an invoice" />
          ) : (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th scope="col">Customer</th>
                    <th scope="col" className="num">
                      Not on an invoice
                    </th>
                    <th scope="col" className="num">
                      On a draft
                    </th>
                    <th scope="col">Oldest work</th>
                    <th scope="col">Newest work</th>
                    <th scope="col">
                      <span className="sr-only">Action</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {unbilled.map((u) => (
                    <tr key={u.customer_id}>
                      <td>
                        <Link href={`/customers/${u.customer_id}`}>{u.customer_name}</Link>
                      </td>
                      <td className="num">{u.tickets - u.on_drafts}</td>
                      <td className="num">{u.on_drafts || <Dash />}</td>
                      <td className="nowrap">
                        {formatDate(u.oldest)}
                        {compareDates(u.oldest, addDays(today, -30)) < 0 ? (
                          <>
                            {" "}
                            <Badge tone="warn">! Over 30 days</Badge>
                          </>
                        ) : null}
                      </td>
                      <td className="nowrap">{formatDate(u.newest)}</td>
                      <td>
                        <Link className="btn btn-sm" href={`/invoices/new?customer=${u.customer_id}`}>
                          Invoice this customer
                        </Link>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      ) : view === "credit_notes" ? (
        <section className="card flush" aria-label="Credit notes">
          {credits.length === 0 ? (
            <EmptyState title={hasFilters ? "No credit notes match these filters" : "No credit notes yet"}>
              A credit note cancels an issued invoice in full. Open the invoice to credit it.
            </EmptyState>
          ) : (
            <div className="table-wrap tall">
              <table>
                <thead>
                  <tr>
                    <th scope="col">Credit note</th>
                    <th scope="col">Date</th>
                    <th scope="col">Customer</th>
                    <th scope="col">Cancels</th>
                    <th scope="col">Reason</th>
                    <th scope="col" className="num">
                      Credit (CAD)
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {credits.map((c) => (
                    <tr key={c.id}>
                      <td className="nowrap">
                        <a href={`/api/credit-notes/${c.id}/pdf`} target="_blank" rel="noopener">
                          {c.number}
                        </a>
                      </td>
                      <td className="nowrap">{formatDate(c.credit_date)}</td>
                      <td>{c.customer_name}</td>
                      <td className="nowrap">
                        <Link href={`/invoices/${c.invoice_id}`}>{c.invoice_number}</Link>
                      </td>
                      <td>{c.reason}</td>
                      <td className="num">{formatCents(-c.gross)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      ) : (
        <section className="card flush" aria-label={`${tabs.find((t) => t.key === view)!.label} invoices`}>
          {rows.length === 0 ? (
            hasFilters ? (
              <EmptyState
                title="No invoices match these filters"
                action={<Link href={`/invoices?view=${view}`}>Clear filters</Link>}
              />
            ) : view === "draft" ? (
              <EmptyState
                title="No drafts"
                action={
                  <Link className="btn btn-primary" href="/invoices/new">
                    New invoice
                  </Link>
                }
              >
                Start an invoice, tick the approved tickets to bill, then review and issue it.
              </EmptyState>
            ) : (
              <EmptyState title={view === "issued" ? "No issued invoices yet" : "No credited invoices"} />
            )
          ) : (
            <div className="table-wrap tall">
              <table>
                <thead>
                  <tr>
                    <th scope="col">Invoice</th>
                    <th scope="col">{view === "draft" ? "Started" : "Date"}</th>
                    <th scope="col">Customer</th>
                    <th scope="col" className="num">
                      Tickets
                    </th>
                    {view === "draft" ? null : <th scope="col">Due</th>}
                    <th scope="col">Status</th>
                    <th scope="col" className="num">
                      Before tax
                    </th>
                    <th scope="col" className="num">
                      Tax
                    </th>
                    <th scope="col" className="num">
                      Total (CAD)
                    </th>
                    {showMoney ? (
                      <th scope="col" className="num">
                        Open
                      </th>
                    ) : null}
                  </tr>
                </thead>
                <tbody>
                  {rows.map((i) => (
                    <tr key={i.id}>
                      <td className="nowrap">
                        <Link href={`/invoices/${i.id}`}>{i.number ?? "Draft"}</Link>
                        {i.replaces_number ? <div className="meta">Replaces {i.replaces_number}</div> : null}
                        {i.credit_note_number ? (
                          <div className="meta">Credited by {i.credit_note_number}</div>
                        ) : null}
                      </td>
                      <td className="nowrap">
                        {i.invoice_date
                          ? formatDate(i.invoice_date)
                          : formatDate(instantToZoned(i.created_at, ctx.timezone).date)}
                        {view === "draft" ? <div className="meta">{i.created_by_name}</div> : null}
                      </td>
                      <td>
                        <Link href={`/customers/${i.customer_id}`}>{i.customer_name}</Link>
                      </td>
                      <td className="num">{i.line_count}</td>
                      {view === "draft" ? null : (
                        <td className="nowrap">
                          {formatDate(i.due_date)}
                          <div className="meta">
                            {i.delivered_on
                              ? `Sent ${formatDate(i.delivered_on)}`
                              : "Not yet recorded as sent"}
                          </div>
                        </td>
                      )}
                      <td>
                        {showMoney && money[i.id] ? (
                          <CollectionBadge status={money[i.id]!.status} overdue={money[i.id]!.overdue} />
                        ) : (
                          <InvoiceStatusBadge status={i.status as InvoiceStatus} />
                        )}
                      </td>
                      <td className="num">{i.totals ? formatCents(i.totals.net) : <Dash />}</td>
                      <td className="num">{i.totals ? formatCents(i.totals.tax) : <Dash />}</td>
                      <td className="num">
                        {i.totals ? <strong>{formatCents(i.totals.gross)}</strong> : <Dash />}
                        {view === "draft" && !i.totals ? <div className="meta">Needs prices</div> : null}
                      </td>
                      {showMoney ? (
                        <td className="num">{money[i.id] ? formatCents(money[i.id]!.open) : <Dash />}</td>
                      ) : null}
                    </tr>
                  ))}
                </tbody>
                <tfoot>
                  <tr>
                    <td colSpan={view === "draft" ? 5 : 6}>
                      {rows.length} invoice{rows.length === 1 ? "" : "s"}
                    </td>
                    {(() => {
                      const t = sumAmounts(rows.flatMap((r) => (r.totals ? [r.totals] : [])));
                      return (
                        <>
                          <td className="num">{formatCents(t.net)}</td>
                          <td className="num">{formatCents(t.tax)}</td>
                          <td className="num">
                            <strong>{formatCents(t.gross)}</strong>
                          </td>
                          {showMoney ? (
                            <td className="num">
                              {formatCents(rows.reduce((x, r) => x + (money[r.id]?.open ?? 0), 0))}
                            </td>
                          ) : null}
                        </>
                      );
                    })()}
                  </tr>
                </tfoot>
              </table>
            </div>
          )}
        </section>
      )}
      <p className="meta">
        Amounts in Canadian dollars. Issued and credited invoices are dated by invoice date; drafts by the day
        they were started. Payment status counts receipts applied to each ticket; record payments in Receipts.
      </p>
    </>
  );
}
