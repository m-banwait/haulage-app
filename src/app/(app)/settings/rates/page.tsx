import Link from "next/link";
import { addCustomerRateAction, addPayeeRateAction } from "@/app/actions/settings";
import { ActionForm, CheckboxField, SelectField, SubmitButton, TextField } from "@/components/forms";
import { Badge, EmptyState, Forbidden, PageHeader, Tabs } from "@/components/ui";
import { listCustomers, listPayees } from "@/domain/directory";
import { listJobs, listMaterials, listUnits } from "@/domain/operations";
import { formatRate, listCustomerRates, listPayeeRates } from "@/domain/rates";
import { addDays, formatDate, formatDateTime, todayIn } from "@/lib/dates";
import { can } from "@/server/context";
import { isUuid } from "@/domain/common";
import { readParams, type SearchParams } from "@/server/page";
import { requireCtx } from "@/server/session";

export const metadata = { title: "Rates" };

function versionState(from: string, to: string | null, today: string) {
  if (from > today) return <Badge tone="info">Future</Badge>;
  if (to && to <= today) return <Badge>Ended</Badge>;
  return <Badge tone="ok">✓ Current</Badge>;
}

/** effective_to is the first day of the next version, so the last day of this one is the day before. */
function lastDay(to: string | null) {
  return to ? formatDate(addDays(to, -1)) : "Open";
}

export default async function RatesPage({ searchParams }: { searchParams: SearchParams }) {
  const ctx = await requireCtx();
  if (!can(ctx, "rates.view")) return <Forbidden what="rates" />;
  const params = await readParams(searchParams);
  const tab = params.tab === "pay" ? "pay" : "customer";
  const manage = can(ctx, "rates.manage");
  const today = todayIn(ctx.timezone);
  const customerFilter = params.customer && isUuid(params.customer) ? params.customer : null;

  const [customers, units] = await Promise.all([listCustomers(ctx, { status: "all" }), listUnits(ctx)]);
  const unitOptions = units.map((u) => ({ value: u.id, label: `${u.label} (${u.code})` }));

  return (
    <>
      <PageHeader
        title="Rates"
        crumbs={[{ href: "/settings", label: "Settings" }]}
        subtitle="Effective-dated prices. A new version ends the previous one; versions are never edited, so past work is never silently repriced."
      />
      <Tabs
        current={tab}
        tabs={[
          { key: "customer", label: "Customer prices", href: "/settings/rates" },
          { key: "pay", label: "Driver and broker pay", href: "/settings/rates?tab=pay" },
        ]}
      />
      {tab === "customer" ? (
        <CustomerRates
          ctx={ctx}
          today={today}
          customers={customers}
          unitOptions={unitOptions}
          manage={manage}
          customerFilter={customerFilter}
        />
      ) : (
        <PayRates ctx={ctx} today={today} unitOptions={unitOptions} manage={manage} />
      )}
      <p className="meta">
        Amounts are in CAD. A missing rate never blocks capturing or approving work; it is shown as
        unresolved.
      </p>
    </>
  );
}

