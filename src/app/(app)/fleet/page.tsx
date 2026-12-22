import { Plus, Upload } from "lucide-react";
import Link from "next/link";
import { listPayees } from "@/domain/directory";
import { listTrucks, type TruckFilters } from "@/domain/fleet";
import { formatDate } from "@/lib/dates";
import { Badge, Dash, EmptyState, PageHeader, PayeeLabel, Tabs, withParams } from "@/components/ui";
import { can } from "@/server/context";
import { readParams, type SearchParams } from "@/server/page";
import { requireCtx } from "@/server/session";

export const metadata = { title: "Fleet" };

const VIEWS = [
  { key: "own", label: "My trucks" },
  { key: "brokered", label: "Brokered trucks" },
  { key: "all", label: "All trucks" },
] as const;

export default async function FleetPage({ searchParams }: { searchParams: SearchParams }) {
  const ctx = await requireCtx();
  const params = await readParams(searchParams);
  const view: NonNullable<TruckFilters["view"]> =
    params.view === "brokered" || params.view === "all" ? params.view : "own";
  const status: NonNullable<TruckFilters["status"]> =
    params.status === "archived" || params.status === "all" ? params.status : "active";
  const filters: TruckFilters = {
    view,
    status,
    q: params.q?.trim() || null,
    driverId: view !== "brokered" ? params.driver || null : null,
    brokerId: view !== "own" ? params.broker || null : null,
  };
  const [trucks, counts, drivers, brokers] = await Promise.all([
    listTrucks(ctx, filters),
    Promise.all(VIEWS.map((v) => listTrucks(ctx, { view: v.key, status: "active" }).then((r) => r.length))),
    listPayees(ctx, "driver", { status: "all" }),
    listPayees(ctx, "broker", { status: "all" }),
  ]);
  const manage = can(ctx, "fleet.manage");
  const hasFilters = Boolean(filters.q || filters.driverId || filters.brokerId || status !== "active");

  return (
    <>
      <PageHeader
        title="Fleet"
        subtitle="Every truck keeps a permanent record: unit numbers and drivers or brokers are dated, so old tickets keep their history."
        actions={
          manage ? (
            <>
              <Link className="btn" href="/fleet/import">
                <Upload size={16} aria-hidden /> Import CSV
              </Link>
              <Link
                className="btn btn-primary"
                href={view === "brokered" ? "/fleet/new?ownership=brokered" : "/fleet/new"}
              >
                <Plus size={16} aria-hidden /> Add truck
              </Link>
            </>
          ) : null
        }
      />

      <Tabs
        current={view}
        tabs={VIEWS.map((v, i) => ({
          key: v.key,
          label: v.label,
          count: counts[i],
          href: withParams("/fleet", {}, { view: v.key, q: params.q, status: params.status }),
        }))}
      />

      <form className="card filters" method="get" action="/fleet" aria-label="Search and filter trucks">
        <input type="hidden" name="view" value={view} />
        <div className="field wide">
          <label htmlFor="fl-q">Unit number (current or previous), plate or name</label>
          <input id="fl-q" type="search" name="q" defaultValue={params.q} />
        </div>
        {view !== "brokered" ? (
          <div className="field">
            <label htmlFor="fl-driver">Current driver</label>
            <select id="fl-driver" name="driver" defaultValue={params.driver ?? ""}>
              <option value="">Any driver</option>
              {drivers.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.display_name}
                  {d.status === "archived" ? " (archived)" : ""}
                </option>
              ))}
            </select>
          </div>
        ) : null}
        {view !== "own" ? (
          <div className="field">
            <label htmlFor="fl-broker">Broker</label>
            <select id="fl-broker" name="broker" defaultValue={params.broker ?? ""}>
              <option value="">Any broker</option>
              {brokers.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.display_name}
                  {b.status === "archived" ? " (archived)" : ""}
                </option>
              ))}
            </select>
          </div>
        ) : null}
        <div className="field">
          <label htmlFor="fl-status">Status</label>
          <select id="fl-status" name="status" defaultValue={status}>
            <option value="active">Active</option>
            <option value="archived">Archived</option>
            <option value="all">Active and archived</option>
          </select>
        </div>
        <div className="row">
          <button className="btn btn-primary" type="submit">
            Search
          </button>
          {hasFilters ? (
            <Link className="btn btn-ghost" href={`/fleet?view=${view}`}>
              Clear
            </Link>
          ) : null}
        </div>
      </form>

      <section className="card flush" aria-label="Trucks">
        {trucks.length === 0 ? (
          hasFilters ? (
            <EmptyState
              title="No trucks match"
              action={
                <Link
                  href={`/fleet?view=${view}&status=all${params.q ? `&q=${encodeURIComponent(params.q)}` : ""}`}
                >
                  Search archived trucks too
                </Link>
              }
            >
              Try a previous unit number, or include archived trucks.
            </EmptyState>
          ) : (
            <EmptyState
              title={
                view === "brokered"
                  ? "No brokered trucks yet"
                  : view === "own"
                    ? "No trucks of your own yet"
                    : "No trucks yet"
              }
              action={
                manage ? (
                  <div className="row">
                    <Link
                      className="btn btn-primary"
                      href={view === "brokered" ? "/fleet/new?ownership=brokered" : "/fleet/new"}
                    >
                      Add truck
                    </Link>
                    <Link className="btn" href="/fleet/import">
                      Import CSV
                    </Link>
                  </div>
                ) : undefined
              }
            >
              {view === "brokered"
                ? "Add an outside truck under its broker. Two brokers can each have a unit 07."
                : "Add your trucks one at a time or import a CSV."}
            </EmptyState>
          )
        ) : (
          <div className="table-wrap tall">
            <table>
              <thead>
                <tr>
                  <th scope="col">Unit</th>
                  {view !== "own" ? <th scope="col">Fleet</th> : null}
                  <th scope="col">Plate</th>
                  <th scope="col">Description</th>
                  <th scope="col">Current driver or broker</th>
                  <th scope="col">Status</th>
                  <th scope="col">Last work</th>
                  <th scope="col">
                    <span className="sr-only">Profile</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {trucks.map((t) => (
                  <tr key={t.id}>
                    <td>
                      <Link href={`/fleet/${t.id}`}>
                        <strong>{t.unit_number ?? "—"}</strong>
                      </Link>
                      {t.previous_numbers ? (
                        <div className="meta">Previously {t.previous_numbers}</div>
                      ) : null}
                    </td>
                    {view !== "own" ? (
                      <td>{t.ownership === "own" ? "My trucks" : <Dash value={t.broker_name} />}</td>
                    ) : null}
                    <td>
                      <Dash value={t.plate} />
                    </td>
                    <td>
                      <Dash value={t.vehicle} />
                    </td>
                    <td>
                      {t.today_driver_name ? (
                        <>
                          <PayeeLabel type="drivered" name={t.today_driver_name} />
                          <div className="meta">
                            Today{t.current_payee_name ? ` · default ${t.current_payee_name}` : ""}
                          </div>
                        </>
                      ) : t.current_payee_name ? (
                        <>
                          <PayeeLabel type={t.assignment_type} name={t.current_payee_name} />
                          {t.ownership === "own" ? <div className="meta">Default driver</div> : null}
                        </>
                      ) : (
                        <span className="muted">
                          {t.ownership === "own" ? "No default driver" : "Unassigned"}
                        </span>
                      )}
                    </td>
                    <td>
                      {t.status === "active" ? <Badge tone="ok">✓ Active</Badge> : <Badge>Archived</Badge>}
                    </td>
                    <td className="nowrap">{t.last_work_date ? formatDate(t.last_work_date) : <Dash />}</td>
                    <td>
                      <Link href={`/fleet/${t.id}`} aria-label={`Open truck ${t.unit_number ?? ""}`}>
                        Profile →
                      </Link>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
      <p className="meta">
        {trucks.length} truck{trucks.length === 1 ? "" : "s"} shown. Current driver or broker is as of now (
        {ctx.timezone}).
      </p>
    </>
  );
}
