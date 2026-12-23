import {
  BarChart3,
  ClipboardList,
  Contact,
  FileText,
  Handshake,
  HandCoins,
  LayoutDashboard,
  Receipt,
  ReceiptText,
  ScanLine,
  Settings,
  Truck,
  Users,
  Wallet,
} from "lucide-react";
import Link from "next/link";
import type { ReactNode } from "react";
import { canSeeBills } from "@/domain/payables";
import { receiptsNeedingDecision } from "@/domain/receipts";
import { db, sql } from "@/lib/db";
import { signOutAction } from "@/app/actions/session";
import {
  CompanySwitcher,
  NavLink,
  SearchBox,
  ShellFrame,
  ThemeSwitch,
  UserMenu,
} from "@/components/shell-client";
import { canSeeReturns } from "@/domain/taxReturns";
import { can } from "@/server/context";
import { ctxFromViewer, requireViewer } from "@/server/session";

export default async function AppLayout({ children }: { children: ReactNode }) {
  const viewer = await requireViewer();
  const ctx = ctxFromViewer(viewer);
  const reviewCount =
    ctx && can(ctx, "workslip.review")
      ? (
          await db().one<{ n: number }>(
            sql`SELECT count(*)::int AS n FROM workslip WHERE company_id = ${ctx.companyId} AND status = 'in_review'`,
          )
        ).n
      : 0;

  // v1.1: scans with drafts still to check, or that need splitting by hand.
  const scanCount =
    ctx && can(ctx, "workslip.enter")
      ? (
          await db().one<{ n: number }>(sql`
            SELECT count(*)::int AS n FROM scan_submission s
            WHERE s.company_id = ${ctx.companyId}
              AND (s.status IN ('manual', 'failed')
                OR (s.status = 'ready' AND EXISTS (
                  SELECT 1 FROM scan_ticket t JOIN workslip w ON w.id = t.workslip_id
                  WHERE t.submission_id = s.id AND t.status = 'draft_created' AND w.status IN ('draft', 'needs_correction'))))`)
        ).n
      : 0;

  const draftCount =
    ctx && can(ctx, "invoice.manage")
      ? (
          await db().one<{ n: number }>(
            sql`SELECT count(*)::int AS n FROM invoice WHERE company_id = ${ctx.companyId} AND status = 'draft'`,
          )
        ).n
      : 0;

  // Receipts with money not yet applied and not yet decided (T03).
  const receiptCount = ctx ? await receiptsNeedingDecision(ctx) : 0;
  const showReceipts = ctx ? can(ctx, "receipt.post") || can(ctx, "receipt.reverse") : false;

  // Draft bills waiting for approval, by payee type (B02).
  const showBills = ctx ? canSeeBills(ctx) : false;
  const billDrafts = showBills
    ? await db().many<{ payee_type: string; n: number }>(sql`
        SELECT payee_type, count(*)::int AS n FROM bill WHERE company_id = ${ctx!.companyId} AND status = 'draft'
        GROUP BY payee_type`)
    : [];
  const draftsOf = (t: string) => billDrafts.find((b) => b.payee_type === t)?.n ?? 0;

  const active = viewer.active;
  const sidebar = (
    <>
      {active?.logoFileId ? (
        <Link href="/" className="brand brand-has-logo" aria-label={`${active.companyName} — Overview`}>
          {/* A plain img: the logo comes from a signed-in route the image optimiser cannot reach. */}
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            className={`brand-logo brand-logo-main${active.logoDarkFileId ? " has-dark-version" : ""}`}
            src={`/api/logo/${active.logoFileId}`}
            alt=""
          />
          {active.logoDarkFileId ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img className="brand-logo brand-logo-dark" src={`/api/logo/${active.logoDarkFileId}`} alt="" />
          ) : null}
        </Link>
      ) : (
        <Link href="/" className="brand" aria-label="Haulage — Overview">
          <span className="brand-mark" aria-hidden>
            <Truck size={18} />
          </span>
          <span className="brand-name">Haulage</span>
        </Link>
      )}
      {ctx ? (
        <>
          <nav className="nav-group" aria-labelledby="nav-workspace">
            <div className="nav-group-title" id="nav-workspace">
              Workspace
            </div>
            <NavLink href="/" exact label="Overview" icon={<LayoutDashboard size={18} aria-hidden />} />
            <NavLink
              href="/workslips"
              label="Workslips"
              icon={<ClipboardList size={18} aria-hidden />}
              count={reviewCount}
            />
            {can(ctx, "workslip.enter") ? (
              <NavLink
                href="/scans"
                label="Scans"
                icon={<ScanLine size={18} aria-hidden />}
                count={scanCount}
              />
            ) : null}
            <NavLink href="/fleet" label="Fleet" icon={<Truck size={18} aria-hidden />} />
            <NavLink href="/customers" label="Customers" icon={<Contact size={18} aria-hidden />} />
          </nav>
          {can(ctx, "invoice.manage") || showReceipts || showBills ? (
            <nav className="nav-group" aria-labelledby="nav-billing">
              <div className="nav-group-title" id="nav-billing">
                Billing
              </div>
              {can(ctx, "invoice.manage") ? (
                <NavLink
                  href="/invoices"
                  label="Invoices"
                  icon={<FileText size={18} aria-hidden />}
                  count={draftCount}
                />
              ) : null}
              {showReceipts ? (
                <NavLink
                  href="/receipts"
                  label="Receipts"
                  icon={<Wallet size={18} aria-hidden />}
                  count={receiptCount}
                />
              ) : null}
              {showBills ? (
                <>
                  <NavLink
                    href="/bills/driver"
                    label="Driver bills"
                    icon={<HandCoins size={18} aria-hidden />}
                    count={draftsOf("driver")}
                  />
                  <NavLink
                    href="/bills/broker"
                    label="Broker bills"
                    icon={<ReceiptText size={18} aria-hidden />}
                    count={draftsOf("broker")}
                  />
                </>
              ) : null}
            </nav>
          ) : null}
          <nav className="nav-group" aria-labelledby="nav-directory">
            <div className="nav-group-title" id="nav-directory">
              Directory
            </div>
            <NavLink href="/drivers" label="Drivers" icon={<Users size={18} aria-hidden />} />
            <NavLink href="/brokers" label="Brokers" icon={<Handshake size={18} aria-hidden />} />
          </nav>
          {can(ctx, "reports.view") || canSeeReturns(ctx) ? (
            <nav className="nav-group" aria-labelledby="nav-finance">
              <div className="nav-group-title" id="nav-finance">
                Finance
              </div>
              {can(ctx, "reports.view") ? (
                <NavLink href="/reports" label="Reports" icon={<BarChart3 size={18} aria-hidden />} />
              ) : null}
              {canSeeReturns(ctx) ? (
                <NavLink href="/gst-hst" label="GST/HST" icon={<Receipt size={18} aria-hidden />} />
              ) : null}
            </nav>
          ) : null}
        </>
      ) : null}
      <div className="sidebar-bottom">
        <NavLink href="/settings" label="Settings" icon={<Settings size={18} aria-hidden />} />
      </div>
    </>
  );

  const topbar = (
    <>
      <CompanySwitcher
        companies={viewer.memberships.map((m) => ({
          id: m.companyId,
          name: m.companyName,
          isDemo: m.isDemo,
        }))}
        activeId={viewer.active?.companyId ?? null}
        isDemo={viewer.active?.isDemo ?? false}
      />
      <div className="topbar-spacer" />
      {ctx ? <SearchBox /> : null}
      <ThemeSwitch initial={viewer.theme} compact />
      <UserMenu
        name={viewer.name}
        email={viewer.email}
        signOut={signOutAction}
        canCreateCompanies={viewer.canCreateCompanies}
      />
    </>
  );

  return (
    <ShellFrame sidebar={sidebar} topbar={topbar}>
      {children}
    </ShellFrame>
  );
}
