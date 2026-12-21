import { Plus } from "lucide-react";
import Link from "next/link";
import { listCustomers } from "@/domain/directory";
import { formatDate } from "@/lib/dates";
import { Badge, Dash, EmptyState, PageHeader, Tabs, withParams } from "@/components/ui";
import { can } from "@/server/context";
import { readParams, type SearchParams } from "@/server/page";
import { requireCtx } from "@/server/session";

export const metadata = { title: "Customers" };

export default async function CustomersPage({ searchParams }: { searchParams: SearchParams }) {
  const ctx = await requireCtx();
  const params = await readParams(searchParams);
  const status = params.status === "archived" || params.status === "all" ? params.status : "active";
  const rows = await listCustomers(ctx, { q: params.q, status });
  const anyAtAll =
    rows.length > 0 ||
    Boolean(params.q) ||
    status !== "active" ||
    (await listCustomers(ctx, { status: "all" })).length > 0;
  return (
    <>
      <PageHeader
        title="Customers"
        subtitle="Who the work is done for. Prices are kept in restricted rate records."
        actions={
          can(ctx, "directory.manage") ? (
            <Link className="btn btn-primary" href="/customers/new">
              <Plus size={16} aria-hidden /> Add customer
            </Link>
          ) : null
        }
      />
      <form className="card filters" method="get" action="/customers" aria-label="Search customers">
        <div className="field wide">
          <label htmlFor="c-q">Search</label>
          <input id="c-q" type="search" name="q" defaultValue={params.q} placeholder="Name or contact" />
        </div>
        <input type="hidden" name="status" value={status} />
        <button className="btn btn-primary" type="submit">
          Search
        </button>
      </form>
      <Tabs
        current={status}
        tabs={[
          { key: "active", label: "Active", href: withParams("/customers", params, { status: null }) },
          {
            key: "archived",
            label: "Archived",
            href: withParams("/customers", params, { status: "archived" }),
          },
          { key: "all", label: "All", href: withParams("/customers", params, { status: "all" }) },
        ]}
      />
      <section className="card flush" aria-label="Customer list">
        {rows.length === 0 ? (
          anyAtAll ? (
            <EmptyState title="No customers match" action={<Link href="/customers">Clear search</Link>} />
          ) : (
            <EmptyState
              title="No customers yet"
              action={
                can(ctx, "directory.manage") ? (
                  <Link className="btn btn-primary" href="/customers/new">
                    Add customer
                  </Link>
                ) : undefined
              }
            >
              Add the companies you haul for.
            </EmptyState>
          )
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th scope="col">Customer</th>
                  <th scope="col">Contact</th>
                  <th scope="col">Phone · email</th>
                  <th scope="col" className="num">
                    Active jobs
                  </th>
                  <th scope="col">Last work</th>
                  <th scope="col">Status</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((c) => (
                  <tr key={c.id}>
                    <td>
                      <Link href={`/customers/${c.id}`}>{c.name}</Link>
                      {c.legal_name && c.legal_name !== c.name ? (
                        <div className="meta">{c.legal_name}</div>
                      ) : null}
                    </td>
                    <td>
                      <Dash value={c.contact_name} />
                    </td>
                    <td>
                      <Dash value={c.phone} />
                      <div className="meta">{c.email}</div>
                    </td>
                    <td className="num">{c.job_count}</td>
                    <td className="nowrap">{c.last_work_date ? formatDate(c.last_work_date) : <Dash />}</td>
                    <td>
                      {c.status === "active" ? <Badge tone="ok">Active</Badge> : <Badge>Archived</Badge>}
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
