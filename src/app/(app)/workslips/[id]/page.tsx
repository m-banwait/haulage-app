import { pagesLabel, scanOrigin } from "@/domain/scans";
import { Copy, Download, FileText, Pencil } from "lucide-react";
import Link from "next/link";
import {
  approveAction,
  attachAction,
  changeStatusAction,
  duplicateDecisionAction,
  removeAttachmentAction,
  sameSheetAction,
} from "@/app/actions/workslips";
import { ticketCollection } from "@/domain/collections";
import { CollectionBadge } from "@/components/receipt-parts";
import { WorkslipPayCard } from "@/components/bill-parts";
import { payMethods, ticketPayable } from "@/domain/payableViews";
import { INVOICE_STATUS_LABEL, reopenBlock, ticketInvoiceFacts } from "@/domain/invoices";
import { approvalRates, formatRate } from "@/domain/rates";
import {
  getWorkslip,
  reviewState,
  revisionChanges,
  SOURCE_LABEL,
  type WorkslipDetail,
} from "@/domain/workslips";
import { DRIVER_SOURCE_LABEL } from "@/domain/truckLookup";
import { formatDate, formatDateTime, todayIn } from "@/lib/dates";
import { db } from "@/lib/db";
import { formatCents } from "@/lib/money";
import { BASIS_LABEL, formatQuantity } from "@/lib/quantities";
import {
  ActionButton,
  ActionForm,
  CheckboxField,
  FileField,
  SubmitButton,
  TextAreaField,
  TextField,
} from "@/components/forms";
import { Badge, Dash, Notice, PageHeader, StatusBadge } from "@/components/ui";
import { can } from "@/server/context";
import { loadOr404, readParams, type SearchParams } from "@/server/page";
import { requireCtx } from "@/server/session";

export const metadata = { title: "Workslip" };

const EVENT_LABEL: Record<string, string> = {
  created: "Created",
  edited: "Edited",
  submitted: "Submitted for review",
  correction_requested: "Correction requested",
  rejected: "Rejected",
  approved: "Approved",
  reopened: "Approval withdrawn",
  attached: "Evidence attached",
  attachment_removed: "Attachment removed",
  duplicate_kept_distinct: "Kept as a separate ticket",
  split: "Another ticket created from the same sheet",
};

const DONE_MESSAGE: Record<string, string> = {
  draft: "Draft saved.",
  submitted: "Submitted for review.",
  saved: "Changes saved as a new version.",
  approved: "Approved. The driver or broker and unit number are now fixed on this ticket.",
  correction: "Correction requested. The ticket is back with the person who entered it.",
  rejected: "Workslip rejected.",
  reopened: "Approval withdrawn. The ticket needs correction before it can be approved again.",
};

function fmtBytes(n: string) {
  const v = Number(n);
  return v > 1024 * 1024 ? `${(v / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(v / 1024))} KB`;
}

