import Link from "next/link";
import { EmptyState, Forbidden, PageHeader } from "@/components/ui";
import { auditEntityTypes, listAudit, type AuditRow } from "@/domain/reports";
import { formatDateTime, isIsoDate } from "@/lib/dates";
import { withParams } from "@/components/ui";
import { canExportFinancial } from "@/server/exports";
import { can } from "@/server/context";
import { readParams, type SearchParams } from "@/server/page";
import { requireCtx } from "@/server/session";

export const metadata = { title: "Change history" };

const ENTITY_LABEL: Record<string, string> = {
  company: "Company",
  company_tax_profile: "GST/HST settings",
  customer: "Customer",
  customer_rate: "Customer rate",
  driver: "Driver",
  broker: "Broker",
  payee_rate: "Pay rate",
  payee_tax_registration: "Contractor GST/HST",
  job: "Job",
  site: "Site",
  material: "Material",
  unit_of_measure: "Unit",
  truck: "Truck",
  truck_unit_number: "Unit number",
  truck_assignment: "Truck assignment",
  import_batch: "Fleet import",
  membership: "Person",
  workslip: "Workslip",
  tax_filing_frequency: "Filing frequency",
  tax_reporting_period: "Reporting period",
  tax_rate: "Tax rate",
  company_launch: "Company launch",
  launch_signoff: "Launch sign-off",
  opening_batch: "Opening balances",
  billing_settings: "Invoice settings",
  payment_method: "Payment method",
  invoice: "Invoice",
  receipt: "Receipt",
  bill: "Bill",
  supplier_document: "Supplier invoice",
  tax_return_version: "GST/HST return",
  tax_filing_record: "GST/HST filing",
  tax_remittance: "GST/HST payment",
};

function entityHref(row: AuditRow): string | null {
  if (!row.entity_id) return null;
  switch (row.entity_type) {
    case "workslip":
      return `/workslips/${row.entity_id}`;
    case "truck":
      return `/fleet/${row.entity_id}`;
    case "customer":
      return `/customers/${row.entity_id}`;
    case "driver":
      return `/drivers/${row.entity_id}`;
    case "broker":
      return `/brokers/${row.entity_id}`;
    case "job":
      return "/settings/jobs";
    case "site":
      return "/settings/sites";
    case "membership":
      return "/settings/users";
    default:
      return null;
  }
}

function show(v: unknown): string {
  if (v === null || v === undefined || v === "") return "—";
  if (typeof v === "object") return JSON.stringify(v);
  return String(v);
}

function summarize(details: Record<string, unknown>): string[] {
  const out: string[] = [];
  for (const [k, v] of Object.entries(details ?? {})) {
    if (v && typeof v === "object" && !Array.isArray(v) && "from" in v && "to" in v) {
      const d = v as { from: unknown; to: unknown };
      out.push(`${k.replace(/_/g, " ")}: ${show(d.from)} → ${show(d.to)}`);
    } else {
      out.push(`${k.replace(/_/g, " ")}: ${show(v)}`);
    }
  }
  return out.map((s) => (s.length > 160 ? `${s.slice(0, 157)}…` : s));
}

