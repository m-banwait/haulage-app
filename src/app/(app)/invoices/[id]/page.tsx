import { Download, FileText, Send } from "lucide-react";
import Link from "next/link";
import {
  creditInvoiceAction,
  discardDraftAction,
  draftDetailsAction,
  linePriceAction,
  recordDeliveryAction,
  removeLineAction,
  replaceInvoiceAction,
} from "@/app/actions/invoices";
import { invoiceCollection, type InvoiceCollection } from "@/domain/collections";
import { listJobs } from "@/domain/operations";
import { billConsequences } from "@/domain/payables";
import {
  billableTickets,
  DELIVERY_LABEL,
  getInvoice,
  pendingTickets,
  type InvoiceDetail,
  type InvoiceLineView,
} from "@/domain/invoices";
import { formatDate, formatDateTime, todayIn } from "@/lib/dates";
import { formatCents, formatPrice, formatTaxRate } from "@/lib/money";
import { formatQuantity } from "@/lib/quantities";
import {
  ActionButton,
  ActionForm,
  CheckboxField,
  SelectField,
  SubmitButton,
  TextAreaField,
  TextField,
} from "@/components/forms";
import {
  InvoiceStatusBadge,
  LinesTable,
  TaxSummaryTable,
  TERMS_HINT,
  termsLabel,
  TotalsBlock,
} from "@/components/invoice-parts";
import { CollectionBadge } from "@/components/receipt-parts";
import { Disclosure } from "@/components/disclosure";
import { TicketPicker, type PickerRow } from "@/components/ticket-picker";
import { Badge, Dash, Forbidden, Notice, PageHeader } from "@/components/ui";
import type { Ctx } from "@/server/context";
import { can } from "@/server/context";
import { loadOr404, readParams, type SearchParams } from "@/server/page";
import { requireCtx } from "@/server/session";

export const metadata = { title: "Invoice" };

const HISTORY_LABEL: Record<string, string> = {
  "invoice.create": "Draft started",
  "invoice.add_tickets": "Tickets added",
  "invoice.remove_ticket": "Ticket removed",
  "invoice.price_override": "Price set for a line",
  "invoice.price_restored": "Agreed price restored",
  "invoice.details": "Details changed",
  "invoice.discard": "Draft discarded",
  "invoice.issue": "Issued",
  "invoice.delivered": "Delivery recorded",
  "invoice.credit": "Credited in full",
  "receipt.return_for_credit": "Payments returned to their receipts",
};

export default async function InvoicePage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: SearchParams;
}) {
  const ctx = await requireCtx();
  if (!can(ctx, "invoice.manage")) return <Forbidden what="invoices" />;
  const { id } = await params;
  const sp = await readParams(searchParams);
  const d = await loadOr404(getInvoice(ctx, id));
  if (d.invoice.status === "draft") return <DraftView ctx={ctx} d={d} sp={sp} />;
  const money = await invoiceCollection(ctx, d.invoice.id);
  // Crediting takes the customer's money off its tickets: say what that does to driver or broker bills.
  const onBills =
    d.invoice.status === "issued"
      ? await billConsequences(
          ctx,
          d.lines.map((l) => l.workslip_id),
        )
      : new Map();
  const billNotes = d.lines
    .filter((l) => onBills.has(l.workslip_id))
    .map((l) => `${l.workslip_number}: ${onBills.get(l.workslip_id)}`);
  return <DocumentView ctx={ctx} d={d} sp={sp} money={money} billNotes={billNotes} />;
}

// ---------------------------------------------------------------------------------- Draft (UI02)

