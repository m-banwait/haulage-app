import Link from "next/link";
import { listWorkslips, reviewState } from "@/domain/workslips";
import { formatDate, formatDateTime } from "@/lib/dates";
import { db, sql } from "@/lib/db";
import { formatQuantity } from "@/lib/quantities";
import { Badge, Dash, EmptyState, Forbidden, Notice, PageHeader, PayeeLabel } from "@/components/ui";
import { can } from "@/server/context";
import { readParams, type SearchParams } from "@/server/page";
import { requireCtx } from "@/server/session";

export const metadata = { title: "Review queue" };

export default async function ReviewQueuePage({ searchParams }: { searchParams: SearchParams }) {
  const ctx = await requireCtx();
  if (!can(ctx, "workslip.review")) return <Forbidden what="the review queue" />;
  const params = await readParams(searchParams);
  const rows = await listWorkslips(
    ctx,
    { status: "in_review" },
    { sort: "service_date", dir: "asc", limit: 200 },
  );
  const states = await Promise.all(
    rows.map(async (w) => {
      const ws = await db().one<{ current_revision_no: number; revision: number }>(
        sql`SELECT current_revision_no, revision FROM workslip WHERE id = ${w.id}`,
      );
      const s = await reviewState(db(), ctx, { id: w.id, current_revision_no: ws.current_revision_no });
      return { ...s, revisionNo: ws.current_revision_no };
    }),
  );
  return (
    <>
      {params.approved ? <Notice tone="ok">{params.approved} approved.</Notice> : null}
      <PageHeader
        title="Review queue"
        subtitle="Workslips submitted for review, oldest service date first. Open one to check changes and duplicates, then approve."
        crumbs={[{ href: "/workslips", label: "Workslips" }]}
      />
      <section className="card flush" aria-label="Workslips waiting for review">
        {rows.length === 0 ? (
          <EmptyState title="Nothing waiting for review">New submissions appear here.</EmptyState>
        ) : (
          <div className="table-wrap tall dense-wrap">
            <table className="dense">
              <thead>
                <tr>
                  <th scope="col">Workslip</th>
                  <th scope="col">Ticket</th>
                  <th scope="col">Date</th>
                  <th scope="col">Customer</th>
                  <th scope="col">Job</th>
                  <th scope="col">Truck</th>
                  <th scope="col">Driver or broker</th>
                  <th scope="col" className="num">
                    Quantity
                  </th>
                  <th scope="col">Entered by</th>
                  <th scope="col">Checks</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((w, i) => {
                  const s = states[i]!;
                  const dupes = s.duplicates.filter((d) => d.decision === null).length;
                  const other = s.blockers.filter((b) => b.field !== "duplicates").length;
                  return (
                    <tr key={w.id}>
                      <td>
                        <Link href={`/workslips/${w.id}?from=review`}>{w.number}</Link>
                      </td>
                      <td className="clip-sm" title={w.ticket_number ?? undefined}>
                        {w.ticket_number ?? <span className="meta">None</span>}
                      </td>
                      <td>{w.service_date ? formatDate(w.service_date) : <Dash />}</td>
                      <td className="clip" title={w.customer_name ?? undefined}>
                        <Dash value={w.customer_name} />
                      </td>
                      <td className="clip-sm" title={w.job_name ?? undefined}>
                        <Dash value={w.job_name} />
                      </td>
                      <td>{w.unit_number ?? <Dash />}</td>
                      <td className="clip" title={w.payee_name ?? undefined}>
                        <PayeeLabel type={w.assignment_type} name={w.payee_name} />
                      </td>
                      <td className="num">
                        {w.quantity ? formatQuantity(w.quantity, w.unit_code) : <Dash />}
                      </td>
                      <td
                        className="clip-sm"
                        title={`${w.created_by_name} · ${formatDateTime(w.created_at, ctx.timezone)}${s.revisionNo > 1 ? ` · edited, version ${s.revisionNo}` : ""}`}
                      >
                        {w.created_by_name}
                        {s.revisionNo > 1 ? <span className="meta"> · v{s.revisionNo}</span> : null}
                      </td>
                      <td>
                        {s.blockers.length === 0 ? <Badge tone="ok">✓ Ready</Badge> : null}
                        {dupes ? (
                          <Badge tone="warn">
                            ! {dupes} possible duplicate{dupes > 1 ? "s" : ""}
                          </Badge>
                        ) : null}{" "}
                        {other ? <Badge tone="warn">! {other} to resolve</Badge> : null}{" "}
                        {w.hours_mismatch ? <Badge tone="warn">! Hours differ</Badge> : null}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </>
  );
}
