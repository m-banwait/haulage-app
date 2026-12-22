import Link from "next/link";
import {
  correctEarlySettlementAction,
  recordEarlySettlementAction,
  setPurchaseTaxRuleAction,
} from "@/app/actions/bills";
import {
  HOLD_LABEL,
  PAY_STATUS_LABEL,
  PURCHASE_TAX_CODE_LABEL,
  PURCHASE_TAX_RULE_LABEL,
  type BillStatus,
  type PayeeKind,
  type PayStatus,
  type PurchaseTaxRule,
} from "@/domain/payables";
import type { payeeBills, ticketPayable, TicketPay, truckCosts } from "@/domain/payableViews";
import { formatDate } from "@/lib/dates";
import { formatCents } from "@/lib/money";
import { formatQuantity } from "@/lib/quantities";
import {
  ActionForm,
  FileField,
  SelectField,
  SubmitButton,
  TextAreaField,
  TextField,
} from "@/components/forms";
import { Badge, Dash, EmptyState, Notice } from "@/components/ui";

/** Bill status, with the on-hold state of an approved bill. Symbols plus text, never colour alone. */
export function BillStatusBadge({ status, onHold = false }: { status: BillStatus; onHold?: boolean }) {
  if (status === "approved" && onHold) {
    return (
      <span className="badge err">
        <span aria-hidden>!</span>
        On hold
      </span>
    );
  }
  const s: Record<BillStatus, { cls: string; symbol: string; label: string }> = {
    draft: { cls: "info", symbol: "◐", label: "Draft" },
    approved: { cls: "info", symbol: "✓", label: "Approved, not paid" },
    settled: { cls: "ok", symbol: "✓", label: "Paid" },
    closed: { cls: "", symbol: "○", label: "Closed (empty)" },
    cancelled: { cls: "err", symbol: "✕", label: "Cancelled" },
  };
  const v = s[status];
  return (
    <span className={`badge ${v.cls}`}>
      <span aria-hidden>{v.symbol}</span>
      {v.label}
    </span>
  );
}

const PAY_STYLE: Record<PayStatus, { cls: string; symbol: string; short: string }> = {
  waiting: { cls: "", symbol: "○", short: "Waiting for customer" },
  eligible: { cls: "info", symbol: "●", short: "Paid by customer, not on a bill" },
  held: { cls: "warn", symbol: "!", short: "Held" },
  drafted: { cls: "info", symbol: "◐", short: "On a draft bill" },
  approved: { cls: "info", symbol: "✓", short: "Approved, not paid" },
  settled: { cls: "ok", symbol: "✓", short: "Paid" },
};

/** Where a ticket's driver or broker pay stands. Separate from customer payment. */
export function PayStatusBadge({ status, onHold = false }: { status: PayStatus; onHold?: boolean }) {
  if (status === "approved" && onHold) {
    return (
      <span className="badge err" title={PAY_STATUS_LABEL[status]}>
        <span aria-hidden>!</span>
        Bill on hold
      </span>
    );
  }
  const s = PAY_STYLE[status];
  return (
    <span className={`badge ${s.cls}`}>
      <span aria-hidden>{s.symbol}</span>
      {s.short}
    </span>
  );
}

export function DueBadge({ due }: { due: TicketPay["due"] }) {
  if (due === "overdue") {
    return (
      <span className="badge err">
        <span aria-hidden>!</span>
        Overdue
      </span>
    );
  }
  if (due === "approaching") {
    return (
      <span className="badge warn">
        <span aria-hidden>◷</span>
        Due soon
      </span>
    );
  }
  return null;
}

export function taxCodeLabel(code: string | null): string {
  return code ? (PURCHASE_TAX_CODE_LABEL[code] ?? code) : "—";
}

export function periodLabel(start: string, end: string): string {
  return `${formatDate(start)} – ${formatDate(end)}`;
}