export default async function HistoryPage({ searchParams }: { searchParams: SearchParams }) {
  const ctx = await requireCtx();
  if (!can(ctx, "audit.view")) return <Forbidden what="the change history" />;
  const params = await readParams(searchParams);
  const types = await auditEntityTypes(ctx);
  const entityType = params.type && types.includes(params.type) ? params.type : null;
  const from = isIsoDate(params.from) ? params.from : null;
  const to = isIsoDate(params.to) ? params.to : null;
  const configuration = params.config === "1";
  const [rows, mayExport] = await Promise.all([
    listAudit(ctx, { entityType, q: params.q, entityId: params.entity, from, to, configuration, limit: 300 }),
    canExportFinancial(ctx),
  ]);
  const filters = {
    type: entityType ?? undefined,
    q: params.q || undefined,
    entity: params.entity || undefined,
    from: from ?? undefined,
    to: to ?? undefined,
    config: configuration ? "1" : undefined,
  };
  const filtered = Boolean(entityType || params.q || params.entity || from || to || configuration);
  return (
    <>
      <PageHeader
        title={configuration ? "Configuration history" : "Change history"}
        crumbs={[{ href: "/settings", label: "Settings" }]}
        subtitle={
          configuration
            ? "Changes to company settings, people, rates, GST/HST setup and launch, newest first."
            : "Every change in this company, newest first. Entries cannot be edited or deleted."
        }
        actions={
          mayExport ? (
            <a className="btn" href={withParams("/api/export/audit", filters, {})}>
              Download CSV
            </a>
          ) : null
        }
      />
      <form
        className="card filters"
        method="get"
        action="/settings/history"
        aria-label="Filter the change history"
      >
        <div className="field">
          <label htmlFor="h-type">Record type</label>
          <select id="h-type" name="type" defaultValue={entityType ?? ""}>
            <option value="">All types</option>
            {types.map((t) => (
              <option key={t} value={t}>
                {ENTITY_LABEL[t] ?? t}
              </option>
            ))}
          </select>
        </div>
        <div className="field wide">
          <label htmlFor="h-q">Person, action or detail</label>
          <input id="h-q" type="search" name="q" defaultValue={params.q} />
        </div>
        <div className="field">
          <label htmlFor="h-from">From</label>
          <input id="h-from" type="date" name="from" defaultValue={from ?? ""} />
        </div>
        <div className="field">
          <label htmlFor="h-to">To</label>
          <input id="h-to" type="date" name="to" defaultValue={to ?? ""} />
        </div>
        <label className="check">
          <input type="checkbox" name="config" value="1" defaultChecked={configuration} /> Settings changes
          only
        </label>
        {params.entity ? <input type="hidden" name="entity" value={params.entity} /> : null}
        <div className="row">
          <button className="btn btn-primary" type="submit">
            Apply
          </button>
          {filtered ? (
            <Link className="btn btn-ghost" href="/settings/history">
              Clear
            </Link>
          ) : null}
        </div>
      </form>
      <section className="card flush" aria-label="Changes">
        {rows.length === 0 ? (
          <EmptyState title={filtered ? "No changes match these filters" : "No changes recorded yet"} />
        ) : (
          <div className="table-wrap tall">
            <table>
              <thead>
                <tr>
                  <th scope="col">When</th>
                  <th scope="col">Who</th>
                  <th scope="col">What</th>
                  <th scope="col">Record</th>
                  <th scope="col">Details</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => {
                  const href = entityHref(r);
                  const lines = summarize(r.details);
                  return (
                    <tr key={r.id}>
                      <td className="nowrap meta">{formatDateTime(r.created_at, ctx.timezone)}</td>
                      <td>{r.actor_name ?? "System"}</td>
                      <td>
                        <code className="small">{r.operation}</code>
                        {r.reason ? <div className="small">“{r.reason}”</div> : null}
                      </td>
                      <td>
                        {href ? (
                          <Link href={href}>{ENTITY_LABEL[r.entity_type] ?? r.entity_type}</Link>
                        ) : (
                          (ENTITY_LABEL[r.entity_type] ?? r.entity_type)
                        )}
                        {r.revision ? <div className="meta">version {r.revision}</div> : null}
                      </td>
                      <td className="small" style={{ maxWidth: 520 }}>
                        {lines.length ? (
                          <ul style={{ margin: 0, paddingLeft: 16 }}>
                            {lines.slice(0, 6).map((l, i) => (
                              <li key={i} style={{ overflowWrap: "anywhere" }}>
                                {l}
                              </li>
                            ))}
                            {lines.length > 6 ? <li className="meta">and {lines.length - 6} more</li> : null}
                          </ul>
                        ) : (
                          <span className="muted">—</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
      <p className="meta">Showing up to 300 most recent changes. Times are in {ctx.timezone}.</p>
    </>
  );
}
