import { FileText, Pencil, Plus } from "lucide-react";
import Link from "next/link";
import {
  addAssignmentAction,
  archiveTruckAction,
  endAssignmentAction,
  reactivateTruckAction,
  renumberTruckAction,
  updateTruckAction,
} from "@/app/actions/fleet";
import { truckInvoices } from "@/domain/billingReports";
import { truckCollections } from "@/domain/collections";
import { truckCosts } from "@/domain/payableViews";
import { canSeeBills } from "@/domain/payables";
import { listPayees } from "@/domain/directory";
import { INVOICE_STATUS_LABEL } from "@/domain/invoices";
import {
  canSetDayDrivers,
  getTruck,
  listAssignments,
  listDayDrivers,
  listTruckDocuments,
  listUnitNumbers,
} from "@/domain/fleet";
import { listWorkslips } from "@/domain/workslips";
import { formatDate, formatDateTime, todayIn } from "@/lib/dates";
import { formatCents } from "@/lib/money";
import { formatQuantity, sumDecimals } from "@/lib/quantities";
import { ActionForm, SelectField, SubmitButton, TextAreaField, TextField } from "@/components/forms";
import { TruckCostsTab } from "@/components/bill-parts";
import { CollectionBadge } from "@/components/receipt-parts";
import { DayDrivers } from "@/components/day-drivers";
import { Badge, Dash, EmptyState, Notice, PageHeader, PayeeLabel, StatusBadge, Tabs } from "@/components/ui";
import { can } from "@/server/context";
import { loadOr404, readParams, type SearchParams } from "@/server/page";
import { requireCtx } from "@/server/session";

export const metadata = { title: "Truck" };

type Tab = "workslips" | "invoices" | "collections" | "costs" | "assignments" | "numbers" | "documents";

function fmtBytes(n: string) {
  const v = Number(n);
  return v > 1024 * 1024 ? `${(v / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(v / 1024))} KB`;
}

