import { ChevronLeft, ChevronRight, Download, FileText } from "lucide-react";
import Link from "next/link";
import {
  canSeeReturns,
  correctionLinks,
  exceptionDetail,
  getWorksheet,
  outsideEntries,
  periodOptions,
  purchaseRows,
  returnRights,
  salesRows,
  unclaimedDocuments,
} from "@/domain/taxReturns";
import { compareDates, formatDate, todayIn } from "@/lib/dates";
import { formatCents } from "@/lib/money";
import {
  ExceptionsTab,
  FilingTab,
  OutsideTab,
  PreviousTab,
  PurchasesTab,
  SalesTab,
  WorksheetTab,
} from "@/components/gst-return-tabs";
import { periodLabel, periodRange, ReturnStatusBadge } from "@/components/return-status";
import { Forbidden, Notice, PageHeader, Stat, Tabs } from "@/components/ui";
import { loadOr404, readParams, type SearchParams } from "@/server/page";
import { requireCtx } from "@/server/session";

export const metadata = { title: "GST/HST return" };

const TABS = ["worksheet", "sales", "purchases", "outside", "exceptions", "previous", "filing"] as const;
type Tab = (typeof TABS)[number];
const REPORT_TABS: readonly Tab[] = ["sales", "purchases"];

const METHOD = { regular: "Regular method", quick: "Quick Method", unconfirmed: "Method not confirmed" };