async function DraftView({
  ctx,
  d,
  sp,
}: {
  ctx: Ctx;
  d: InvoiceDetail;
  sp: Record<string, string | undefined>;
}) {
  const inv = d.invoice;
  const review = d.review!;
  // "Driver or broker" is one list: d:<id> is a company driver, b:<id> a broker.
  const payee = sp.payee ?? "";
  const filters = {
    from: sp.from,
    to: sp.to,
    jobId: sp.job,
    truckId: sp.truck,
    driverId: payee.startsWith("d:") ? payee.slice(2) : null,
    brokerId: payee.startsWith("b:") ? payee.slice(2) : null,
  };
  const hasFilters = Boolean(sp.from || sp.to || sp.job || sp.truck || payee);
  const [tickets, everyTicket, jobs, pending] = await Promise.all([
    billableTickets(ctx, inv.id, filters),
    // The truck and payee lists come from all of this customer's tickets, so choosing one
    // filter never empties the others.
    hasFilters ? billableTickets(ctx, inv.id) : null,
    listJobs(ctx, { includeArchived: true, customerId: inv.customer_id }),
    pendingTickets(ctx, inv.customer_id),
  ]);
  const optionSource = everyTicket ?? tickets;
  const trucks = [...new Map(optionSource.map((t) => [t.truck_id, t.unit_number])).entries()].sort((a, b) =>
    a[1].localeCompare(b[1], undefined, { numeric: true }),
  );
  const payees = [
    ...new Map(
      optionSource.map((t) => [
        t.driver_id ? `d:${t.driver_id}` : `b:${t.broker_id}`,
        `${t.payee_name} · ${t.assignment_type === "brokered" ? "Broker" : "Driver"}`,
      ]),
    ).entries(),
  ].sort((a, b) => a[1].localeCompare(b[1]));
  const rows: PickerRow[] = tickets.map((t) => ({
    id: t.workslip_id,
    number: t.number,
    date: formatDate(t.service_date),
    ticket: t.ticket_reference,
    truck: t.unit_number,
    truckId: t.truck_id,
    payee: t.payee_name,
    brokered: t.assignment_type === "brokered",
    job: t.job_label,
    quantity: formatQuantity(t.quantity, t.unit_code),
    price: t.unit_price ? formatPrice(t.unit_price) : "No price",
    tax: t.tax.ok ? `${t.tax.mark} ${formatTaxRate(t.tax.rate)}` : "Review",
    gross: t.amounts?.gross ?? null,
    evidence: t.evidence_file_id,
    unavailable:
      t.availability === "reserved_elsewhere"
        ? `Reserved on another draft by ${t.holder_by_name} on ${formatDateTime(t.holder_at!, ctx.timezone)}`
        : null,
    holderHref: t.availability === "reserved_elsewhere" ? `/invoices/${t.holder_invoice_id}` : null,
    onThisInvoice: t.availability === "on_this_invoice",
    problem: !t.unit_price
      ? "No customer price for this date. Add it, then set the price on the invoice line or in Settings → Rates."
      : !t.tax.ok
        ? t.tax.reason
        : null,
  }));
  const notApproved = pending.in_review + pending.needs_correction + pending.draft;
  const priced = review.lines.filter((l) => l.amounts).length;

  return (
    <>
      {sp.done === "replacement" ? (
        <Notice tone="ok" title={`Replacement for ${inv.replaces_number}`}>
          {inv.replaces_credit_note
            ? `${inv.replaces_number} was credited by ${inv.replaces_credit_note}. `
            : null}
          The same tickets are reserved on this new draft. Fix what was wrong, then review and issue it.
        </Notice>
      ) : null}
      <PageHeader
        crumbs={[{ href: "/invoices?view=draft", label: "Invoices" }]}
        title={
          <span className="row" style={{ gap: 12 }}>
            Draft invoice · {inv.customer_display_name} <InvoiceStatusBadge status="draft" />
          </span>
        }
        subtitle={
          <>
            Started by {inv.created_by_name} on {formatDateTime(inv.created_at, ctx.timezone)}
            {inv.replaces_number ? <> · replaces {inv.replaces_number}</> : null}. No number until it is
            issued.
          </>
        }
      />
      <div className="builder">
        <section className="card builder-main" aria-labelledby="tickets-h">
          <div className="card-header">
            <h2 id="tickets-h">Approved tickets for {inv.customer_display_name}</h2>
          </div>
          <form className="filters filters-compact" method="get" aria-label="Filter tickets">
            <div className="field">
              <label htmlFor="t-from">Service date from</label>
              <input id="t-from" type="date" name="from" defaultValue={sp.from} />
            </div>
            <div className="field">
              <label htmlFor="t-to">to</label>
              <input id="t-to" type="date" name="to" defaultValue={sp.to} />
            </div>
            <div className="field">
              <label htmlFor="t-job">Job</label>
              <select id="t-job" name="job" defaultValue={sp.job ?? ""}>
                <option value="">All jobs</option>
                {jobs.map((j) => (
                  <option key={j.id} value={j.id}>
                    {j.code ? `${j.code} ` : ""}
                    {j.name}
                  </option>
                ))}
              </select>
            </div>
            <div className="field">
              <label htmlFor="t-truck">Truck</label>
              <select id="t-truck" name="truck" defaultValue={sp.truck ?? ""}>
                <option value="">All trucks</option>
                {trucks.map(([tid, unit]) => (
                  <option key={tid} value={tid}>
                    {unit}
                  </option>
                ))}
              </select>
            </div>
            <div className="field">
              <label htmlFor="t-payee">Driver or broker</label>
              <select id="t-payee" name="payee" defaultValue={payee}>
                <option value="">Everyone</option>
                {payees.map(([key, label]) => (
                  <option key={key} value={key}>
                    {label}
                  </option>
                ))}
              </select>
            </div>
            <div className="row">
              <button className="btn" type="submit">
                Filter
              </button>
              {hasFilters ? (
                <Link className="btn btn-ghost" href={`/invoices/${inv.id}`}>
                  Clear
                </Link>
              ) : null}
            </div>
          </form>
          {rows.length === 0 ? (
            <div className="empty">
              <strong>
                {hasFilters ? "No approved tickets match these filters" : "No approved tickets to invoice"}
              </strong>
              <div>
                Only approved tickets that are not on another invoice can be billed.
                {notApproved > 0 ? null : " Approve this customer's tickets first."}
              </div>
            </div>
          ) : (
            <TicketPicker invoiceId={inv.id} revision={inv.revision} rows={rows} />
          )}
          {notApproved > 0 ? (
            <p className="meta">
              Not listed because they are not approved yet:{" "}
              {[
                pending.in_review ? `${pending.in_review} in review` : null,
                pending.needs_correction ? `${pending.needs_correction} needing correction` : null,
                pending.draft ? `${pending.draft} draft${pending.draft === 1 ? "" : "s"}` : null,
              ]
                .filter(Boolean)
                .join(", ")}
              .{" "}
              <Link href={`/workslips?customer=${inv.customer_id}`}>Open this customer&apos;s workslips</Link>
            </p>
          ) : null}
        </section>

        <aside className="builder-side" aria-label="This invoice">
          <section className="card builder-summary" aria-labelledby="summary-h">
            <div className="card-header">
              <h2 id="summary-h">This invoice</h2>
              {review.lines.length === 0 ? null : review.blockers.length === 0 ? (
                <Badge tone="ok">✓ Ready to review</Badge>
              ) : (
                <Badge tone="warn">! {review.blockers.length} to fix</Badge>
              )}
            </div>
            <TotalsBlock
              totals={review.totals}
              groups={review.groups}
              count={review.lines.length}
              incomplete={review.lines.length - priced}
            />
            <p className="meta">
              Invoice date {review.dateIsDefault ? "(the day it is issued) " : ""}
              {formatDate(review.date)} · {termsLabel(review.termsDays)} · due {formatDate(review.dueDate)}
            </p>
            <div className="form-actions">
              {review.lines.length > 0 ? (
                <Link className="btn btn-primary" href={`/invoices/${inv.id}/review`}>
                  Review and issue
                </Link>
              ) : null}
              <a className="btn" href={`/api/invoices/${inv.id}/pdf`} target="_blank" rel="noopener">
                <FileText size={16} aria-hidden /> Preview PDF
              </a>
            </div>
          </section>

          <section className="card" aria-labelledby="lines-h">
            <h2 id="lines-h">Tickets on this invoice ({review.lines.length})</h2>
            {review.lines.length === 0 ? (
              <p className="meta">
                Tick tickets on the left and choose Add. They are reserved for this draft.
              </p>
            ) : (
              <ul className="line-list">
                {review.lines.map((l) => (
                  <DraftLine key={l.id} l={l} invoiceId={inv.id} revision={inv.revision} />
                ))}
              </ul>
            )}
          </section>

          <section className="card" aria-labelledby="details-h">
            <h2 id="details-h">Invoice details</h2>
            <ActionForm action={draftDetailsAction} className="stack-form" aria-label="Invoice details">
              <input type="hidden" name="id" value={inv.id} />
              <input type="hidden" name="revision" value={inv.revision} />
              <TextField
                name="invoice_date"
                label="Invoice date"
                type="date"
                defaultValue={inv.invoice_date}
                max={todayIn(ctx.timezone)}
                hint="Leave empty to use the day you issue it. HST is reported in the period of this date."
              />
              <TextField
                name="terms_days"
                label="Payment terms (days)"
                inputMode="numeric"
                defaultValue={inv.terms_days}
                hint={`${TERMS_HINT} Empty uses ${inv.customer_terms_days !== null ? "the customer's terms" : "the company default"} (${review.termsDays}).`}
              />
              <TextField
                name="customer_reference"
                label="Customer reference (PO)"
                defaultValue={inv.customer_reference}
                maxLength={120}
              />
              <TextAreaField name="notes" label="Note on this invoice" defaultValue={inv.notes} rows={2} />
              <div>
                <SubmitButton variant="secondary">Save details</SubmitButton>
              </div>
            </ActionForm>
          </section>

          <details className="panel">
            <summary>Discard this draft</summary>
            <div className="panel-body">
              <ActionForm
                action={discardDraftAction}
                className="stack-form"
                confirm="Discard this draft? Its tickets become free to invoice again."
              >
                <input type="hidden" name="id" value={inv.id} />
                <input type="hidden" name="revision" value={inv.revision} />
                <TextField name="reason" label="Reason" required />
                <div>
                  <SubmitButton variant="danger" pendingLabel="Discarding…">
                    Discard draft
                  </SubmitButton>
                </div>
              </ActionForm>
            </div>
          </details>
          <History ctx={ctx} d={d} />
        </aside>
      </div>
    </>
  );
}

