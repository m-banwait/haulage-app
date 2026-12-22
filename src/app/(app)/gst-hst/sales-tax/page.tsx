import { Download } from "lucide-react";
import Link from "next/link";
import { REGISTER_EVENT_LABEL, registerPeriods, salesTaxRegister } from "@/domain/billingReports";
import { formatDate, todayIn } from "@/lib/dates";
import { formatCents, formatTaxRate } from "@/lib/money";
import { Badge, EmptyState, Forbidden, Notice, PageHeader } from "@/components/ui";
import { can } from "@/server/context";
import { readParams, type SearchParams } from "@/server/page";
import { requireCtx } from "@/server/session";

export const metadata = { title: "Sales tax register" };

const CODE_LABEL: Record<string, string> = {
  "HST-ON": "HST 13% (Ontario)",
  "ZR-FREIGHT": "Zero-rated freight",
  EXEMPT: "Exempt",
};

/** T03: sales tax recorded per invoice line, by reporting period. Read-only. */
export default async function SalesTaxRegisterPage({ searchParams }: { searchParams: SearchParams }) {
  const ctx = await requireCtx();
  if (!can(ctx, "tax.review") && !can(ctx, "tax.configure") && !can(ctx, "invoice.manage")) {
    return <Forbidden what="the sales tax register" />;
  }
  const sp = await readParams(searchParams);
  const periods = await registerPeriods(ctx);
  const today = todayIn(ctx.timezone);
  const current = periods.find((p) => p.start_date <= today && p.end_date >= today);
  const selectedId = sp.period ?? current?.id ?? periods[0]?.id;
  const reg =
    selectedId && periods.some((p) => p.id === selectedId) ? await salesTaxRegister(ctx, selectedId) : null;

  return (
    <>
      <PageHeader
        crumbs={can(ctx, "tax.configure") ? [{ href: "/gst-hst", label: "GST/HST" }] : undefined}
        title="Sales tax register"
        subtitle="HST charged on issued invoices and reversed by credit notes, in the reporting period of the document date."
        actions={
          reg ? (
            <a className="btn" href={`/api/export/sales-tax?period=${reg.period.id}`}>
              <Download size={16} aria-hidden /> Export CSV
            </a>
          ) : null
        }
      />
      {periods.length === 0 ? (
        <EmptyState
          title="No reporting periods yet"
          action={
            can(ctx, "tax.configure") ? (
              <Link className="btn btn-primary" href="/settings/gst-hst">
                Set up GST/HST periods
              </Link>
            ) : undefined
          }
        >
          Periods are generated in GST/HST settings.
        </EmptyState>
      ) : (
        <>
          <form className="card filters" method="get" aria-label="Choose a reporting period">
            <div className="field wide">
              <label htmlFor="r-period">Reporting period</label>
              <select id="r-period" name="period" defaultValue={selectedId}>
                {periods.map((p) => (
                  <option key={p.id} value={p.id}>
                    {formatDate(p.start_date)} – {formatDate(p.end_date)}
                    {p.status === "locked" ? " (locked)" : ""} · {p.event_count} entr
                    {p.event_count === 1 ? "y" : "ies"}
                  </option>
                ))}
              </select>
            </div>
            <div className="row">
              <button className="btn btn-primary" type="submit">
                Show
              </button>
            </div>
          </form>
          {reg ? (
            <>
              <div className="grid grid-4">
                <div className="card stat">
                  <span className="stat-label">Period</span>
                  <span className="stat-value" style={{ fontSize: 18 }}>
                    {formatDate(reg.period.start_date)} – {formatDate(reg.period.end_date)}
                  </span>
                  <span className="stat-note">
                    {reg.period.status === "locked" ? "Locked" : "Open"} · return due{" "}
                    {formatDate(reg.period.filing_due_date)}
                  </span>
                </div>
                <div className="card stat">
                  <span className="stat-label">Sales recorded</span>
                  <span className="stat-value">{formatCents(reg.totals.base)}</span>
                  <span className="stat-note">{reg.rows.length} line entries</span>
                </div>
                <div className="card stat">
                  <span className="stat-label">HST charged</span>
                  <span className="stat-value">{formatCents(reg.totals.tax)}</span>
                  <span className="stat-note">After credit notes in this period</span>
                </div>
                <div className="card stat">
                  <span className="stat-label">To review</span>
                  <span className="stat-value">{reg.flagged}</span>
                  <span className="stat-note">Invoiced over 30 days after the work</span>
                </div>
              </div>
              <Notice tone="info">
                This is the sales side only. Input tax credits, adjustments and the return worksheet arrive in
                a later version; nothing is filed with the CRA from the app.
              </Notice>
              {reg.byCode.length > 0 ? (
                <section className="card flush" aria-labelledby="codes-h">
                  <div className="card-header">
                    <h2 id="codes-h">By tax treatment</h2>
                  </div>
                  <div className="table-wrap">
                    <table>
                      <thead>
                        <tr>
                          <th scope="col">Treatment</th>
                          <th scope="col" className="num">
                            Entries
                          </th>
                          <th scope="col" className="num">
                            Sales
                          </th>
                          <th scope="col" className="num">
                            Tax
                          </th>
                        </tr>
                      </thead>
                      <tbody>
                        {reg.byCode.map((c) => (
                          <tr key={c.tax_code}>
                            <td>{CODE_LABEL[c.tax_code] ?? c.tax_code}</td>
                            <td className="num">{c.count}</td>
                            <td className="num">{formatCents(c.base)}</td>
                            <td className="num">{formatCents(c.tax)}</td>
                          </tr>
                        ))}
                      </tbody>
                      <tfoot>
                        <tr>
                          <td>Total</td>
                          <td className="num">{reg.rows.length}</td>
                          <td className="num">{formatCents(reg.totals.base)}</td>
                          <td className="num">
                            <strong>{formatCents(reg.totals.tax)}</strong>
                          </td>
                        </tr>
                      </tfoot>
                    </table>
                  </div>
                </section>
              ) : null}
              <section className="card flush" aria-labelledby="entries-h">
                <div className="card-header">
                  <h2 id="entries-h">Entries</h2>
                </div>
                {reg.rows.length === 0 ? (
                  <div className="empty">No invoices, credit notes or advances in this period yet.</div>
                ) : (
                  <div className="table-wrap tall">
                    <table>
                      <thead>
                        <tr>
                          <th scope="col">Tax date</th>
                          <th scope="col">Document</th>
                          <th scope="col">Customer</th>
                          <th scope="col">Workslip · ticket</th>
                          <th scope="col">Tax</th>
                          <th scope="col" className="num">
                            Sales
                          </th>
                          <th scope="col" className="num">
                            Tax
                          </th>
                        </tr>
                      </thead>
                      <tbody>
                        {reg.rows.map((r) => (
                          <tr key={r.id}>
                            <td className="nowrap">{formatDate(r.tax_date)}</td>
                            <td className="nowrap">
                              {r.receipt_id ? (
                                <>
                                  <Link href={`/receipts/${r.receipt_id}`}>{r.document_number}</Link>
                                  <div className="meta">
                                    {REGISTER_EVENT_LABEL[r.event_type]}
                                    {r.invoice_number ? ` · ${r.invoice_number}` : ""}
                                  </div>
                                </>
                              ) : (
                                <>
                                  <Link href={`/invoices/${r.invoice_id}`}>{r.document_number}</Link>
                                  {r.event_type === "credit_note" ? (
                                    <div className="meta">Credit for {r.invoice_number}</div>
                                  ) : null}
                                </>
                              )}
                            </td>
                            <td>{r.customer_name}</td>
                            <td>
                              {r.workslip_id ? (
                                <>
                                  <Link href={`/workslips/${r.workslip_id}`}>{r.workslip_number}</Link>
                                  <div className="meta">
                                    {r.ticket_reference} · truck {r.unit_number}
                                  </div>
                                </>
                              ) : (
                                <span className="meta">Paid before the work was invoiced</span>
                              )}
                              {r.trigger_note.includes("Review:") ? (
                                <Badge tone="warn">
                                  {r.event_type === "invoice_issued"
                                    ? "! Invoiced over 30 days after the work"
                                    : "! Reported in a later period"}
                                </Badge>
                              ) : null}
                            </td>
                            <td
                              className="nowrap"
                              title={`Rule ${r.tax_rule_version}, place of supply ${r.place_of_supply}`}
                            >
                              {r.tax_code} {formatTaxRate(r.tax_rate)}
                            </td>
                            <td className="num">{formatCents(r.base_cents)}</td>
                            <td className="num">{formatCents(r.tax_cents)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </section>
            </>
          ) : null}
        </>
      )}
    </>
  );
}
