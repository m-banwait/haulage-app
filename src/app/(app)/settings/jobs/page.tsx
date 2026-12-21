import Link from "next/link";
import { createJobAction, updateJobAction } from "@/app/actions/settings";
import { ActionButton, ActionForm, SubmitButton } from "@/components/forms";
import { JobFields } from "@/components/job-fields";
import { Badge, EmptyState, Notice, PageHeader } from "@/components/ui";
import { listCustomers } from "@/domain/directory";
import { listJobs, listSites } from "@/domain/operations";
import { formatDate } from "@/lib/dates";
import { can } from "@/server/context";
import { requireCtx } from "@/server/session";

export const metadata = { title: "Jobs and projects" };

export default async function JobsPage() {
  const ctx = await requireCtx();
  const manage = can(ctx, "directory.manage");
  const [jobs, customers, sites] = await Promise.all([
    listJobs(ctx, { includeArchived: true }),
    listCustomers(ctx, { status: "all" }),
    listSites(ctx),
  ]);
  const customerOptions = customers.map((c) => ({
    id: c.id,
    name: c.name,
    archived: c.status === "archived",
  }));
  const siteOptions = sites.map((s) => ({ id: s.id, name: s.name }));
  return (
    <>
      <PageHeader
        title="Jobs and projects"
        crumbs={[{ href: "/settings", label: "Settings" }]}
        subtitle="Each job belongs to one customer. Workslips can reference a job; archived jobs stay on past work."
        actions={
          <Link className="btn" href="/workslips">
            Work register
          </Link>
        }
      />
      {customers.length === 0 ? (
        <Notice tone="info">
          Add a customer first — every job belongs to a customer.{" "}
          <Link href="/customers">Go to Customers</Link>
        </Notice>
      ) : null}
      <section className="stack" aria-label="Jobs">
        {jobs.length === 0 ? (
          <div className="card">
            <EmptyState title="No jobs yet">
              Jobs are optional on workslips but make filtering and pricing easier.
            </EmptyState>
          </div>
        ) : (
          jobs.map((j) => (
            <details key={j.id} className="panel">
              <summary>
                {j.code ? `${j.code} · ` : ""}
                {j.name}
                <span className="meta">· {j.customer_name}</span>
                {j.status === "archived" ? <Badge>Archived</Badge> : null}
              </summary>
              <div className="panel-body">
                <dl className="kv">
                  <dt>Usual route</dt>
                  <dd>
                    {j.pickup_site_name ?? "—"} → {j.dropoff_site_name ?? "—"}
                  </dd>
                  <dt>Dates</dt>
                  <dd>
                    {j.start_date ? formatDate(j.start_date) : "—"} to{" "}
                    {j.end_date ? formatDate(j.end_date) : "open"}
                  </dd>
                  <dt>Work</dt>
                  <dd>
                    <Link href={`/workslips?job=${j.id}`}>Workslips for this job →</Link>
                  </dd>
                </dl>
                {manage ? (
                  <>
                    <ActionForm action={updateJobAction} className="stack-form" aria-label={`Edit ${j.name}`}>
                      <input type="hidden" name="id" value={j.id} />
                      <input type="hidden" name="revision" value={j.revision} />
                      <input type="hidden" name="status" value={j.status} />
                      <JobFields values={j} customers={customerOptions} sites={siteOptions} />
                      <div>
                        <SubmitButton variant="secondary">Save job</SubmitButton>
                      </div>
                    </ActionForm>
                    <ActionButton
                      action={updateJobAction}
                      hidden={{
                        id: j.id,
                        revision: j.revision,
                        customer_id: j.customer_id,
                        code: j.code,
                        name: j.name,
                        description: j.description,
                        pickup_site_id: j.pickup_site_id,
                        dropoff_site_id: j.dropoff_site_id,
                        start_date: j.start_date,
                        end_date: j.end_date,
                        status: j.status === "active" ? "archived" : "active",
                        _archive: "1",
                      }}
                      variant={j.status === "active" ? "danger" : "secondary"}
                      small
                    >
                      {j.status === "active" ? "Archive job" : "Reactivate job"}
                    </ActionButton>
                  </>
                ) : null}
              </div>
            </details>
          ))
        )}
      </section>
      {manage && customers.length > 0 ? (
        <section className="card" aria-labelledby="add-job" style={{ maxWidth: 960 }}>
          <h2 id="add-job">Add a job</h2>
          <ActionForm action={createJobAction} className="stack-form" resetOnSuccess aria-label="Add a job">
            <JobFields customers={customerOptions.filter((c) => !c.archived)} sites={siteOptions} />
            <div className="form-actions">
              <SubmitButton>Add job</SubmitButton>
            </div>
          </ActionForm>
        </section>
      ) : null}
    </>
  );
}
