import { Plus } from "lucide-react";
import Link from "next/link";
import { setDirectoryStatusAction, updateCustomerAction } from "@/app/actions/directory";
import { customerTaxRuleAction, customerTermsAction } from "@/app/actions/invoices";
import { getCustomerBilling, TAX_TREATMENT_LABEL } from "@/domain/billingSettings";
import { customerPosition, type CustomerPosition } from "@/domain/collections";
import { listReceipts, type ReceiptSummary } from "@/domain/receipts";
import { listInvoices } from "@/domain/invoices";
import { getCustomer } from "@/domain/directory";
import { listJobs } from "@/domain/operations";
import { formatRate, listCustomerRates } from "@/domain/rates";
import { listWorkslips } from "@/domain/workslips";
import { formatDate } from "@/lib/dates";
import { formatCents } from "@/lib/money";
import { formatQuantity } from "@/lib/quantities";
import { CustomerFields } from "@/components/directory-fields";
import {
  ActionButton,
  ActionForm,
  SelectField,
  SubmitButton,
  TextAreaField,
  TextField,
} from "@/components/forms";
import { InvoiceStatusBadge, TERMS_HINT, termsLabel } from "@/components/invoice-parts";
import { Badge, Dash, Notice, PageHeader, PayeeLabel, StatusBadge } from "@/components/ui";
import { can } from "@/server/context";
import { loadOr404, readParams, type SearchParams } from "@/server/page";
import { requireCtx } from "@/server/session";

export const metadata = { title: "Customer" };