export default async function TruckPage({
  params,
  searchParams,
}: {
  params: Promise<{ truckId: string }>;
  searchParams: SearchParams;
}) {
  const ctx = await requireCtx();
  const { truckId } = await params;
  const sp = await readParams(searchParams);
  const truck = await loadOr404(getTruck(ctx, truckId));
  const billing = can(ctx, "invoice.manage");
  // Customer payments by ticket: for people who see invoices or receipts.
  const money = billing || can(ctx, "receipt.post") || can(ctx, "receipt.reverse");
  // What the driver or broker is owed per ticket: for people who work with bills.
  const bills = canSeeBills(ctx);
  const tab: Tab =
    sp.tab === "assignments" ||
    sp.tab === "numbers" ||
    sp.tab === "documents" ||
    (sp.tab === "invoices" && billing) ||
    (sp.tab === "collections" && money) ||
    (sp.tab === "costs" && bills)
      ? sp.tab
      : "workslips";
  const own = truck.ownership === "own";
  const [work, assignments, numbers, documents, drivers, invoiced, collected, costs, dayDrivers] =
    await Promise.all([
      listWorkslips(ctx, { truckId: truck.id }, { sort: sp.sort ?? "service_date", dir: sp.dir ?? "desc" }),
      listAssignments(ctx, truck.id),
      listUnitNumbers(ctx, truck.id),
      listTruckDocuments(ctx, truck.id),
      truck.ownership === "own" ? listPayees(ctx, "driver") : Promise.resolve([]),
      billing ? truckInvoices(ctx, truck.id) : Promise.resolve(null),
      money ? truckCollections(ctx, truck.id) : Promise.resolve(null),
      bills && tab === "costs" ? truckCosts(ctx, truck.id) : Promise.resolve(null),
      own ? listDayDrivers(ctx, truck.id) : Promise.resolve([]),
    ]);
  const manage = can(ctx, "fleet.manage");
  const enter = can(ctx, "workslip.enter");
  const active = truck.status === "active";
  const now = new Date();
  const current =
    assignments.find((a) => new Date(a.starts_at) <= now && (!a.ends_at || new Date(a.ends_at) > now)) ??
    null;
  const upcoming = assignments.filter((a) => new Date(a.starts_at) > now);
  const today = todayIn(ctx.timezone);
  const todayDriver = dayDrivers.find((d) => d.work_date === today) ?? null;
  const daysAhead = dayDrivers.filter((d) => d.work_date >= today).length;
  const dated = work.filter((w) => w.service_date && w.status !== "rejected").map((w) => w.service_date!);
  const firstWork = dated.length ? dated.reduce((a, b) => (a < b ? a : b)) : null;
  const lastWork = dated.length ? dated.reduce((a, b) => (a > b ? a : b)) : null;
  const unit = truck.unit_number ?? "—";
  const vehicle = [truck.year, truck.make, truck.model].filter(Boolean).join(" ");
  // An archived truck can return the day after its last number ended (or today, if later).
  const lastEnded = numbers.find((n) => n.valid_to)?.valid_to ?? null;
  const returnFrom = lastEnded && lastEnded > today ? lastEnded : today;
  const tabHref = (t: Tab) => `/fleet/${truck.id}${t === "workslips" ? "" : `?tab=${t}`}`;

  return (
    <>
      {sp.done === "created" ? (
        <Notice tone="ok">
          Truck {unit} added.{" "}
          {own && !current ? (
            <>
              Each ticket names who drove. <Link href={tabHref("assignments")}>Set a default driver</Link> if
              one person usually drives it.
            </>
          ) : null}
        </Notice>
      ) : null}
      {sp.done === "archived" && !active ? (
        <Notice tone="ok">
          Truck {unit} archived. Its tickets and history are kept and stay searchable.
        </Notice>
      ) : null}
      {sp.done === "reactivated" && active ? (
        <Notice tone="ok">
          Truck {unit} is back in service.{" "}
          {own && !current ? <Link href={tabHref("assignments")}>Set a default driver.</Link> : null}
        </Notice>
      ) : null}
      {sp.done === "day_driver_removed" ? (
        <Notice tone="ok">
          Driver removed from {sp.day && /^\d{4}-\d{2}-\d{2}$/.test(sp.day) ? formatDate(sp.day) : "that day"}
          . Tickets that day suggest the truck&apos;s default driver again.
        </Notice>
      ) : null}
      {sp.done === "assignment_ended" ? (
        <Notice tone="ok">Assignment ended. Past approved tickets keep the payee recorded on them.</Notice>
      ) : null}
      <PageHeader
        crumbs={[{ href: `/fleet?view=${truck.ownership}`, label: "Fleet" }]}
        title={
          <span className="row" style={{ gap: 12 }}>
            Truck {unit}
            {active ? <Badge tone="ok">✓ Active</Badge> : <Badge>Archived</Badge>}
            <Badge tone="info">
              {truck.ownership === "own" ? "My truck" : `Broker: ${truck.broker_name ?? "—"}`}
            </Badge>
          </span>
        }
        subtitle={
          own && active ? (
            <>
              {todayDriver ? (
                <>
                  Today: <PayeeLabel type="drivered" name={todayDriver.driver_name} />
                  {current ? ` · default driver ${current.payee_name}` : ""}
                </>
              ) : current ? (
                <>
                  Default driver: <PayeeLabel type={current.assignment_type} name={current.payee_name} />{" "}
                  since {formatDateTime(current.starts_at, ctx.timezone)}
                </>
              ) : (
                "No default driver. Each ticket names who drove."
              )}
            </>
          ) : current ? (
            <>
              Now: <PayeeLabel type={current.assignment_type} name={current.payee_name} /> since{" "}
              {formatDateTime(current.starts_at, ctx.timezone)}
            </>
          ) : active ? (
            "No broker assignment right now."
          ) : (
            `Archived${truck.archived_reason ? ` — ${truck.archived_reason}` : ""}. Its tickets and history are kept.`
          )
        }
        actions={
          <>
            {manage ? (
              <a
                className="btn"
                href={`/fleet/${truck.id}?${tab !== "workslips" ? `tab=${tab}&` : ""}edit=1#edit-truck`}
              >
                <Pencil size={16} aria-hidden /> Edit
              </a>
            ) : null}
            {enter && active ? (
              <Link className="btn btn-primary" href={`/workslips/new?truckId=${truck.id}`}>
                <Plus size={16} aria-hidden /> New workslip for this truck
              </Link>
            ) : null}
          </>
        }
      />

      <div className="grid grid-main-side">
        <div className="stack" style={{ gap: 18, minWidth: 0 }}>
          <Tabs
            current={tab}
            tabs={[
              { key: "workslips", label: "Workslips", count: work.length, href: tabHref("workslips") },
              ...(invoiced
                ? [
                    {
                      key: "invoices",
                      label: "Invoices",
                      count: invoiced.rows.filter((r) => r.line_status !== "credited").length,
                      href: tabHref("invoices"),
                    },
                  ]
                : []),
              ...(collected
                ? [
                    {
                      key: "collections",
                      label: "Collections",
                      count: collected.rows.length,
                      href: tabHref("collections"),
                    },
                  ]
                : []),
              ...(bills ? [{ key: "costs", label: "Driver or broker costs", href: tabHref("costs") }] : []),
              {
                key: "assignments",
                label: own ? "Drivers" : "Assignments",
                count: own ? daysAhead + (current ? 1 : 0) : assignments.length,
                href: tabHref("assignments"),
              },
              { key: "numbers", label: "Unit numbers", count: numbers.length, href: tabHref("numbers") },
              { key: "documents", label: "Documents", count: documents.length, href: tabHref("documents") },
            ]}
          />

          {tab === "workslips" ? (
            <section className="card flush" aria-label="Workslips for this truck">
              {work.length === 0 ? (
                <EmptyState
                  title="No work recorded for this truck"
                  action={
                    enter && active ? (
                      <Link className="btn btn-primary" href={`/workslips/new?truckId=${truck.id}`}>
                        New workslip
                      </Link>
                    ) : undefined
                  }
                />
              ) : (
                <div className="table-wrap tall">
                  <table>
                    <thead>
                      <tr>
                        <th scope="col">Workslip</th>
                        <th scope="col">Service date</th>
                        <th scope="col">Customer · job</th>
                        <th scope="col">Site</th>
                        <th scope="col">Ticket</th>
                        <th scope="col">Driver or broker (as recorded)</th>
                        <th scope="col">Status</th>
                        <th scope="col" className="num">
                          Hours
                        </th>
                        <th scope="col" className="num">
                          Tonnes
                        </th>
                        <th scope="col" className="num">
                          Loads
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {work.map((w) => (
                        <tr key={w.id}>
                          <td className="nowrap">
                            <Link href={`/workslips/${w.id}`}>{w.number}</Link>
                            {w.unit_number && w.unit_number !== truck.unit_number ? (
                              <div className="meta">As unit {w.unit_number}</div>
                            ) : null}
                          </td>
                          <td className="nowrap">{w.service_date ? formatDate(w.service_date) : <Dash />}</td>
                          <td>
                            {w.customer_id ? (
                              <Link href={`/customers/${w.customer_id}`}>{w.customer_name}</Link>
                            ) : (
                              <Dash />
                            )}
                            <div className="meta">{w.job_name}</div>
                          </td>
                          <td className="small">
                            <Dash value={w.pickup} /> → <Dash value={w.dropoff} />
                          </td>
                          <td>
                            <Dash value={w.ticket_number} />
                            <div className="meta">{w.ticket_issuer}</div>
                          </td>
                          <td>
                            <PayeeLabel type={w.assignment_type} name={w.payee_name} />
                          </td>
                          <td>
                            <StatusBadge status={w.status} />
                          </td>
                          <td className="num">{w.hours ? formatQuantity(w.hours) : <Dash />}</td>
                          <td className="num">{w.tonnes ? formatQuantity(w.tonnes) : <Dash />}</td>
                          <td className="num">{w.loads ? formatQuantity(w.loads) : <Dash />}</td>
                        </tr>
                      ))}
                    </tbody>
                    <tfoot>
                      <tr>
                        <td colSpan={7}>
                          {work.length} workslip{work.length === 1 ? "" : "s"} (all statuses)
                        </td>
                        <td className="num">{formatQuantity(sumDecimals(work.map((w) => w.hours)), "h")}</td>
                        <td className="num">{formatQuantity(sumDecimals(work.map((w) => w.tonnes)), "t")}</td>
                        <td className="num">
                          {formatQuantity(sumDecimals(work.map((w) => w.loads)), "loads")}
                        </td>
                      </tr>
                    </tfoot>
                  </table>
                </div>
              )}
            </section>
          ) : null}

          {tab === "assignments" ? (
            <section className="stack" style={{ gap: 18 }} aria-label={own ? "Drivers" : "Assignments"}>
              {own ? (
                <DayDrivers
                  truckId={truck.id}
                  rows={dayDrivers}
                  drivers={drivers}
                  today={today}
                  canEdit={canSetDayDrivers(ctx) && active}
                />
              ) : null}
              <div className="card flush">
                <div className="card-header">
                  <h2>{own ? "Default driver, over time" : "Who the work belongs to, over time"}</h2>
                </div>
                {assignments.length === 0 ? (
                  <EmptyState title={own ? "No default driver" : "No assignments yet"}>
                    {own
                      ? "Each ticket names who drove. Set a default if one driver usually drives this truck."
                      : "Brokered trucks are assigned to their broker when added."}
                  </EmptyState>
                ) : (
                  <div className="table-wrap">
                    <table>
                      <thead>
                        <tr>
                          <th scope="col">Driver or broker</th>
                          <th scope="col">From</th>
                          <th scope="col">Until</th>
                          <th scope="col" className="num">
                            Approved tickets
                          </th>
                          <th scope="col">Notes</th>
                        </tr>
                      </thead>
                      <tbody>
                        {assignments.map((a) => (
                          <tr key={a.id} className={current?.id === a.id ? "row-selected" : undefined}>
                            <td>
                              {a.driver_id ? (
                                <Link href={`/drivers/${a.driver_id}`}>{a.payee_name}</Link>
                              ) : a.broker_id ? (
                                <Link href={`/brokers/${a.broker_id}`}>{a.payee_name}</Link>
                              ) : (
                                a.payee_name
                              )}
                              <div className="meta">
                                {a.assignment_type === "brokered" ? "Broker" : "Driver"}
                                {current?.id === a.id ? " · current" : ""}
                              </div>
                            </td>
                            <td className="nowrap">{formatDateTime(a.starts_at, ctx.timezone)}</td>
                            <td className="nowrap">
                              {a.ends_at ? (
                                formatDateTime(a.ends_at, ctx.timezone)
                              ) : (
                                <span className="muted">Open-ended</span>
                              )}
                              {a.end_reason ? <div className="meta">{a.end_reason}</div> : null}
                            </td>
                            <td className="num">{a.approved_tickets}</td>
                            <td className="small">
                              <Dash value={a.notes} />
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>

              {manage && active ? (
                <div className="grid grid-2">
                  <div className="card">
                    <h2>{own ? "Set the default driver" : "Add a broker assignment"}</h2>
                    <div className="stack">
                      <p className="small muted">
                        {own
                          ? "The default is suggested on new tickets when no driver is set for the day. It can change at any time; approved tickets keep the driver recorded on them. An open-ended default that started earlier ends when this one starts."
                          : "An open-ended assignment that started earlier ends when this one starts. Approved tickets keep the payee recorded on them."}
                      </p>
                      <ActionForm
                        action={addAssignmentAction}
                        className="stack-form"
                        resetOnSuccess
                        aria-label={own ? "Set the default driver" : "Add assignment"}
                      >
                        <input type="hidden" name="id" value={truck.id} />
                        {truck.ownership === "own" ? (
                          <SelectField
                            name="driver_id"
                            label="Driver"
                            required
                            options={drivers.map((d) => ({ value: d.id, label: d.display_name }))}
                          />
                        ) : (
                          <p>
                            Broker: <strong>{truck.broker_name}</strong>
                          </p>
                        )}
                        <div className="form-grid">
                          <TextField
                            name="start_date"
                            label="Start date"
                            type="date"
                            required
                            defaultValue={today}
                          />
                          <TextField
                            name="start_time"
                            label="Start time"
                            type="time"
                            hint="Leave empty for the start of the day."
                          />
                          <TextField name="end_date" label="End date (optional)" type="date" />
                          <TextField name="end_time" label="End time" type="time" />
                        </div>
                        <TextField name="notes" label="Notes" />
                        <div>
                          <SubmitButton>{own ? "Set default driver" : "Add assignment"}</SubmitButton>
                        </div>
                      </ActionForm>
                    </div>
                  </div>
                  {[current, ...upcoming]
                    .filter((a): a is NonNullable<typeof a> => Boolean(a && !a.ends_at))
                    .map((a) => (
                      <details className="panel" key={a.id}>
                        <summary>
                          {own ? `End ${a.payee_name} as default driver` : `End ${a.payee_name}'s assignment`}
                        </summary>
                        <div className="panel-body">
                          <p className="small muted">
                            {own
                              ? "Leaves the truck with no default driver from the end. Tickets then name their driver."
                              : "Leaves the truck unassigned from the end until a new assignment starts."}
                          </p>
                          <ActionForm
                            action={endAssignmentAction}
                            className="stack-form"
                            aria-label={`End ${a.payee_name}'s assignment`}
                          >
                            <input type="hidden" name="id" value={truck.id} />
                            <input type="hidden" name="assignment_id" value={a.id} />
                            <div className="form-grid">
                              <TextField
                                name="end_date"
                                label="End date"
                                type="date"
                                required
                                defaultValue={today}
                              />
                              <TextField
                                name="end_time"
                                label="End time"
                                type="time"
                                hint="Empty = start of that day."
                              />
                            </div>
                            <TextField name="reason" label="Reason" />
                            <div>
                              <SubmitButton variant="secondary">End assignment</SubmitButton>
                            </div>
                          </ActionForm>
                        </div>
                      </details>
                    ))}
                </div>
              ) : null}
            </section>
          ) : null}

          {tab === "numbers" ? (
            <section className="stack" style={{ gap: 18 }} aria-label="Unit numbers">
              <div className="card flush">
                <div className="card-header">
                  <h2>Unit number history</h2>
                </div>
                <div className="table-wrap">
                  <table>
                    <thead>
                      <tr>
                        <th scope="col">Unit number</th>
                        <th scope="col">From</th>
                        <th scope="col">Until</th>
                        <th scope="col">Reason</th>
                        <th scope="col">By</th>
                      </tr>
                    </thead>
                    <tbody>
                      {numbers.map((n) => (
                        <tr key={n.id}>
                          <td>
                            <strong>{n.unit_number}</strong>
                          </td>
                          <td className="nowrap">{formatDate(n.valid_from)}</td>
                          <td className="nowrap">
                            {n.valid_to ? (
                              `${formatDate(n.valid_to)} (exclusive)`
                            ) : (
                              <span className="muted">Current</span>
                            )}
                          </td>
                          <td>
                            <Dash value={n.reason} />
                          </td>
                          <td>
                            <Dash value={n.created_by_name} />
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
              {manage && active ? (
                <details className="panel">
                  <summary>Give this truck a new unit number</summary>
                  <div className="panel-body">
                    <p className="small muted">
                      Earlier tickets keep the number recorded on them. The old number can later be used by a
                      different truck.
                    </p>
                    <ActionForm
                      action={renumberTruckAction}
                      className="stack-form"
                      resetOnSuccess
                      aria-label="Renumber truck"
                    >
                      <input type="hidden" name="id" value={truck.id} />
                      <input type="hidden" name="revision" value={truck.revision} />
                      <div className="form-grid form-grid-3">
                        <TextField name="unit_number" label="New unit number" required maxLength={20} />
                        <TextField
                          name="effective_from"
                          label="From"
                          type="date"
                          required
                          defaultValue={today}
                        />
                        <TextField name="reason" label="Reason" />
                      </div>
                      <div>
                        <SubmitButton>Renumber</SubmitButton>
                      </div>
                    </ActionForm>
                  </div>
                </details>
              ) : null}
            </section>
          ) : null}

          {tab === "invoices" && invoiced ? (
            <TruckInvoicesTab data={invoiced} collected={collected?.summary ?? null} truckId={truck.id} />
          ) : null}
          {tab === "collections" && collected ? <TruckCollectionsTab data={collected} /> : null}
          {tab === "costs" && costs ? <TruckCostsTab data={costs} /> : null}

          {tab === "documents" ? (
            <section className="card flush" aria-label="Documents">
              <div className="card-header">
                <h2>Evidence on this truck&apos;s tickets</h2>
              </div>
              {documents.length === 0 ? (
                <EmptyState title="No documents">
                  Photos and PDFs attached to this truck&apos;s workslips appear here. Evidence is optional.
                </EmptyState>
              ) : (
                <div className="table-wrap">
                  <table>
                    <thead>
                      <tr>
                        <th scope="col">File</th>
                        <th scope="col">Workslip</th>
                        <th scope="col">Service date</th>
                        <th scope="col">Ticket</th>
                        <th scope="col">Attached</th>
                      </tr>
                    </thead>
                    <tbody>
                      {documents.map((d) => (
                        <tr key={d.attachment_id}>
                          <td>
                            <a href={`/api/files/${d.file_id}`} target="_blank" rel="noopener">
                              <FileText size={14} aria-hidden /> {d.original_name}
                            </a>
                            <div className="meta">{fmtBytes(d.size_bytes)}</div>
                          </td>
                          <td>
                            <Link href={`/workslips/${d.workslip_id}`}>{d.workslip_number}</Link>
                          </td>
                          <td className="nowrap">{d.service_date ? formatDate(d.service_date) : <Dash />}</td>
                          <td>
                            <Dash value={d.ticket_number} />
                          </td>
                          <td>
                            {d.attached_by_name}
                            <div className="meta">{formatDateTime(d.attached_at, ctx.timezone)}</div>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
          ) : null}
        </div>

        <aside className="stack" style={{ gap: 18 }}>
          <section className="card" aria-labelledby="truck-facts">
            <h2 id="truck-facts">Truck</h2>
            <dl className="kv">
              <dt>Unit number</dt>
              <dd>
                <strong>{unit}</strong>
              </dd>
              <dt>Ownership</dt>
              <dd>
                {truck.ownership === "own" ? (
                  "My truck"
                ) : (
                  <>
                    Brokered ·{" "}
                    {truck.broker_id ? (
                      <Link href={`/brokers/${truck.broker_id}`}>{truck.broker_name}</Link>
                    ) : (
                      truck.broker_name
                    )}
                  </>
                )}
              </dd>
              {own && todayDriver ? (
                <>
                  <dt>Driver today</dt>
                  <dd>
                    <PayeeLabel type="drivered" name={todayDriver.driver_name} />
                  </dd>
                </>
              ) : null}
              <dt>{own ? "Default driver" : "Assigned now"}</dt>
              <dd>
                {current ? (
                  <PayeeLabel type={current.assignment_type} name={current.payee_name} />
                ) : (
                  <span className="muted">{own ? "None" : "Unassigned"}</span>
                )}
              </dd>
              <dt>Work recorded</dt>
              <dd>
                {firstWork && lastWork ? `${formatDate(firstWork)} – ${formatDate(lastWork)}` : <Dash />}
              </dd>
              <dt>Plate</dt>
              <dd>
                <Dash value={truck.plate} />
              </dd>
              <dt>VIN</dt>
              <dd>
                <Dash value={truck.vin} />
              </dd>
              <dt>Vehicle</dt>
              <dd>
                <Dash value={vehicle} />
              </dd>
              <dt>Notes</dt>
              <dd style={{ whiteSpace: "pre-wrap" }}>
                <Dash value={truck.notes} />
              </dd>
              <dt>Internal ID</dt>
              <dd className="meta">{truck.id}</dd>
            </dl>
          </section>

          {manage ? (
            <details className="panel" id="edit-truck" open={sp.edit === "1"}>
              <summary>Edit details</summary>
              <div className="panel-body">
                <ActionForm action={updateTruckAction} className="stack-form" aria-label="Edit truck details">
                  <input type="hidden" name="id" value={truck.id} />
                  <input type="hidden" name="revision" value={truck.revision} />
                  <div className="form-grid">
                    <TextField name="plate" label="Licence plate" defaultValue={truck.plate} maxLength={20} />
                    <TextField name="vin" label="VIN" defaultValue={truck.vin} maxLength={40} />
                    <TextField name="make" label="Make" defaultValue={truck.make} maxLength={60} />
                    <TextField name="model" label="Model" defaultValue={truck.model} maxLength={60} />
                    <TextField
                      name="year"
                      label="Year"
                      inputMode="numeric"
                      defaultValue={truck.year}
                      maxLength={4}
                    />
                  </div>
                  <TextAreaField name="notes" label="Notes" defaultValue={truck.notes} rows={2} />
                  <p className="meta">
                    To change the unit number use the Unit numbers tab; to change the driver use{" "}
                    {own ? "Drivers" : "Assignments"}.
                  </p>
                  <div>
                    <SubmitButton>Save details</SubmitButton>
                  </div>
                </ActionForm>
              </div>
            </details>
          ) : null}

          {manage && active ? (
            <details className="panel">
              <summary>Archive this truck</summary>
              <div className="panel-body">
                <p className="small muted">
                  The truck stops working after its last day. Its unit number and assignment end; its tickets
                  and history stay and remain searchable.
                </p>
                <ActionForm
                  action={archiveTruckAction}
                  className="stack-form"
                  confirm={`Archive truck ${unit}?`}
                  aria-label="Archive truck"
                >
                  <input type="hidden" name="id" value={truck.id} />
                  <input type="hidden" name="revision" value={truck.revision} />
                  <TextField
                    name="last_day"
                    label="Last working day"
                    type="date"
                    required
                    defaultValue={lastWork && lastWork > today ? lastWork : today}
                  />
                  <TextField
                    name="reason"
                    label="Reason"
                    hint="e.g. Sold, written off, returned to broker."
                  />
                  <div>
                    <SubmitButton variant="danger">Archive truck</SubmitButton>
                  </div>
                </ActionForm>
              </div>
            </details>
          ) : null}

          {manage && !active ? (
            <details className="panel" open>
              <summary>Reactivate this truck</summary>
              <div className="panel-body">
                <ActionForm
                  action={reactivateTruckAction}
                  className="stack-form"
                  aria-label="Reactivate truck"
                >
                  <input type="hidden" name="id" value={truck.id} />
                  <input type="hidden" name="revision" value={truck.revision} />
                  <TextField
                    name="unit_number"
                    label="Unit number"
                    required
                    defaultValue={truck.unit_number}
                    maxLength={20}
                  />
                  <TextField
                    name="from_date"
                    label="Back in service from"
                    type="date"
                    required
                    defaultValue={returnFrom}
                    hint={lastEnded ? `Its last unit number ended on ${formatDate(lastEnded)}.` : undefined}
                  />
                  <p className="meta">
                    {truck.ownership === "own"
                      ? "Set a default driver afterwards on the Drivers tab if you want one."
                      : "The truck is assigned to its broker again from this date."}
                  </p>
                  <div>
                    <SubmitButton>Reactivate</SubmitButton>
                  </div>
                </ActionForm>
              </div>
            </details>
          ) : null}
        </aside>
      </div>
    </>
  );
}

function TruckCollectionsTab({ data }: { data: Awaited<ReturnType<typeof truckCollections>> }) {
  const { rows, summary } = data;
  return (
    <>
      <div className="grid grid-4">
        <div className="card stat">
          <span className="stat-label">Billed</span>
          <span className="stat-value">{formatCents(summary.invoiced)}</span>
          <span className="stat-note">
            {rows.length} ticket{rows.length === 1 ? "" : "s"} on issued invoices
          </span>
        </div>
        <div className="card stat">
          <span className="stat-label">Collected</span>
          <span className="stat-value">{formatCents(summary.collected)}</span>
          <span className="stat-note">
            {summary.paid} paid · {summary.partly} partly paid
          </span>
        </div>
        <div className="card stat">
          <span className="stat-label">Open</span>
          <span className="stat-value">{formatCents(summary.open)}</span>
          <span className="stat-note">{summary.unpaid} unpaid</span>
        </div>
        <div className="card stat">
          <span className="stat-label">Overdue</span>
          <span className="stat-value">{formatCents(summary.overdue)}</span>
          <span className="stat-note">Past the invoice due date</span>
        </div>
      </div>
      <section className="card flush" aria-label="Customer payments for this truck's tickets">
        {rows.length === 0 ? (
          <EmptyState title="Nothing billed for this truck yet">
            Tickets appear here once they are on an issued invoice.
          </EmptyState>
        ) : (
          <div className="table-wrap tall">
            <table>
              <thead>
                <tr>
                  <th scope="col">Date · ticket</th>
                  <th scope="col">Customer · invoice</th>
                  <th scope="col">Payment</th>
                  <th scope="col" className="num">
                    Billed
                  </th>
                  <th scope="col" className="num">
                    Collected
                  </th>
                  <th scope="col" className="num">
                    Open
                  </th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={`${r.invoice_id}-${r.workslip_id}`}>
                    <td className="cell-links">
                      <span className="nowrap">{formatDate(r.service_date)}</span> ·{" "}
                      <Link href={`/workslips/${r.workslip_id}`}>{r.workslip_number}</Link>
                      <div className="meta">
                        Ticket {r.ticket_reference} · unit {r.unit_number}
                      </div>
                    </td>
                    <td>
                      {r.customer_name}
                      <div className="meta">
                        <Link href={`/invoices/${r.invoice_id}`}>{r.invoice_number}</Link> · due{" "}
                        {formatDate(r.due_date)}
                      </div>
                    </td>
                    <td>
                      <CollectionBadge status={r.status} overdue={r.overdue} />
                      {r.last_paid_on ? (
                        <div className="meta">Last paid {formatDate(r.last_paid_on)}</div>
                      ) : null}
                    </td>
                    <td className="num">{formatCents(r.gross)}</td>
                    <td className="num">{formatCents(r.applied)}</td>
                    <td className="num">{formatCents(r.open)}</td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr>
                  <td colSpan={3}>Totals</td>
                  <td className="num">{formatCents(summary.invoiced)}</td>
                  <td className="num">{formatCents(summary.collected)}</td>
                  <td className="num">{formatCents(summary.open)}</td>
                </tr>
              </tfoot>
            </table>
          </div>
        )}
      </section>
      <p className="meta">
        Customer payments only, counted per ticket from the receipts applied to it. Whether the driver or
        broker has been paid is separate.
      </p>
    </>
  );
}

const LINE_STATUS: Record<string, string> = {
  reserved: "On a draft",
  issued: "Invoiced",
  credited: "Credited",
};

function TruckInvoicesTab({
  data,
  collected,
  truckId,
}: {
  data: Awaited<ReturnType<typeof truckInvoices>>;
  collected: Awaited<ReturnType<typeof truckCollections>>["summary"] | null;
  truckId: string;
}) {
  const { rows, summary } = data;
  return (
    <>
      <div className="grid grid-4">
        <div className="card stat">
          <span className="stat-label">Invoiced</span>
          <span className="stat-value">{formatCents(summary.gross)}</span>
          <span className="stat-note">
            {formatCents(summary.net)} before tax · {summary.invoicedTickets} ticket
            {summary.invoicedTickets === 1 ? "" : "s"}
          </span>
        </div>
        <div className="card stat">
          <span className="stat-label">On draft invoices</span>
          <span className="stat-value">{summary.onDrafts}</span>
          <span className="stat-note">Reserved, not issued yet</span>
        </div>
        <div className="card stat">
          <span className="stat-label">Approved, not invoiced</span>
          <span className="stat-value">{summary.unbilled}</span>
          <span className="stat-note">
            <Link href="/invoices?view=unbilled">Invoice approved work</Link>
          </span>
        </div>
        <Link className="card stat" href={`/fleet/${truckId}?tab=collections`}>
          <span className="stat-label">Collected</span>
          <span className="stat-value">{collected ? formatCents(collected.collected) : <Dash />}</span>
          <span className="stat-note">
            {collected ? `${formatCents(collected.open)} still open` : "Customer payments"}
          </span>
        </Link>
      </div>
      <section className="card flush" aria-label="Invoice lines for this truck">
        {rows.length === 0 ? (
          <EmptyState title="No invoices for this truck yet">
            Its approved tickets appear here once they are put on an invoice.
          </EmptyState>
        ) : (
          <div className="table-wrap tall">
            <table>
              <thead>
                <tr>
                  <th scope="col">Date · ticket</th>
                  <th scope="col">Customer · invoice</th>
                  <th scope="col" className="num">
                    Quantity
                  </th>
                  <th scope="col" className="num">
                    Before tax · tax
                  </th>
                  <th scope="col" className="num">
                    Total
                  </th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={`${r.invoice_id}-${r.workslip_id}`}>
                    <td className="cell-links">
                      <span className="nowrap">{formatDate(r.service_date)}</span> ·{" "}
                      <Link href={`/workslips/${r.workslip_id}`}>{r.workslip_number}</Link>
                      <div className="meta">
                        Ticket {r.ticket_reference} · unit {r.unit_number}
                      </div>
                    </td>
                    <td>
                      {r.customer_name}
                      <div className="meta">
                        <Link href={`/invoices/${r.invoice_id}`}>{r.number ?? "Draft"}</Link> ·{" "}
                        {LINE_STATUS[r.line_status] ??
                          INVOICE_STATUS_LABEL[r.status as keyof typeof INVOICE_STATUS_LABEL]}
                        {r.invoice_date ? ` · ${formatDate(r.invoice_date)}` : ""}
                      </div>
                    </td>
                    <td className="num nowrap">{formatQuantity(r.quantity, r.unit_code)}</td>
                    <td className="num nowrap">
                      {r.net === null || r.gross === null ? (
                        <Dash />
                      ) : (
                        <>
                          {formatCents(r.net)}
                          <div className="meta">Tax {formatCents(r.gross - r.net)}</div>
                        </>
                      )}
                    </td>
                    <td className="num">{r.gross === null ? <Dash /> : formatCents(r.gross)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
      <p className="meta">
        The unit shown is the number the truck had on the day of the work. Credited lines stay listed with
        their original amounts.
      </p>
    </>
  );
}
