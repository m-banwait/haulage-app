import Link from "next/link";
import {
  AGING_BUCKETS,
  AGING_LABEL,
  ALLOCATION_EVENT_LABEL,
  agingAsOf,
  allocationHistory,
  receiptsByMonth,
} from "@/domain/collections";
import { listReceipts } from "@/domain/receipts";
import { formatDate, formatMonth, isIsoDate, todayIn } from "@/lib/dates";
import { formatCents } from "@/lib/money";
import { EmptyState } from "@/components/ui";
import type { Ctx } from "@/server/context";

/**
 * v0.3 reports: customer balances and aging on a chosen date, unapplied money, receipts by
 * month and the history of every application and reversal. Each total is computed once per
 * allocation, before any join to tickets, so nothing is counted twice.
 */
export async function ReceiptReports({
  ctx,
  params,
}: {
  ctx: Ctx;
  params: Record<string, string | undefined>;
}) {
  const today = todayIn(ctx.timezone);
  const asOf = isIsoDate(params.as_of) && params.as_of <= today ? params.as_of : today;
  const [aging, months, unapplied, history] = await Promise.all([
    agingAsOf(ctx, asOf),
    receiptsByMonth(ctx, 12),
    listReceipts(ctx, { view: "unapplied" }),
    allocationHistory(ctx, { from: params.from, to: params.to }),
  ]);
  const posted = months.reduce((s, m) => s + m.received, 0);

  return (
    <div className="stack">
      <section className="card flush" aria-labelledby="aging-h">
        <div className="card-header">
          <h2 id="aging-h">Customer balances and aging on {formatDate(asOf)}</h2>
          <a href={`/api/export/aging?as_of=${asOf}`}>Download CSV</a>
        </div>
        <form className="filters filters-compact" method="get" aria-label="Aging date">
          <input type="hidden" name="tab" value="receipts" />
          <div className="field">
            <label htmlFor="as-of">As of</label>
            <input id="as-of" type="date" name="as_of" max={today} defaultValue={asOf} />
          </div>
          <div className="row">
            <button className="btn btn-primary" type="submit">
              Show
            </button>
          </div>
        </form>
        {aging.rows.length === 0 ? (
          <EmptyState title="Nothing was owed on this date" />
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th scope="col">Customer</th>
                  {AGING_BUCKETS.map((b) => (
                    <th key={b} scope="col" className="num">
                      {AGING_LABEL[b]}
                    </th>
                  ))}
                  <th scope="col" className="num">
                    Open invoices
                  </th>
                  <th scope="col" className="num">
                    Unapplied
                  </th>
                  <th scope="col" className="num">
                    Balance
                  </th>
                </tr>
              </thead>
              <tbody>
                {aging.rows.map((r) => (
                  <tr key={r.customer_id}>
                    <td>
                      <Link href={`/customers/${r.customer_id}/statement?to=${asOf}`}>{r.customer_name}</Link>
                    </td>
                    {AGING_BUCKETS.map((b) => (
                      <td key={b} className={`num${b !== "current" && r.buckets[b] > 0 ? " err-text" : ""}`}>
                        {formatCents(r.buckets[b])}
                      </td>
                    ))}
                    <td className="num">{formatCents(r.open)}</td>
                    <td className="num">{r.unapplied ? formatCents(-r.unapplied) : formatCents(0)}</td>
                    <td className="num">
                      <strong>{formatCents(r.balance)}</strong>
                    </td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr>
                  <td>Total</td>
                  {AGING_BUCKETS.map((b) => (
                    <td key={b} className="num">
                      {formatCents(aging.totals.buckets[b])}
                    </td>
                  ))}
                  <td className="num">{formatCents(aging.totals.open)}</td>
                  <td className="num">
                    {aging.totals.unapplied ? formatCents(-aging.totals.unapplied) : formatCents(0)}
                  </td>
                  <td className="num">{formatCents(aging.totals.balance)}</td>
                </tr>
              </tfoot>
            </table>
          </div>
        )}
        <p className="meta card-note">
          Days late are counted from each invoice&apos;s due date. Only money applied, and reversals
          effective, on or before {formatDate(asOf)} are counted. Credited invoices drop out from their credit
          date.
        </p>
      </section>

      <div className="grid grid-2">
        <section className="card flush" aria-labelledby="unapplied-h">
          <div className="card-header">
            <h2 id="unapplied-h">Unapplied money today</h2>
            <Link href="/receipts?view=unapplied">Open the queue →</Link>
          </div>
          {unapplied.length === 0 ? (
            <EmptyState title="All money received is applied" />
          ) : (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th scope="col">Receipt</th>
                    <th scope="col">Customer</th>
                    <th scope="col">Decision</th>
                    <th scope="col" className="num">
                      Unapplied
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {unapplied.map((r) => (
                    <tr key={r.id}>
                      <td className="nowrap">
                        <Link href={`/receipts/${r.id}`}>{r.number}</Link>
                        <div className="meta">{formatDate(r.received_on)}</div>
                      </td>
                      <td>{r.customer_name}</td>
                      <td>
                        {r.unapplied_treatment === "review" ? (
                          <span className="warn-text">Needs a decision</span>
                        ) : r.unapplied_treatment === "advance" ? (
                          "Advance (HST reported)"
                        ) : r.unapplied_treatment === "deposit" ? (
                          "Deposit"
                        ) : (
                          "Overpayment"
                        )}
                      </td>
                      <td className="num">{formatCents(r.unapplied)}</td>
                    </tr>
                  ))}
                </tbody>
                <tfoot>
                  <tr>
                    <td colSpan={3}>Total</td>
                    <td className="num">{formatCents(unapplied.reduce((s, r) => s + r.unapplied, 0))}</td>
                  </tr>
                </tfoot>
              </table>
            </div>
          )}
        </section>

        <section className="card flush" aria-labelledby="months-h">
          <div className="card-header">
            <h2 id="months-h">Receipts by month received</h2>
          </div>
          {months.length === 0 ? (
            <EmptyState title="No receipts in the last 12 months" />
          ) : (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th scope="col">Month</th>
                    <th scope="col" className="num">
                      Receipts
                    </th>
                    <th scope="col" className="num">
                      Received
                    </th>
                    <th scope="col" className="num">
                      Applied now
                    </th>
                    <th scope="col" className="num">
                      Reversed
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {months.map((m) => (
                    <tr key={m.month}>
                      <td>
                        <Link href={`/receipts?from=${m.month}-01&to=${monthEnd(m.month)}`}>
                          {formatMonth(m.month)}
                        </Link>
                      </td>
                      <td className="num">{m.receipts}</td>
                      <td className="num">{formatCents(m.received)}</td>
                      <td className="num">{formatCents(m.applied_now)}</td>
                      <td className="num">{m.reversed ? formatCents(m.reversed) : formatCents(0)}</td>
                    </tr>
                  ))}
                </tbody>
                <tfoot>
                  <tr>
                    <td colSpan={2}>12 months</td>
                    <td className="num">{formatCents(posted)}</td>
                    <td className="num">{formatCents(months.reduce((s, m) => s + m.applied_now, 0))}</td>
                    <td className="num">{formatCents(months.reduce((s, m) => s + m.reversed, 0))}</td>
                  </tr>
                </tfoot>
              </table>
            </div>
          )}
        </section>
      </div>

      <section className="card flush" aria-labelledby="history-h">
        <div className="card-header">
          <h2 id="history-h">Allocation history</h2>
        </div>
        <form className="filters filters-compact" method="get" aria-label="Allocation history dates">
          <input type="hidden" name="tab" value="receipts" />
          <input type="hidden" name="as_of" value={asOf} />
          <div className="field">
            <label htmlFor="h-from">Effective from</label>
            <input id="h-from" type="date" name="from" defaultValue={params.from} />
          </div>
          <div className="field">
            <label htmlFor="h-to">to</label>
            <input id="h-to" type="date" name="to" defaultValue={params.to} />
          </div>
          <div className="row">
            <button className="btn btn-primary" type="submit">
              Show
            </button>
          </div>
        </form>
        {history.length === 0 ? (
          <EmptyState title="No money applied or reversed in this range" />
        ) : (
          <div className="table-wrap tall">
            <table>
              <thead>
                <tr>
                  <th scope="col">Effective</th>
                  <th scope="col">What</th>
                  <th scope="col">Receipt · customer</th>
                  <th scope="col">Invoice · workslip</th>
                  <th scope="col">By · reason</th>
                  <th scope="col" className="num">
                    Amount
                  </th>
                </tr>
              </thead>
              <tbody>
                {history.map((e, i) => (
                  <tr key={i}>
                    <td className="nowrap">{formatDate(e.date)}</td>
                    <td>{ALLOCATION_EVENT_LABEL[e.kind]}</td>
                    <td className="cell-links">
                      <Link href={`/receipts/${e.receipt_id}`}>{e.receipt_number}</Link>
                      <div className="meta">{e.customer_name}</div>
                    </td>
                    <td className="cell-links">
                      <Link href={`/invoices/${e.invoice_id}`}>{e.invoice_number}</Link> ·{" "}
                      <Link href={`/workslips/${e.workslip_id}`}>{e.workslip_number}</Link>
                    </td>
                    <td>
                      {e.by_name}
                      {e.reason ? <div className="meta">{e.reason}</div> : null}
                    </td>
                    <td className="num">{formatCents(e.amount)}</td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr>
                  <td colSpan={5}>Net applied by these entries</td>
                  <td className="num">{formatCents(history.reduce((s, e) => s + e.amount, 0))}</td>
                </tr>
              </tfoot>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}

function monthEnd(month: string): string {
  const [y, m] = month.split("-").map(Number) as [number, number];
  const d = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return `${month}-${String(d).padStart(2, "0")}`;
}