function DraftLine({ l, invoiceId, revision }: { l: InvoiceLineView; invoiceId: string; revision: number }) {
  return (
    <li className={l.problems.length ? "has-problem" : undefined}>
      <div className="line-main">
        <div>
          <Link href={`/workslips/${l.workslip_id}`}>{l.workslip_number}</Link>{" "}
          <span className="meta">
            {formatDate(l.service_date)} · truck {l.unit_number} · {l.ticket_reference}
          </span>
          <div className="small">
            {formatQuantity(l.quantity, l.unit_code)} ×{" "}
            {l.unit_price ? formatPrice(l.unit_price) : "no price"}
            {l.tax_inclusive ? " (incl. tax)" : ""}
            {l.tax.ok ? ` · ${l.tax.mark} ${formatTaxRate(l.tax.rate)}` : " · tax review"}
            {l.price_override ? (
              <span className="meta" title={l.override_reason ?? undefined}>
                {" "}
                · price set by {l.override_by_name}
              </span>
            ) : null}
          </div>
          {l.problems.map((p) => (
            <div key={p} className="small warn-text">
              ! {p}
            </div>
          ))}
        </div>
        <div className="num nowrap">
          {l.amounts ? <strong>{formatCents(l.amounts.net)}</strong> : <Dash />}
        </div>
      </div>
      <div className="line-actions">
        <ActionButton
          action={removeLineAction}
          hidden={{ id: invoiceId, line_id: l.id, revision }}
          small
          pendingLabel="Removing…"
        >
          Remove <span className="sr-only">{l.workslip_number}</span>
        </ActionButton>
        <details className="inline-details">
          <summary>
            {l.price_override ? "Change price" : "Set price"}{" "}
            <span className="sr-only">for {l.workslip_number}</span>
          </summary>
          <ActionForm
            action={linePriceAction}
            className="stack-form"
            aria-label={`Price for ${l.workslip_number}`}
          >
            <input type="hidden" name="id" value={invoiceId} />
            <input type="hidden" name="line_id" value={l.id} />
            <input type="hidden" name="revision" value={revision} />
            <TextField
              name="unit_price"
              label={`Price per ${l.unit_code}, before tax`}
              inputMode="decimal"
              defaultValue={l.price_override ? l.unit_price : null}
              required
            />
            <TextField
              name="reason"
              label="Reason"
              required
              defaultValue={l.override_reason}
              hint="Kept in the invoice history."
            />
            <div className="row">
              <SubmitButton small>Use this price</SubmitButton>
              {l.price_override ? (
                <SubmitButton small variant="secondary" name="intent" value="clear">
                  Use the agreed rate
                </SubmitButton>
              ) : null}
            </div>
          </ActionForm>
        </details>
      </div>
    </li>
  );
}

