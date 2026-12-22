import { Plus } from "lucide-react";
import Link from "next/link";
import {
  addTaxRegistrationAction,
  createPayeeAction,
  setDirectoryStatusAction,
  updatePayeeAction,
} from "@/app/actions/directory";
import {
  getPayee,
  listPayees,
  listTaxRegistrations,
  type PayeeRow,
  type PayeeType,
} from "@/domain/directory";
import { listTrucks } from "@/domain/fleet";
import { payeeBills, payeeTaxRule } from "@/domain/payableViews";
import { PayeePaySection } from "./bill-parts";
import { formatRate, listPayeeRates } from "@/domain/rates";
import { listWorkslips } from "@/domain/workslips";
import { formatDate } from "@/lib/dates";
import { formatQuantity } from "@/lib/quantities";
import { PayeeFields } from "./directory-fields";
import { ActionButton, ActionForm, SelectField, SubmitButton, TextAreaField, TextField } from "./forms";
import { Badge, Dash, EmptyState, Forbidden, Notice, PageHeader, StatusBadge, Tabs, withParams } from "./ui";
import { can } from "@/server/context";
import { loadOr404, readParams, type SearchParams } from "@/server/page";
import { requireCtx } from "@/server/session";

const WORDS: Record<PayeeType, { one: string; many: string; path: string; intro: string }> = {
  driver: {
    one: "Driver",
    many: "Drivers",
    path: "/drivers",
    intro: "Independent contractors who drive company trucks. Each has a GST/HST registration record.",
  },
  broker: {
    one: "Broker",
    many: "Brokers",
    path: "/brokers",
    intro: "Companies that supply outside trucks. The broker is paid for their trucks' work.",
  },
};

export function TaxStatusBadge({
  row,
}: {
  row: Pick<PayeeRow, "tax_status" | "gst_hst_number" | "tax_verified_on">;
}) {
  if (!row.tax_status) return <Badge tone="err">! No GST/HST record</Badge>;
  if (row.tax_status === "registered") {
    return (
      <span>
        <Badge tone={row.tax_verified_on ? "ok" : "warn"}>
          {row.tax_verified_on ? "✓ Registered" : "! Registered, not verified"}
        </Badge>
        <div className="meta">{row.gst_hst_number}</div>
      </span>
    );
  }
  if (row.tax_status === "not_registered") return <Badge>Not registered</Badge>;
  return <Badge tone="warn">! Unknown</Badge>;
}