/** Tickets with their pay status: the Waiting list, a truck's costs, a payee's work. */
export function TicketPayTable({
  tickets,
  showPayee = true,
  showTruck = true,
  showCustomer = true,
  caption,
  margin = false,
}: {
  tickets: TicketPay[];
  showPayee?: boolean;
  showTruck?: boolean;
  showCustomer?: boolean;
  caption?: string;
  margin?: boolean;
}) {
  return (
    <div className="table-wrap tall dense-wrap">
      <table className="dense">
        {caption ? <caption className="sr-only">{caption}</caption> : null}
        <thead>
          <tr>
            <th scope="col">Workslip · ticket</th>
            <th scope="col">Work date</th>
            {showTruck ? <th scope="col">Truck</th> : null}
            {showPayee ? <th scope="col">Driver or broker</th> : null}
            <th scope="col" className="num">
              Quantity
            </th>
            {showCustomer ? <th scope="col">Customer payment</th> : null}
            <th scope="col" className="num">
              Agreed pay
            </th>
            {margin ? (
              <th scope="col" className="num">
                Margin (est.)
              </th>
            ) : null}
            <th scope="col">Pay status</th>
            <th scope="col">Pay due</th>
          </tr>
        </thead>
        <tbody>
          {tickets.map((t) => (
            <tr key={t.workslip_id}>
              <td className="cell-links">
                <Link href={`/workslips/${t.workslip_id}`}>{t.workslip_number}</Link>
                <div className="meta">
                  {t.ticket_reference}
                  {t.job_name ? ` · ${t.job_name}` : ""}
                </div>
              </td>
              <td className="nowrap">
                {formatDate(t.service_date)}
                <div className="meta">{t.age_days} days ago</div>
              </td>
              {showTruck ? (
                <td>
                  <Link href={`/fleet/${t.truck_id}?tab=costs`}>{t.unit_number}</Link>
                </td>
              ) : null}
              {showPayee ? (
                <td>
                  <Link href={`/${t.payee_type === "driver" ? "drivers" : "brokers"}/${t.payee_id}`}>
                    {t.payee_name}
                  </Link>
                  <div className="meta">{t.payee_type === "driver" ? "Driver" : "Broker"}</div>
                </td>
              ) : null}
              <td className="num nowrap">{formatQuantity(t.quantity, t.unit_code)}</td>
              {showCustomer ? (
                <td>
                  {t.invoice_id ? (
                    <>
                      <Link href={`/invoices/${t.invoice_id}`}>{t.invoice_number}</Link>
                      <div className="meta">
                        {t.customer_gross !== null && t.customer_paid === t.customer_gross
                          ? `Fully paid ${formatCents(t.customer_gross)}`
                          : `${formatCents(t.customer_paid)} of ${formatCents(t.customer_gross ?? 0)} paid`}
                      </div>
                    </>
                  ) : (
                    <span className="meta">Not invoiced yet</span>
                  )}
                </td>
              ) : null}
              <td className="num">
                {t.agreed_net === null ? <span className="meta">No rate</span> : formatCents(t.agreed_net)}
              </td>
              {margin ? (
                <td className="num">
                  {t.agreed_net !== null && t.invoice_net !== null ? (
                    formatCents(t.invoice_net - t.agreed_net)
                  ) : (
                    <Dash />
                  )}
                </td>
              ) : null}
              <td>
                <PayStatusBadge status={t.status} onHold={t.bill_on_hold} />
                {t.bill_id ? (
                  <div className="meta">
                    <Link href={`/bills/${t.bill_id}`}>{t.bill_number ?? "Draft bill"}</Link>
                  </div>
                ) : null}
                {t.holds.map((h) => (
                  <div key={h.id} className="meta warn-text">
                    {HOLD_LABEL[h.reason]}: {h.detail}
                  </div>
                ))}
              </td>
              <td className="nowrap">
                {t.status === "settled" ? <Dash /> : formatDate(t.due_date)}
                <div>
                  <DueBadge due={t.due} />
                </div>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

const ORDER: PayStatus[] = ["waiting", "eligible", "held", "drafted", "approved", "settled"];
export const PAY_ORDER: readonly PayStatus[] = ORDER;
export const payShort = (s: PayStatus) => PAY_STYLE[s].short;

/** FL04: the truck's "Driver or broker costs" tab. */
export function TruckCostsTab({ data }: { data: Awaited<ReturnType<typeof truckCosts>> }) {
  const m = data.margin;
  return (
    <section className="card flush" aria-labelledby="costs-h">
      <div className="card-header">
        <h2 id="costs-h">Driver or broker costs</h2>
      </div>
      <dl className="totals card-note" aria-label="Agreed pay by status" style={{ maxWidth: 520 }}>
        {ORDER.map((st) => {
          const t = data.totals.find((x) => x.status === st)!;
          return (
            <div key={st}>
              <dt>
                {PAY_STYLE[st].short}{" "}
                <span className="meta">
                  ({t.count} ticket{t.count === 1 ? "" : "s"})
                </span>
              </dt>
              <dd>{formatCents(t.amount)}</dd>
            </div>
          );
        })}
      </dl>
      <div className="card-note small">
        {m ? (
          <p>
            Estimated gross margin on {m.tickets} invoiced ticket{m.tickets === 1 ? "" : "s"} with agreed pay:{" "}
            <strong>{formatCents(m.invoiced - m.cost)}</strong> ({formatCents(m.invoiced)} invoiced before tax
            less {formatCents(m.cost)} agreed pay before tax).
          </p>
        ) : null}
        {data.missingCost ? (
          <p className="warn-text">
            {data.missingCost} ticket{data.missingCost === 1 ? " has" : "s have"} no agreed pay yet (no rate
            on the work date).
          </p>
        ) : null}
      </div>
      {data.tickets.length === 0 ? (
        <EmptyState title="No approved work for this truck yet" />
      ) : (
        <TicketPayTable
          tickets={data.tickets}
          showTruck={false}
          margin={Boolean(m)}
          caption="Tickets and their pay"
        />
      )}
    </section>
  );
}

/** The pay side of one workslip (B01–B05), on the workslip page. */
export function WorkslipPayCard({
  data,
  methods,
  today,
}: {
  data: NonNullable<Awaited<ReturnType<typeof ticketPayable>>>;
  methods: Array<{ id: string; name: string }>;
  today: string;
}) {
  const t = data;
  const who = t.payee_type === "driver" ? "driver" : "broker";
  return (
    <section className="card" aria-labelledby="pay-h">
      <h2 id="pay-h">Driver or broker pay</h2>
      <dl className="kv">
        <div>
          <dt>Paid to</dt>
          <dd>
            <Link href={`/${t.payee_type === "driver" ? "drivers" : "brokers"}/${t.payee_id}`}>
              {t.payee_name}
            </Link>{" "}
            <span className="meta">· {t.payee_type === "driver" ? "Driver" : "Broker"}</span>
          </dd>
        </div>
        <div>
          <dt>Status</dt>
          <dd>
            <PayStatusBadge status={t.status} onHold={t.bill_on_hold} />
            {t.bill_id ? (
              <div className="meta">
                <Link href={`/bills/${t.bill_id}`}>{t.bill_number ?? `Draft ${who} bill`}</Link>
              </div>
            ) : null}
          </dd>
        </div>
        <div>
          <dt>Agreed pay</dt>
          <dd>
            {t.agreed_net === null ? "No rate on the work date" : `${formatCents(t.agreed_net)} before tax`}
            {t.line_tax !== null ? (
              <div className="meta">
                {taxCodeLabel(t.tax_code)}: {formatCents(t.line_tax)}
              </div>
            ) : null}
          </dd>
        </div>
        <div>
          <dt>Customer payment</dt>
          <dd>
            {t.invoice_id
              ? t.customer_gross !== null && t.customer_paid === t.customer_gross
                ? "Fully paid"
                : `${formatCents(t.customer_paid)} of ${formatCents(t.customer_gross ?? 0)}`
              : "Not invoiced yet"}
          </dd>
        </div>
        {t.status !== "settled" ? (
          <div>
            <dt>Pay due</dt>
            <dd>
              {formatDate(t.due_date)} <DueBadge due={t.due} />
            </dd>
          </div>
        ) : null}
      </dl>
      {t.holds.map((h) => (
        <Notice key={h.id} tone="warn" title={HOLD_LABEL[h.reason]}>
          {h.detail} <span className="meta">Owner: {h.owner}.</span>
        </Notice>
      ))}
      {t.documents.length ? (
        <p className="small">
          Supplier documents:{" "}
          {t.documents.map((d, i) => (
            <span key={d.id}>
              {i ? ", " : ""}
              <Link href={`/bills/supplier-invoices/${d.id}`}>{d.number}</Link> ({formatCents(d.net + d.tax)})
            </span>
          ))}
        </p>
      ) : null}
      {t.early ? (
        <>
          <Notice tone="ok" title="Paid before the customer paid">
            {formatCents(t.early.amount)} on {formatDate(t.early.settled_on)} by {t.early.method_name}
            {t.early.reference ? ` (${t.early.reference})` : ""}. {t.early.reason}{" "}
            {t.early.evidence_file_id ? (
              <a href={`/api/files/${t.early.evidence_file_id}`} target="_blank" rel="noopener">
                Evidence
              </a>
            ) : null}
          </Notice>
          {data.rights.settle ? (
            <details className="inline-details">
              <summary>Correct this payment record</summary>
              <ActionForm
                action={correctEarlySettlementAction}
                className="stack-form"
                aria-label="Correct the payment record"
              >
                <input type="hidden" name="settlement_id" value={t.early.id} />
                <TextAreaField name="reason" label="Why is this record wrong?" required rows={2} />
                <SubmitButton variant="danger" small>
                  Record correction
                </SubmitButton>
              </ActionForm>
            </details>
          ) : null}
        </>
      ) : !t.bill_id && t.status !== "settled" && data.rights.settle ? (
        <details className="inline-details">
          <summary>Paid already, outside the app?</summary>
          <ActionForm
            action={recordEarlySettlementAction}
            className="stack-form"
            aria-label="Record a payment made before the customer paid"
          >
            <p className="small">
              Record a payment the {who} already received for this ticket. It will never be proposed for
              payment again.
            </p>
            <input type="hidden" name="workslip_id" value={t.workslip_id} />
            <div className="form-grid">
              <TextField name="settled_on" label="Paid on" type="date" defaultValue={today} required />
              <TextField
                name="amount"
                label="Amount paid"
                inputMode="decimal"
                defaultValue={t.agreed_net !== null ? (t.agreed_net / 100).toFixed(2) : ""}
                required
              />
              <SelectField
                name="payment_method_id"
                label="How it was paid"
                options={methods.map((m) => ({ value: m.id, label: m.name }))}
                placeholder="Choose…"
                required
              />
              <TextField name="reference" label="Reference" />
            </div>
            <TextAreaField
              name="reason"
              label="Why was it paid before the customer paid?"
              required
              rows={2}
            />
            <FileField
              name="evidence"
              label="Evidence (optional)"
              hint="A cheque stub, transfer receipt or signed note."
            />
            <SubmitButton small>Record payment</SubmitButton>
          </ActionForm>
        </details>
      ) : null}
    </section>
  );
}

/** A payee's bills and the purchase GST/HST rule, on the driver or broker page. */
export function PayeePaySection({
  type,
  payeeId,
  rule,
  reason,
  decidedBy,
  decidedOn,
  data,
  canReview,
}: {
  type: PayeeKind;
  payeeId: string;
  rule: PurchaseTaxRule;
  reason: string | null;
  decidedBy: string | null;
  decidedOn: string | null;
  data: Awaited<ReturnType<typeof payeeBills>>;
  canReview: boolean;
}) {
  const rules: PurchaseTaxRule[] =
    type === "driver" ? ["standard", "review"] : ["standard", "zero_rated_freight", "review"];
  return (
    <>
      <section className="card" aria-labelledby="ptax-h">
        <h2 id="ptax-h">Purchase GST/HST</h2>
        <p className="small">
          {rule === "standard"
            ? "GST/HST is added to this payee's bills only when their registration on the work date is recorded as registered."
            : rule === "zero_rated_freight"
              ? "Bills carry no GST/HST: their service was reviewed as zero-rated freight (interlining)."
              : "New fully paid tickets are held until a tax reviewer decides."}
        </p>
        <p>
          <Badge tone={rule === "review" ? "warn" : rule === "zero_rated_freight" ? "info" : undefined}>
            {PURCHASE_TAX_RULE_LABEL[rule]}
          </Badge>
          {reason ? <span className="meta"> {reason}</span> : null}
          {decidedBy ? (
            <span className="meta">
              {" "}
              — {decidedBy}
              {decidedOn ? `, ${formatDate(decidedOn)}` : ""}
            </span>
          ) : null}
        </p>
        {canReview ? (
          <details className="inline-details">
            <summary>Change the rule</summary>
            <ActionForm
              action={setPurchaseTaxRuleAction}
              className="stack-form"
              aria-label="Purchase GST/HST rule"
            >
              <input type="hidden" name="id" value={payeeId} />
              <input type="hidden" name="payee_type" value={type} />
              <SelectField
                name="rule"
                label="Rule"
                defaultValue={rule}
                options={rules.map((r) => ({ value: r, label: PURCHASE_TAX_RULE_LABEL[r] }))}
                hint={
                  type === "driver"
                    ? "A driver running a company truck supplies a driver service; it is never zero-rated freight."
                    : "Zero-rated freight is only for qualifying interlining between carriers in one continuous movement."
                }
              />
              <TextAreaField
                name="reason"
                label="Reason and where the evidence is kept"
                rows={2}
                defaultValue={reason ?? ""}
                hint="Required for zero-rated freight and for a review."
              />
              <SubmitButton small>Save rule</SubmitButton>
            </ActionForm>
          </details>
        ) : null}
      </section>
      {data ? (
        <section className="card flush" aria-labelledby="pbills-h">
          <div className="card-header">
            <h2 id="pbills-h">Pay</h2>
            <Link className="btn btn-sm" href={`/bills/${type}?payee=${payeeId}`}>
              All {type} bills
            </Link>
          </div>
          <dl className="totals card-note" aria-label="Tickets by pay status">
            {ORDER.map((st) => {
              const x = data.totals.find((v) => v.status === st)!;
              return (
                <div key={st}>
                  <dt>
                    {PAY_STYLE[st].short} <span className="meta">({x.count})</span>
                  </dt>
                  <dd>{formatCents(x.amount)}</dd>
                </div>
              );
            })}
          </dl>
          {data.bills.length ? (
            <ul className="plain-list line-list" aria-label="Recent bills">
              {data.bills.map((b) => (
                <li key={b.id} className="row">
                  <Link href={`/bills/${b.id}`}>{b.number ?? "Draft"}</Link>
                  <span className="meta">{periodLabel(b.period_start, b.period_end)}</span>
                  <BillStatusBadge status={b.status} onHold={b.on_hold} />
                  <span className="num" style={{ marginLeft: "auto" }}>
                    {formatCents(b.gross)}
                  </span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="card-note small">No bills yet.</p>
          )}
        </section>
      ) : null}
    </>
  );
}
