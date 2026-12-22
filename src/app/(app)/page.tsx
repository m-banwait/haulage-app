import { CheckCircle2, Circle, Plus } from "lucide-react";
import Link from "next/link";
import { invoicedByMonth, unbilledByCustomer } from "@/domain/billingReports";
import { collectionsOverview } from "@/domain/collections";
import { billsOverview } from "@/domain/payableViews";
import { overviewStats } from "@/domain/reports";
import { cutoffBalances, launchChecklist, weeklyMoney } from "@/domain/overview";
import { setupIssues } from "@/domain/tax";
import { checklistVisibilityAction } from "@/app/actions/launch";
import { ActionButton } from "@/components/forms";
import { WeeklyChart } from "@/components/weekly-chart";
import { listWorkslips, STATUS_LABEL, type WorkslipStatus } from "@/domain/workslips";
import {
  addMonths,
  compareDates,
  formatDate,
  formatMonth,
  formatShortDate,
  isIsoDate,
  monthRange,
  todayIn,
} from "@/lib/dates";
import { formatCents } from "@/lib/money";
import { formatQuantity } from "@/lib/quantities";
import { Dash, Notice, PageHeader, PayeeLabel, Stat, StatusBadge } from "@/components/ui";
import { can } from "@/server/context";
import { readParams, type SearchParams } from "@/server/page";
import { requireCtx } from "@/server/session";

export const metadata = { title: "Overview" };