// ---------------------------------------------------------------------------------- Issued, credited, discarded

function DocumentView({
  ctx,
  d,
  sp,
  money,
  billNotes,
}: {
  ctx: Ctx;
  d: InvoiceDetail;
  sp: Record<string, string | undefined>;
  money: InvoiceCollection | null;
  billNotes: string[];
}) {
  const inv = d.invoice;
  const title = inv.number ?? "Discarded draft";
  return (
    <>
      {sp.done === "issued" ? (
        <Notice tone="ok" title={`${inv.number} issued`}>
          The PDF is saved permanently and {formatCents(inv.tax_cents)} HST is recorded in the sales tax
          register. Download the PDF, send it to the customer, then record how you sent it.
        </Notice>
      ) : null}
      {sp.done === "credited" && d.creditNote ? (
        <Notice tone="ok" title={`${inv.number} credited by ${d.creditNote.number}`}>
          Its tickets are back in approved, not-invoiced work. Send the credit note to the customer.
        </Notice>
      ) : null}
      <PageHeader
        crumbs={[
          { href: `/invoices?view=${inv.status === "discarded" ? "draft" : inv.status}`, label: "Invoices" },
        ]}
        title={
          <span className="row" style={{ gap: 12 }}>
            {title} <InvoiceStatusBadge status={inv.status} />
          </span>
        }
        subtitle={
          inv.status === "discarded" ? (
            <>
              Discarded on {formatDateTime(inv.discarded_at!, ctx.timezone)}: “{inv.discard_reason}”
            </>
          ) : (
            <>
              {inv.customer_name} · issued by {inv.issued_by_name} on{" "}
              {formatDateTime(inv.issued_at!, ctx.timezone)}
            </>
          )
        }
        actions={
          inv.pdf_file_id ? (
            <>
              <a className="btn" href={`/api/invoices/${inv.id}/pdf`} target="_blank" rel="noopener">
                <FileText size={16} aria-hidden /> Open PDF
              </a>
              <a className="btn btn-primary" href={`/api/invoices/${inv.id}/pdf?download=1`}>
                <Download size={16} aria-hidden /> Download PDF
              </a>
            </>
          ) : null
        }
      />
      <div className="grid grid-main-side">
        <div className="stack" style={{ gap: 18 }}>
          {inv.status !== "discarded" ? (
            <section className="card" aria-labelledby="facts-h">
              <h2 id="facts-h">Invoice</h2>
              <div className="grid grid-2">
                <dl className="kv">
                  <dt>Bill to</dt>
                  <dd>
                    <Link href={`/customers/${inv.customer_id}`}>{inv.customer_name}</Link>
                    {inv.customer_address ? (
                      <div className="meta pre-line">{inv.customer_address}</div>
                    ) : null}
                  </dd>
                  <dt>Customer reference</dt>
                  <dd>
                    <Dash value={inv.customer_reference} />
                  </dd>
                  {inv.replaces_number ? (
                    <>
                      <dt>Replaces</dt>
                      <dd>
                        <Link href={`/invoices/${inv.replaces_invoice_id}`}>{inv.replaces_number}</Link>
                      </dd>
                    </>
                  ) : null}
                </dl>
                <dl className="kv">
                  <dt>Invoice date</dt>
                  <dd>{formatDate(inv.invoice_date)}</dd>
                  <dt>Terms</dt>
                  <dd>{termsLabel(inv.terms_days)}</dd>
                  <dt>Due</dt>
                  <dd>{formatDate(inv.due_date)}</dd>
                  <dt>GST/HST no.</dt>
                  <dd>{inv.issuer_gst_number}</dd>
                </dl>
              </div>
            </section>
          ) : null}
          <section className="card" aria-labelledby="lines-h">
            <h2 id="lines-h">
              {inv.status === "discarded" ? "Tickets that were on this draft (released)" : "Lines"} (
              {d.lines.length})
            </h2>
            <LinesTable lines={d.lines} caption="Invoice lines" />
            {inv.status !== "discarded" ? (
              <div className="grid grid-2">
                <TaxSummaryTable groups={d.groups} />
                <TotalsBlock totals={d.totals} groups={d.groups} />
              </div>
            ) : null}
          </section>
          {money && inv.status === "issued" ? <PaidByTicket d={d} money={money} /> : null}
          <History ctx={ctx} d={d} />
        </div>
        <aside className="stack" style={{ gap: 18 }}>
          {money ? <Payments ctx={ctx} d={d} money={money} /> : null}
          {inv.status !== "discarded" ? <Delivery ctx={ctx} d={d} /> : null}
          {inv.status === "issued" ? (
            <Credit d={d} applied={money?.applied ?? 0} billNotes={billNotes} />
          ) : null}
          {d.creditNote ? (
            <section className="card" aria-labelledby="cn-h">
              <h2 id="cn-h">Credit note</h2>
              <dl className="kv">
                <dt>Number</dt>
                <dd>{d.creditNote.number}</dd>
                <dt>Date</dt>
                <dd>{formatDate(d.creditNote.credit_date)}</dd>
                <dt>Reason</dt>
                <dd>{d.creditNote.reason}</dd>
                <dt>Credit</dt>
                <dd>{formatCents(-d.creditNote.gross)}</dd>
                <dt>By</dt>
                <dd>{d.creditNote.issued_by_name}</dd>
              </dl>
              <div className="form-actions">
                <a
                  className="btn"
                  href={`/api/credit-notes/${d.creditNote.id}/pdf`}
                  target="_blank"
                  rel="noopener"
                >
                  <FileText size={16} aria-hidden /> Open credit note
                </a>
                <a className="btn" href={`/api/credit-notes/${d.creditNote.id}/pdf?download=1`}>
                  <Download size={16} aria-hidden /> Download
                </a>
              </div>
              {d.replacement ? (
                <p>
                  Replacement:{" "}
                  <Link href={`/invoices/${d.replacement.id}`}>
                    {d.replacement.number ?? "draft in progress"}
                  </Link>{" "}
                  <InvoiceStatusBadge status={d.replacement.status} />
                </p>
              ) : (
                <ActionButton action={replaceInvoiceAction} hidden={{ id: inv.id }} pendingLabel="Starting…">
                  Start a replacement invoice
                </ActionButton>
              )}
            </section>
          ) : null}
        </aside>
      </div>
    </>
  );
}

