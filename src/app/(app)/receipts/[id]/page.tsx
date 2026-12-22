import { Download, FileText, Plus } from "lucide-react";
import Link from "next/link";
import { classifyUnappliedAction, decideAdvanceAction, reverseReceiptAction } from "@/app/actions/receipts";
import { billConsequences } from "@/domain/payables";
import { getReceipt, openTickets, TREATMENT_LABEL, type ReceiptDetail } from "@/domain/receipts";
import { formatDate, formatDateTime, todayIn } from "@/lib/dates";
import { formatCents } from "@/lib/money";
import { AllocationActions } from "@/components/allocation-actions";
import { ActionForm, SelectField, SubmitButton, TextAreaField, TextField } from "@/components/forms";
import { ReceiptStatusBadge } from "@/components/receipt-parts";
import { Badge, Forbidden, Notice, PageHeader } from "@/components/ui";
import type { Ctx } from "@/server/context";
import { can } from "@/server/context";
import { loadOr404, readParams, type SearchParams } from "@/server/page";
import { requireCtx } from "@/server/session";

export const metadata = { title: "Receipt" };

const REVERSAL_LABEL: Record<ReceiptDetail["reversals"][number]["kind"], string> = {
  reversal: "Reversed",
  move: "Moved to another ticket",
  receipt_reversed: "Receipt reversed",
  invoice_credited: "Returned: invoice credited",
};