export default async function OverviewPage({ searchParams }: { searchParams: SearchParams }) {
  const ctx = await requireCtx();
  const params = await readParams(searchParams);
  const today = todayIn(ctx.timezone);
  const month = /^\d{4}-\d{2}$/.test(params.month ?? "") ? params.month! : today.slice(0, 7);
  const { start, end } = monthRange(month);
  const prev = addMonths(`${month}-01`, -1).slice(0, 7);
  const next = addMonths(`${month}-01`, 1).slice(0, 7);
  const isAdmin = can(ctx, "company.configure");
  // The cutoff for balances and the 13-week chart: the chosen date, else today or the month's end.
  const defaultCutoff = compareDates(end, today) < 0 ? end : today;
  const cutoff =
    isIsoDate(params.cutoff) && compareDates(params.cutoff, today) <= 0 ? params.cutoff : defaultCutoff;

  const billing = can(ctx, "invoice.manage");
  const [stats, recent, launch, issues, invoiced, unbilled, money, pay, balances, weeks] = await Promise.all([
    overviewStats(ctx, start, end),
    listWorkslips(ctx, {}, { sort: "number", dir: "desc", limit: 8 }),
    isAdmin ? launchChecklist(ctx) : Promise.resolve(null),
    isAdmin || can(ctx, "tax.configure") ? setupIssues(ctx) : Promise.resolve([]),
    billing ? invoicedByMonth(ctx, 36) : Promise.resolve(null),
    billing ? unbilledByCustomer(ctx) : Promise.resolve(null),
    collectionsOverview(ctx, { start, end }),
    billsOverview(ctx),
    cutoffBalances(ctx, cutoff),
    billing && (can(ctx, "receipt.post") || can(ctx, "receipt.reverse"))
      ? weeklyMoney(ctx, cutoff)
      : Promise.resolve(null),
  ]);
  const checklist = launch?.items ?? [];
  const showChecklist = Boolean(launch && !launch.hidden && !launch.complete);
  const monthInvoiced = invoiced?.find((m) => m.month === month) ?? null;
  const waiting = unbilled?.reduce((s, u) => s + u.tickets - u.on_drafts, 0) ?? 0;
  const incomplete = checklist.filter((c) => !c.done);
  const range = `from=${start}&to=${end}`;
  const cutoffText = cutoff === today ? "today" : formatDate(cutoff);
  const totalWork = Object.values(stats.counts).reduce((a, b) => a + b, 0);

  return (
    <>
      {params.created ? (
        <Notice tone="ok" title={`${ctx.companyName} is ready.`}>
          You are its Administrator. Work through the setup checklist below — everything can be changed later.
        </Notice>
      ) : null}
      <PageHeader
        title="Overview"
        subtitle={
          <>
            Work with a service date in <strong>{formatMonth(month)}</strong> ·{" "}
            {ctx.timezone.replace("America/", "")} time
          </>
        }
        actions={
          <>
            <form method="get" className="row" aria-label="Balances as of">
              <input type="hidden" name="month" value={month} />
              <label htmlFor="cutoff" className="small">
                As of
              </label>
              <input
                id="cutoff"
                type="date"
                name="cutoff"
                defaultValue={cutoff}
                max={today}
                className="input-sm"
              />
              <button className="btn btn-sm" type="submit">
                Show
              </button>
            </form>
            <nav className="row" aria-label="Choose month">
              <Link className="btn btn-sm" href={`/?month=${prev}`} scroll={false}>
                ← {formatMonth(prev)}
              </Link>
              {month !== today.slice(0, 7) ? (
                <Link className="btn btn-sm" href="/" scroll={false}>
                  This month
                </Link>
              ) : null}
              <Link className="btn btn-sm" href={`/?month=${next}`} scroll={false}>
                {formatMonth(next)} →
              </Link>
            </nav>
            {can(ctx, "workslip.enter") ? (
              <Link className="btn btn-primary" href="/workslips/new">
                <Plus size={16} aria-hidden /> New workslip
              </Link>
            ) : null}
          </>
        }
      />

      <section aria-labelledby="work-counts" className="stack">
        <h2 id="work-counts" className="sr-only">
          Work counts
        </h2>
        <div className="grid grid-4">
          <Stat
            label="Workslips this month"
            value={totalWork}
            href={`/workslips?${range}`}
            note="All statuses, by service date"
          />
          <Stat
            label="Waiting for review"
            value={stats.counts.in_review}
            href={`/workslips?${range}&status=in_review`}
            note={`${stats.counts.needs_correction} need correction · ${stats.counts.draft} drafts`}
          />
          <Stat
            label="Approved"
            value={stats.counts.approved}
            href={`/workslips?${range}&status=approved`}
            note={`${stats.counts.rejected} rejected`}
          />
          <Stat
            label="Trucks working"
            value={stats.trucksOwn + stats.trucksBrokered}
            href={`/workslips?${range}&status=approved`}
            note={`${stats.trucksOwn} own · ${stats.trucksBrokered} brokered (approved work)`}
          />
        </div>
        <div className="grid grid-3">
          <Stat
            label="Approved hours"
            value={formatQuantity(stats.hours, "h")}
            note="Hourly work"
            href={`/reports?tab=quantities&${range}`}
          />
          <Stat
            label="Approved weight"
            value={formatQuantity(stats.tonnes, "t")}
            note="Tonnes (converted from the unit written)"
            href={`/reports?tab=quantities&${range}`}
          />
          <Stat
            label="Approved loads"
            value={formatQuantity(stats.loads, "loads")}
            note="Load counts"
            href={`/reports?tab=quantities&${range}`}
          />
        </div>
      </section>

      {weeks ? (
        <section className="card stack" aria-labelledby="weekly-h">
          <div className="row" style={{ justifyContent: "space-between" }}>
            <h2 id="weekly-h">Invoicing and receipts by week</h2>
            <span className="meta">13 weeks to {cutoffText}</span>
          </div>
          <WeeklyChart
            points={weeks}
            title={`Invoiced and received per week, 13 weeks to ${formatDate(cutoff)}`}
          />
          <p className="meta">
            Invoiced: invoices by invoice date with GST/HST, less credit notes. Received: receipts by date
            received, less reversals. Opening balances brought in at cutover are not counted as received.
          </p>
        </section>
      ) : null}

      <div className="grid grid-main-side">
        <section className="card flush" aria-labelledby="recent">
          <div className="card-header">
            <h2 id="recent">Recent workslips</h2>
            <Link href="/workslips">Open the work register →</Link>
          </div>
          {recent.length === 0 ? (
            <div className="empty">
              <strong>No workslips yet</strong>
              <span>Start one from a paper ticket or timesheet. A photo is optional.</span>
              {can(ctx, "workslip.enter") ? (
                <Link className="btn btn-primary" href="/workslips/new">
                  New workslip
                </Link>
              ) : null}
            </div>
          ) : (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th scope="col">Workslip</th>
                    <th scope="col">Service date</th>
                    <th scope="col">Customer</th>
                    <th scope="col">Truck</th>
                    <th scope="col">Driver or broker</th>
                    <th scope="col">Status</th>
                  </tr>
                </thead>
                <tbody>
                  {recent.map((w) => (
                    <tr key={w.id}>
                      <td>
                        <Link href={`/workslips/${w.id}`}>{w.number}</Link>
                        <div className="meta">{w.ticket_number ?? "No ticket number"}</div>
                      </td>
                      <td className="nowrap">
                        {w.service_date ? formatShortDate(w.service_date) : <Dash />}
                      </td>
                      <td>
                        <Dash value={w.customer_name} />
                      </td>
                      <td>
                        {w.truck_id ? <Link href={`/fleet/${w.truck_id}`}>{w.unit_number}</Link> : <Dash />}
                      </td>
                      <td>
                        <PayeeLabel type={w.assignment_type} name={w.payee_name} />
                      </td>
                      <td>
                        <StatusBadge status={w.status as WorkslipStatus} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>

        <div className="stack">
          {showChecklist ? (
            <section className="card" aria-labelledby="setup">
              <div className="row" style={{ justifyContent: "space-between" }}>
                <h2 id="setup">Setup and launch checklist</h2>
                <ActionButton
                  action={checklistVisibilityAction}
                  hidden={{ hide: "1" }}
                  small
                  pendingLabel="Hiding…"
                >
                  Hide
                </ActionButton>
              </div>
              <p className="meta">
                {checklist.length - incomplete.length} of {checklist.length} done ·{" "}
                <Link href="/settings/launch">Launch readiness</Link>
              </p>
              <ul className="checklist">
                {checklist.map((c) => (
                  <li key={c.label}>
                    {c.done ? (
                      <CheckCircle2 size={18} className="done" aria-label="Done" />
                    ) : (
                      <Circle size={18} className="todo" aria-label="To do" />
                    )}
                    {c.done ? <span className="muted">{c.label}</span> : <Link href={c.href}>{c.label}</Link>}
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
          {issues.length > 0 ? (
            <section className="card" aria-labelledby="missing">
              <h2 id="missing">Missing setup</h2>
              <ul className="checklist">
                {issues.slice(0, 6).map((i, n) => (
                  <li key={n}>
                    <span className={`badge ${i.severity === "blocker" ? "err" : "warn"}`}>{i.area}</span>
                    <Link href={i.href}>{i.message}</Link>
                  </li>
                ))}
              </ul>
              {issues.length > 6 ? (
                <Link href="/reports?tab=setup">See all {issues.length} items →</Link>
              ) : null}
            </section>
          ) : null}
          <section className="card" aria-labelledby="status-key">
            <h2 id="status-key">This month by status</h2>
            <ul className="checklist">
              {(Object.keys(STATUS_LABEL) as WorkslipStatus[]).map((s) => (
                <li key={s} style={{ justifyContent: "space-between" }}>
                  <Link href={`/workslips?${range}&status=${s}`}>
                    <StatusBadge status={s} />
                  </Link>
                  <span className="num">{stats.counts[s]}</span>
                </li>
              ))}
            </ul>
            <p className="meta">Updated {formatDate(today)}.</p>
          </section>
          {invoiced || money ? (
            <section className="card" aria-labelledby="invoicing-h">
              <h2 id="invoicing-h">{money ? "Invoicing and receipts" : "Invoicing"}</h2>
              <dl className="kv">
                {invoiced ? (
                  <>
                    <dt>Invoiced in {formatMonth(month)}</dt>
                    <dd>
                      <Link href={`/invoices?view=issued&${range}`}>
                        {formatCents(monthInvoiced?.gross ?? 0)}
                      </Link>
                      <div className="meta">
                        {monthInvoiced?.invoices ?? 0} invoice{monthInvoiced?.invoices === 1 ? "" : "s"},
                        incl. HST, less credits
                      </div>
                    </dd>
                    <dt>Approved, not invoiced</dt>
                    <dd>
                      <Link href="/invoices?view=unbilled">
                        {waiting} ticket{waiting === 1 ? "" : "s"}
                      </Link>
                    </dd>
                  </>
                ) : null}
                {money ? (
                  <>
                    <dt>Received in {formatMonth(month)}</dt>
                    <dd>
                      <Link href={`/receipts?${range}`}>{formatCents(money.receivedThisMonth)}</Link>
                      <div className="meta">
                        {money.receiptsThisMonth} receipt{money.receiptsThisMonth === 1 ? "" : "s"}
                      </div>
                    </dd>
                    <dt>Open invoices at {cutoffText}</dt>
                    <dd>
                      <Link href={`/reports?tab=receipts&as_of=${cutoff}`}>
                        {formatCents(balances.open?.amount ?? money.open)}
                      </Link>
                      <div className="meta">
                        {balances.open?.invoices ?? money.openInvoices} invoice
                        {(balances.open?.invoices ?? money.openInvoices) === 1 ? "" : "s"}
                        {(balances.open?.overdue ?? 0) > 0
                          ? ` · ${formatCents(balances.open!.overdue)} overdue`
                          : ""}
                      </div>
                    </dd>
                    <dt>Unapplied money</dt>
                    <dd>
                      <Link href="/receipts?view=unapplied">{formatCents(money.unapplied)}</Link>
                    </dd>
                  </>
                ) : null}
              </dl>
            </section>
          ) : null}
          {pay ? (
            <section className="card flush" aria-labelledby="pay-h">
              <div className="card-header">
                <h2 id="pay-h">Driver and broker pay</h2>
              </div>
              {balances.draftBills ? (
                <p className="card-note small">
                  Draft bills at {cutoffText}:{" "}
                  <Link href="/bills/driver?view=draft">
                    {balances.draftBills.bills} bill{balances.draftBills.bills === 1 ? "" : "s"},{" "}
                    {formatCents(balances.draftBills.gross)}
                  </Link>
                </p>
              ) : null}
              {pay.anything ? (
                <div className="table-wrap">
                  <table>
                    <caption className="sr-only">Bills that need attention</caption>
                    <thead>
                      <tr>
                        <th scope="col">Bills</th>
                        <th scope="col" className="num">
                          To approve
                        </th>
                        <th scope="col" className="num">
                          To pay
                        </th>
                        <th scope="col" className="num">
                          Held tickets
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {pay.rows.map((r) => (
                        <tr key={r.kind}>
                          <th scope="row">
                            <Link href={`/bills/${r.kind}`}>{r.kind === "driver" ? "Driver" : "Broker"}</Link>
                            {r.exceptions ? (
                              <div className="meta">
                                <Link href={`/bills/${r.kind}?tab=exceptions`}>{r.exceptions} to check</Link>
                              </div>
                            ) : null}
                          </th>
                          <td className="num">
                            <Link href={`/bills/${r.kind}?view=draft`}>{r.drafts}</Link>
                          </td>
                          <td className="num">
                            <Link href={`/bills/${r.kind}?view=approved`}>
                              {formatCents(r.approved_gross)}
                            </Link>
                            <div className="meta">
                              {r.approved} bill{r.approved === 1 ? "" : "s"}
                              {r.overdue ? ` · ${r.overdue} past due` : ""}
                              {r.held_bills ? ` · ${r.held_bills} on hold` : ""}
                            </div>
                          </td>
                          <td className="num">
                            <Link href={`/bills/${r.kind}?tab=holds`}>{r.holds}</Link>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                <p className="card-note small">
                  Nothing to approve or pay. Tickets join a bill once the customer has paid them in full.
                </p>
              )}
            </section>
          ) : null}
        </div>
      </div>
    </>
  );
}
