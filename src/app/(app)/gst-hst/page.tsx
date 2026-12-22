import { Download, Settings } from "lucide-react";
import Link from "next/link";
import {
  canSeeReturns,
  periodSummaries,
  returnMode,
  returnRights,
  type PeriodSummary,
} from "@/domain/taxReturns";
import { compareDates, formatDate, todayIn } from "@/lib/dates";
import { formatCents } from "@/lib/money";
import { balanceText, periodLabel, periodRange, ReturnStatusBadge } from "@/components/return-status";
import { TaxChart } from "@/components/tax-chart";
import { EmptyState, Forbidden, Notice, PageHeader, Stat } from "@/components/ui";
import { requireCtx } from "@/server/session";

export const metadata = { title: "GST/HST" };

/** UI05 · Every reporting period that has started: what is due, what is approved and what is filed. */
export default async function GstHstReturnsPage() {
  const ctx = await requireCtx();
  if (!canSeeReturns(ctx)) return <Forbidden what="GST/HST returns" />;
  const rights = returnRights(ctx);
  const today = todayIn(ctx.timezone);
  const [periods, mode] = await Promise.all([periodSummaries(ctx), returnMode(ctx)]);
  if (mode === "external")
    return <ReportsOverview periods={periods} today={today} configure={rights.configure} />;

  const ended = periods.filter((p) => compareDates(p.end_date, today) < 0);
  const toClose = ended.filter((p) => p.status === "open");
  const approved = periods.filter((p) => p.status === "locked" && !p.filed_on);
  const nextDue = [...ended, ...periods.filter((p) => compareDates(p.end_date, today) >= 0)]
    .filter((p) => !p.filed_on)
    .sort((a, b) => compareDates(a.filing_due_date, b.filing_due_date))[0];
  const unpaid = periods
    .filter((p) => p.status === "locked" && p.lines["115"] > p.paid)
    .reduce((s, p) => s + p.lines["115"] - p.paid, 0);
  const plotted = periods.slice(0, 12).reverse();
  const anyActivity = plotted.some((p) => p.activity);

  return (
    <>
      <PageHeader
        title="GST/HST returns"
        subtitle="Prepare each return from the sales tax and input tax credits recorded in the app. You file and pay with the CRA yourself, then record it here."
        actions={
          <>
            {periods.length ? (
              <a className="btn" href="/api/export/gst-hst-summary">
                <Download size={16} aria-hidden /> Summary CSV
              </a>
            ) : null}
            {rights.configure ? (
              <Link className="btn" href="/settings/gst-hst">
                <Settings size={16} aria-hidden /> GST/HST settings
              </Link>
            ) : null}
          </>
        }
      />
      {periods.length === 0 ? (
        <EmptyState
          title="No reporting periods yet"
          action={
            rights.configure ? (
              <Link className="btn btn-primary" href="/settings/gst-hst">
                Set up GST/HST periods
              </Link>
            ) : undefined
          }
        >
          Reporting periods are generated in GST/HST settings from your filing frequency.
        </EmptyState>
      ) : (
        <>
          <div className="grid grid-4">
            <Stat
              label="Next return due"
              value={nextDue ? formatDate(nextDue.filing_due_date) : "None"}
              note={
                nextDue
                  ? `${compareDates(nextDue.filing_due_date, today) < 0 ? "! Overdue · " : ""}For ${periodLabel(nextDue.start_date, nextDue.end_date)}`
                  : "Every return is filed"
              }
              href={nextDue ? `/gst-hst/${nextDue.id}` : undefined}
            />
            <Stat
              label="Periods to close"
              value={toClose.length}
              note={
                toClose.length
                  ? `Oldest: ${periodLabel(toClose[toClose.length - 1]!.start_date, toClose[toClose.length - 1]!.end_date)}`
                  : "Every ended period is approved"
              }
              href={toClose.length ? `/gst-hst/${toClose[toClose.length - 1]!.id}` : undefined}
            />
            <Stat
              label="Approved, not filed"
              value={approved.length}
              note={approved.length ? "Record the filing once it is done" : "Nothing waiting"}
              href={approved.length ? `/gst-hst/${approved[approved.length - 1]!.id}?tab=filing` : undefined}
            />
            <Stat
              label="Owing, not recorded as paid"
              value={formatCents(unpaid)}
              note="On approved returns (line 115 less payments recorded)"
            />
          </div>

          <Notice tone="info">
            Figures here are previews until a return is approved. Approving locks the period and stores the
            summary and detail files; it does not file anything with the CRA.
          </Notice>

          {plotted.length >= 2 && anyActivity ? (
            <section className="card" aria-label="Tax charged and credits claimed by period">
              <TaxChart
                title={`GST/HST charged and credits claimed, last ${plotted.length} periods`}
                points={plotted.map((p) => ({
                  id: p.id,
                  label: periodLabel(p.start_date, p.end_date),
                  charged: p.lines["105"],
                  credits: p.lines["108"],
                }))}
              />
            </section>
          ) : null}

          <section className="card flush" aria-labelledby="periods-h">
            <div className="card-header">
              <h2 id="periods-h">Reporting periods</h2>
              <span className="meta">Newest first · approved periods show their approved figures</span>
            </div>
            <div className="table-wrap tall">
              <table>
                <thead>
                  <tr>
                    <th scope="col">Period</th>
                    <th scope="col">Status</th>
                    <th scope="col" className="num">
                      Charged (105)
                    </th>
                    <th scope="col" className="num">
                      Credits (108)
                    </th>
                    <th scope="col" className="num">
                      Net tax (109)
                    </th>
                    <th scope="col" className="num">
                      Balance (113C)
                    </th>
                    <th scope="col">Due</th>
                    <th scope="col">Keep records until</th>
                  </tr>
                </thead>
                <tbody>
                  {periods.map((p) => (
                    <tr key={p.id}>
                      <td className="nowrap">
                        <Link href={`/gst-hst/${p.id}`}>{periodLabel(p.start_date, p.end_date)}</Link>
                        <div className="meta">{periodRange(p.start_date, p.end_date)}</div>
                      </td>
                      <td>
                        <ReturnStatusBadge p={p} today={today} />
                        {!p.activity ? <div className="meta">Nothing recorded</div> : null}
                      </td>
                      <td className="num">{formatCents(p.lines["105"])}</td>
                      <td className="num">{formatCents(p.lines["108"])}</td>
                      <td className="num">{formatCents(p.lines["109"])}</td>
                      <td className="num nowrap">
                        {balanceText(p.lines["113C"])}
                        {p.paid ? <div className="meta">Paid {formatCents(p.paid)}</div> : null}
                        {p.refunded ? <div className="meta">Refunded {formatCents(p.refunded)}</div> : null}
                      </td>
                      <td className="nowrap">
                        {formatDate(p.filing_due_date)}
                        <div className="meta">
                          {p.payment_due_date === p.filing_due_date
                            ? "Return and payment"
                            : `Return · pay by ${formatDate(p.payment_due_date)}`}
                        </div>
                      </td>
                      <td className="nowrap">{formatDate(p.keep_until)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        </>
      )}
    </>
  );
}

/**
 * Return preparation turned off (returns are filed with other software): sales tax and input tax
 * credits recorded in the app, by reporting period, with due dates as reminders only.
 */
function ReportsOverview({
  periods,
  today,
  configure,
}: {
  periods: PeriodSummary[];
  today: string;
  configure: boolean;
}) {
  const current =
    periods.find((p) => compareDates(p.start_date, today) <= 0 && compareDates(p.end_date, today) >= 0) ??
    periods[0];
  const nextDue = [...periods]
    .filter((p) => compareDates(p.filing_due_date, today) >= 0)
    .sort((a, b) => compareDates(a.filing_due_date, b.filing_due_date))[0];
  const plotted = periods.slice(0, 12).reverse();
  const anyActivity = plotted.some((p) => p.recorded.sales + p.recorded.purchases > 0);
  const settingsLink = configure ? (
    <Link className="btn" href="/settings/gst-hst">
      <Settings size={16} aria-hidden /> GST/HST settings
    </Link>
  ) : null;

  return (
    <>
      <PageHeader
        title="GST/HST reports"
        subtitle="Sales tax and input tax credits recorded in the app, by reporting period. Your returns are prepared and filed in other software."
        actions={
          <>
            {periods.length ? (
              <a className="btn" href="/api/export/gst-hst-summary">
                <Download size={16} aria-hidden /> Summary CSV
              </a>
            ) : null}
            {settingsLink}
          </>
        }
      />
      {periods.length === 0 || !current ? (
        <EmptyState title="No reporting periods yet" action={settingsLink ?? undefined}>
          Reporting periods are generated in GST/HST settings from your filing frequency.
        </EmptyState>
      ) : (
        <>
          <div className="grid grid-4">
            <Stat
              label="GST/HST charged"
              value={formatCents(current.recorded.salesTax)}
              note={`${periodLabel(current.start_date, current.end_date)} · on ${formatCents(current.recorded.salesBase)} of sales`}
              href={`/gst-hst/${current.id}?tab=sales`}
            />
            <Stat
              label="Input tax credits"
              value={formatCents(current.recorded.itc)}
              note={`${periodLabel(current.start_date, current.end_date)} · supplier invoices`}
              href={`/gst-hst/${current.id}?tab=purchases`}
            />
            <Stat
              label="Net recorded"
              value={formatCents(Math.abs(current.recorded.salesTax - current.recorded.itc))}
              note={`${current.recorded.salesTax - current.recorded.itc < 0 ? "Credits exceed tax" : "Tax less credits"} · ${periodLabel(current.start_date, current.end_date)}`}
            />
            <Stat
              label="Next due date"
              value={nextDue ? formatDate(nextDue.filing_due_date) : "None"}
              note={
                nextDue
                  ? `Reminder · for ${periodLabel(nextDue.start_date, nextDue.end_date)}`
                  : "No upcoming periods"
              }
              href={nextDue ? `/gst-hst/${nextDue.id}` : undefined}
            />
          </div>

          <Notice tone="info" title="Return preparation is turned off">
            These figures come only from invoices, credit notes, advances and supplier invoices recorded in
            the app. Use them to check the return you prepare in QuickBooks Online or other software; amounts
            recorded only there are not included. Turn preparation on in GST/HST settings to use the worksheet
            here.
          </Notice>

          {plotted.length >= 2 && anyActivity ? (
            <section className="card" aria-label="Tax charged and credits recorded by period">
              <TaxChart
                title={`GST/HST charged and input tax credits, last ${plotted.length} periods`}
                openLabel="Open the period."
                recorded
                points={plotted.map((p) => ({
                  id: p.id,
                  label: periodLabel(p.start_date, p.end_date),
                  charged: p.recorded.salesTax,
                  credits: p.recorded.itc,
                }))}
              />
            </section>
          ) : null}

          <section className="card flush" aria-labelledby="periods-h">
            <div className="card-header">
              <h2 id="periods-h">Reporting periods</h2>
              <span className="meta">Newest first · recorded in the app</span>
            </div>
            <div className="table-wrap tall">
              <table>
                <thead>
                  <tr>
                    <th scope="col">Period</th>
                    <th scope="col" className="num">
                      Sales before tax
                    </th>
                    <th scope="col" className="num">
                      GST/HST charged
                    </th>
                    <th scope="col" className="num">
                      Input tax credits
                    </th>
                    <th scope="col" className="num">
                      Net
                    </th>
                    <th scope="col">Due</th>
                    <th scope="col">Keep records until</th>
                  </tr>
                </thead>
                <tbody>
                  {periods.map((p) => (
                    <tr key={p.id}>
                      <td className="nowrap">
                        <Link href={`/gst-hst/${p.id}`}>{periodLabel(p.start_date, p.end_date)}</Link>
                        <div className="meta">
                          {periodRange(p.start_date, p.end_date)}
                          {p.status === "locked" ? " · approved earlier in the app" : ""}
                        </div>
                      </td>
                      <td className="num">{formatCents(p.recorded.salesBase)}</td>
                      <td className="num">{formatCents(p.recorded.salesTax)}</td>
                      <td className="num">{formatCents(p.recorded.itc)}</td>
                      <td className="num">{formatCents(p.recorded.salesTax - p.recorded.itc)}</td>
                      <td className="nowrap">
                        {formatDate(p.filing_due_date)}
                        <div className="meta">
                          {p.payment_due_date === p.filing_due_date
                            ? "Return and payment"
                            : `Return · pay by ${formatDate(p.payment_due_date)}`}
                        </div>
                      </td>
                      <td className="nowrap">{formatDate(p.keep_until)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        </>
      )}
    </>
  );
}