const METHOD_OPTIONS = Object.entries(DELIVERY_LABEL).map(([value, label]) => ({ value, label }));

function Delivery({ ctx, d }: { ctx: Ctx; d: InvoiceDetail }) {
  const inv = d.invoice;
  return (
    <section className="card" aria-labelledby="delivery-h">
      <h2 id="delivery-h">
        <Send size={18} aria-hidden /> Sent to the customer
      </h2>
      {d.deliveries.length === 0 ? (
        <p className="meta">Not recorded yet. Send the PDF by email or mail, then record it here.</p>
      ) : (
        <ul className="plain-list">
          {d.deliveries.map((x) => (
            <li key={x.id}>
              <strong>{formatDate(x.delivered_on)}</strong> ·{" "}
              {DELIVERY_LABEL[x.method as keyof typeof DELIVERY_LABEL]} to {x.recipient}
              {x.note ? <div className="meta">{x.note}</div> : null}
              <div className="meta">
                Recorded by {x.recorded_by_name}, {formatDateTime(x.recorded_at, ctx.timezone)}
              </div>
            </li>
          ))}
        </ul>
      )}
      <Disclosure initiallyOpen={d.deliveries.length === 0} summary="Record a delivery">
        <div className="panel-body">
          <ActionForm
            action={recordDeliveryAction}
            className="stack-form"
            resetOnSuccess
            aria-label="Record a delivery"
          >
            <input type="hidden" name="invoice_id" value={inv.id} />
            <TextField
              name="delivered_on"
              label="Date sent"
              type="date"
              defaultValue={todayIn(ctx.timezone)}
              max={todayIn(ctx.timezone)}
            />
            <SelectField name="method" label="How" options={METHOD_OPTIONS} defaultValue="email" required />
            <TextField
              name="recipient"
              label="To"
              required
              hint="An email address, or a name and mailing address."
            />
            <TextField name="note" label="Note" />
            <div>
              <SubmitButton variant="secondary">Record delivery</SubmitButton>
            </div>
          </ActionForm>
        </div>
      </Disclosure>
    </section>
  );
}

