import { FileText } from "lucide-react";
import Link from "next/link";
import {
  approveBillAction,
  cancelBillAction,
  correctSettlementAction,
  holdBillLineAction,
  recordSettlementAction,
  releaseBillHoldAction,
} from "@/app/actions/bills";
import { canSeeBills, HOLD_LABEL, KIND_LABEL } from "@/domain/payables";
import { getBill, payMethods } from "@/domain/payableViews";
import { addDays, formatDate, formatDateTime, todayIn } from "@/lib/dates";
import { formatCents } from "@/lib/money";
import { formatQuantity } from "@/lib/quantities";
import { formatRate } from "@/domain/rates";
import { BillStatusBadge, periodLabel, taxCodeLabel } from "@/components/bill-parts";
import { ActionForm, SelectField, SubmitButton, TextAreaField, TextField } from "@/components/forms";
import { Badge, Forbidden, Notice, PageHeader } from "@/components/ui";
import { loadOr404, readParams, type SearchParams } from "@/server/page";
import { requireCtx } from "@/server/session";

export const metadata = { title: "Bill" };

export default async function BillPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: SearchParams;
}) {
  const ctx = await requireCtx();
  if (!canSeeBills(ctx)) return <Forbidden what="driver and broker bills" />;
  const { id } = await params;
  const sp = await readParams(searchParams);
  const b = await loadOr404(getBill(ctx, id));
  const label = KIND_LABEL[b.payee_type];
  const today = todayIn(ctx.timezone);
  const methods = b.status === "approved" && b.rights.settle ? await payMethods(ctx) : [];
  const active = b.lines.filter((l) => l.status === "active");
  const withdrawn = b.lines.filter((l) => l.status === "withdrawn");
  const totals = b.frozen ?? b.totals;
  const settlement = b.settlements.find((s) => !s.corrected_at) ?? null;
  const sameApprover = b.rights.secondPerson && b.approved_by === ctx.userId;
  const title = b.number ?? `Draft ${label.one} bill`;

  return (
    <>
      {sp.done === "approved" ? (
        <Notice tone="ok" title={`${b.number} approved.`}>
          Its totals are frozen.{" "}
          <a href={`/api/bills/${b.id}/pdf`} target="_blank" rel="noopener">
            Open the pay statement (PDF)
          </a>
          . Record the payment here once it has been made outside the app.
        </Notice>
      ) : sp.done === "settled" ? (
        <Notice tone="ok" title="Payment recorded.">
          The bill is marked paid. No money was sent from the app, and customer receipts are unchanged.
        </Notice>
      ) : sp.done === "corrected" ? (
        <Notice tone="ok">The payment record was corrected. The bill is approved and unpaid again.</Notice>
      ) : sp.done === "cancelled" ? (
        <Notice tone="ok">
          The bill is cancelled and kept for history. Its tickets that are still fully paid are on a new
          draft.
        </Notice>
      ) : null}

      <PageHeader
        crumbs={[{ href: `/bills/${b.payee_type}`, label: label.Bills }]}
        title={
          <span className="row">
            {title} <BillStatusBadge status={b.status} onHold={b.on_hold} />
          </span>
        }
        subtitle={`${b.payee_name} · pay period ${periodLabel(b.period_start, b.period_end)} · ${active.length} ticket${active.length === 1 ? "" : "s"}`}
        actions={
          b.pdf_file_id ? (
            <a className="btn" href={`/api/bills/${b.id}/pdf`} target="_blank" rel="noopener">
              <FileText size={16} aria-hidden /> Pay statement (PDF)
            </a>
          ) : null
        }
      />

      {b.on_hold ? (
        <Notice tone="err" title="On hold: do not pay this bill">
          {b.hold_reason}
          {b.held_at ? <span className="meta"> ({formatDateTime(b.held_at, ctx.timezone)})</span> : null}
        </Notice>
      ) : null}
      {b.status === "cancelled" ? (
        <Notice tone="err" title={`Cancelled on ${formatDateTime(b.cancelled_at!, ctx.timezone)}`}>
          {b.cancel_reason}
          {b.cancelled_by_name ? ` — ${b.cancelled_by_name}` : ""}
        </Notice>
      ) : null}
      {b.status === "closed" ? (
        <Notice tone="info">
          Every ticket was taken off this draft, so it closed by itself. It is kept for history.
        </Notice>
      ) : null}
      {b.exceptions.map((e) => (
        <Notice key={e.id} tone="err" title="Exception for finance">
          {e.detail}
        </Notice>
      ))}

      <div className="grid grid-main-side">
        <div className="stack" style={{ minWidth: 0 }}>
          <section className="card flush" aria-labelledby="lines-h">
            <div className="card-header">
              <h2 id="lines-h">Tickets on this bill</h2>
            </div>
            {active.length === 0 ? (
              <div className="empty">
                <strong>No tickets</strong>
              </div>
            ) : (
              <div className="table-wrap tall dense-wrap">
                <table className="dense">
                  <thead>
                    <tr>
                      <th scope="col">Work date · ticket</th>
                      <th scope="col">Truck</th>
                      <th scope="col" className="num">
                        Quantity
                      </th>
                      <th scope="col" className="num">
                        Pay rate
                      </th>
                      <th scope="col" className="num">
                        Amount
                      </th>
                      <th scope="col" className="num">
                        GST/HST
                      </th>
                      <th scope="col" className="num">
                        Total
                      </th>
                      <th scope="col">Customer payment</th>
                    </tr>
                  </thead>
                  <tbody>
                    {active.map((l) => (
                      <tr key={l.id}>
                        <td className="cell-links">
                          {formatDate(l.service_date)} ·{" "}
                          <Link href={`/workslips/${l.workslip_id}`}>{l.workslip_number}</Link>
                          <div className="meta">
                            Ticket {l.ticket_reference}
                            {l.job_name ? ` · ${l.job_name}` : ""}
                          </div>
                          {l.documents.map((d) => (
                            <div key={d.id} className="meta">
                              Supplier {d.kind === "invoice" ? "invoice" : "note"}{" "}
                              <Link href={`/bills/supplier-invoices/${d.id}`}>{d.number}</Link>:{" "}
                              {formatCents(d.net)}
                              {d.tax ? ` + ${formatCents(d.tax)}` : ""}
                              {d.kind === "invoice" && (d.net !== l.net || d.tax !== l.tax) ? (
                                <>
                                  {" "}
                                  <Badge tone="warn">! Differs</Badge>
                                </>
                              ) : null}
                            </div>
                          ))}
                          {l.holds.map((h) => (
                            <div key={h.reason} className="meta warn-text">
                              {HOLD_LABEL[h.reason]}: {h.detail}
                            </div>
                          ))}
                          {b.status === "draft" && b.rights.manage ? (
                            <details className="inline-details">
                              <summary>Hold this ticket</summary>
                              <ActionForm
                                action={holdBillLineAction}
                                className="stack-form"
                                aria-label={`Hold ${l.workslip_number}`}
                              >
                                <input type="hidden" name="line_id" value={l.id} />
                                <TextAreaField
                                  name="reason"
                                  label="Why is it held? (for example a dispute)"
                                  required
                                  rows={2}
                                />
                                <SubmitButton small variant="danger">
                                  Hold and take off this draft
                                </SubmitButton>
                              </ActionForm>
                            </details>
                          ) : null}
                        </td>
                        <td>
                          <Link href={`/fleet/${l.truck_id}?tab=costs`}>{l.unit_number}</Link>
                        </td>
                        <td className="num nowrap">
                          {l.basis === "per_unit" ? formatQuantity(l.quantity, l.unit_code) : "1 ticket"}
                        </td>
                        <td className="num nowrap">
                          {l.rate === null ? (
                            <span title={l.override_reason ?? undefined}>Set by hand</span>
                          ) : (
                            formatRate(l.rate, l.basis === "per_unit" ? l.unit_code : null)
                          )}
                          {l.override_reason ? <div className="meta">{l.override_reason}</div> : null}
                        </td>
                        <td className="num">{formatCents(l.net)}</td>
                        <td className="num">
                          {formatCents(l.tax)}
                          <div className="meta">{taxCodeLabel(l.tax_code)}</div>
                        </td>
                        <td className="num">
                          <strong>{formatCents(l.gross)}</strong>
                        </td>
                        <td>
                          {l.coverage ? (
                            <>
                              <Link href={`/invoices/${l.coverage.invoice_id}`}>
                                {l.coverage.invoice_number}
                              </Link>{" "}
                              {l.coverage.full ? (
                                <Badge tone="ok">✓ Fully paid</Badge>
                              ) : (
                                <Badge tone="err">
                                  ! {formatCents(l.coverage.paid)} of {formatCents(l.coverage.gross)}
                                </Badge>
                              )}
                              {l.receipts.length ? (
                                <div className="meta">
                                  {l.receipts.map((r, i) => (
                                    <span key={`${r.id}-${i}`}>
                                      {i ? ", " : ""}
                                      <Link href={`/receipts/${r.id}`}>{r.number}</Link>{" "}
                                      {formatCents(r.amount)}
                                    </span>
                                  ))}
                                </div>
                              ) : null}
                            </>
                          ) : (
                            <Badge tone="err">! No issued invoice</Badge>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                  <tfoot>
                    <tr>
                      <td colSpan={4}>{b.frozen ? "Approved totals" : "Totals now"}</td>
                      <td className="num">{formatCents(totals.net)}</td>
                      <td className="num">{formatCents(totals.tax)}</td>
                      <td className="num">{formatCents(totals.gross)}</td>
                      <td />
                    </tr>
                  </tfoot>
                </table>
              </div>
            )}
            <p className="card-note small">
              Amounts are the {label.one}&apos;s agreed pay for each ticket, never the customer&apos;s price.
              The pay statement shows only these figures, not customer rates, receipts or margins.
            </p>
          </section>

          {withdrawn.length ? (
            <section className="card flush" aria-labelledby="hist-h">
              <div className="card-header">
                <h2 id="hist-h">Taken off this bill</h2>
              </div>
              <div className="table-wrap">
                <table className="dense">
                  <thead>
                    <tr>
                      <th scope="col">Ticket</th>
                      <th scope="col" className="num">
                        Total
                      </th>
                      <th scope="col">When and why</th>
                    </tr>
                  </thead>
                  <tbody>
                    {withdrawn.map((l) => (
                      <tr key={l.id} className="row-muted">
                        <td>
                          <Link href={`/workslips/${l.workslip_id}`}>{l.workslip_number}</Link>
                          <div className="meta">Ticket {l.ticket_reference}</div>
                        </td>
                        <td className="num">{formatCents(l.gross)}</td>
                        <td>
                          {formatDateTime(l.withdrawn_at!, ctx.timezone)}
                          <div className="small">{l.withdrawn_reason}</div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          ) : null}
        </div>

        <aside className="stack" aria-label="Approval and payment">
          <section className="card" aria-labelledby="tot-h">
            <h2 id="tot-h">{b.frozen ? "Approved amount" : "Proposed amount"}</h2>
            <dl className="totals">
              <div>
                <dt>Before tax</dt>
                <dd>{formatCents(totals.net)}</dd>
              </div>
              <div>
                <dt>GST/HST</dt>
                <dd>{formatCents(totals.tax)}</dd>
              </div>
              <div className="totals-grand">
                <dt>Total (CAD)</dt>
                <dd>{formatCents(totals.gross)}</dd>
              </div>
            </dl>
          </section>

          {b.status === "draft" ? (
            <section className="card" aria-labelledby="approve-h">
              <h2 id="approve-h">Approve</h2>
              {b.blockers.length ? (
                <Notice tone="warn" title="Cannot be approved yet">
                  <ul className="plain-list">
                    {b.blockers.map((x) => (
                      <li key={x}>{x}</li>
                    ))}
                  </ul>
                </Notice>
              ) : (
                <p className="small">
                  Approving checks every ticket is still fully paid by the customer, gives the bill its number
                  and freezes these totals. Payment would be due {formatDate(addDays(today, b.proposedTerms))}{" "}
                  ({b.proposedTerms} days).
                </p>
              )}
              {b.rights.approve ? (
                <ActionForm action={approveBillAction} aria-label="Approve the bill">
                  <input type="hidden" name="id" value={b.id} />
                  <input type="hidden" name="revision" value={b.revision} />
                  <SubmitButton
                    disabled={Boolean(b.blockers.length) || active.length === 0}
                    pendingLabel="Approving…"
                  >
                    Approve {formatCents(totals.gross)}
                  </SubmitButton>
                </ActionForm>
              ) : (
                <p className="meta">Someone with approval rights approves bills (Settings → Bills).</p>
              )}
            </section>
          ) : null}

          {b.status === "approved" ? (
            <section className="card" aria-labelledby="pay-h">
              <h2 id="pay-h">Record the payment</h2>
              <p className="small">
                Approved {formatDateTime(b.approved_at!, ctx.timezone)} by {b.approved_by_name}. Due{" "}
                {formatDate(b.due_date!)}.
              </p>
              {b.on_hold ? (
                <>
                  <p className="small">A bill on hold cannot be marked paid.</p>
                  {b.rights.approve ? (
                    <>
                      <ActionForm
                        action={releaseBillHoldAction}
                        className="stack-form"
                        aria-label="Release the hold"
                      >
                        <input type="hidden" name="id" value={b.id} />
                        <TextAreaField
                          name="note"
                          label="What was checked? (re-approval)"
                          required
                          rows={2}
                          hint="Only possible once every ticket is fully paid again."
                        />
                        <SubmitButton small>Release hold</SubmitButton>
                      </ActionForm>
                    </>
                  ) : null}
                </>
              ) : !b.rights.settle ? (
                <p className="meta">Someone with payment rights records payments (Settings → Bills).</p>
              ) : sameApprover ? (
                <p className="meta">
                  In this company the person who approved a bill cannot also record its payment. Ask someone
                  else.
                </p>
              ) : (
                <ActionForm
                  action={recordSettlementAction}
                  className="stack-form"
                  aria-label="Record the payment"
                >
                  <input type="hidden" name="id" value={b.id} />
                  <TextField name="settled_on" label="Paid on" type="date" defaultValue={today} required />
                  <SelectField
                    name="payment_method_id"
                    label="How it was paid"
                    options={methods.map((m) => ({ value: m.id, label: m.name }))}
                    required
                  />
                  <TextField name="reference" label="Cheque or transfer reference" />
                  <TextField
                    name="amount"
                    label="Amount paid"
                    inputMode="decimal"
                    defaultValue={(totals.gross / 100).toFixed(2)}
                    required
                    hint="The full bill. Part payments are not recorded in this version."
                  />
                  <TextAreaField name="note" label="Note" rows={2} />
                  <SubmitButton variant="ok" pendingLabel="Recording…">
                    Mark paid
                  </SubmitButton>
                </ActionForm>
              )}
              {b.rights.approve ? (
                <details className="inline-details">
                  <summary>Cancel this bill</summary>
                  <ActionForm
                    action={cancelBillAction}
                    className="stack-form"
                    aria-label="Cancel the bill"
                    confirm="Cancel this approved bill? It is kept for history and cannot be used again."
                  >
                    <input type="hidden" name="id" value={b.id} />
                    <TextAreaField name="reason" label="Why is it cancelled?" required rows={2} />
                    <SubmitButton variant="danger" small>
                      Cancel bill
                    </SubmitButton>
                  </ActionForm>
                </details>
              ) : null}
            </section>
          ) : null}

          {b.settlements.length ? (
            <section className="card" aria-labelledby="paid-h">
              <h2 id="paid-h">Payment record</h2>
              <ul className="plain-list">
                {b.settlements.map((s) => (
                  <li key={s.id} className={s.corrected_at ? "row-muted" : undefined}>
                    <strong>{formatCents(s.amount)}</strong> on {formatDate(s.settled_on)} by {s.method_name}
                    {s.reference ? ` (${s.reference})` : ""}
                    <div className="meta">
                      Recorded {formatDateTime(s.recorded_at, ctx.timezone)} by {s.recorded_by_name}
                    </div>
                    {s.note ? <div className="small">{s.note}</div> : null}
                    {s.corrected_at ? (
                      <div className="small warn-text">
                        Corrected {formatDateTime(s.corrected_at, ctx.timezone)}: {s.correction_reason}
                      </div>
                    ) : null}
                  </li>
                ))}
              </ul>
              {settlement && b.status === "settled" && b.rights.settle ? (
                <details className="inline-details">
                  <summary>This payment was recorded by mistake</summary>
                  <ActionForm
                    action={correctSettlementAction}
                    className="stack-form"
                    aria-label="Correct the payment"
                  >
                    <input type="hidden" name="id" value={b.id} />
                    <TextAreaField name="reason" label="What was wrong?" required rows={2} />
                    <SubmitButton variant="danger" small>
                      Record correction
                    </SubmitButton>
                  </ActionForm>
                </details>
              ) : null}
            </section>
          ) : null}

          <section className="card" aria-labelledby="facts-h">
            <h2 id="facts-h">Details</h2>
            <dl className="kv">
              <div>
                <dt>{b.payee_type === "driver" ? "Driver" : "Broker"}</dt>
                <dd>
                  <Link href={`/${b.payee_type}s/${b.payee_key}`}>{b.payee_name}</Link>
                </dd>
              </div>
              <div>
                <dt>Pay period</dt>
                <dd>{periodLabel(b.period_start, b.period_end)}</dd>
              </div>
              <div>
                <dt>Terms</dt>
                <dd>
                  {b.terms_days ?? b.proposedTerms} days
                  {b.payment_terms ? <div className="meta">{b.payment_terms}</div> : null}
                </dd>
              </div>
              <div>
                <dt>Created</dt>
                <dd>{formatDateTime(b.created_at, ctx.timezone)}</dd>
              </div>
            </dl>
          </section>
        </aside>
      </div>
    </>
  );
}
