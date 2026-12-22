import Link from "next/link";
import { listCustomers } from "@/domain/directory";
import {
  anyMoney,
  fleetBasisLabel,
  fleetReport,
  parseFleetFilters,
  type FleetRow,
  type FleetTotals,
} from "@/domain/fleetReport";
import { formatDate } from "@/lib/dates";
import { formatCents } from "@/lib/money";
import { formatQuantity } from "@/lib/quantities";
import { Badge, EmptyState, Notice, withParams } from "@/components/ui";
import type { Ctx } from "@/server/context";
import { canExportFinancial } from "@/server/exports";

/**
 * FL04 · Reports → Fleet comparison. Same filters on screen and in the CSV; each figure opens the
 * truck tab or work register behind it. People without finance rights see only work and quantities.
 */
export async function FleetReportView({
  ctx,
  params,
}: {
  ctx: Ctx;
  params: Record<string, string | undefined>;
}) {
  const f = parseFleetFilters(ctx, params);
  const [report, customers, mayExport] = await Promise.all([
    fleetReport(ctx, f),
    listCustomers(ctx, { status: "all" }),
    canExportFinancial(ctx),
  ]);
  const x = report.rights;
  const work = f.view === "work";
  const base: Record<string, string | undefined> = {
    tab: "fleet",
    view: f.view,
    from: f.from,
    to: f.to,
    cutoff: work ? f.cutoff : undefined,
    ownership: f.ownership === "all" ? undefined : f.ownership,
    status: f.status === "all" ? undefined : f.status,
    customer: f.customerId ?? undefined,
  };
  const exportHref = withParams("/api/export/fleet", { ...base, tab: undefined }, {});
  const showExport = !anyMoney(x) || mayExport;
  const registerHref = (truckId: string | null) =>
    withParams(
      "/workslips",
      {},
      {
        from: f.from,
        to: f.to,
        status: "approved",
        truck: truckId,
        customer: f.customerId,
      },
    );
  const money = (c: number) => formatCents(c);
  const cols =
    9 +
    (work ? 1 : 0) +
    (x.sales ? 2 : 0) +
    (x.collections ? (work ? 2 : 1) : 0) +
    (x.costs ? (work ? 2 : 1) : 0) +
    (x.margin && work ? 1 : 0);

  const cells = (t: FleetTotals | FleetRow, truckId: string | null) => {
    const tab = (name: string) => (truckId ? `/fleet/${truckId}?tab=${name}` : null);
    const linked = (href: string | null, text: string) => (href ? <Link href={href}>{text}</Link> : text);
    return (
      <>
        <td className="num">{linked(registerHref(truckId), String(t.tickets))}</td>
        <td className="num">{formatQuantity(t.hours)}</td>
        <td className="num">{formatQuantity(t.tonnes)}</td>
        <td className="num">{formatQuantity(t.loads)}</td>
        {work ? <td className="num">{t.unbilled}</td> : null}
        {x.sales ? (
          <>
            <td className="num">{linked(tab("invoices"), money(t.net))}</td>
            <td className="num">{linked(tab("invoices"), money(t.gross))}</td>
          </>
        ) : null}
        {x.collections ? <td className="num">{linked(tab("collections"), money(t.collected))}</td> : null}
        {x.collections && work ? (
          <td className={`num${t.open > 0 ? " warn-text" : ""}`}>
            {linked(tab("collections"), money(t.open))}
          </td>
        ) : null}
        {x.costs && work ? (
          <td className="num">
            {linked(tab("costs"), money(t.cost))}
            {t.cost_missing ? <div className="meta">{t.cost_missing} without pay</div> : null}
          </td>
        ) : null}
        {x.margin && work ? (
          <td className="num">
            {money(t.margin_sales - t.margin_cost)}
            {t.margin_excluded ? <div className="meta">{t.margin_excluded} left out</div> : null}
          </td>
        ) : null}
        {x.costs ? <td className="num">{linked(tab("costs"), money(t.paid_out))}</td> : null}
      </>
    );
  };

  const groups: Array<{ key: "own" | "brokered"; label: string; rows: FleetRow[] }> = [
    { key: "own", label: "My trucks", rows: report.rows.filter((r) => r.ownership === "own") },
    {
      key: "brokered",
      label: "Brokered trucks",
      rows: report.rows.filter((r) => r.ownership === "brokered"),
    },
  ];
  const differences = report.reconciliation.filter((c) => c.difference !== 0);

  return (
    <div className="stack">
      <section className="card" aria-labelledby="fleet-filters-h">
        <h2 id="fleet-filters-h" className="sr-only">
          Choose trucks and dates
        </h2>
        <nav className="segmented" aria-label="Date basis">
          <Link
            href={withParams("/reports", base, { view: "work", cutoff: undefined })}
            aria-current={work ? "page" : undefined}
          >
            Work in the period
          </Link>
          <Link
            href={withParams("/reports", base, { view: "activity", cutoff: undefined })}
            aria-current={!work ? "page" : undefined}
          >
            Money moved in the period
          </Link>
        </nav>
        <form className="filters" method="get" aria-label="Fleet comparison filters">
          <input type="hidden" name="tab" value="fleet" />
          <input type="hidden" name="view" value={f.view} />
          <div className="field">
            <label htmlFor="fl-from">{work ? "Service date from" : "Transaction date from"}</label>
            <input id="fl-from" type="date" name="from" defaultValue={f.from} required />
          </div>
          <div className="field">
            <label htmlFor="fl-to">To</label>
            <input id="fl-to" type="date" name="to" defaultValue={f.to} required />
          </div>
          {work ? (
            <div className="field">
              <label htmlFor="fl-cutoff">Money as of</label>
              <input id="fl-cutoff" type="date" name="cutoff" defaultValue={f.cutoff} />
            </div>
          ) : null}
          <div className="field">
            <label htmlFor="fl-own">Trucks</label>
            <select id="fl-own" name="ownership" defaultValue={f.ownership}>
              <option value="all">All trucks</option>
              <option value="own">My trucks</option>
              <option value="brokered">Brokered trucks</option>
            </select>
          </div>
          <div className="field">
            <label htmlFor="fl-status">Status</label>
            <select id="fl-status" name="status" defaultValue={f.status}>
              <option value="all">Active and archived</option>
              <option value="active">Active</option>
              <option value="archived">Archived</option>
            </select>
          </div>
          <div className="field">
            <label htmlFor="fl-customer">Customer</label>
            <select id="fl-customer" name="customer" defaultValue={f.customerId ?? ""}>
              <option value="">All customers</option>
              {customers.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </div>
          <div className="row">
            <button className="btn btn-primary" type="submit">
              Show
            </button>
          </div>
        </form>
        <p className="meta" id="fleet-basis">
          <strong>Date basis:</strong> {fleetBasisLabel(f)} · {ctx.timezone.replace("America/", "")} time.{" "}
          {work
            ? "A payment or bill payment made after the cutoff is not counted; move the cutoff to include it."
            : "Each amount is counted on its own date: invoice date, the date money was applied or reversed, and the date a driver or broker was paid."}
        </p>
      </section>

      {!anyMoney(x) ? (
        <Notice title="Work and quantities only">
          Money columns need the Finance or Administrator role. The download follows the same rule.
        </Notice>
      ) : null}

      <section className="card flush" aria-labelledby="fleet-h">
        <div className="card-header">
          <h2 id="fleet-h">
            Fleet comparison · {report.total.trucks} truck{report.total.trucks === 1 ? "" : "s"}
          </h2>
          {showExport ? (
            <a className="btn btn-sm" href={exportHref}>
              Download CSV
            </a>
          ) : (
            <span className="meta">Downloads are limited to Administrators.</span>
          )}
        </div>
        {report.rows.length === 0 ? (
          <EmptyState title={work ? "No approved work in this period" : "No money moved in this period"}>
            Change the dates or filters above.
          </EmptyState>
        ) : (
          <div className="table-wrap table-scroll" tabIndex={0} aria-describedby="fleet-basis">
            <table className="fleet-table">
              <thead>
                <tr>
                  <th scope="col">Truck</th>
                  <th scope="col" className="num">
                    Tickets
                  </th>
                  <th scope="col" className="num">
                    Hours
                  </th>
                  <th scope="col" className="num">
                    Tonnes
                  </th>
                  <th scope="col" className="num">
                    Loads
                  </th>
                  {work ? (
                    <th scope="col" className="num">
                      Not invoiced
                    </th>
                  ) : null}
                  {x.sales ? (
                    <>
                      <th scope="col" className="num">
                        {work ? "Invoiced before tax" : "Invoiced less credits, before tax"}
                      </th>
                      <th scope="col" className="num">
                        With GST/HST
                      </th>
                    </>
                  ) : null}
                  {x.collections ? (
                    <th scope="col" className="num">
                      {work ? "Collected" : "Applied less reversed"}
                    </th>
                  ) : null}
                  {x.collections && work ? (
                    <th scope="col" className="num">
                      Open
                    </th>
                  ) : null}
                  {x.costs && work ? (
                    <th scope="col" className="num">
                      Agreed pay
                    </th>
                  ) : null}
                  {x.margin && work ? (
                    <th scope="col" className="num">
                      Estimated margin
                    </th>
                  ) : null}
                  {x.costs ? (
                    <th scope="col" className="num">
                      Paid to driver or broker
                    </th>
                  ) : null}
                </tr>
              </thead>
              {groups.map((g) =>
                g.rows.length === 0 ? null : (
                  <tbody key={g.key}>
                    {g.rows.map((r) => (
                      <tr key={r.truck_id}>
                        <th scope="row">
                          <Link href={`/fleet/${r.truck_id}`}>{r.unit_number}</Link>{" "}
                          {r.truck_status === "archived" ? <Badge>Archived</Badge> : null}
                          <div className="meta">
                            {r.ownership === "own" ? "My truck" : (r.broker_name ?? "Brokered")}
                            {r.previous_numbers ? ` · was ${r.previous_numbers}` : ""}
                          </div>
                        </th>
                        {cells(r, r.truck_id)}
                      </tr>
                    ))}
                    <tr className="subtotal">
                      <th scope="row">
                        {g.label} · {report.subtotals[g.key].trucks}
                      </th>
                      {cells(report.subtotals[g.key], null)}
                    </tr>
                  </tbody>
                ),
              )}
              <tfoot>
                <tr>
                  <th scope="row">All trucks</th>
                  {cells(report.total, null)}
                </tr>
              </tfoot>
            </table>
          </div>
        )}
        {cols > 0 ? (
          <p className="meta card-note">
            {work ? (
              <>
                Tickets are approved work with a service date from {formatDate(f.from)} to {formatDate(f.to)},
                on the truck recorded when each ticket was approved. Money is each ticket&apos;s own invoice
                line and payments as of {formatDate(f.cutoff)}. Estimated margin is sales before tax less
                agreed driver or broker pay before tax, for invoiced tickets with a known pay; it leaves out
                fuel, repairs and overhead.
              </>
            ) : (
              <>
                Money moved from {formatDate(f.from)} to {formatDate(f.to)}, credited to the truck of each
                ticket. Customer money that is not applied to a ticket has no truck and is not in these rows.
              </>
            )}
            {report.context.idleTrucks > 0
              ? ` ${report.context.idleTrucks} truck${report.context.idleTrucks === 1 ? " has" : "s have"} nothing in this selection.`
              : ""}
          </p>
        ) : null}
      </section>

      {report.reconciliation.length > 0 ? (
        <section className="card flush" aria-labelledby="recon-h">
          <div className="card-header">
            <h2 id="recon-h">Check against company totals</h2>
            {differences.length === 0 ? (
              <Badge tone="ok">✓ Truck rows match the company totals</Badge>
            ) : (
              <Badge tone="err">
                ! {differences.length} difference{differences.length === 1 ? "" : "s"}
              </Badge>
            )}
          </div>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th scope="col">Figure</th>
                  <th scope="col" className="num">
                    Sum of truck rows
                  </th>
                  <th scope="col" className="num">
                    Company total, same tickets
                  </th>
                  <th scope="col" className="num">
                    Difference
                  </th>
                  <th scope="col">How the company total is worked out</th>
                </tr>
              </thead>
              <tbody>
                {report.reconciliation.map((c) => {
                  const fmt = (v: number) => (c.key === "tickets" ? String(v) : money(v));
                  return (
                    <tr key={c.key}>
                      <th scope="row">{c.label}</th>
                      <td className="num">{fmt(c.rows)}</td>
                      <td className="num">{fmt(c.company)}</td>
                      <td className={`num${c.difference !== 0 ? " err-text" : ""}`}>{fmt(c.difference)}</td>
                      <td className="small">{c.note}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          {work && (x.sales || x.collections) ? (
            <dl className="kv card-note">
              {x.sales ? (
                <>
                  <dt>Invoices that include these tickets</dt>
                  <dd>
                    {report.context.invoices} invoice{report.context.invoices === 1 ? "" : "s"},{" "}
                    {money(report.context.invoicesGross)} in all
                    <div className="meta">
                      {money(report.context.otherTicketsGross)} of that is for tickets outside this selection
                    </div>
                  </dd>
                </>
              ) : null}
              {x.collections ? (
                <>
                  <dt>Money not applied to any ticket on {formatDate(f.cutoff)}</dt>
                  <dd>
                    <Link href="/receipts?view=unapplied">{money(report.context.unapplied)}</Link>
                    <div className="meta">Unapplied money has no truck until it is applied.</div>
                  </dd>
                </>
              ) : null}
            </dl>
          ) : null}
        </section>
      ) : null}
    </div>
  );
}