function Payments({ ctx, d, money }: { ctx: Ctx; d: InvoiceDetail; money: InvoiceCollection }) {
  const inv = d.invoice;
  return (
    <section className="card" aria-labelledby="payments-h">
      <h2 id="payments-h">Customer payments</h2>
      {inv.status === "issued" ? (
        <>
          <p>
            <CollectionBadge status={money.status} overdue={money.overdue} />
            {money.overdue ? <span className="meta"> {money.daysOverdue} days past due</span> : null}
          </p>
          <dl className="totals">
            <div>
              <dt>Invoice total</dt>
              <dd>{formatCents(money.gross)}</dd>
            </div>
            <div>
              <dt>Paid</dt>
              <dd>{formatCents(money.applied)}</dd>
            </div>
            <div className="totals-grand">
              <dt>Open</dt>
              <dd>{formatCents(money.open)}</dd>
            </div>
          </dl>
        </>
      ) : (
        <p className="small">
          This invoice was credited. Money once applied to it was returned to its receipts.
        </p>
      )}
      {money.receipts.length ? (
        <ul className="plain-list">
          {money.receipts.map((r) => (
            <li key={r.receipt_id}>
              <Link href={`/receipts/${r.receipt_id}`}>{r.number}</Link> · {formatDate(r.received_on)} ·{" "}
              {formatCents(r.applied)}
              <div className="meta">
                {r.method_name}
                {r.reference ? ` · ${r.reference}` : ""}
                {r.applied === 0 ? " · returned" : ""}
              </div>
            </li>
          ))}
        </ul>
      ) : inv.status === "issued" ? (
        <p className="meta">No payment recorded yet.</p>
      ) : null}
      {inv.status === "issued" && money.open > 0 && can(ctx, "receipt.post") ? (
        <div className="form-actions">
          <Link
            className="btn btn-primary"
            href={`/receipts/new?customer=${inv.customer_id}&q=${encodeURIComponent(inv.number ?? "")}`}
          >
            Record receipt
          </Link>
        </div>
      ) : null}
    </section>
  );
}

