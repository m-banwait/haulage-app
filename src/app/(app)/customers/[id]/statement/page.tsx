import { Download, FileText } from "lucide-react";
import Link from "next/link";
import { defaultStatementRange, statementData } from "@/domain/collections";
import { isIsoDate, formatDate } from "@/lib/dates";
import { formatCents } from "@/lib/money";
import { Forbidden, PageHeader } from "@/components/ui";
import { can } from "@/server/context";
import { loadOr404, readParams, type SearchParams } from "@/server/page";
import { requireCtx } from "@/server/session";

export const metadata = { title: "Customer statement" };

/** R04: invoices, credits, payments and the running balance for a period, then what is still open. */
export default async function StatementPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: SearchParams;
}) {
  const ctx = await requireCtx();
  if (!can(ctx, "receipt.post") && !can(ctx, "receipt.reverse"))
    return <Forbidden what="customer statements" />;
  const { id } = await params;
  const sp = await readParams(searchParams);
  const d = defaultStatementRange(ctx);
  const range = { from: isIsoDate(sp.from) ? sp.from : d.from, to: isIsoDate(sp.to) ? sp.to : d.to };
  const s = await loadOr404(statementData(ctx, id, range));
  const pdf = `/api/customers/${id}/statement?from=${range.from}&to=${range.to}`;

  return (
    <>
      <PageHeader
        crumbs={[
          { href: "/customers", label: "Customers" },
          { href: `/customers/${id}`, label: s.customer_name },
        ]}
        title="Statement"
        subtitle={`${s.customer_name} · ${formatDate(range.from)} to ${formatDate(range.to)}`}
        actions={
          <>
            <a className="btn" href={pdf} target="_blank" rel="noopener">
              <FileText size={16} aria-hidden /> Open PDF
            </a>
            <a className="btn btn-primary" href={`${pdf}&download=1`}>
              <Download size={16} aria-hidden /> Download PDF
            </a>
          </>
        }
      />
      <form className="card filters" method="get" aria-label="Statement period">
        <div className="field">
          <label htmlFor="s-from">From</label>
          <input id="s-from" type="date" name="from" defaultValue={range.from} />
        </div>
        <div className="field">
          <label htmlFor="s-to">To</label>
          <input id="s-to" type="date" name="to" defaultValue={range.to} />
        </div>
        <div className="row">
          <button className="btn btn-primary" type="submit">
            Show
          </button>
        </div>
      </form>

      <div className="grid grid-main-side">
        <div className="stack">
          <section className="card flush" aria-labelledby="activity-h">
            <div className="card-header">
              <h2 id="activity-h">Activity</h2>
            </div>
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th scope="col">Date</th>
                    <th scope="col">Document</th>
                    <th scope="col">Details</th>
                    <th scope="col" className="num">
                      Charges
                    </th>
                    <th scope="col" className="num">
                      Payments and credits
                    </th>
                    <th scope="col" className="num">
                      Balance
                    </th>
                  </tr>
                </thead>
                <tbody>
                  <tr>
                    <td className="nowrap">{formatDate(range.from)}</td>
                    <td colSpan={4}>Opening balance</td>
                    <td className="num">{formatCents(s.opening)}</td>
                  </tr>
                  {s.activity.map((a, i) => (
                    <tr key={i}>
                      <td className="nowrap">{formatDate(a.date)}</td>
                      <td className="nowrap">
                        {a.type} {a.document}
                      </td>
                      <td>{a.detail}</td>
                      <td className="num">{a.charge !== null ? formatCents(a.charge) : ""}</td>
                      <td className="num">{a.credit !== null ? formatCents(a.credit) : ""}</td>
                      <td className="num">{formatCents(a.balance)}</td>
                    </tr>
                  ))}
                </tbody>
                <tfoot>
                  <tr>
                    <td colSpan={5}>Balance on {formatDate(range.to)}</td>
                    <td className="num">{formatCents(s.closing)}</td>
                  </tr>
                </tfoot>
              </table>
            </div>
          </section>

          <section className="card flush" aria-labelledby="open-h">
            <div className="card-header">
              <h2 id="open-h">Invoices open on {formatDate(range.to)}</h2>
            </div>
            {s.openInvoices.length === 0 ? (
              <div className="empty">Nothing was open on that date.</div>
            ) : (
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th scope="col">Invoice</th>
                      <th scope="col">Date</th>
                      <th scope="col">Due</th>
                      <th scope="col" className="num">
                        Total
                      </th>
                      <th scope="col" className="num">
                        Paid
                      </th>
                      <th scope="col" className="num">
                        Open
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {s.openInvoices.map((i) => (
                      <tr key={i.number}>
                        <td>{i.number}</td>
                        <td className="nowrap">{formatDate(i.date)}</td>
                        <td className="nowrap">
                          {formatDate(i.due)}
                          {i.daysOverdue > 0 ? (
                            <div className="meta err-text">{i.daysOverdue} days late</div>
                          ) : null}
                        </td>
                        <td className="num">{formatCents(i.total)}</td>
                        <td className="num">{formatCents(i.paid)}</td>
                        <td className="num">{formatCents(i.open)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </div>
        <aside className="stack">
          <section className="card" aria-labelledby="summary-h">
            <h2 id="summary-h">On {formatDate(range.to)}</h2>
            <dl className="totals">
              {s.aging.map((a) => (
                <div key={a.label}>
                  <dt>{a.label}</dt>
                  <dd>{formatCents(a.amount)}</dd>
                </div>
              ))}
              <div>
                <dt>Open invoices</dt>
                <dd>{formatCents(s.openTotal)}</dd>
              </div>
              <div>
                <dt>Unapplied money</dt>
                <dd>{s.unapplied ? formatCents(-s.unapplied) : formatCents(0)}</dd>
              </div>
              <div className="totals-grand">
                <dt>Balance owing</dt>
                <dd>{formatCents(s.closing)}</dd>
              </div>
            </dl>
            <p className="small">
              The statement is made fresh each time from the records.{" "}
              <Link href={`/customers/${id}`}>Back to customer</Link>
            </p>
          </section>
        </aside>
      </div>
    </>
  );
}