/** UI05 · One reporting period's return: worksheet, supporting entries, approval, filing and payment. */
export default async function GstHstReturnPage({
  params,
  searchParams,
}: {
  params: Promise<{ periodId: string }>;
  searchParams: SearchParams;
}) {
  const ctx = await requireCtx();
  if (!canSeeReturns(ctx)) return <Forbidden what="GST/HST returns" />;
  const { periodId } = await params;
  const sp = await readParams(searchParams);
  const rights = returnRights(ctx);
  const today = todayIn(ctx.timezone);
  const w = await loadOr404(getWorksheet(ctx, periodId));
  const { period, profile, lines } = w;
  // Return preparation turned off: the period shows only what the app recorded.
  const reporting = profile.return_mode !== "app";
  const allowed: readonly Tab[] = reporting ? REPORT_TABS : TABS;
  const tab: Tab = allowed.includes(sp.tab as Tab) ? (sp.tab as Tab) : allowed[0]!;
  const base = `/gst-hst/${period.id}`;
  const open = period.status === "open";
  const label = periodLabel(period.start_date, period.end_date);
  const api = `/api/gst-hst/${period.id}`;
  const versionParam = !open && w.current ? `?version=${w.current.version}` : "";

  const [entries, tabData] = await Promise.all([
    reporting ? Promise.resolve([]) : outsideEntries(ctx, period.id),
    (async () => {
      switch (tab) {
        case "sales": {
          const all = await salesRows(ctx, period.id);
          const rows = all.filter(
            (r) =>
              (!sp.customer || r.customer_id === sp.customer) &&
              (!sp.truck || r.truck_id === sp.truck) &&
              (!sp.job || r.job_id === sp.job),
          );
          return { tab, all, rows };
        }
        case "purchases": {
          const [all, unclaimed] = await Promise.all([
            purchaseRows(ctx, period.id),
            unclaimedDocuments(ctx, period),
          ]);
          return { tab, all, rows: all.filter((r) => !sp.payee || r.payee_id === sp.payee), unclaimed };
        }
        case "outside": {
          const options = await periodOptions(ctx);
          return { tab, earlier: options.filter((p) => compareDates(p.end_date, period.start_date) < 0) };
        }
        case "exceptions": {
          const [sales, purchases, detail] = await Promise.all([
            salesRows(ctx, period.id),
            purchaseRows(ctx, period.id),
            exceptionDetail(ctx, period),
          ]);
          return { tab, sales, purchases, detail };
        }
        case "previous": {
          const [into, from] = await Promise.all([
            correctionLinks(ctx, period, "into"),
            correctionLinks(ctx, period, "from"),
          ]);
          return { tab, into, from };
        }
        default:
          return { tab };
      }
    })(),
  ]);

  const liveEntries = entries.filter((e) => e.status !== "withdrawn").length;
  const adjustments = lines["104"] - lines["107"];
  const statusFacts = {
    status: period.status,
    end_date: period.end_date,
    filing_due_date: period.filing_due_date,
    version: w.current?.version ?? null,
    filed_on: w.filing?.filed_on ?? null,
  };

  if (reporting) {
    const tax = w.totals.sales.tax;
    const itc = w.totals.purchases.itc;
    return (
      <>
        <PageHeader
          crumbs={[{ href: "/gst-hst", label: "GST/HST reports" }]}
          title={`GST/HST · ${label}`}
          subtitle="Sales tax and input tax credits recorded in the app for this period. The return is prepared and filed in other software."
          actions={
            <>
              <a className="btn" href={`/api/export/sales-tax?period=${period.id}`}>
                <Download size={16} aria-hidden /> Sales tax CSV
              </a>
              <a className="btn" href={`/api/export/gst-hst-purchases?period=${period.id}`}>
                <Download size={16} aria-hidden /> Input tax credits CSV
              </a>
              {!open && w.current ? (
                <a className="btn" href={`${api}/summary.pdf${versionParam}`} target="_blank" rel="noopener">
                  <FileText size={16} aria-hidden /> Approved summary PDF
                </a>
              ) : null}
            </>
          }
        />
        <section className="card" aria-label="Period details">
          <dl className="return-facts">
            <div>
              <dt>Company</dt>
              <dd>
                <strong>{profile.legal_name}</strong>
              </dd>
            </div>
            <div>
              <dt>GST/HST account</dt>
              <dd>{profile.gst_hst_account ?? <span className="warn-text">Missing</span>}</dd>
            </div>
            <div>
              <dt>Period</dt>
              <dd>
                {periodRange(period.start_date, period.end_date)}
                <div className="meta">
                  {period.frequency[0]!.toUpperCase() + period.frequency.slice(1)} filer
                </div>
              </dd>
            </div>
            <div>
              <dt>Return</dt>
              <dd>
                Prepared in other software
                {!open && w.current ? (
                  <div className="meta">Approved earlier in the app as version {w.current.version}</div>
                ) : null}
              </dd>
            </div>
            <div>
              <dt>Return due</dt>
              <dd>{formatDate(period.filing_due_date)}</dd>
            </div>
            <div>
              <dt>Payment due</dt>
              <dd>{formatDate(period.payment_due_date)}</dd>
            </div>
            <div>
              <dt>Keep records until</dt>
              <dd>{formatDate(w.keepUntil)}</dd>
            </div>
          </dl>
          <nav className="row" aria-label="Other periods" style={{ justifyContent: "space-between" }}>
            {w.previous ? (
              <Link className="btn btn-ghost btn-sm" href={`/gst-hst/${w.previous.id}?tab=${tab}`}>
                <ChevronLeft size={16} aria-hidden /> Previous period
              </Link>
            ) : (
              <span />
            )}
            {w.next && compareDates(w.next.start_date, today) <= 0 ? (
              <Link className="btn btn-ghost btn-sm" href={`/gst-hst/${w.next.id}?tab=${tab}`}>
                Next period <ChevronRight size={16} aria-hidden />
              </Link>
            ) : null}
          </nav>
        </section>

        <div className="grid grid-4">
          <Stat
            label="Sales before tax"
            value={formatCents(w.totals.sales.base)}
            note={`${w.totals.sales.count} sales entr${w.totals.sales.count === 1 ? "y" : "ies"}`}
            href={`${base}?tab=sales`}
          />
          <Stat
            label="GST/HST charged"
            value={formatCents(tax)}
            note="Invoices, credit notes and advances"
            href={`${base}?tab=sales`}
          />
          <Stat
            label="Input tax credits"
            value={formatCents(itc)}
            note={`${w.totals.purchases.count} supplier invoice entr${w.totals.purchases.count === 1 ? "y" : "ies"}`}
            href={`${base}?tab=purchases`}
          />
          <Stat
            label="Net recorded"
            value={formatCents(Math.abs(tax - itc))}
            note={tax - itc < 0 ? "Credits exceed tax charged" : "Tax charged less credits"}
          />
        </div>

        <Tabs
          current={tab}
          tabs={[
            { key: "sales", label: "Sales", href: `${base}?tab=sales`, count: w.totals.sales.count },
            {
              key: "purchases",
              label: "Purchases",
              href: `${base}?tab=purchases`,
              count: w.totals.purchases.count,
            },
          ]}
        />
        {tabData.tab === "purchases" ? (
          <PurchasesTab
            w={w}
            rows={tabData.rows!}
            all={tabData.all!}
            unclaimed={tabData.unclaimed!}
            sp={sp}
            base={base}
          />
        ) : tabData.tab === "sales" ? (
          <SalesTab w={w} rows={tabData.rows!} all={tabData.all!} sp={sp} base={base} />
        ) : null}
      </>
    );
  }

  return (
    <>
      <PageHeader
        crumbs={[{ href: "/gst-hst", label: "GST/HST returns" }]}
        title={`GST/HST return · ${label}`}
        subtitle={
          open
            ? "Preview — not approved and not filed. Figures update as invoices, credits and outside entries are recorded."
            : w.filing
              ? "Approved and filed. The period is locked."
              : "Approved and locked. Record the filing once the CRA accepts it."
        }
        actions={
          <>
            <a className="btn" href={`${api}/summary.pdf${versionParam}`} target="_blank" rel="noopener">
              <FileText size={16} aria-hidden /> {open ? "Preview PDF" : "Summary PDF"}
            </a>
            <a className="btn" href={`${api}/detail.csv${versionParam}`}>
              <Download size={16} aria-hidden /> Detail CSV
            </a>
            <a className="btn" href={`${api}/package.zip${versionParam}`}>
              <Download size={16} aria-hidden /> Evidence package
            </a>
          </>
        }
      />

      {sp.done === "locked" ? (
        <Notice tone="ok" title={`Version ${sp.v ?? w.current?.version ?? ""} approved and locked`}>
          The summary PDF and detail CSV are stored with this version. Now file the return with the CRA and
          record it below. Nothing was sent to the CRA.
        </Notice>
      ) : sp.done === "unlocked" ? (
        <Notice tone="warn" title="Return unlocked">
          The period is open again. The earlier version stays in the history; approve again when ready.
        </Notice>
      ) : sp.done === "filed" ? (
        <Notice tone="ok">Filing recorded.</Notice>
      ) : sp.done === "filing_corrected" ? (
        <Notice tone="ok">Filing record corrected. The change is in the company history.</Notice>
      ) : null}

      <section className="card" aria-label="Return details">
        <dl className="return-facts">
          <div>
            <dt>Company</dt>
            <dd>
              <strong>{profile.legal_name}</strong>
              {profile.business_name && profile.business_name !== profile.legal_name ? (
                <div className="meta">Operating as {profile.business_name}</div>
              ) : null}
            </dd>
          </div>
          <div>
            <dt>GST/HST account</dt>
            <dd>
              {profile.gst_hst_account ?? <span className="warn-text">Missing — add it in settings</span>}
            </dd>
          </div>
          <div>
            <dt>Period</dt>
            <dd>
              {periodRange(period.start_date, period.end_date)}
              <div className="meta">
                {period.frequency[0]!.toUpperCase() + period.frequency.slice(1)} filer
              </div>
            </dd>
          </div>
          <div>
            <dt>Method</dt>
            <dd>{METHOD[profile.method]}</dd>
          </div>
          <div>
            <dt>Status</dt>
            <dd>
              <ReturnStatusBadge p={statusFacts} today={today} />
              {w.current && !open ? (
                <div className="meta">Locked by {period.locked_by_name ?? w.current.approved_by_name}</div>
              ) : null}
            </dd>
          </div>
          <div>
            <dt>Return due</dt>
            <dd>{formatDate(period.filing_due_date)}</dd>
          </div>
          <div>
            <dt>Payment due</dt>
            <dd>{formatDate(period.payment_due_date)}</dd>
          </div>
          <div>
            <dt>Keep records until</dt>
            <dd>{formatDate(w.keepUntil)}</dd>
          </div>
        </dl>
        <nav className="row" aria-label="Other periods" style={{ justifyContent: "space-between" }}>
          {w.previous ? (
            <Link className="btn btn-ghost btn-sm" href={`/gst-hst/${w.previous.id}?tab=${tab}`}>
              <ChevronLeft size={16} aria-hidden /> Previous period
            </Link>
          ) : (
            <span />
          )}
          {w.next && compareDates(w.next.start_date, today) <= 0 ? (
            <Link className="btn btn-ghost btn-sm" href={`/gst-hst/${w.next.id}?tab=${tab}`}>
              Next period <ChevronRight size={16} aria-hidden />
            </Link>
          ) : null}
        </nav>
      </section>

      <div className="grid grid-5">
        <Stat
          label="Sales tax (105)"
          value={formatCents(lines["105"])}
          note={`Line 103 ${formatCents(lines["103"])} on ${formatCents(lines["101_dollars"] * 100).replace(/\.00$/, "")} of sales`}
          href={`${base}?tab=sales`}
        />
        <Stat
          label="Claimable credits (108)"
          value={formatCents(lines["108"])}
          note={`Line 106 ${formatCents(lines["106"])}`}
          href={`${base}?tab=purchases`}
        />
        <Stat
          label="Adjustments"
          value={formatCents(adjustments)}
          note={`Add ${formatCents(lines["104"])} (104) · deduct ${formatCents(lines["107"])} (107)`}
          href={`${base}?tab=outside`}
        />
        <Stat
          label="Net tax (109)"
          value={formatCents(lines["109"])}
          note={
            lines["112"]
              ? `Less ${formatCents(lines["112"])} of instalments and rebates`
              : "Before instalments"
          }
          href={`${base}?tab=worksheet#lines`}
        />
        <Stat
          label="Estimated balance (113C)"
          value={formatCents(Math.abs(lines["113C"]))}
          note={`${lines["113C"] > 0 ? "Owing" : lines["113C"] < 0 ? "Refund" : "Nil"} · ${open ? "estimate until approved" : `approved version ${w.current?.version ?? ""}`}`}
          href={`${base}?tab=filing`}
        />
      </div>

      <Tabs
        current={tab}
        tabs={[
          { key: "worksheet", label: "Worksheet", href: `${base}?tab=worksheet` },
          { key: "sales", label: "Sales", href: `${base}?tab=sales`, count: w.totals.sales.count },
          {
            key: "purchases",
            label: "Purchases",
            href: `${base}?tab=purchases`,
            count: w.totals.purchases.count,
          },
          { key: "outside", label: "Outside the app", href: `${base}?tab=outside`, count: liveEntries },
          { key: "exceptions", label: "Exceptions", href: `${base}?tab=exceptions` },
          { key: "previous", label: "Previously reported", href: `${base}?tab=previous` },
          { key: "filing", label: "Filing and payment", href: `${base}?tab=filing` },
        ]}
      />

      {tabData.tab === "sales" ? (
        <SalesTab w={w} rows={tabData.rows!} all={tabData.all!} sp={sp} base={base} />
      ) : tabData.tab === "purchases" ? (
        <PurchasesTab
          w={w}
          rows={tabData.rows!}
          all={tabData.all!}
          unclaimed={tabData.unclaimed!}
          sp={sp}
          base={base}
        />
      ) : tabData.tab === "outside" ? (
        <OutsideTab w={w} entries={entries} rights={rights} earlier={tabData.earlier!} tz={ctx.timezone} />
      ) : tabData.tab === "exceptions" ? (
        <ExceptionsTab
          w={w}
          sales={tabData.sales!}
          purchases={tabData.purchases!}
          detail={tabData.detail!}
          rights={rights}
        />
      ) : tabData.tab === "previous" ? (
        <PreviousTab into={tabData.into!} from={tabData.from!} />
      ) : tabData.tab === "filing" ? (
        <FilingTab w={w} rights={rights} today={today} tz={ctx.timezone} />
      ) : (
        <WorksheetTab w={w} rights={rights} base={base} tz={ctx.timezone} />
      )}
    </>
  );
}
