import Link from "next/link";
import { redirect } from "next/navigation";
import { BillReports } from "@/components/bill-reports";
import { FleetReportView } from "@/components/fleet-report";
import { ReceiptReports } from "@/components/receipt-reports";
import { ScanReports } from "@/components/scan-reports";
import { canSeeBills } from "@/domain/payables";
import {
  Badge,
  Dash,
  EmptyState,
  Forbidden,
  Notice,
  PageHeader,
  StatusBadge,
  Tabs,
  withParams,
} from "@/components/ui";
import { invoicedByMonth, unbilledByCustomer } from "@/domain/billingReports";
import {
  duplicateDecisions,
  quantitiesByUnit,
  reviewBacklog,
  taxConfigurationSummary,
  type GroupBy,
  type QuantityRow,
} from "@/domain/reports";
import { setupIssues } from "@/domain/tax";
import { formatDate, formatDateTime, formatMonth, isIsoDate, monthRange, todayIn } from "@/lib/dates";
import { formatCents } from "@/lib/money";
import { formatQuantity, sumDecimals } from "@/lib/quantities";
import { can, type Ctx } from "@/server/context";
import { readParams, type SearchParams } from "@/server/page";
import { requireCtx } from "@/server/session";

export const metadata = { title: "Reports" };

const TABS = [
  { key: "fleet", label: "Fleet comparison" },
  { key: "quantities", label: "Quantities by unit" },
  { key: "backlog", label: "Review backlog" },
  { key: "duplicates", label: "Duplicate decisions" },
  { key: "setup", label: "Tax and missing setup" },
  { key: "invoicing", label: "Invoicing" },
  { key: "receipts", label: "Receipts and balances" },
  { key: "bills", label: "Bills and payees" },
  { key: "scanning", label: "Scanning" },
  { key: "audit", label: "Audit history" },
] as const;

type TabKey = (typeof TABS)[number]["key"];

const GROUP_LABEL: Record<GroupBy, string> = {
  truck: "Truck",
  customer: "Customer",
  job: "Job",
  payee: "Driver or broker",
};
const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];
const FREQ_LABEL = { monthly: "Monthly", quarterly: "Quarterly", annual: "Annual" } as const;
const METHOD_LABEL = {
  unconfirmed: "Not confirmed",
  regular: "Regular method",
  quick: "Quick Method",
} as const;

export default async function ReportsPage({ searchParams }: { searchParams: SearchParams }) {
  const ctx = await requireCtx();
  if (!can(ctx, "reports.view")) return <Forbidden what="reports" />;
  const params = await readParams(searchParams);
  // The "Audit history" tab is a link to Settings → History; send old ?tab=audit links there too.
  if (params.tab === "audit") redirect("/settings/history");
  const tabs = TABS.filter(
    (t) =>
      (t.key !== "invoicing" || can(ctx, "invoice.manage")) &&
      (t.key !== "receipts" || can(ctx, "receipt.post") || can(ctx, "receipt.reverse")) &&
      (t.key !== "bills" || canSeeBills(ctx)) &&
      (t.key !== "scanning" || can(ctx, "workslip.enter")) &&
      (t.key !== "audit" || can(ctx, "audit.view")),
  );
  const tab: TabKey =
    tabs.some((t) => t.key === params.tab) && params.tab !== "audit" ? (params.tab as TabKey) : "fleet";
  return (
    <>
      <PageHeader
        title="Reports"
        subtitle="Fleet comparison, work, review, invoicing, collection and pay reports, and the audit history."
      />
      <Tabs
        current={tab}
        tabs={tabs.map((t) => ({
          key: t.key,
          label: t.label,
          href: t.key === "audit" ? "/settings/history" : `/reports?tab=${t.key}`,
        }))}
      />
      {tab === "fleet" ? <FleetReportView ctx={ctx} params={params} /> : null}
      {tab === "quantities" ? <Quantities ctx={ctx} params={params} /> : null}
      {tab === "backlog" ? <Backlog ctx={ctx} /> : null}
      {tab === "duplicates" ? <Duplicates ctx={ctx} /> : null}
      {tab === "setup" ? <Setup ctx={ctx} /> : null}
      {tab === "invoicing" ? <Invoicing ctx={ctx} /> : null}
      {tab === "receipts" ? <ReceiptReports ctx={ctx} params={params} /> : null}
      {tab === "bills" ? <BillReports ctx={ctx} params={params} /> : null}
      {tab === "scanning" ? <ScanReports ctx={ctx} params={params} /> : null}
    </>
  );
}

