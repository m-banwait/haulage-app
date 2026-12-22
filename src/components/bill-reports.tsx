import Link from "next/link";
import { payeeReport } from "@/domain/payableViews";
import { addDays, formatDate, isIsoDate, todayIn } from "@/lib/dates";
import { formatCents } from "@/lib/money";
import { PAY_ORDER, payShort } from "@/components/bill-parts";
import { EmptyState } from "@/components/ui";
import type { Ctx } from "@/server/context";

/**
 * v0.4 report: what each driver and broker is owed, ticket by ticket status, for work done in a
 * date range. The gross margin (customer charge less agreed pay) is shown only to people who can
 * see rates.
 */
export async function BillReports({ ctx, params }: { ctx: Ctx; params: Record<string, string | undefined> }) {
  const today = todayIn(ctx.timezone);
  const from = isIsoDate(params.from) ? params.from : addDays(today, -90);
  const to = isIsoDate(params.to) && params.to >= from ? params.to : today;
  const report = await payeeReport(ctx, { from, to });
  const total = (pick: (r: (typeof report.rows)[number]) => number) =>
    report.rows.reduce((a, r) => a + pick(r), 0);
  const missing = total((r) => r.missing);
  const pct = (inv: number, cost: number) => (inv > 0 ? `${(((inv - cost) / inv) * 100).toFixed(1)}%` : "—");

  return (
    <div className="stack">
      <section className="card flush" aria-labelledby="payees-h">
        <div className="card-header">
          <h2 id="payees-h">
            Driver and broker pay for work from {formatDate(from)} to {formatDate(to)}
          </h2>
        </div>
        <form className="filters filters-compact" method="get" aria-label="Work dates">
          <input type="hidden" name="tab" value="bills" />
          <div className="field">
            <label htmlFor="bills-from">Work from</label>
            <input id="bills-from" type="date" name="from" defaultValue={from} />
          </div>
          <div className="field">
            <label htmlFor="bills-to">to</label>
            <input id="bills-to" type="date" name="to" defaultValue={to} />
          </div>
          <div className="row">
            <button className="btn btn-primary" type="submit">
              Show
            </button>
          </div>
        </form>
        {report.rows.length === 0 ? (
          <EmptyState title="No approved tickets in these dates" />
        ) : (
          <div className="table-wrap tall">
            <table>
              <caption className="sr-only">Agreed pay by driver or broker and pay status</caption>
              <thead>
                <tr>
                  <th scope="col">Driver or broker</th>
                  {PAY_ORDER.map((s) => (
                    <th key={s} scope="col" className="num">
                      {payShort(s)}
                    </th>
                  ))}
                  {report.showMargin ? (
                    <>
                      <th scope="col" className="num">
                        Customer charge
                      </th>
                      <th scope="col" className="num">
                        Margin
                      </th>
                    </>
                  ) : null}
                </tr>
              </thead>
              <tbody>
                {report.rows.map((r) => (
                  <tr key={r.payee_id}>
                    <td>
                      <Link href={`/${r.payee_type === "driver" ? "drivers" : "brokers"}/${r.payee_id}`}>
                        {r.payee_name}
                      </Link>
                      <div className="meta">
                        {r.payee_type === "driver" ? "Driver" : "Broker"}
                        {r.missing ? (
                          <span className="warn-text"> · {r.missing} without agreed pay</span>
                        ) : null}
                      </div>
                    </td>
                    {PAY_ORDER.map((s) => (
                      <td key={s} className="num">
                        {r.counts[s] ? (
                          <>
                            {formatCents(r.amounts[s])}
                            <div className="meta">{r.counts[s]}</div>
                          </>
                        ) : (
                          <span className="meta">—</span>
                        )}
                      </td>
                    ))}
                    {report.showMargin ? (
                      <>
                        <td className="num">{formatCents(r.invoiced)}</td>
                        <td className="num">
                          {formatCents(r.invoiced - r.cost)}
                          <div className="meta">{pct(r.invoiced, r.cost)}</div>
                        </td>
                      </>
                    ) : null}
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr>
                  <th scope="row">Total</th>
                  {PAY_ORDER.map((s) => (
                    <td key={s} className="num">
                      <strong>{formatCents(total((r) => r.amounts[s]))}</strong>
                      <div className="meta">{total((r) => r.counts[s])}</div>
                    </td>
                  ))}
                  {report.showMargin ? (
                    <>
                      <td className="num">
                        <strong>{formatCents(total((r) => r.invoiced))}</strong>
                      </td>
                      <td className="num">
                        <strong>{formatCents(total((r) => r.invoiced - r.cost))}</strong>
                        <div className="meta">
                          {pct(
                            total((r) => r.invoiced),
                            total((r) => r.cost),
                          )}
                        </div>
                      </td>
                    </>
                  ) : null}
                </tr>
              </tfoot>
            </table>
          </div>
        )}
        <p className="card-note small">
          Amounts are agreed pay before GST/HST, by the date the work was done.
          {missing
            ? ` ${missing} ticket${missing === 1 ? " has" : "s have"} no agreed pay yet: add the driver or broker's rate.`
            : ""}
          {report.showMargin
            ? " Margin uses only tickets that have both an invoice line and agreed pay."
            : ""}
        </p>
      </section>
    </div>
  );
}