async function CustomerRates({
  ctx,
  today,
  customers,
  unitOptions,
  manage,
  customerFilter,
}: {
  ctx: Awaited<ReturnType<typeof requireCtx>>;
  today: string;
  customers: Awaited<ReturnType<typeof listCustomers>>;
  unitOptions: Array<{ value: string; label: string }>;
  manage: boolean;
  customerFilter: string | null;
}) {
  const [rates, jobs, materials] = await Promise.all([
    listCustomerRates(ctx, { customerId: customerFilter }),
    listJobs(ctx),
    listMaterials(ctx),
  ]);
  const filtered = customerFilter ? customers.find((c) => c.id === customerFilter) : null;
  return (
    <>
      <form className="card filters" method="get" action="/settings/rates" aria-label="Filter customer rates">
        <div className="field wide">
          <label htmlFor="rate-customer">Customer</label>
          <select id="rate-customer" name="customer" defaultValue={customerFilter ?? ""}>
            <option value="">All customers</option>
            {customers.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
        </div>
        <div className="row">
          <button type="submit" className="btn btn-primary">
            Show
          </button>
          {customerFilter ? (
            <Link className="btn btn-ghost" href="/settings/rates">
              Clear
            </Link>
          ) : null}
        </div>
      </form>
      <section className="card flush" aria-label="Customer rate history">
        {rates.length === 0 ? (
          <EmptyState title={filtered ? `No rates for ${filtered.name} yet` : "No customer rates yet"}>
            Work can still be entered and approved; invoicing (v0.2) will need a rate.
          </EmptyState>
        ) : (
          <div className="table-wrap tall">
            <table>
              <thead>
                <tr>
                  <th scope="col">Customer</th>
                  <th scope="col">Applies to</th>
                  <th scope="col" className="num">
                    Rate
                  </th>
                  <th scope="col">Tax</th>
                  <th scope="col">From</th>
                  <th scope="col">Last day</th>
                  <th scope="col">State</th>
                  <th scope="col">Reason · added by</th>
                </tr>
              </thead>
              <tbody>
                {rates.map((r) => (
                  <tr key={r.id}>
                    <td>
                      <Link href={`/customers/${r.customer_id}`}>{r.customer_name}</Link>
                    </td>
                    <td>
                      {r.job_name ?? "All jobs"}
                      <div className="meta">{r.material_name ?? "Any material"}</div>
                    </td>
                    <td className="num">{formatRate(r.rate, r.unit_code)}</td>
                    <td>{r.tax_inclusive ? "Includes HST" : "Plus HST"}</td>
                    <td className="nowrap">{formatDate(r.effective_from)}</td>
                    <td className="nowrap">{lastDay(r.effective_to)}</td>
                    <td>{versionState(r.effective_from, r.effective_to, today)}</td>
                    <td>
                      {r.reason ?? <span className="muted">—</span>}
                      <div className="meta">
                        {r.created_by_name ?? "—"} · {formatDateTime(r.created_at, ctx.timezone)}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
      {manage ? (
        <section className="card" aria-labelledby="add-crate" style={{ maxWidth: 1000 }}>
          <h2 id="add-crate">Add a customer rate version</h2>
          <ActionForm
            action={addCustomerRateAction}
            className="stack-form"
            aria-label="Add a customer rate version"
          >
            <div className="form-grid form-grid-3">
              <SelectField
                name="customer_id"
                label="Customer"
                required
                defaultValue={customerFilter}
                options={customers
                  .filter((c) => c.status === "active")
                  .map((c) => ({ value: c.id, label: c.name }))}
              />
              <SelectField
                name="job_id"
                label="Job"
                options={jobs.map((j) => ({
                  value: j.id,
                  label: `${j.code ? `${j.code} · ` : ""}${j.name}`,
                  group: j.customer_name,
                }))}
                placeholder="All jobs for the customer"
                hint="A job rate wins over the customer-wide rate."
              />
              <SelectField
                name="material_id"
                label="Material"
                options={materials.map((m) => ({ value: m.id, label: m.name }))}
                placeholder="Any material"
              />
              <SelectField name="unit_id" label="Priced per" required options={unitOptions} />
              <TextField
                name="rate"
                label="Rate (CAD)"
                required
                inputMode="decimal"
                hint="Up to 4 decimals, e.g. 14.50"
              />
              <TextField name="effective_from" label="Starts on" type="date" required defaultValue={today} />
            </div>
            <CheckboxField
              name="tax_inclusive"
              label="This price already includes HST"
              hint="Leave unticked for the usual price plus HST."
            />
            <TextField name="reason" label="Reason" hint="For example: 2027 price agreement." />
            <div className="form-actions">
              <SubmitButton>Add rate version</SubmitButton>
            </div>
          </ActionForm>
        </section>
      ) : (
        <p className="meta">You can see rates but not change them.</p>
      )}
    </>
  );
}

async function PayRates({
  ctx,
  today,
  unitOptions,
  manage,
}: {
  ctx: Awaited<ReturnType<typeof requireCtx>>;
  today: string;
  unitOptions: Array<{ value: string; label: string }>;
  manage: boolean;
}) {
  const [rates, drivers, brokers] = await Promise.all([
    listPayeeRates(ctx),
    listPayees(ctx, "driver"),
    listPayees(ctx, "broker"),
  ]);
  const payeeOptions = [
    ...drivers.map((d) => ({ value: `driver:${d.id}`, label: d.display_name, group: "Drivers" })),
    ...brokers.map((b) => ({ value: `broker:${b.id}`, label: b.display_name, group: "Brokers" })),
  ];
  return (
    <>
      <section className="card flush" aria-label="Pay rate history">
        {rates.length === 0 ? (
          <EmptyState title="No pay rates yet">
            Unresolved pay rates will show in the payables queue (v0.4).
          </EmptyState>
        ) : (
          <div className="table-wrap tall">
            <table>
              <thead>
                <tr>
                  <th scope="col">Driver or broker</th>
                  <th scope="col" className="num">
                    Rate
                  </th>
                  <th scope="col">From</th>
                  <th scope="col">Last day</th>
                  <th scope="col">State</th>
                  <th scope="col">Reason · added by</th>
                </tr>
              </thead>
              <tbody>
                {rates.map((r) => (
                  <tr key={r.id}>
                    <td>
                      <Link href={`/${r.payee_type}s/${r.payee_id}`}>{r.payee_name}</Link>
                      <div className="meta">{r.payee_type === "driver" ? "Driver" : "Broker"}</div>
                    </td>
                    <td className="num">
                      {formatRate(r.rate, r.basis === "flat_ticket" ? null : r.unit_code)}
                    </td>
                    <td className="nowrap">{formatDate(r.effective_from)}</td>
                    <td className="nowrap">{lastDay(r.effective_to)}</td>
                    <td>{versionState(r.effective_from, r.effective_to, today)}</td>
                    <td>
                      {r.reason ?? <span className="muted">—</span>}
                      <div className="meta">
                        {r.created_by_name ?? "—"} · {formatDateTime(r.created_at, ctx.timezone)}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
      {manage ? (
        <section className="card" aria-labelledby="add-prate" style={{ maxWidth: 1000 }}>
          <h2 id="add-prate">Add a pay rate version</h2>
          <ActionForm action={addPayeeRateAction} className="stack-form" aria-label="Add a pay rate version">
            <div className="form-grid form-grid-3">
              <SelectField name="payee" label="Driver or broker" required options={payeeOptions} />
              <SelectField
                name="basis"
                label="Paid"
                required
                allowEmpty={false}
                defaultValue="per_unit"
                options={[
                  { value: "per_unit", label: "Per unit (hour, tonne, load…)" },
                  { value: "flat_ticket", label: "Flat amount per ticket" },
                ]}
              />
              <SelectField
                name="unit_id"
                label="Per unit"
                options={unitOptions}
                hint="Not needed for a flat amount per ticket."
              />
              <TextField name="rate" label="Rate (CAD, before tax)" required inputMode="decimal" />
              <TextField name="effective_from" label="Starts on" type="date" required defaultValue={today} />
              <TextField name="reason" label="Reason" />
            </div>
            <div className="form-actions">
              <SubmitButton>Add pay rate version</SubmitButton>
            </div>
          </ActionForm>
        </section>
      ) : (
        <p className="meta">You can see pay rates but not change them.</p>
      )}
    </>
  );
}