function rowHref(groupBy: GroupBy, row: QuantityRow, base: Record<string, string | undefined>) {
  if (!row.key) return null;
  if (groupBy === "truck") return withParams("/workslips", base, { truck: row.key });
  if (groupBy === "customer") return withParams("/workslips", base, { customer: row.key });
  if (groupBy === "job") return withParams("/workslips", base, { job: row.key });
  return withParams(
    "/workslips",
    base,
    row.sublabel === "Broker" ? { broker: row.key } : { driver: row.key },
  );
}

async function Quantities({ ctx, params }: { ctx: Ctx; params: Record<string, string | undefined> }) {
  const today = todayIn(ctx.timezone);
  const month = monthRange(today.slice(0, 7));
  const from = isIsoDate(params.from) ? params.from : month.start;
  const to = isIsoDate(params.to) ? params.to : month.end;
  const groupBy: GroupBy =
    params.group === "customer" || params.group === "job" || params.group === "payee"
      ? params.group
      : "truck";
  const status = params.status === "all_open" ? "all_open" : "approved";
  const rows = from <= to ? await quantitiesByUnit(ctx, { from, to, groupBy, status }) : [];
  const base = { from, to, status: status === "approved" ? "approved" : undefined };
  return (
    <>
      <form className="card filters" method="get" action="/reports" aria-label="Quantity report filters">
        <input type="hidden" name="tab" value="quantities" />
        <div className="field">
          <label htmlFor="q-from">Service date from</label>
          <input id="q-from" type="date" name="from" defaultValue={from} />
        </div>
        <div className="field">
          <label htmlFor="q-to">to</label>
          <input id="q-to" type="date" name="to" defaultValue={to} />
        </div>
        <div className="field">
          <label htmlFor="q-group">One row per</label>
          <select id="q-group" name="group" defaultValue={groupBy}>
            {(Object.keys(GROUP_LABEL) as GroupBy[]).map((g) => (
              <option key={g} value={g}>
                {GROUP_LABEL[g]}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label htmlFor="q-status">Workslips</label>
          <select id="q-status" name="status" defaultValue={status}>
            <option value="approved">Approved only</option>
            <option value="all_open">All except rejected</option>
          </select>
        </div>
        <div className="row">
          <button className="btn btn-primary" type="submit">
            Apply
          </button>
        </div>
      </form>
      {from > to ? <Notice tone="warn">The start date is after the end date.</Notice> : null}
      <section className="card flush" aria-label="Quantities by unit">
        <div className="card-header">
          <h2>
            {GROUP_LABEL[groupBy]} · {formatDate(from)} – {formatDate(to)}
          </h2>
          <span className="meta">
            Date basis: service date ({ctx.timezone}).{" "}
            {status === "approved" ? "Approved workslips only." : "Every status except rejected."}
          </span>
        </div>
        {rows.length === 0 ? (
          <EmptyState title="No work in this range">
            Try a wider date range or include work not yet approved.
          </EmptyState>
        ) : (
          <div className="table-wrap tall">
            <table>
              <thead>
                <tr>
                  <th scope="col">{GROUP_LABEL[groupBy]}</th>
                  <th scope="col" className="num">
                    Workslips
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
                </tr>
              </thead>
              <tbody>
                {rows.map((r, i) => {
                  const href = rowHref(groupBy, r, base);
                  return (
                    <tr key={r.key ?? `none-${i}`}>
                      <td>
                        {href ? <Link href={href}>{r.label}</Link> : r.label}
                        {r.sublabel ? <div className="meta">{r.sublabel}</div> : null}
                      </td>
                      <td className="num">{r.tickets}</td>
                      <td className="num">{Number(r.hours) ? formatQuantity(r.hours) : <Dash />}</td>
                      <td className="num">{Number(r.tonnes) ? formatQuantity(r.tonnes) : <Dash />}</td>
                      <td className="num">{Number(r.loads) ? formatQuantity(r.loads) : <Dash />}</td>
                    </tr>
                  );
                })}
              </tbody>
              <tfoot>
                <tr>
                  <td>Total</td>
                  <td className="num">{rows.reduce((a, r) => a + r.tickets, 0)}</td>
                  <td className="num">{formatQuantity(sumDecimals(rows.map((r) => r.hours)), "h")}</td>
                  <td className="num">{formatQuantity(sumDecimals(rows.map((r) => r.tonnes)), "t")}</td>
                  <td className="num">{formatQuantity(sumDecimals(rows.map((r) => r.loads)), "loads")}</td>
                </tr>
              </tfoot>
            </table>
          </div>
        )}
      </section>
      <p className="meta">
        Weights are converted to metric tonnes from the unit written on each ticket (short tons, kilograms or
        pounds). Hours, tonnes and loads are never added together.
      </p>
    </>
  );
}

async function Backlog({ ctx }: { ctx: Ctx }) {
  const rows = await reviewBacklog(ctx);
  return (
    <section className="card flush" aria-label="Review backlog">
      <div className="card-header">
        <h2>Waiting for review or correction</h2>
        <span className="meta">Oldest first · age counted from submission</span>
      </div>
      {rows.length === 0 ? (
        <EmptyState title="Nothing is waiting">
          No workslips are in review or waiting for correction.
        </EmptyState>
      ) : (
        <div className="table-wrap tall">
          <table>
            <thead>
              <tr>
                <th scope="col">Workslip</th>
                <th scope="col">Status</th>
                <th scope="col">Service date</th>
                <th scope="col">Customer</th>
                <th scope="col">Truck · payee</th>
                <th scope="col">Entered by</th>
                <th scope="col" className="num">
                  Days waiting
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.id}>
                  <td>
                    <Link href={`/workslips/${r.id}`}>{r.number}</Link>
                  </td>
                  <td>
                    <StatusBadge status={r.status} />
                    {r.last_reason && r.status === "needs_correction" ? (
                      <div className="small">“{r.last_reason}”</div>
                    ) : null}
                  </td>
                  <td className="nowrap">{r.service_date ? formatDate(r.service_date) : <Dash />}</td>
                  <td>
                    <Dash value={r.customer_name} />
                  </td>
                  <td>
                    {r.unit_number ?? "—"}
                    <div className="meta">{r.payee_name ?? "No payee"}</div>
                  </td>
                  <td>
                    {r.created_by_name}
                    <div className="meta">since {formatDateTime(r.waiting_since, ctx.timezone)}</div>
                  </td>
                  <td className="num">{r.age_days}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

async function Duplicates({ ctx }: { ctx: Ctx }) {
  const rows = await duplicateDecisions(ctx);
  return (
    <section className="card flush" aria-label="Duplicate decisions">
      <div className="card-header">
        <h2>Duplicate decisions</h2>
        <span className="meta">Every “keep separate” or “duplicate” decision, with its reason</span>
      </div>
      {rows.length === 0 ? (
        <EmptyState title="No duplicate decisions yet" />
      ) : (
        <div className="table-wrap tall">
          <table>
            <thead>
              <tr>
                <th scope="col">Workslip</th>
                <th scope="col">Compared with</th>
                <th scope="col">Decision</th>
                <th scope="col">Reason</th>
                <th scope="col">Decided by</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r, i) => (
                <tr key={`${r.workslip_id}-${r.other_id}-${i}`}>
                  <td>
                    <Link href={`/workslips/${r.workslip_id}`}>{r.number}</Link>
                  </td>
                  <td>
                    <Link href={`/workslips/${r.other_id}`}>{r.other_number}</Link>
                  </td>
                  <td>
                    {r.decision === "distinct" ? (
                      <Badge tone="ok">Separate tickets</Badge>
                    ) : (
                      <Badge tone="err">✕ Duplicate (rejected)</Badge>
                    )}
                  </td>
                  <td>{r.reason}</td>
                  <td>
                    {r.decided_by_name}
                    <div className="meta">{formatDateTime(r.decided_at, ctx.timezone)}</div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

async function Setup({ ctx }: { ctx: Ctx }) {
  const today = todayIn(ctx.timezone);
  const [issues, tax] = await Promise.all([setupIssues(ctx), taxConfigurationSummary(ctx, today)]);
  const areas = [...new Set(issues.map((i) => i.area))];
  const canConfigure = can(ctx, "tax.configure");
  return (
    <div className="grid grid-main-side">
      <section className="card" aria-labelledby="missing-h">
        <h2 id="missing-h">Missing setup</h2>
        {issues.length === 0 ? (
          <Notice tone="ok">Nothing is missing.</Notice>
        ) : (
          areas.map((area) => (
            <div key={area} className="stack" style={{ gap: 6 }}>
              <h3>{area}</h3>
              <ul className="checklist">
                {issues
                  .filter((i) => i.area === area)
                  .map((i, n) => (
                    <li key={n}>
                      {i.severity === "blocker" ? (
                        <Badge tone="err">Needed</Badge>
                      ) : (
                        <Badge tone="warn">Check</Badge>
                      )}
                      <Link href={i.href}>{i.message}</Link>
                    </li>
                  ))}
              </ul>
            </div>
          ))
        )}
        {!can(ctx, "rates.view") ? (
          <p className="meta">Rate gaps are only listed for people who can see rates.</p>
        ) : null}
      </section>
      <section className="card" aria-labelledby="taxcfg-h">
        <h2 id="taxcfg-h">Tax configuration</h2>
        <dl className="kv">
          <dt>Province</dt>
          <dd>Ontario · 13% HST</dd>
          <dt>GST/HST account</dt>
          <dd>{tax.has_account ? "✓ Recorded" : <Badge tone="err">Missing</Badge>}</dd>
          <dt>Registered from</dt>
          <dd>
            {tax.registration_effective_from ? (
              formatDate(tax.registration_effective_from)
            ) : (
              <Badge tone="err">Missing</Badge>
            )}
          </dd>
          <dt>Method</dt>
          <dd>
            {tax.method === "unconfirmed" ? (
              <Badge tone="warn">! Not confirmed</Badge>
            ) : (
              METHOD_LABEL[tax.method]
            )}
            {tax.method_confirmed_on ? (
              <div className="meta">Confirmed {formatDate(tax.method_confirmed_on)}</div>
            ) : null}
          </dd>
          <dt>Business structure</dt>
          <dd>{tax.filer_type === "corporation" ? "Corporation" : "Individual"}</dd>
          <dt>Fiscal year-end</dt>
          <dd>
            {tax.fiscal_year_end_month ? (
              `${MONTHS[tax.fiscal_year_end_month - 1]} ${tax.fiscal_year_end_day}`
            ) : (
              <Badge tone="err">Missing</Badge>
            )}
          </dd>
          <dt>Filing frequency</dt>
          <dd>
            {tax.frequency ? FREQ_LABEL[tax.frequency] : <Badge tone="err">None for today</Badge>}
            {tax.frequency && !tax.frequency_confirmed ? (
              <div>
                <Badge tone="warn">! Not confirmed</Badge>
              </div>
            ) : null}
          </dd>
          <dt>Current period</dt>
          <dd>
            {tax.period_start ? (
              <>
                {formatDate(tax.period_start)} – {formatDate(tax.period_end)}
                <div className="meta">
                  File by {formatDate(tax.filing_due_date)} · pay by {formatDate(tax.payment_due_date)}
                </div>
              </>
            ) : (
              <Badge tone="err">None</Badge>
            )}
            <div className="meta">{tax.period_count} periods set up</div>
          </dd>
          <dt>Tax rate today</dt>
          <dd>{tax.tax_rate_label ?? <Dash />}</dd>
          <dt>Reviewer</dt>
          <dd>{tax.reviewer_name ?? <Badge tone="warn">None</Badge>}</dd>
        </dl>
        {canConfigure ? (
          <Link className="btn" href="/settings/gst-hst">
            Open GST/HST settings
          </Link>
        ) : (
          <p className="meta">Only Administrator and Finance can change these settings.</p>
        )}
      </section>
    </div>
  );
}

async function Invoicing({ ctx }: { ctx: Ctx }) {
  const [months, unbilled] = await Promise.all([invoicedByMonth(ctx, 12), unbilledByCustomer(ctx)]);
  return (
    <>
      <section className="card flush" aria-labelledby="by-month-h">
        <div className="card-header">
          <h2 id="by-month-h">Invoiced by month</h2>
          <Link href="/invoices">Open invoices →</Link>
        </div>
        {months.length === 0 ? (
          <EmptyState title="No invoices issued yet" />
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th scope="col">Month</th>
                  <th scope="col" className="num">
                    Invoices
                  </th>
                  <th scope="col" className="num">
                    Credit notes
                  </th>
                  <th scope="col" className="num">
                    Sales before tax
                  </th>
                  <th scope="col" className="num">
                    HST
                  </th>
                  <th scope="col" className="num">
                    Total (CAD)
                  </th>
                </tr>
              </thead>
              <tbody>
                {months.map((m) => (
                  <tr key={m.month}>
                    <td>
                      <Link
                        href={`/invoices?view=issued&from=${monthRange(m.month).start}&to=${monthRange(m.month).end}`}
                      >
                        {formatMonth(m.month)}
                      </Link>
                    </td>
                    <td className="num">{m.invoices}</td>
                    <td className="num">
                      {m.credits ? (
                        <>
                          {m.credits} <span className="meta">({formatCents(-m.credited)})</span>
                        </>
                      ) : (
                        0
                      )}
                    </td>
                    <td className="num">{formatCents(m.net)}</td>
                    <td className="num">{formatCents(m.tax)}</td>
                    <td className="num">
                      <strong>{formatCents(m.gross)}</strong>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
      <p className="meta">
        By document date: invoices in the month they are dated, credit notes (negative) in the month they are
        issued.
      </p>
      <section className="card flush" aria-labelledby="unbilled-h">
        <div className="card-header">
          <h2 id="unbilled-h">Approved work not yet invoiced</h2>
          <Link href="/invoices?view=unbilled">Invoice it →</Link>
        </div>
        {unbilled.length === 0 ? (
          <EmptyState title="Every approved ticket is on an issued invoice" />
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th scope="col">Customer</th>
                  <th scope="col" className="num">
                    Tickets
                  </th>
                  <th scope="col" className="num">
                    Of which on a draft
                  </th>
                  <th scope="col">Oldest work</th>
                </tr>
              </thead>
              <tbody>
                {unbilled.map((u) => (
                  <tr key={u.customer_id}>
                    <td>
                      <Link href={`/invoices/new?customer=${u.customer_id}`}>{u.customer_name}</Link>
                    </td>
                    <td className="num">{u.tickets}</td>
                    <td className="num">{u.on_drafts}</td>
                    <td className="nowrap">{formatDate(u.oldest)}</td>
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