export async function PayeeListPage({ type, searchParams }: { type: PayeeType; searchParams: SearchParams }) {
  const ctx = await requireCtx();
  const params = await readParams(searchParams);
  const w = WORDS[type];
  const status = params.status === "archived" || params.status === "all" ? params.status : "active";
  const rows = await listPayees(ctx, type, { q: params.q, status });
  const anyAtAll =
    rows.length > 0 ||
    Boolean(params.q) ||
    status !== "active" ||
    (await listPayees(ctx, type, { status: "all" })).length > 0;
  return (
    <>
      <PageHeader
        title={w.many}
        subtitle={w.intro}
        actions={
          can(ctx, "directory.manage") ? (
            <Link className="btn btn-primary" href={`${w.path}/new`}>
              <Plus size={16} aria-hidden /> Add {w.one.toLowerCase()}
            </Link>
          ) : null
        }
      />
      <form
        className="card filters"
        method="get"
        action={w.path}
        aria-label={`Search ${w.many.toLowerCase()}`}
      >
        <div className="field wide">
          <label htmlFor="p-q">Search</label>
          <input id="p-q" type="search" name="q" defaultValue={params.q} placeholder="Name" />
        </div>
        <input type="hidden" name="status" value={status} />
        <button className="btn btn-primary" type="submit">
          Search
        </button>
      </form>
      <Tabs
        current={status}
        tabs={[
          { key: "active", label: "Active", href: withParams(w.path, params, { status: null }) },
          { key: "archived", label: "Archived", href: withParams(w.path, params, { status: "archived" }) },
          { key: "all", label: "All", href: withParams(w.path, params, { status: "all" }) },
        ]}
      />
      <section className="card flush" aria-label={`${w.many} list`}>
        {rows.length === 0 ? (
          anyAtAll ? (
            <EmptyState
              title={`No ${w.many.toLowerCase()} match`}
              action={<Link href={w.path}>Clear search</Link>}
            />
          ) : (
            <EmptyState
              title={`No ${w.many.toLowerCase()} yet`}
              action={
                can(ctx, "directory.manage") ? (
                  <Link className="btn btn-primary" href={`${w.path}/new`}>
                    Add {w.one.toLowerCase()}
                  </Link>
                ) : undefined
              }
            />
          )
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th scope="col">{w.one}</th>
                  <th scope="col">{type === "driver" ? "Business name" : "Contact"}</th>
                  <th scope="col">GST/HST</th>
                  <th scope="col">{type === "driver" ? "Current truck" : "Trucks"}</th>
                  <th scope="col">Phone · email</th>
                  <th scope="col">Status</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((p) => (
                  <tr key={p.id}>
                    <td>
                      <Link href={`${w.path}/${p.id}`}>{p.display_name}</Link>
                      {p.legal_name !== p.display_name ? <div className="meta">{p.legal_name}</div> : null}
                    </td>
                    <td>
                      <Dash value={type === "driver" ? p.business_name : p.contact_name} />
                    </td>
                    <td>
                      <TaxStatusBadge row={p} />
                    </td>
                    <td>
                      {type === "broker" ? (
                        <>
                          {p.truck_count ?? 0} active
                          {p.current_trucks ? <div className="meta">{p.current_trucks}</div> : null}
                        </>
                      ) : (
                        <Dash value={p.current_trucks} />
                      )}
                    </td>
                    <td>
                      <Dash value={p.phone} />
                      <div className="meta">{p.email}</div>
                    </td>
                    <td>
                      {p.status === "active" ? <Badge tone="ok">Active</Badge> : <Badge>Archived</Badge>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </>
  );
}

export async function PayeeNewPage({ type }: { type: PayeeType }) {
  const ctx = await requireCtx();
  const w = WORDS[type];
  if (!can(ctx, "directory.manage")) return <Forbidden what={`adding ${w.many.toLowerCase()}`} />;
  return (
    <>
      <PageHeader title={`Add ${w.one.toLowerCase()}`} crumbs={[{ href: w.path, label: w.many }]} />
      <div className="card" style={{ maxWidth: 960 }}>
        <ActionForm
          action={createPayeeAction}
          className="stack-form"
          aria-label={`Add ${w.one.toLowerCase()}`}
        >
          <input type="hidden" name="type" value={type} />
          <PayeeFields type={type} />
          <div className="form-actions">
            <SubmitButton>Add {w.one.toLowerCase()}</SubmitButton>
          </div>
          <p className="meta">Record their GST/HST registration on the next page.</p>
        </ActionForm>
      </div>
    </>
  );
}

const TAX_LABEL = { registered: "Registered", not_registered: "Not registered", unknown: "Unknown" } as const;

export async function PayeeDetailPage({
  type,
  id,
  searchParams,
}: {
  type: PayeeType;
  id: string;
  searchParams: SearchParams;
}) {
  const ctx = await requireCtx();
  const sp = await readParams(searchParams);
  const w = WORDS[type];
  const p = await loadOr404(getPayee(ctx, type, id));
  const [regs, work, rates, trucks, taxRule, pay] = await Promise.all([
    listTaxRegistrations(ctx, type, p.id),
    listWorkslips(ctx, type === "driver" ? { driverId: p.id } : { brokerId: p.id }, {
      sort: "service_date",
      dir: "desc",
      limit: 15,
    }),
    can(ctx, "rates.view") ? listPayeeRates(ctx, { payeeType: type, payeeId: p.id }) : Promise.resolve(null),
    type === "broker"
      ? listTrucks(ctx, { view: "brokered", status: "all", brokerId: p.id })
      : listTrucks(ctx, { view: "own", status: "active", driverId: p.id }),
    payeeTaxRule(ctx, type, p.id),
    payeeBills(ctx, type, p.id),
  ]);
  const manage = can(ctx, "directory.manage");
  const address = [p.address_line1, p.address_line2, p.city, p.province, p.postal_code]
    .filter(Boolean)
    .join(", ");
  const registerFilter = type === "driver" ? `driver=${p.id}` : `broker=${p.id}`;
  return (
    <>
      {sp.done === "created" ? (
        <Notice tone="ok">{w.one} added. Add their GST/HST registration record below.</Notice>
      ) : null}
      <PageHeader
        crumbs={[{ href: w.path, label: w.many }]}
        title={
          <span className="row" style={{ gap: 12 }}>
            {p.display_name} {p.status === "archived" ? <Badge>Archived</Badge> : null}
          </span>
        }
        subtitle={p.legal_name !== p.display_name ? `Legal name: ${p.legal_name}` : undefined}
        actions={
          <>
            <Link className="btn" href={`/workslips?${registerFilter}`}>
              All work
            </Link>
            {manage ? (
              <ActionButton
                action={setDirectoryStatusAction}
                hidden={{
                  table: type,
                  id: p.id,
                  revision: p.revision,
                  status: p.status === "active" ? "archived" : "active",
                }}
                variant={p.status === "active" ? "danger" : "secondary"}
                confirm={
                  p.status === "active"
                    ? `Archive ${p.display_name}? Past work keeps its history.`
                    : undefined
                }
              >
                {p.status === "active" ? "Archive" : "Reactivate"}
              </ActionButton>
            ) : null}
          </>
        }
      />
      <div className="grid grid-main-side">
        <div className="stack" style={{ gap: 18 }}>
          <section className="card flush" aria-labelledby="trucks-h">
            <div className="card-header">
              <h2 id="trucks-h">{type === "broker" ? "Their trucks" : "Current truck"}</h2>
              {type === "broker" && can(ctx, "fleet.manage") ? (
                <Link className="btn btn-sm" href="/fleet/new">
                  <Plus size={14} aria-hidden /> Add truck
                </Link>
              ) : null}
            </div>
            {trucks.length === 0 ? (
              <div className="empty">
                {type === "broker" ? "No trucks recorded for this broker." : "Not assigned to a truck today."}
              </div>
            ) : (
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th scope="col">Unit</th>
                      <th scope="col">Plate</th>
                      <th scope="col">Vehicle</th>
                      <th scope="col">Last work</th>
                      <th scope="col">Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {trucks.map((t) => (
                      <tr key={t.id}>
                        <td>
                          <Link href={`/fleet/${t.id}`}>{t.unit_number ?? "—"}</Link>
                          {t.previous_numbers ? (
                            <div className="meta">Previously {t.previous_numbers}</div>
                          ) : null}
                        </td>
                        <td>
                          <Dash value={t.plate} />
                        </td>
                        <td>
                          <Dash value={t.vehicle} />
                        </td>
                        <td>{t.last_work_date ? formatDate(t.last_work_date) : <Dash />}</td>
                        <td>
                          {t.status === "active" ? <Badge tone="ok">Active</Badge> : <Badge>Archived</Badge>}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          <section className="card flush" aria-labelledby="work-h">
            <div className="card-header">
              <h2 id="work-h">Recent work</h2>
              <Link href={`/workslips?${registerFilter}`}>Open in the work register →</Link>
            </div>
            {work.length === 0 ? (
              <div className="empty">No workslips yet.</div>
            ) : (
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th scope="col">Workslip</th>
                      <th scope="col">Service date</th>
                      <th scope="col">Customer</th>
                      <th scope="col">Truck</th>
                      <th scope="col" className="num">
                        Quantity
                      </th>
                      <th scope="col">Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {work.map((x) => (
                      <tr key={x.id}>
                        <td>
                          <Link href={`/workslips/${x.id}`}>{x.number}</Link>
                        </td>
                        <td className="nowrap">{x.service_date ? formatDate(x.service_date) : <Dash />}</td>
                        <td>
                          <Dash value={x.customer_name} />
                        </td>
                        <td>
                          {x.truck_id ? <Link href={`/fleet/${x.truck_id}`}>{x.unit_number}</Link> : <Dash />}
                        </td>
                        <td className="num">
                          {x.quantity ? formatQuantity(x.quantity, x.unit_code) : <Dash />}
                        </td>
                        <td>
                          <StatusBadge status={x.status} />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          {rates ? (
            <section className="card flush" aria-labelledby="rates-h">
              <div className="card-header">
                <h2 id="rates-h">Pay rates</h2>
                <Link href="/settings/rates?tab=pay">Rate history and changes →</Link>
              </div>
              {rates.length === 0 ? (
                <div className="empty">
                  <strong>No pay rate</strong>Work can still be approved; the missing rate is shown as
                  unresolved.
                </div>
              ) : (
                <div className="table-wrap">
                  <table>
                    <thead>
                      <tr>
                        <th scope="col" className="num">
                          Rate (CAD)
                        </th>
                        <th scope="col">Effective</th>
                        <th scope="col">Reason</th>
                      </tr>
                    </thead>
                    <tbody>
                      {rates.map((r) => (
                        <tr key={r.id}>
                          <td className="num">
                            {formatRate(r.rate, r.basis === "flat_ticket" ? null : r.unit_code)}
                          </td>
                          <td className="nowrap">
                            {formatDate(r.effective_from)} –{" "}
                            {r.effective_to ? formatDate(r.effective_to) : "open"}
                          </td>
                          <td>
                            <Dash value={r.reason} />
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
              <summary>Edit details</summary>
              <div className="panel-body">
                <ActionForm
                  action={updatePayeeAction}
                  className="stack-form"
                  aria-label={`Edit ${w.one.toLowerCase()}`}
                >
                  <input type="hidden" name="type" value={type} />
                  <input type="hidden" name="id" value={p.id} />
                  <input type="hidden" name="revision" value={p.revision} />
                  <PayeeFields type={type} v={p} />
                  <div className="form-actions">
                    <SubmitButton>Save changes</SubmitButton>
                  </div>
                </ActionForm>
              </div>
            </details>
          ) : null}
        </div>

        <aside className="stack" style={{ gap: 18 }}>
          <section className="card" aria-labelledby="tax-h">
            <h2 id="tax-h">GST/HST registration</h2>
            <TaxStatusBadge row={p} />
            {regs.length === 0 ? (
              <p className="small muted">
                No record yet. Record whether they are registered before bills are prepared.
              </p>
            ) : (
              <ol className="timeline">
                {regs.map((r) => (
                  <li key={r.id}>
                    <span className="dot" aria-hidden />
                    <div>
                      <strong>{TAX_LABEL[r.status]}</strong>{" "}
                      {r.gst_hst_number ? <span className="num">{r.gst_hst_number}</span> : null}
                      <div className="meta">
                        {formatDate(r.effective_from)} – {r.effective_to ? formatDate(r.effective_to) : "now"}
                        {r.verified_on ? ` · verified ${formatDate(r.verified_on)}` : " · not verified"}
                        {r.verification_method ? ` (${r.verification_method})` : ""}
                      </div>
                      {r.evidence_note ? <div className="small">{r.evidence_note}</div> : null}
                      <div className="meta">Recorded by {r.created_by_name ?? "—"}</div>
                    </div>
                  </li>
                ))}
              </ol>
            )}
            {can(ctx, "tax.configure") ? (
              <details className="panel">
                <summary>Add a registration record</summary>
                <div className="panel-body">
                  <ActionForm
                    action={addTaxRegistrationAction}
                    className="stack-form"
                    resetOnSuccess
                    aria-label="Add GST/HST registration record"
                  >
                    <input type="hidden" name="type" value={type} />
                    <input type="hidden" name="payee_id" value={p.id} />
                    <SelectField
                      name="status"
                      label="Status"
                      required
                      options={[
                        { value: "registered", label: "Registered for GST/HST" },
                        { value: "not_registered", label: "Not registered" },
                        { value: "unknown", label: "Unknown" },
                      ]}
                    />
                    <TextField
                      name="gst_hst_number"
                      label="GST/HST number"
                      hint="Format 123456789RT0001. Required when registered."
                    />
                    <TextField name="effective_from" label="Applies from" type="date" required />
                    <TextField
                      name="verified_on"
                      label="Verified on"
                      type="date"
                      hint="When you checked the CRA GST/HST registry."
                    />
                    <TextField name="transaction_date_checked" label="Transaction date checked" type="date" />
                    <TextField
                      name="verification_method"
                      label="How it was verified"
                      hint="For example: CRA GST/HST Registry search."
                    />
                    <TextAreaField name="evidence_note" label="Evidence note" rows={2} />
                    <div>
                      <SubmitButton variant="secondary">Add record</SubmitButton>
                    </div>
                    <p className="meta">
                      The previous open record ends when this one starts. Nothing is overwritten.
                    </p>
                  </ActionForm>
                </div>
              </details>
            ) : null}
          </section>
          {taxRule ? (
            <PayeePaySection
              type={type}
              payeeId={p.id}
              rule={taxRule.rule}
              reason={taxRule.reason}
              decidedBy={taxRule.decided_by_name}
              decidedOn={taxRule.decided_on}
              data={pay}
              canReview={can(ctx, "tax.review")}
            />
          ) : null}
          <section className="card" aria-labelledby="contact-h">
            <h2 id="contact-h">Contact and terms</h2>
            <dl className="kv">
              {type === "driver" ? (
                <>
                  <dt>Business name</dt>
                  <dd>
                    <Dash value={p.business_name} />
                  </dd>
                </>
              ) : (
                <>
                  <dt>Contact</dt>
                  <dd>
                    <Dash value={p.contact_name} />
                  </dd>
                </>
              )}
              <dt>Phone</dt>
              <dd>
                <Dash value={p.phone} />
              </dd>
              <dt>Email</dt>
              <dd>
                <Dash value={p.email} />
              </dd>
              <dt>Address</dt>
              <dd>
                <Dash value={address} />
              </dd>
              <dt>Payment terms</dt>
              <dd style={{ whiteSpace: "pre-wrap" }}>
                <Dash value={p.payment_terms} />
              </dd>
              <dt>Notes</dt>
              <dd style={{ whiteSpace: "pre-wrap" }}>
                <Dash value={p.notes} />
              </dd>
            </dl>
          </section>
        </aside>
      </div>
    </>
  );
}