function PaidByTicket({ d, money }: { d: InvoiceDetail; money: InvoiceCollection }) {
  return (
    <section className="card flush" aria-labelledby="paid-h">
      <div className="card-header">
        <h2 id="paid-h">Paid by ticket</h2>
      </div>
      <div className="table-wrap">
        <table className="dense">
          <thead>
            <tr>
              <th scope="col">Workslip · ticket</th>
              <th scope="col">Truck</th>
              <th scope="col">Payment</th>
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
            {d.lines.map((l) => {
              const c = money.lines[l.id];
              if (!c) return null;
              return (
                <tr key={l.id}>
                  <td className="cell-links">
                    <Link href={`/workslips/${l.workslip_id}`}>{l.workslip_number}</Link>
                    <div className="meta">Ticket {l.ticket_reference}</div>
                  </td>
                  <td>{l.unit_number}</td>
                  <td>
                    <CollectionBadge status={c.status} />
                  </td>
                  <td className="num">{formatCents(l.amounts?.gross ?? 0)}</td>
                  <td className="num">{formatCents(c.applied)}</td>
                  <td className="num">{formatCents(c.open)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <p className="meta card-note">
        Customer payment status only. Whether a driver or broker has been paid is shown on their bills.
      </p>
    </section>
  );
}

function Credit({ d, applied, billNotes }: { d: InvoiceDetail; applied: number; billNotes: string[] }) {
  const inv = d.invoice;
  return (
    <section className="card" aria-labelledby="credit-h">
      <h2 id="credit-h">Correct this invoice</h2>
      <p className="small">
        An issued invoice is never edited. To fix a mistake, credit it in full with a numbered credit note,
        then issue a replacement. {inv.number} and its PDF stay on record.
      </p>
      {billNotes.length ? (
        <ul className="plain-list small warn-text" aria-label="Driver and broker bills affected">
          {billNotes.map((n) => (
            <li key={n}>{n}</li>
          ))}
        </ul>
      ) : null}
      <details className="panel">
        <summary>Credit {inv.number} in full</summary>
        <div className="panel-body">
          <ActionForm
            action={creditInvoiceAction}
            className="stack-form"
            confirm={`Credit ${inv.number} in full (${formatCents(inv.gross_cents)})? A numbered credit note is issued and its HST is reversed. This cannot be undone.`}
          >
            <input type="hidden" name="id" value={inv.id} />
            <input type="hidden" name="revision" value={inv.revision} />
            <TextAreaField name="reason" label="Reason (printed on the credit note)" required rows={2} />
            {applied > 0 ? (
              <CheckboxField
                name="return_money"
                label={`Return the ${formatCents(applied)} already paid to its receipts as unapplied money`}
                hint="A credit note is not a payment. The money stays with the customer's receipts, ready to apply to the replacement invoice."
              />
            ) : null}
            <CheckboxField
              name="replace"
              label="Start a replacement invoice with the same tickets"
              defaultChecked
            />
            <div>
              <SubmitButton variant="danger" pendingLabel="Crediting…">
                Issue credit note
              </SubmitButton>
            </div>
          </ActionForm>
        </div>
      </details>
    </section>
  );
}

function History({ ctx, d }: { ctx: Ctx; d: InvoiceDetail }) {
  if (d.history.length === 0) return null;
  return (
    <section className="card" aria-labelledby="history-h">
      <h2 id="history-h">History</h2>
      <ol className="timeline">
        {d.history.map((h, i) => (
          <li key={i}>
            <span className="dot" aria-hidden />
            <div>
              <strong>{HISTORY_LABEL[h.operation] ?? h.operation}</strong> · {h.actor ?? "System"}{" "}
              <span className="meta">{formatDateTime(h.at, ctx.timezone)}</span>
              {h.reason ? <div className="small">“{h.reason}”</div> : null}
              <HistoryDetails op={h.operation} details={h.details} />
            </div>
          </li>
        ))}
      </ol>
    </section>
  );
}

function HistoryDetails({ op, details }: { op: string; details: Record<string, unknown> }) {
  const tickets = Array.isArray(details.tickets) ? (details.tickets as string[]) : null;
  const text =
    op === "invoice.add_tickets" && tickets
      ? tickets.join(", ")
      : op === "invoice.remove_ticket" || op === "invoice.price_restored"
        ? String(details.ticket ?? "")
        : op === "invoice.price_override"
          ? `${String(details.ticket ?? "")} at ${formatPrice(String(details.unit_price ?? ""))}`
          : op === "invoice.issue"
            ? `${String(details.number ?? "")} · ${formatCents(Number(details.gross_cents ?? 0))}`
            : op === "invoice.credit"
              ? `Credit note ${String(details.credit_note ?? "")}`
              : op === "invoice.delivered"
                ? `${String(details.document ?? "")} to ${String(details.recipient ?? "")}`
                : op === "invoice.create" && details.replaces
                  ? `Replaces ${String(details.replaces)}`
                  : "";
  return text ? <div className="meta">{text}</div> : null;
}
