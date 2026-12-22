import { Download, Paperclip, Plus } from "lucide-react";
import Link from "next/link";
import { listCustomers, listPayees } from "@/domain/directory";
import { listTrucks } from "@/domain/fleet";
import { listJobs } from "@/domain/operations";
import { countWorkslipsByStatus, listWorkslips, STATUS_LABEL, type WorkslipStatus } from "@/domain/workslips";
import { formatDate } from "@/lib/dates";
import { formatQuantity, sumDecimals } from "@/lib/quantities";
import {
  Badge,
  Dash,
  EmptyState,
  PageHeader,
  PayeeLabel,
  SortHeader,
  StatusBadge,
  Tabs,
  withParams,
} from "@/components/ui";
import { can } from "@/server/context";
import { readParams, type SearchParams } from "@/server/page";
import { parseRegisterFilters } from "@/server/register";
import { requireCtx } from "@/server/session";

export const metadata = { title: "Workslips" };

const LIMIT = 1000;

export default async function WorkslipsPage({ searchParams }: { searchParams: SearchParams }) {
  const ctx = await requireCtx();
  const params = await readParams(searchParams);
  const filters = parseRegisterFilters(params);
  const [rows, counts, customers, jobs, trucks, drivers, brokers] = await Promise.all([
    listWorkslips(ctx, filters, { sort: params.sort, dir: params.dir, limit: LIMIT + 1 }),
    countWorkslipsByStatus(ctx, filters),
    listCustomers(ctx, { status: "all" }),
    listJobs(ctx, { includeArchived: true }),
    listTrucks(ctx, { view: "all", status: "all" }),
    listPayees(ctx, "driver", { status: "all" }),
    listPayees(ctx, "broker", { status: "all" }),
  ]);
  const shown = rows.slice(0, LIMIT);
  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  const hasFilters = Boolean(
    filters.from ||
    filters.to ||
    filters.jobId ||
    filters.customerId ||
    filters.truckId ||
    filters.driverId ||
    filters.brokerId ||
    filters.q,
  );
  const statusTabs = [
    { key: "", label: "All", count: total },
    ...(Object.keys(STATUS_LABEL) as WorkslipStatus[]).map((s) => ({
      key: s,
      label: STATUS_LABEL[s],
      count: counts[s],
    })),
  ];
  const exportHref = withParams("/api/export/workslips", params, { sort: params.sort, dir: params.dir });

  return (
    <>
      <PageHeader
        title="Workslips"
        subtitle="Work register by service date. Hours, tonnes and loads are kept in separate columns."
        actions={
          <>
            {can(ctx, "workslip.review") ? (
              <Link className="btn" href="/workslips/review">
                Review queue <Badge tone={counts.in_review ? "warn" : undefined}>{counts.in_review}</Badge>
              </Link>
            ) : null}
            {can(ctx, "reports.view") ? (
              <a className="btn" href={exportHref}>
                <Download size={16} aria-hidden /> Export CSV
              </a>
            ) : null}
            {can(ctx, "workslip.enter") ? (
              <Link className="btn btn-primary" href="/workslips/new">
                <Plus size={16} aria-hidden /> New workslip
              </Link>
            ) : null}
          </>
        }
      />

      <form className="card filters" method="get" action="/workslips" aria-label="Filter workslips">
        <div className="field">
          <label htmlFor="f-from">Service date from</label>
          <input id="f-from" type="date" name="from" defaultValue={params.from} />
        </div>
        <div className="field">
          <label htmlFor="f-to">to</label>
          <input id="f-to" type="date" name="to" defaultValue={params.to} />
        </div>
        <div className="field">
          <label htmlFor="f-customer">Customer</label>
          <select id="f-customer" name="customer" defaultValue={params.customer ?? ""}>
            <option value="">All customers</option>
            {customers.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
                {c.status === "archived" ? " (archived)" : ""}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label htmlFor="f-job">Job</label>
          <select id="f-job" name="job" defaultValue={params.job ?? ""}>
            <option value="">All jobs</option>
            {jobs.map((j) => (
              <option key={j.id} value={j.id}>
                {j.customer_name} · {j.code ? `${j.code} ` : ""}
                {j.name}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label htmlFor="f-truck">Truck</label>
          <select id="f-truck" name="truck" defaultValue={params.truck ?? ""}>
            <option value="">All trucks</option>
            <optgroup label="Own fleet">
              {trucks
                .filter((t) => t.ownership === "own")
                .map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.unit_number ?? "—"}
                    {t.status === "archived" ? " (archived)" : ""}
                  </option>
                ))}
            </optgroup>
            {[...new Set(trucks.filter((t) => t.ownership === "brokered").map((t) => t.broker_name))].map(
              (b) => (
                <optgroup key={b} label={`Broker: ${b}`}>
                  {trucks
                    .filter((t) => t.ownership === "brokered" && t.broker_name === b)
                    .map((t) => (
                      <option key={t.id} value={t.id}>
                        {t.unit_number ?? "—"}
                        {t.status === "archived" ? " (archived)" : ""}
                      </option>
                    ))}
                </optgroup>
              ),
            )}
          </select>
        </div>
        <div className="field">
          <label htmlFor="f-driver">Driver</label>
          <select id="f-driver" name="driver" defaultValue={params.driver ?? ""}>
            <option value="">All drivers</option>
            {drivers.map((d) => (
              <option key={d.id} value={d.id}>
                {d.display_name}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label htmlFor="f-broker">Broker</label>
          <select id="f-broker" name="broker" defaultValue={params.broker ?? ""}>
            <option value="">All brokers</option>
            {brokers.map((b) => (
              <option key={b.id} value={b.id}>
                {b.display_name}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label htmlFor="f-status">Status</label>
          <select id="f-status" name="status" defaultValue={params.status ?? ""}>
            <option value="">All statuses</option>
            {(Object.keys(STATUS_LABEL) as WorkslipStatus[]).map((s) => (
              <option key={s} value={s}>
                {STATUS_LABEL[s]}
              </option>
            ))}
          </select>
        </div>
        <div className="field wide">
          <label htmlFor="f-q">Ticket, unit, payee or customer</label>
          <input id="f-q" type="search" name="q" defaultValue={params.q} />
        </div>
        {params.sort ? <input type="hidden" name="sort" value={params.sort} /> : null}
        {params.dir ? <input type="hidden" name="dir" value={params.dir} /> : null}
        <div className="row">
          <button className="btn btn-primary" type="submit">
            Apply
          </button>
          {hasFilters || params.status ? (
            <Link className="btn btn-ghost" href="/workslips">
              Clear
            </Link>
          ) : null}
        </div>
      </form>

      <Tabs
        current={params.status ?? ""}
        tabs={statusTabs.map((t) => ({
          key: t.key,
          label: t.label,
          count: t.count,
          href: withParams("/workslips", params, { status: t.key || null }),
        }))}
      />

      <section className="card flush" aria-label="Work register">
        {shown.length === 0 ? (
          total === 0 && !hasFilters ? (
            <EmptyState
              title="No workslips yet"
              action={
                can(ctx, "workslip.enter") ? (
                  <Link className="btn btn-primary" href="/workslips/new">
                    New workslip
                  </Link>
                ) : undefined
              }
            >
              Enter the first ticket from paper. A photo is optional.
            </EmptyState>
          ) : (
            <EmptyState
              title="No workslips match these filters"
              action={<Link href="/workslips">Clear filters</Link>}
            />
          )
        ) : (
          <div className="table-wrap tall dense-wrap">
            <table className="dense">
              <thead>
                <tr>
                  <SortHeader label="Workslip" sortKey="number" path="/workslips" params={params} />
                  <SortHeader label="Status" sortKey="status" path="/workslips" params={params} />
                  <SortHeader label="Date" sortKey="service_date" path="/workslips" params={params} />
                  <th scope="col">Ticket</th>
                  <SortHeader label="Customer" sortKey="customer" path="/workslips" params={params} />
                  <th scope="col">Job</th>
                  <SortHeader label="Truck" sortKey="truck" path="/workslips" params={params} />
                  <SortHeader label="Driver or broker" sortKey="payee" path="/workslips" params={params} />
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
                {shown.map((w) => (
                  <tr key={w.id}>
                    <td>
                      <Link href={`/workslips/${w.id}`}>{w.number}</Link>
                      {w.attachment_count ? (
                        <span className="meta" title={`${w.attachment_count} attachment(s)`}>
                          {" "}
                          <Paperclip size={12} aria-label="Has evidence" />
                        </span>
                      ) : null}
                    </td>
                    <td>
                      <StatusBadge status={w.status} />
                      {w.hours_mismatch ? (
                        <>
                          {" "}
                          <span title="The hours differ from the start and end times">
                            <Badge tone="warn">
                              <span aria-hidden>!</span>
                              <span className="sr-only">Hours differ</span>
                            </Badge>
                          </span>
                        </>
                      ) : null}
                    </td>
                    <td>{w.service_date ? formatDate(w.service_date) : <Dash />}</td>
                    <td
                      className="clip-sm"
                      title={[w.ticket_number, w.ticket_issuer].filter(Boolean).join(" · ")}
                    >
                      {w.ticket_number ?? <Dash />}
                    </td>
                    <td className="clip" title={w.customer_name ?? undefined}>
                      {w.customer_id ? (
                        <Link href={`/customers/${w.customer_id}`}>{w.customer_name}</Link>
                      ) : (
                        <Dash />
                      )}
                    </td>
                    <td className="clip-sm" title={w.job_name ?? undefined}>
                      {w.job_name ?? <Dash />}
                    </td>
                    <td>
                      {w.truck_id ? (
                        <Link href={`/fleet/${w.truck_id}`}>{w.unit_number ?? "—"}</Link>
                      ) : (
                        <Dash />
                      )}
                    </td>
                    <td className="clip" title={w.payee_name ?? undefined}>
                      <PayeeLabel type={w.assignment_type} name={w.payee_name} />
                    </td>
                    <td className="num">{w.hours ? formatQuantity(w.hours) : <Dash />}</td>
                    <td className="num">{w.tonnes ? formatQuantity(w.tonnes) : <Dash />}</td>
                    <td className="num">{w.loads ? formatQuantity(w.loads) : <Dash />}</td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr>
                  <td colSpan={8}>
                    {shown.length} workslip{shown.length === 1 ? "" : "s"}
                    {rows.length > LIMIT ? ` (first ${LIMIT} shown — narrow the filters or export)` : ""}
                  </td>
                  <td className="num">{formatQuantity(sumDecimals(shown.map((r) => r.hours)), "h")}</td>
                  <td className="num">{formatQuantity(sumDecimals(shown.map((r) => r.tonnes)), "t")}</td>
                  <td className="num">{formatQuantity(sumDecimals(shown.map((r) => r.loads)), "loads")}</td>
                </tr>
              </tfoot>
            </table>
          </div>
        )}
      </section>
      <p className="meta">
        Date basis: service date ({ctx.timezone}). Totals include every status shown — filter to Approved for
        approved work only.
      </p>
    </>
  );
}