export default async function ReceiptPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: SearchParams;
}) {
  const ctx = await requireCtx();
  if (!can(ctx, "receipt.post") && !can(ctx, "receipt.reverse")) return <Forbidden what="receipts" />;
  const { id } = await params;
  const sp = await readParams(searchParams);
  const d = await loadOr404(getReceipt(ctx, id));
  const r = d.receipt;
  const today = todayIn(ctx.timezone);
  const posted = r.status === "posted";
  const targets =
    posted && d.canReverse
      ? (await openTickets(ctx, r.customer_id)).map((t) => ({
          line_id: t.line_id,
          label: `${t.workslip_number} · ${t.invoice_number} · truck ${t.unit_number}`,
          open: t.open,
        }))
      : [];
  const active = d.allocations.filter((a) => a.active > 0);
  // What taking money off a ticket would do to the driver or broker bill it is on.
  const onBills =
    posted && d.canReverse
      ? await billConsequences(ctx, [...new Set(active.map((a) => a.workslip_id))])
      : new Map();
  const reverseBills = [...new Set(active.map((a) => a.workslip_id))]
    .filter((w) => onBills.has(w))
    .map((w) => `${active.find((a) => a.workslip_id === w)!.workslip_number}: ${onBills.get(w)}`);

  return (
    <>
      {sp.done === "posted" ? (
        <Notice tone="ok" title={`${r.number} posted.`}>
          {r.applied > 0 ? `${formatCents(r.applied)} is applied to tickets. ` : ""}
          {r.unapplied > 0 ? `${formatCents(r.unapplied)} is unapplied. ` : ""}
          <a href={`/api/receipts/${r.id}/pdf`} target="_blank" rel="noopener">
            Open the customer receipt (PDF)
          </a>
        </Notice>
      ) : sp.done === "applied" ? (
        <Notice tone="ok">
          {formatCents(Number(sp.amount ?? 0))} applied. The customer receipt has a new version showing it.
        </Notice>
      ) : sp.done === "unapplied" ? (
        <Notice tone="ok">
          {formatCents(Number(sp.amount ?? 0))} reversed. It is back in this receipt&apos;s unapplied money,
          and the customer receipt has a new version.
        </Notice>
      ) : sp.done === "moved" ? (
        <Notice tone="ok">
          {formatCents(Number(sp.amount ?? 0))} moved. Both tickets show their new balances, and the customer
          receipt has a new version.
        </Notice>
      ) : sp.done === "reversed" ? (
        <Notice tone="ok">
          {r.number} is reversed. All its money was taken off the tickets it paid, and they show as open
          again.
        </Notice>
      ) : null}

      <PageHeader
        crumbs={[{ href: "/receipts", label: "Receipts" }]}
        title={
          <span className="row">
            {r.number} <ReceiptStatusBadge status={r.status} unapplied={r.unapplied} />
          </span>
        }
        subtitle={`${r.customer_name} · received ${formatDate(r.received_on)} · ${formatCents(r.amount)} CAD by ${r.method_name}`}
        actions={
          <>
            <a className="btn" href={`/api/receipts/${r.id}/pdf`} target="_blank" rel="noopener">
              <FileText size={16} aria-hidden /> Customer receipt (PDF)
            </a>
            {posted && r.unapplied > 0 && can(ctx, "receipt.post") ? (
              <Link className="btn btn-primary" href={`/receipts/${r.id}/apply`}>
                Apply money
              </Link>
            ) : null}
            {can(ctx, "receipt.post") ? (
              <Link className="btn btn-ghost" href={`/receipts/new?customer=${r.customer_id}`}>
                <Plus size={16} aria-hidden /> Record another
              </Link>
            ) : null}
          </>
        }
      />

      {r.status === "reversed" ? (
        <Notice tone="err" title={`Reversed on ${formatDate(r.reversed_on)}`}>
          {r.reversal_reason}
          {r.reversed_by_name ? ` — ${r.reversed_by_name}` : ""}
        </Notice>
      ) : null}

      <div className="grid grid-main-side">
        <div className="stack">
          <section className="card flush" aria-labelledby="alloc-h">
            <div className="card-header">
              <h2 id="alloc-h">Tickets paid</h2>
            </div>
            {d.allocations.length === 0 ? (
              <div className="empty">
                <strong>Not applied to any ticket yet</strong>
                {posted && can(ctx, "receipt.post") ? (
                  <Link className="btn btn-primary" href={`/receipts/${r.id}/apply`}>
                    Apply money
                  </Link>
                ) : null}
              </div>
            ) : (
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th scope="col">Invoice · workslip</th>
                      <th scope="col">Truck</th>
                      <th scope="col">Applied on</th>
                      <th scope="col" className="num">
                        Applied
                      </th>
                      <th scope="col" className="num">
                        Still applied
                      </th>
                      <th scope="col" className="num">
                        Ticket open now
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {d.allocations.map((a) => (
                      <tr key={a.id} className={a.active === 0 ? "row-muted" : undefined}>
                        <td className="cell-links">
                          <Link href={`/invoices/${a.invoice_id}`}>{a.invoice_number}</Link> ·{" "}
                          <Link href={`/workslips/${a.workslip_id}`}>{a.workslip_number}</Link>
                          <div className="meta">
                            Ticket {a.ticket_reference}
                            {a.moved_from ? ` · moved from ${a.moved_from}` : ""}
                            {a.advance_cents > 0 ? ` · ${formatCents(a.advance_cents)} from the advance` : ""}
                          </div>
                        </td>
                        <td>
                          <Link href={`/fleet/${a.truck_id}?tab=collections`}>{a.unit_number}</Link>
                        </td>
                        <td className="nowrap">
                          {formatDate(a.applied_on)}
                          <div className="meta">{a.created_by_name}</div>
                        </td>
                        <td className="num">{formatCents(a.amount)}</td>
                        <td className="num">
                          {formatCents(a.active)}
                          {a.reversed > 0 ? (
                            <div className="meta">{formatCents(a.reversed)} reversed</div>
                          ) : null}
                        </td>
                        <td className="num">
                          {a.invoice_status === "credited" ? (
                            <span className="meta">Invoice credited</span>
                          ) : a.line_open === 0 ? (
                            <Badge tone="ok">✓ Paid</Badge>
                          ) : (
                            formatCents(a.line_open)
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                  <tfoot>
                    <tr>
                      <td colSpan={4}>Applied now</td>
                      <td className="num">{formatCents(r.applied)}</td>
                      <td />
                    </tr>
                  </tfoot>
                </table>
              </div>
            )}
          </section>

          {posted && d.canReverse && active.length > 0 ? (
            <section className="card" aria-labelledby="correct-h">
              <h2 id="correct-h">Correct where the money went</h2>
              <p className="small">
                Reversing puts money back into this receipt&apos;s unapplied balance. Moving takes it off one
                ticket and puts it on another in a single step. The original entries are kept, and the
                customer receipt gets a new version.
              </p>
              {active.map((a) => (
                <details key={a.id} className="panel">
                  <summary>
                    {a.workslip_number} on {a.invoice_number} · {formatCents(a.active)} applied
                  </summary>
                  <div className="panel-body">
                    {onBills.has(a.workslip_id) ? (
                      <p className="small warn-text">{onBills.get(a.workslip_id)}</p>
                    ) : null}
                    <AllocationActions
                      allocation={{
                        id: a.id,
                        workslip_number: a.workslip_number,
                        invoice_number: a.invoice_number,
                        active: a.active,
                        line_open: a.line_open,
                        applied_on: a.applied_on,
                      }}
                      receiptNumber={r.number}
                      receiptUnapplied={r.unapplied}
                      today={today}
                      targets={targets.filter((t) => t.line_id !== a.line_id)}
                      canMove={targets.some((t) => t.line_id !== a.line_id)}
                    />
                  </div>
                </details>
              ))}
            </section>
          ) : null}

          <UnappliedDecision ctx={ctx} d={d} />

          <History d={d} ctx={ctx} />
        </div>

        <aside className="stack" aria-label="Receipt details">
          <section className="card" aria-labelledby="facts-h">
            <h2 id="facts-h">Money</h2>
            <dl className="totals">
              <div>
                <dt>Received</dt>
                <dd>{r.status === "reversed" ? <s>{formatCents(r.amount)}</s> : formatCents(r.amount)}</dd>
              </div>
              <div>
                <dt>Applied to tickets</dt>
                <dd>{formatCents(r.applied)}</dd>
              </div>
              <div className="totals-grand">
                <dt>Unapplied</dt>
                <dd>{formatCents(r.unapplied)}</dd>
              </div>
            </dl>
            {d.advanceLeft && (d.advanceLeft.money > 0 || d.advanceLeft.tax > 0) ? (
              <p className="small">
                Advance not yet used: {formatCents(d.advanceLeft.money)}, including{" "}
                {formatCents(d.advanceLeft.tax)} GST/HST already reported.
              </p>
            ) : null}
          </section>
          <section className="card" aria-labelledby="details-h">
            <h2 id="details-h">Details</h2>
            <dl className="kv">
              <div>
                <dt>Customer</dt>
                <dd>
                  <Link href={`/customers/${r.customer_id}`}>{r.customer_name}</Link>
                </dd>
              </div>
              <div>
                <dt>Received</dt>
                <dd>{formatDate(r.received_on)}</dd>
              </div>
              <div>
                <dt>Method</dt>
                <dd>{r.method_name}</dd>
              </div>
              <div>
                <dt>Reference</dt>
                <dd>{r.reference ?? "—"}</dd>
              </div>
              <div>
                <dt>Remittance</dt>
                <dd>
                  {r.remittance_file_id ? (
                    <a href={`/api/files/${r.remittance_file_id}`} target="_blank" rel="noopener">
                      {r.remittance_name}
                    </a>
                  ) : (
                    "—"
                  )}
                </dd>
              </div>
              <div>
                <dt>Posted</dt>
                <dd>
                  {formatDateTime(r.posted_at, ctx.timezone)}
                  <div className="meta">{r.posted_by_name}</div>
                </dd>
              </div>
              {r.note ? (
                <div>
                  <dt>Note</dt>
                  <dd>{r.note}</dd>
                </div>
              ) : null}
            </dl>
            {r.duplicate_reason ? (
              <p className="small">
                <Badge tone="warn">! Repeated reference</Badge> {r.duplicate_reason}
              </p>
            ) : null}
            {d.duplicates.length ? (
              <p className="small">
                Similar receipts:{" "}
                {d.duplicates.map((x, i) => (
                  <span key={x.id}>
                    {i ? ", " : ""}
                    <Link href={`/receipts/${x.id}`}>{x.number}</Link>
                  </span>
                ))}
              </p>
            ) : null}
          </section>
          <section className="card" aria-labelledby="docs-h">
            <h2 id="docs-h">Customer receipt</h2>
            <p className="small">Every version is kept. The newest shows the receipt as it is now.</p>
            <ul className="plain-list doc-versions">
              {d.documents.map((doc) => (
                <li key={doc.version}>
                  <a href={`/api/receipts/${r.id}/pdf?version=${doc.version}`} target="_blank" rel="noopener">
                    Version {doc.version}
                  </a>{" "}
                  <a
                    className="icon-link"
                    href={`/api/receipts/${r.id}/pdf?version=${doc.version}&download=1`}
                    aria-label={`Download version ${doc.version}`}
                  >
                    <Download size={14} aria-hidden />
                  </a>
                  <div className="meta">
                    {formatDateTime(doc.created_at, ctx.timezone)} · {doc.reason}
                  </div>
                </li>
              ))}
            </ul>
          </section>
          {posted && d.canReverse ? (
            <section className="card" aria-labelledby="reverse-h">
              <h2 id="reverse-h">Reverse this receipt</h2>
              <p className="small">
                For money that did not arrive, such as a returned cheque. Every ticket it paid opens again.
                The receipt and its history stay on record.
              </p>
              {reverseBills.length ? (
                <ul className="plain-list small warn-text" aria-label="Driver and broker bills affected">
                  {reverseBills.map((n) => (
                    <li key={n}>{n}</li>
                  ))}
                </ul>
              ) : null}
              <details className="panel">
                <summary>Reverse {r.number}</summary>
                <div className="panel-body">
                  <ActionForm
                    action={reverseReceiptAction}
                    className="stack-form"
                    confirm={`Reverse ${r.number} (${formatCents(r.amount)})? ${formatCents(r.applied)} comes off the tickets it paid. This cannot be undone.`}
                  >
                    <input type="hidden" name="id" value={r.id} />
                    <input type="hidden" name="revision" value={r.revision} />
                    <TextField
                      name="reversed_on"
                      label="Effective date"
                      type="date"
                      defaultValue={today}
                      hint="The day the payment was returned or cancelled."
                    />
                    <TextAreaField name="reason" label="Reason" required rows={2} />
                    <div>
                      <SubmitButton variant="danger" pendingLabel="Reversing…">
                        Reverse receipt
                      </SubmitButton>
                    </div>
                  </ActionForm>
                </div>
              </details>
            </section>
          ) : null}
        </aside>
      </div>
    </>
  );
}

function UnappliedDecision({ ctx, d }: { ctx: Ctx; d: ReceiptDetail }) {
  const r = d.receipt;
  if (d.needsAdvanceReview) {
    return (
      <section className="card" aria-labelledby="advance-review-h">
        <h2 id="advance-review-h">GST/HST on the returned advance</h2>
        <p>
          This advance was reversed, but {formatCents(d.advanceLeft!.tax)} of GST/HST reported on it has not
          been used. A tax reviewer decides whether to keep it reported or reverse it in the current period.
        </p>
        {can(ctx, "tax.review") ? (
          <ActionForm action={decideAdvanceAction} className="stack-form">
            <input type="hidden" name="id" value={r.id} />
            <SelectField
              name="decision"
              label="Decision"
              required
              options={[
                { value: "keep", label: "Keep it reported (the supply still happened)" },
                { value: "reverse", label: "Reverse it (the supply was cancelled)" },
              ]}
            />
            <TextAreaField name="reason" label="Reason" required rows={2} />
            <div>
              <SubmitButton>Record decision</SubmitButton>
            </div>
          </ActionForm>
        ) : (
          <p className="small">Ask a person with tax review access.</p>
        )}
      </section>
    );
  }
  if (r.status !== "posted") return null;
  if (r.unapplied_treatment !== "review" && r.treatment_reason) {
    return (
      <section className="card" aria-labelledby="treatment-h">
        <h2 id="treatment-h">Unapplied money</h2>
        <p>
          <strong>{TREATMENT_LABEL[r.unapplied_treatment]}</strong>
        </p>
        <p className="small">
          “{r.treatment_reason}” — {r.treatment_by_name}, {formatDateTime(r.treatment_at, ctx.timezone)}
        </p>
      </section>
    );
  }
  if (r.unapplied <= 0) return null;
  return (
    <section className="card" aria-labelledby="treatment-h">
      <h2 id="treatment-h">What is the unapplied {formatCents(r.unapplied)}?</h2>
      <p className="small">
        Until this money pays a ticket it stays on the customer&apos;s account. If it was paid ahead for work
        not yet invoiced, GST/HST is due when it was received. A tax reviewer decides before the period is
        closed.
      </p>
      {can(ctx, "tax.review") ? (
        <ActionForm action={classifyUnappliedAction} className="stack-form">
          <input type="hidden" name="id" value={r.id} />
          <input type="hidden" name="revision" value={r.revision} />
          <SelectField
            name="treatment"
            label="Decision"
            required
            options={[
              { value: "overpayment", label: TREATMENT_LABEL.overpayment },
              { value: "deposit", label: TREATMENT_LABEL.deposit },
              { value: "advance", label: TREATMENT_LABEL.advance },
            ]}
            hint="An advance is final: its HST is reported for the month it was received, using the customer's tax rule."
          />
          <TextAreaField
            name="reason"
            label="Reason"
            required
            rows={2}
            hint="For example, what the remittance says."
          />
          <div>
            <SubmitButton>Record decision</SubmitButton>
          </div>
        </ActionForm>
      ) : (
        <p className="small">Ask a person with tax review access to decide.</p>
      )}
    </section>
  );
}

function History({ d, ctx }: { d: ReceiptDetail; ctx: Ctx }) {
  const events = [
    ...d.allocations.map((a) => ({
      at: a.created_at,
      title: `Applied ${formatCents(a.amount)} to ${a.workslip_number} (${a.invoice_number})`,
      who: a.created_by_name,
      detail: a.moved_from ? `Moved from ${a.moved_from}` : null,
    })),
    ...d.reversals.map((v) => ({
      at: v.created_at,
      title: `${REVERSAL_LABEL[v.kind]}: ${formatCents(v.amount)} from ${v.workslip_number} (${v.invoice_number})`,
      who: v.created_by_name,
      detail: `${v.reason} · effective ${formatDate(v.reversed_on)}`,
    })),
  ].sort((a, b) => b.at.getTime() - a.at.getTime());
  if (events.length === 0) return null;
  return (
    <section className="card" aria-labelledby="history-h">
      <h2 id="history-h">History</h2>
      <ol className="timeline">
        {events.map((e, i) => (
          <li key={i}>
            <span className="dot" aria-hidden />
            <div>
              <strong>{e.title}</strong> · {e.who}{" "}
              <span className="meta">{formatDateTime(e.at, ctx.timezone)}</span>
              {e.detail ? <div className="small">{e.detail}</div> : null}
            </div>
          </li>
        ))}
      </ol>
    </section>
  );
}