export default async function WorkslipPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: SearchParams;
}) {
  const ctx = await requireCtx();
  const { id } = await params;
  const sp = await readParams(searchParams);
  const ws = await loadOr404(getWorkslip(ctx, id));
  const r = ws.current;
  const canEnter = can(ctx, "workslip.enter");
  const canReview = can(ctx, "workslip.review");
  const open = ["draft", "in_review", "needs_correction"].includes(ws.status);
  const review = await reviewState(db(), ctx, { id: ws.id, current_revision_no: ws.current_revision_no });
  const rates =
    ws.approval && can(ctx, "rates.view")
      ? await approvalRates(ctx, {
          customerRateId: ws.approval.customer_rate_id,
          payeeRateId: ws.approval.payee_rate_id,
        })
      : null;
  const [invoiceFacts, reopenBlocked, collection, payable] = await Promise.all([
    can(ctx, "invoice.manage") ? ticketInvoiceFacts(ctx, ws.id) : Promise.resolve(null),
    canReview && ws.status === "approved" ? reopenBlock(db(), ctx.companyId, ws.id) : Promise.resolve(null),
    ticketCollection(ctx, ws.id),
    ws.status === "approved" ? ticketPayable(ctx, ws.id) : Promise.resolve(null),
  ]);
  const methods = payable?.rights.settle ? await payMethods(ctx) : [];
  const undecided = review.duplicates.filter((d) => d.decision === null);
  const origin = await scanOrigin(ctx, ws.id);
  const nextInQueue =
    sp.from === "review" ? "/workslips/review?approved=" + encodeURIComponent(ws.number) : "";

  const changes = ws.revisions
    .slice(0, -1)
    .map((rev, i) => ({ rev, changes: revisionChanges(ws.revisions[i + 1]!, rev) }));

  return (
    <>
      {sp.done && DONE_MESSAGE[sp.done] ? (
        <Notice tone="ok">
          {ws.number}: {DONE_MESSAGE[sp.done]}{" "}
          {canEnter && (sp.done === "draft" || sp.done === "submitted") ? (
            <Link href="/workslips/new">Enter another workslip</Link>
          ) : null}
        </Notice>
      ) : null}
      <PageHeader
        crumbs={[{ href: "/workslips", label: "Workslips" }]}
        title={
          <span className="row" style={{ gap: 12 }}>
            {ws.number} <StatusBadge status={ws.status} />
          </span>
        }
        subtitle={
          <>
            Entered by <strong>{ws.created_by_name}</strong> on {formatDateTime(ws.created_at, ctx.timezone)}
            {ws.current_revision_no > 1 ? ` · version ${ws.current_revision_no}` : ""}
            {origin ? (
              <>
                {" "}
                · from scan <Link href={`/scans/${origin.submission_id}`}>{origin.submission_number}</Link>
              </>
            ) : null}
          </>
        }
        actions={
          <>
            {canEnter && open ? (
              <Link className="btn" href={`/workslips/${ws.id}/edit`}>
                <Pencil size={16} aria-hidden /> Edit
              </Link>
            ) : null}
            {canEnter && (ws.status === "draft" || ws.status === "needs_correction") ? (
              <ActionButton
                action={changeStatusAction}
                hidden={{ id: ws.id, action: "submit", revision: ws.revision }}
                variant="primary"
              >
                Submit for review
              </ActionButton>
            ) : null}
            {canEnter && ws.status !== "rejected" ? (
              <ActionButton action={sameSheetAction} hidden={{ id: ws.id }} pendingLabel="Creating…">
                <Copy size={16} aria-hidden /> Another ticket from this sheet
              </ActionButton>
            ) : null}
          </>
        }
      />

      <div className="grid grid-main-side">
        <div className="stack" style={{ gap: 18 }}>
          {canReview && open ? (
            <section className="card" aria-labelledby="review-h">
              <div className="card-header">
                <h2 id="review-h">Review</h2>
                {review.blockers.length === 0 ? (
                  <Badge tone="ok">✓ Ready to approve</Badge>
                ) : (
                  <Badge tone="warn">{review.blockers.length} to resolve</Badge>
                )}
              </div>
              {ws.created_by === ctx.userId ? (
                <p className="meta">
                  You entered this ticket. Your company allows the author to approve their own work when they
                  have reviewer access.
                </p>
              ) : null}
              {review.blockers.length > 0 ? (
                <Notice tone="warn" title="Before approval">
                  <ul>
                    {review.blockers.map((b, i) => (
                      <li key={i}>{b.message}</li>
                    ))}
                  </ul>
                </Notice>
              ) : null}

              {review.duplicates.length > 0 ? (
                <div className="stack">
                  <h3>Possible duplicates</h3>
                  {review.duplicates.map((d) => (
                    <div key={d.id} className="notice" style={{ flexDirection: "column" }}>
                      <div className="row" style={{ justifyContent: "space-between", width: "100%" }}>
                        <div>
                          <Link href={`/workslips/${d.id}`}>
                            <strong>{d.number}</strong>
                          </Link>{" "}
                          <StatusBadge status={d.status} />{" "}
                          <span className="meta">
                            {d.match_type === "same_reference"
                              ? "Same ticket reference"
                              : "Same date, truck, customer and job"}{" "}
                            · {d.ticket_issuer ?? "—"} {d.ticket_number ?? ""} · {formatDate(d.service_date)}{" "}
                            · Truck {d.unit_number ?? "—"} · {d.customer_name ?? "—"}
                          </span>
                        </div>
                      </div>
                      {d.decision ? (
                        <p className="small">
                          Decided:{" "}
                          <strong>{d.decision === "distinct" ? "separate ticket" : "duplicate"}</strong> by{" "}
                          {d.decided_by_name} — “{d.decision_reason}”
                        </p>
                      ) : (
                        <ActionForm
                          action={duplicateDecisionAction}
                          className="stack-form"
                          aria-label={`Decide about ${d.number}`}
                        >
                          <input type="hidden" name="id" value={ws.id} />
                          <input type="hidden" name="other_workslip_id" value={d.id} />
                          <input type="hidden" name="revision" value={ws.revision} />
                          <TextField
                            name="reason"
                            label="Reason (required)"
                            required
                            hint="Shown in the history and the duplicate decisions report."
                          />
                          <CheckboxField
                            name="also_attach"
                            label={`If duplicate: copy this ticket's attachments to ${d.number}`}
                          />
                          <div className="form-actions">
                            <SubmitButton name="decision" value="distinct" variant="secondary">
                              Keep both — separate tickets
                            </SubmitButton>
                            <SubmitButton name="decision" value="duplicate" variant="danger">
                              {ws.number} is a duplicate — reject it
                            </SubmitButton>
                          </div>
                        </ActionForm>
                      )}
                    </div>
                  ))}
                </div>
              ) : (
                <p className="meta">
                  No possible duplicates found (same ticket reference, or same date, truck, customer and job).
                </p>
              )}

              {ws.status === "in_review" ? (
                <div className="form-actions">
                  <ActionButton
                    action={approveAction}
                    hidden={{ id: ws.id, revision: ws.revision, next: nextInQueue }}
                    variant="ok"
                    pendingLabel="Approving…"
                  >
                    Approve {ws.number}
                  </ActionButton>
                  {undecided.length > 0 ? (
                    <span className="meta">Decide the possible duplicates first.</span>
                  ) : null}
                </div>
              ) : (
                <p className="meta">Submit the ticket for review before approving it.</p>
              )}
              <div className="grid grid-2">
                {ws.status === "in_review" ? (
                  <details className="panel">
                    <summary>Request a correction</summary>
                    <div className="panel-body">
                      <ActionForm action={changeStatusAction} className="stack-form">
                        <input type="hidden" name="id" value={ws.id} />
                        <input type="hidden" name="action" value="request_correction" />
                        <input type="hidden" name="revision" value={ws.revision} />
                        <TextAreaField name="reason" label="What needs correcting" required rows={2} />
                        <div>
                          <SubmitButton variant="secondary">Send back for correction</SubmitButton>
                        </div>
                      </ActionForm>
                    </div>
                  </details>
                ) : null}
                <details className="panel">
                  <summary>Reject</summary>
                  <div className="panel-body">
                    <ActionForm
                      action={changeStatusAction}
                      className="stack-form"
                      confirm={`Reject ${ws.number}? It cannot be approved afterwards.`}
                    >
                      <input type="hidden" name="id" value={ws.id} />
                      <input type="hidden" name="action" value="reject" />
                      <input type="hidden" name="revision" value={ws.revision} />
                      <TextAreaField name="reason" label="Reason for rejecting" required rows={2} />
                      <div>
                        <SubmitButton variant="danger">Reject workslip</SubmitButton>
                      </div>
                    </ActionForm>
                  </div>
                </details>
              </div>
            </section>
          ) : null}

          {!canReview && open && review.duplicates.some((d) => !d.decision) ? (
            <Notice tone="warn" title="Possible duplicate">
              A reviewer will check {review.duplicates.map((d) => d.number).join(", ")} before approving.
            </Notice>
          ) : null}

          <section className="card" aria-labelledby="details-h">
            <h2 id="details-h">Ticket details</h2>
            <Details ws={ws} />
          </section>

          {changes.some((c) => c.changes.length > 0) ? (
            <section className="card" aria-labelledby="changes-h">
              <h2 id="changes-h">Changes</h2>
              {changes.map(({ rev, changes: ch }) =>
                ch.length ? (
                  <div key={rev.id} className="stack" style={{ gap: 6 }}>
                    <h3>
                      Version {rev.revision_no} · {rev.created_by_name} ·{" "}
                      {formatDateTime(rev.created_at, ctx.timezone)}
                    </h3>
                    {rev.change_note ? <p className="small">“{rev.change_note}”</p> : null}
                    <div className="table-wrap">
                      <table>
                        <thead>
                          <tr>
                            <th scope="col">Field</th>
                            <th scope="col">Before</th>
                            <th scope="col">After</th>
                          </tr>
                        </thead>
                        <tbody>
                          {ch.map((c) => (
                            <tr key={c.label}>
                              <td>{c.label}</td>
                              <td className="muted">{c.from}</td>
                              <td>
                                <strong>{c.to}</strong>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                ) : null,
              )}
            </section>
          ) : null}

          <section className="card" aria-labelledby="history-h">
            <h2 id="history-h">History</h2>
            <ol className="timeline">
              {ws.events.map((e) => (
                <li key={e.id}>
                  <span className="dot" aria-hidden />
                  <div>
                    <strong>{EVENT_LABEL[e.action] ?? e.action}</strong> · {e.actor_name}{" "}
                    <span className="meta">{formatDateTime(e.created_at, ctx.timezone)}</span>
                    {e.reason ? <div className="small">“{e.reason}”</div> : null}
                    {e.action === "split" && e.details.new_ticket ? (
                      <div className="meta">New ticket: {String(e.details.new_ticket)}</div>
                    ) : null}
                    {e.action === "created" && e.details.same_sheet_as ? (
                      <div className="meta">From the same sheet as {String(e.details.same_sheet_as)}</div>
                    ) : null}
                    {e.action === "duplicate_kept_distinct" && e.details.other ? (
                      <div className="meta">Compared with {String(e.details.other)}</div>
                    ) : null}
                  </div>
                </li>
              ))}
            </ol>
          </section>
        </div>

        <aside className="stack" style={{ gap: 18 }}>
          <section className="card" aria-labelledby="payee-h">
            <h2 id="payee-h">Truck and payee</h2>
            {ws.approval ? (
              <>
                <dl className="kv">
                  <dt>Truck</dt>
                  <dd>
                    {r.truck_id ? (
                      <Link href={`/fleet/${r.truck_id}`}>{ws.approval.unit_number}</Link>
                    ) : (
                      ws.approval.unit_number
                    )}
                  </dd>
                  <dt>{ws.approval.assignment_type === "brokered" ? "Broker" : "Driver"}</dt>
                  <dd>
                    <PayeeLink ws={ws} name={ws.approval.payee_name} />
                    {ws.approval.driver_source ? (
                      <div className="meta">{DRIVER_SOURCE_LABEL[ws.approval.driver_source]}</div>
                    ) : null}
                  </dd>
                  <dt>Approved</dt>
                  <dd>
                    {ws.approval.approved_by_name}
                    <div className="meta">{formatDateTime(ws.approval.approved_at, ctx.timezone)}</div>
                  </dd>
                </dl>
                <p className="meta">
                  Fixed at approval: later truck or driver changes do not alter this ticket.
                </p>
              </>
            ) : (
              <>
                <dl className="kv">
                  <dt>Truck</dt>
                  <dd>
                    {r.truck_id ? (
                      <Link href={`/fleet/${r.truck_id}`}>{r.unit_number ?? "(no number on this date)"}</Link>
                    ) : (
                      <Dash />
                    )}
                  </dd>
                  <dt>
                    {r.assignment_type === "brokered"
                      ? "Broker"
                      : r.assignment_type === "drivered"
                        ? "Driver"
                        : "Payee"}
                  </dt>
                  <dd>
                    {r.payee_name ? <PayeeLink ws={ws} name={r.payee_name} /> : <Dash />}
                    {r.driver_source ? (
                      <div className="meta">{DRIVER_SOURCE_LABEL[r.driver_source]}</div>
                    ) : null}
                  </dd>
                </dl>
                {review.resolution?.status === "ambiguous" ? (
                  <Notice tone="warn">{review.resolution.message}</Notice>
                ) : null}
                {review.resolution?.status === "none" ? (
                  <Notice tone="warn">{review.resolution.message}</Notice>
                ) : null}
              </>
            )}
            {r.paper_driver_name ? (
              <p className="small">
                Name on the paper: <strong>{r.paper_driver_name}</strong>{" "}
                <span className="meta">(reference only)</span>
              </p>
            ) : null}
          </section>

          {ws.approval && rates ? (
            <section className="card" aria-labelledby="rates-h">
              <h2 id="rates-h">Rates on approval</h2>
              <dl className="kv">
                <dt>Customer price</dt>
                <dd>
                  {rates.customer ? (
                    <>
                      {formatRate(rates.customer.rate, rates.customer.unit_code)}{" "}
                      <span className="meta">from {formatDate(rates.customer.effective_from)}</span>
                    </>
                  ) : (
                    <Badge tone="warn">No customer rate — needed before invoicing</Badge>
                  )}
                </dd>
                <dt>{ws.approval.assignment_type === "brokered" ? "Broker" : "Driver"} rate</dt>
                <dd>
                  {rates.payee ? (
                    <>
                      {formatRate(
                        rates.payee.rate,
                        rates.payee.basis === "flat_ticket" ? null : rates.payee.unit_code,
                      )}{" "}
                      <span className="meta">from {formatDate(rates.payee.effective_from)}</span>
                    </>
                  ) : (
                    <Badge tone="warn">No pay rate — unresolved</Badge>
                  )}
                </dd>
              </dl>
              <p className="meta">Changing a rate later never reprices this ticket.</p>
            </section>
          ) : null}

          {invoiceFacts && ws.status === "approved" ? (
            <section className="card" aria-labelledby="invoice-h">
              <h2 id="invoice-h">Invoice</h2>
              {invoiceFacts.length === 0 ? (
                <p className="small">
                  Approved, not invoiced yet.{" "}
                  {r.customer_id ? (
                    <Link href={`/invoices/new?customer=${r.customer_id}`}>Start an invoice</Link>
                  ) : null}
                </p>
              ) : (
                <ul className="plain-list">
                  {invoiceFacts.map((f) => (
                    <li key={`${f.invoice_id}-${f.line_status}`}>
                      <Link href={`/invoices/${f.invoice_id}`}>{f.number ?? "Draft invoice"}</Link>{" "}
                      <Badge
                        tone={
                          f.line_status === "issued"
                            ? "info"
                            : f.line_status === "credited"
                              ? "warn"
                              : undefined
                        }
                      >
                        {f.line_status === "reserved"
                          ? "On a draft"
                          : f.line_status === "credited"
                            ? `Credited${f.credit_note_number ? ` by ${f.credit_note_number}` : ""}`
                            : INVOICE_STATUS_LABEL[f.invoice_status]}
                      </Badge>
                      <div className="meta">
                        {f.invoice_date ? formatDate(f.invoice_date) : `Reserved by ${f.reserved_by_name}`}
                      </div>
                    </li>
                  ))}
                </ul>
              )}
              <p className="meta">Invoicing is tracked separately from the review status.</p>
            </section>
          ) : null}

          {collection ? (
            <section className="card" aria-labelledby="paid-h">
              <h2 id="paid-h">Customer payment</h2>
              <p>
                <CollectionBadge status={collection.status} />
              </p>
              <dl className="totals">
                <div>
                  <dt>Billed on {collection.invoice_number}</dt>
                  <dd>{formatCents(collection.gross)}</dd>
                </div>
                <div>
                  <dt>Paid</dt>
                  <dd>{formatCents(collection.applied)}</dd>
                </div>
                <div className="totals-grand">
                  <dt>Open</dt>
                  <dd>{formatCents(collection.open)}</dd>
                </div>
              </dl>
              {collection.receipts.length ? (
                <ul className="plain-list">
                  {collection.receipts.map((r) => (
                    <li key={r.id}>
                      {can(ctx, "receipt.post") || can(ctx, "receipt.reverse") ? (
                        <Link href={`/receipts/${r.id}`}>{r.number}</Link>
                      ) : (
                        r.number
                      )}{" "}
                      · {formatDate(r.received_on)} · {formatCents(r.applied)}
                    </li>
                  ))}
                </ul>
              ) : null}
              <p className="meta">Customer payment only. Driver and broker pay is tracked separately.</p>
            </section>
          ) : null}

          {payable ? (
            <WorkslipPayCard data={payable} methods={methods} today={todayIn(ctx.timezone)} />
          ) : null}

          <section className="card" aria-labelledby="evidence-h">
            <h2 id="evidence-h">Evidence</h2>
            {origin ? (
              <p className="small">
                {origin.ticket.origin === "reading" ? "Read from" : "Split by hand from"} scan{" "}
                <Link href={`/scans/${origin.submission_id}`}>{origin.submission_number}</Link>,{" "}
                {pagesLabel(origin.ticket.pages)} of {origin.page_count}.{" "}
                <a href={`/api/files/${origin.original_file_id}`} target="_blank" rel="noopener">
                  Open the original file
                </a>
              </p>
            ) : null}
            {ws.attachments.length === 0 ? (
              <p className="muted small">No photo or PDF attached. That is fine — evidence is optional.</p>
            ) : null}
            <ul className="checklist">
              {ws.attachments.map((a) => (
                <li key={a.id} style={{ flexDirection: "column", alignItems: "stretch", gap: 4 }}>
                  <div className="row" style={{ gap: 8 }}>
                    <FileText size={16} aria-hidden />
                    <a href={`/api/files/${a.file_id}?workslip=${ws.id}`} target="_blank" rel="noopener">
                      {a.original_name}
                    </a>
                    <a
                      href={`/api/files/${a.file_id}?workslip=${ws.id}&download=1`}
                      className="meta"
                      aria-label={`Download ${a.original_name}`}
                    >
                      <Download size={14} aria-hidden />
                    </a>
                  </div>
                  <span className="meta">
                    {fmtBytes(a.size_bytes)} · {a.attached_by_name} ·{" "}
                    {formatDateTime(a.attached_at, ctx.timezone)}
                  </span>
                  {canEnter && ws.status !== "approved" ? (
                    <details className="panel">
                      <summary>Remove from this ticket</summary>
                      <div className="panel-body">
                        <ActionForm action={removeAttachmentAction} className="stack-form">
                          <input type="hidden" name="id" value={ws.id} />
                          <input type="hidden" name="attachment_id" value={a.id} />
                          <TextField name="reason" label="Reason" required />
                          <div>
                            <SubmitButton variant="danger" small>
                              Remove
                            </SubmitButton>
                          </div>
                        </ActionForm>
                      </div>
                    </details>
                  ) : null}
                </li>
              ))}
            </ul>
            {canEnter && ws.status !== "rejected" ? (
              <ActionForm
                action={attachAction}
                className="stack-form"
                resetOnSuccess
                aria-label="Attach evidence"
              >
                <input type="hidden" name="id" value={ws.id} />
                <FileField label="Attach a photo or PDF" hint="PDF, JPEG, PNG, WebP or HEIC, up to 15 MB." />
                <div>
                  <SubmitButton variant="secondary" small pendingLabel="Uploading…">
                    Attach
                  </SubmitButton>
                </div>
              </ActionForm>
            ) : null}
          </section>

          {ws.sameSheet.length > 0 ? (
            <section className="card" aria-labelledby="sheet-h">
              <h2 id="sheet-h">Same source sheet</h2>
              <ul className="checklist">
                {ws.sameSheet.map((s) => (
                  <li key={s.id}>
                    <Link href={`/workslips/${s.id}`}>{s.number}</Link> <StatusBadge status={s.status} />
                  </li>
                ))}
              </ul>
            </section>
          ) : null}

          {canReview && ws.status === "approved" ? (
            <details className="panel">
              <summary>Withdraw approval</summary>
              <div className="panel-body">
                <p className="small muted">
                  The approval record is kept and marked as withdrawn. The ticket goes back for correction.
                </p>
                {reopenBlocked ? (
                  <Notice tone="warn">{reopenBlocked}</Notice>
                ) : (
                  <ActionForm
                    action={changeStatusAction}
                    className="stack-form"
                    confirm={`Withdraw the approval of ${ws.number}?`}
                  >
                    <input type="hidden" name="id" value={ws.id} />
                    <input type="hidden" name="action" value="reopen" />
                    <input type="hidden" name="revision" value={ws.revision} />
                    <TextAreaField name="reason" label="Reason" required rows={2} />
                    <div>
                      <SubmitButton variant="danger">Withdraw approval</SubmitButton>
                    </div>
                  </ActionForm>
                )}
              </div>
            </details>
          ) : null}
        </aside>
      </div>
    </>
  );
}

function PayeeLink({ ws, name }: { ws: WorkslipDetail; name: string }) {
  const r = ws.current;
  if (r.driver_id) return <Link href={`/drivers/${r.driver_id}`}>{name}</Link>;
  if (r.broker_id) return <Link href={`/brokers/${r.broker_id}`}>{name}</Link>;
  return <>{name}</>;
}

function Details({ ws }: { ws: WorkslipDetail }) {
  const r = ws.current;
  const time =
    r.start_time || r.end_time
      ? `${r.start_time ?? "?"} – ${r.end_date && r.end_date !== r.service_date ? `${formatDate(r.end_date)} ` : ""}${r.end_time ?? "?"}`
      : null;
  return (
    <dl className="kv">
      <dt>Source</dt>
      <dd>{SOURCE_LABEL[r.source] ?? r.source}</dd>
      <dt>Ticket</dt>
      <dd>
        {r.ticket_number ? (
          <>
            {r.ticket_issuer ? `${r.ticket_issuer} · ` : ""}
            <strong>{r.ticket_number}</strong>
          </>
        ) : r.internal_reference ? (
          <>
            Internal reference <span className="meta">— {r.internal_reference_reason}</span>
          </>
        ) : (
          <Badge tone="warn">No ticket number</Badge>
        )}
      </dd>
      <dt>Service date</dt>
      <dd>{r.service_date ? formatDate(r.service_date) : <Dash />}</dd>
      <dt>Customer</dt>
      <dd>
        {r.customer_id ? <Link href={`/customers/${r.customer_id}`}>{r.customer_name}</Link> : <Dash />}
      </dd>
      <dt>Project or job</dt>
      <dd>
        <Dash value={r.job_name} />
      </dd>
      <dt>Pickup → drop-off</dt>
      <dd>
        <Dash value={r.pickup} /> → <Dash value={r.dropoff} />
      </dd>
      <dt>Material</dt>
      <dd>
        <Dash value={r.material_name} />
      </dd>
      <dt>Quantity</dt>
      <dd>
        {r.quantity ? (
          <>
            <strong className="num">{formatQuantity(r.quantity_written ?? r.quantity, r.unit_code)}</strong>
            {r.billing_basis ? <span className="meta"> · {BASIS_LABEL[r.billing_basis]}</span> : null}
            {r.normalized_quantity && r.unit_code !== r.normalized_unit ? (
              <span className="meta"> · {formatQuantity(r.normalized_quantity, r.normalized_unit)}</span>
            ) : null}
          </>
        ) : (
          <Badge tone="warn">Missing</Badge>
        )}
      </dd>
      <dt>Time</dt>
      <dd>
        {time ?? <Dash />}
        {r.break_minutes ? <span className="meta"> · {r.break_minutes} min breaks</span> : null}
        {r.elapsed_hours ? (
          <span className="meta"> · {formatQuantity(r.elapsed_hours, "h")} elapsed</span>
        ) : null}
        {r.hours_mismatch ? (
          <div>
            <Badge tone="warn">! Hours written differ from start, end and breaks</Badge>
          </div>
        ) : null}
      </dd>
      <dt>Notes</dt>
      <dd style={{ whiteSpace: "pre-wrap" }}>
        <Dash value={r.notes} />
      </dd>
    </dl>
  );
}