export default async function CustomerPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: SearchParams;
}) {
  const ctx = await requireCtx();
  const { id } = await params;
  const sp = await readParams(searchParams);
  const c = await loadOr404(getCustomer(ctx, id));
  const billingAccess = can(ctx, "invoice.manage");
  const taxAccess = can(ctx, "tax.configure");
  const moneyAccess = can(ctx, "receipt.post") || can(ctx, "receipt.reverse");
  const [jobs, work, rates, invoices, billing, position, receipts] = await Promise.all([
    listJobs(ctx, { customerId: c.id, includeArchived: true }),
    listWorkslips(ctx, { customerId: c.id }, { sort: "service_date", dir: "desc", limit: 15 }),
    can(ctx, "rates.view") ? listCustomerRates(ctx, { customerId: c.id }) : Promise.resolve(null),
    billingAccess ? listInvoices(ctx, { customerId: c.id }) : Promise.resolve(null),
    billingAccess || taxAccess ? getCustomerBilling(ctx, c.id) : Promise.resolve(null),
    customerPosition(ctx, c.id),
    moneyAccess ? listReceipts(ctx, { customerId: c.id }) : Promise.resolve(null),
  ]);
  const manage = can(ctx, "directory.manage");
  const address = [c.address_line1, c.address_line2, c.city, c.province, c.postal_code]
    .filter(Boolean)
    .join(", ");
  return (
    <>
      {sp.done === "created" ? <Notice tone="ok">Customer added.</Notice> : null}
      <PageHeader
        crumbs={[{ href: "/customers", label: "Customers" }]}
        title={
          <span className="row" style={{ gap: 12 }}>
            {c.name} {c.status === "archived" ? <Badge>Archived</Badge> : null}
          </span>
        }
        subtitle={c.legal_name && c.legal_name !== c.name ? c.legal_name : undefined}
        actions={
          <>
            <Link className="btn" href={`/workslips?customer=${c.id}`}>
              All work for this customer
            </Link>
            {billingAccess && c.status === "active" ? (
              <Link className="btn" href={`/invoices/new?customer=${c.id}`}>
                New invoice
              </Link>
            ) : null}
            {can(ctx, "receipt.post") ? (
              <Link className="btn" href={`/receipts/new?customer=${c.id}`}>
                Record receipt
              </Link>
            ) : null}
            {manage ? (
              <ActionButton
                action={setDirectoryStatusAction}
                hidden={{
                  table: "customer",
                  id: c.id,
                  revision: c.revision,
                  status: c.status === "active" ? "archived" : "active",
                }}
                variant={c.status === "active" ? "danger" : "secondary"}
                confirm={
                  c.status === "active" ? `Archive ${c.name}? Past work and history stay intact.` : undefined
                }
              >
                {c.status === "active" ? "Archive" : "Reactivate"}
              </ActionButton>
            ) : null}
          </>
        }
      />
      <div className="grid grid-main-side">
        <div className="stack" style={{ gap: 18 }}>
          <section className="card flush" aria-labelledby="work-h">
            <div className="card-header">
              <h2 id="work-h">Recent work</h2>
              <Link href={`/workslips?customer=${c.id}`}>Open in the work register →</Link>
            </div>
            {work.length === 0 ? (
              <div className="empty">No workslips for this customer yet.</div>
            ) : (
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th scope="col">Workslip</th>
                      <th scope="col">Service date</th>
                      <th scope="col">Job</th>
                      <th scope="col">Truck</th>
                      <th scope="col">Driver or broker</th>
                      <th scope="col" className="num">
                        Quantity
                      </th>
                      <th scope="col">Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {work.map((w) => (
                      <tr key={w.id}>
                        <td>
                          <Link href={`/workslips/${w.id}`}>{w.number}</Link>
                        </td>
                        <td className="nowrap">{w.service_date ? formatDate(w.service_date) : <Dash />}</td>
                        <td>
                          <Dash value={w.job_name} />
                        </td>
                        <td>
                          {w.truck_id ? <Link href={`/fleet/${w.truck_id}`}>{w.unit_number}</Link> : <Dash />}
                        </td>
                        <td>
                          <PayeeLabel type={w.assignment_type} name={w.payee_name} />
                        </td>
                        <td className="num">
                          {w.quantity ? formatQuantity(w.quantity, w.unit_code) : <Dash />}
                        </td>
                        <td>
                          <StatusBadge status={w.status} />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          {invoices ? <CustomerInvoices customerId={c.id} invoices={invoices} /> : null}

          {rates ? (
            <section className="card flush" aria-labelledby="rates-h">
              <div className="card-header">
                <h2 id="rates-h">Customer rates</h2>
                <Link href="/settings/rates?tab=customer">Rate history and changes →</Link>
              </div>
              {rates.length === 0 ? (
                <div className="empty">
                  <strong>No rates yet</strong>A missing rate does not block entry or approval, but is needed
                  before invoicing.
                </div>
              ) : (
                <div className="table-wrap">
                  <table>
                    <thead>
                      <tr>
                        <th scope="col">Applies to</th>
                        <th scope="col" className="num">
                          Rate (CAD)
                        </th>
                        <th scope="col">Effective</th>
                      </tr>
                    </thead>
                    <tbody>
                      {rates.map((r) => (
                        <tr key={r.id}>
                          <td>
                            {r.job_name ?? "All jobs"} · {r.material_name ?? "any material"}
                          </td>
                          <td className="num">
                            {formatRate(r.rate, r.unit_code)}
                            {r.tax_inclusive ? <div className="meta">tax included</div> : null}
                          </td>
                          <td className="nowrap">
                            {formatDate(r.effective_from)} –{" "}
                            {r.effective_to ? formatDate(r.effective_to) : "open"}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
          ) : null}

          {manage ? (
            <details className="panel">
              <summary>Edit customer details</summary>
              <div className="panel-body">
                <ActionForm action={updateCustomerAction} className="stack-form" aria-label="Edit customer">
                  <input type="hidden" name="id" value={c.id} />
                  <input type="hidden" name="revision" value={c.revision} />
                  <CustomerFields v={c} />
                  <div className="form-actions">
                    <SubmitButton>Save changes</SubmitButton>
                  </div>
                </ActionForm>
              </div>
            </details>
          ) : null}
        </div>

        <aside className="stack" style={{ gap: 18 }}>
          {position ? <Balance customerId={c.id} position={position} receipts={receipts ?? []} /> : null}
          {billing ? (
            <CustomerBillingCards
              customerId={c.id}
              billing={billing}
              canTerms={billingAccess}
              canTax={taxAccess}
            />
          ) : null}
          <section className="card" aria-labelledby="contact-h">
            <h2 id="contact-h">Contact</h2>
            <dl className="kv">
              <dt>Contact</dt>
              <dd>
                <Dash value={c.contact_name} />
              </dd>
              <dt>Phone</dt>
              <dd>
                <Dash value={c.phone} />
              </dd>
              <dt>Email</dt>
              <dd>
                <Dash value={c.email} />
              </dd>
              <dt>Address</dt>
              <dd>
                <Dash value={address} />
              </dd>
              <dt>Notes</dt>
              <dd style={{ whiteSpace: "pre-wrap" }}>
                <Dash value={c.notes} />
              </dd>
            </dl>
          </section>
          <section className="card" aria-labelledby="jobs-h">
            <div className="card-header">
              <h2 id="jobs-h">Projects and jobs</h2>
              {manage ? (
                <Link className="btn btn-sm" href="/settings/jobs">
                  <Plus size={14} aria-hidden /> Manage
                </Link>
              ) : null}
            </div>
            {jobs.length === 0 ? (
              <p className="muted small">No jobs. Tickets can be entered without a job reference.</p>
            ) : (
              <ul className="checklist">
                {jobs.map((j) => (
                  <li key={j.id} style={{ flexDirection: "column", gap: 0 }}>
                    <Link href={`/workslips?customer=${c.id}&job=${j.id}`}>
                      {j.code ? `${j.code} · ` : ""}
                      {j.name}
                    </Link>
                    <span className="meta">
                      {j.pickup_site_name ?? "—"} → {j.dropoff_site_name ?? "—"}
                      {j.status === "archived" ? " · archived" : ""}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </aside>
      </div>
    </>
  );
}

function Balance({
  customerId,
  position: p,
  receipts,
}: {
  customerId: string;
  position: CustomerPosition;
  receipts: ReceiptSummary[];
}) {
  return (
    <section className="card" aria-labelledby="balance-h">
      <h2 id="balance-h">Balance</h2>
      <dl className="totals">
        <div>
          <dt>Open invoices ({p.openInvoices})</dt>
          <dd>{formatCents(p.open)}</dd>
        </div>
        <div>
          <dt>Of which overdue</dt>
          <dd className={p.overdue > 0 ? "err-text" : undefined}>{formatCents(p.overdue)}</dd>
        </div>
        <div>
          <dt>Unapplied money</dt>
          <dd>{p.unapplied ? formatCents(-p.unapplied) : formatCents(0)}</dd>
        </div>
        <div className="totals-grand">
          <dt>Balance owing</dt>
          <dd>{formatCents(p.balance)}</dd>
        </div>
      </dl>
      {p.lastReceipt ? (
        <p className="small">
          Last payment: <Link href={`/receipts/${p.lastReceipt.id}`}>{p.lastReceipt.number}</Link>,{" "}
          {formatCents(p.lastReceipt.amount)} on {formatDate(p.lastReceipt.received_on)}
        </p>
      ) : (
        <p className="small">No payments recorded yet.</p>
      )}
      {receipts.length ? (
        <ul className="plain-list">
          {receipts.slice(0, 5).map((r) => (
            <li key={r.id}>
              <Link href={`/receipts/${r.id}`}>{r.number}</Link> · {formatDate(r.received_on)} ·{" "}
              {r.status === "reversed" ? "reversed" : formatCents(r.amount)}
              {r.unapplied > 0 ? <div className="meta">{formatCents(r.unapplied)} unapplied</div> : null}
            </li>
          ))}
        </ul>
      ) : null}
      <div className="form-actions">
        <Link className="btn" href={`/customers/${customerId}/statement`}>
          Statement
        </Link>
        <Link className="btn btn-ghost" href={`/receipts?customer=${customerId}`}>
          All receipts
        </Link>
      </div>
    </section>
  );
}

function CustomerInvoices({
  customerId,
  invoices,
}: {
  customerId: string;
  invoices: Awaited<ReturnType<typeof listInvoices>>;
}) {
  const shown = invoices.slice(0, 12);
  return (
    <section className="card flush" aria-labelledby="invoices-h">
      <div className="card-header">
        <h2 id="invoices-h">Invoices</h2>
        <Link href={`/invoices?customer=${customerId}`}>All invoices for this customer →</Link>
      </div>
      {shown.length === 0 ? (
        <div className="empty">No invoices for this customer yet.</div>
      ) : (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th scope="col">Invoice</th>
                <th scope="col">Date</th>
                <th scope="col">Due</th>
                <th scope="col" className="num">
                  Tickets
                </th>
                <th scope="col">Status</th>
                <th scope="col" className="num">
                  Total (CAD)
                </th>
              </tr>
            </thead>
            <tbody>
              {shown.map((i) => (
                <tr key={i.id}>
                  <td className="nowrap">
                    <Link href={`/invoices/${i.id}`}>{i.number ?? "Draft"}</Link>
                  </td>
                  <td className="nowrap">{i.invoice_date ? formatDate(i.invoice_date) : <Dash />}</td>
                  <td className="nowrap">{i.due_date ? formatDate(i.due_date) : <Dash />}</td>
                  <td className="num">{i.line_count}</td>
                  <td>
                    <InvoiceStatusBadge status={i.status} />
                  </td>
                  <td className="num">{i.totals ? formatCents(i.totals.gross) : <Dash />}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

const TREATMENT_OPTIONS = (Object.keys(TAX_TREATMENT_LABEL) as Array<keyof typeof TAX_TREATMENT_LABEL>).map(
  (k) => ({
    value: k,
    label: TAX_TREATMENT_LABEL[k],
  }),
);

function CustomerBillingCards({
  customerId,
  billing,
  canTerms,
  canTax,
}: {
  customerId: string;
  billing: Awaited<ReturnType<typeof getCustomerBilling>>;
  canTerms: boolean;
  canTax: boolean;
}) {
  return (
    <>
      {canTerms ? (
        <section className="card" aria-labelledby="terms-h">
          <h2 id="terms-h">Payment terms</h2>
          <p className="small">
            {billing.payment_terms_days === null
              ? "Uses the company default from Settings → Invoicing."
              : termsLabel(billing.payment_terms_days)}
          </p>
          <ActionForm action={customerTermsAction} className="stack-form" aria-label="Payment terms">
            <input type="hidden" name="id" value={customerId} />
            <TextField
              name="payment_terms_days"
              label="Days to pay"
              inputMode="numeric"
              defaultValue={billing.payment_terms_days}
              hint={`${TERMS_HINT} Leave empty for the company default.`}
            />
            <div>
              <SubmitButton variant="secondary" small>
                Save terms
              </SubmitButton>
            </div>
          </ActionForm>
        </section>
      ) : null}
      <section className="card" aria-labelledby="sales-tax-h" id="sales-tax">
        <h2 id="sales-tax-h">Sales tax</h2>
        <p>
          <Badge
            tone={
              billing.tax_treatment === "review"
                ? "warn"
                : billing.tax_treatment === "standard"
                  ? "ok"
                  : "info"
            }
          >
            {TAX_TREATMENT_LABEL[billing.tax_treatment]}
          </Badge>
        </p>
        {billing.tax_reviewed_by_name ? (
          <p className="meta">
            Reviewed by {billing.tax_reviewed_by_name} on {formatDate(billing.tax_reviewed_on)}
          </p>
        ) : null}
        {billing.tax_treatment_reason ? (
          <p className="small">Reason: {billing.tax_treatment_reason}</p>
        ) : null}
        {billing.tax_treatment_evidence ? (
          <p className="small">Evidence: {billing.tax_treatment_evidence}</p>
        ) : null}
        <p className="meta">
          Ontario work is taxable at 13% HST. Out-of-province drop-off sites are always sent to tax review.
        </p>
        {canTax ? (
          <details className="panel">
            <summary>Change the sales tax rule</summary>
            <div className="panel-body">
              <ActionForm action={customerTaxRuleAction} className="stack-form" aria-label="Sales tax rule">
                <input type="hidden" name="id" value={customerId} />
                <SelectField
                  name="tax_treatment"
                  label="Sales to this customer"
                  options={TREATMENT_OPTIONS}
                  defaultValue={billing.tax_treatment}
                  required
                />
                <TextAreaField
                  name="tax_treatment_reason"
                  label="Reason"
                  defaultValue={billing.tax_treatment_reason}
                  rows={2}
                  hint="Required for zero-rated or exempt. Ask your accountant if unsure."
                />
                <TextAreaField
                  name="tax_treatment_evidence"
                  label="Evidence relied on"
                  defaultValue={billing.tax_treatment_evidence}
                  rows={2}
                  hint="Contract, export documents or a ruling on file."
                />
                <TextAreaField
                  name="tax_carrier_roles"
                  label="Carriers and their roles (zero-rated freight)"
                  defaultValue={billing.tax_carrier_roles}
                  rows={2}
                />
                <div>
                  <SubmitButton variant="secondary" small>
                    Save sales tax rule
                  </SubmitButton>
                </div>
              </ActionForm>
            </div>
          </details>
        ) : null}
      </section>
    </>
  );
}
