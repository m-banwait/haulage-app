import {
  BarChart3,
  ClipboardList,
  Contact,
  FileText,
  Handshake,
  LayoutDashboard,
  Receipt,
  Settings,
  Truck,
  Users,
  Wallet,
} from "lucide-react";
import Link from "next/link";
import type { ReactNode } from "react";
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
            <NavLink href="/fleet" label="Fleet" icon={<Truck size={18} aria-hidden />} />
            <NavLink href="/customers" label="Customers" icon={<Contact size={18} aria-hidden />} />
          </nav>
          {/* Billing: driver and broker bills (v0.4) join Invoices and Receipts when released. */}
          {can(ctx, "invoice.manage") || showReceipts ? (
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
            </nav>
          ) : null}
          <nav className="nav-group" aria-labelledby="nav-directory">
            <div className="nav-group-title" id="nav-directory">
              Directory
            </div>
            <NavLink href="/drivers" label="Drivers" icon={<Users size={18} aria-hidden />} />
            <NavLink href="/brokers" label="Brokers" icon={<Handshake size={18} aria-hidden />} />
          </nav>
          {can(ctx, "reports.view") || can(ctx, "tax.configure") ? (
            <nav className="nav-group" aria-labelledby="nav-finance">
              <div className="nav-group-title" id="nav-finance">
                Finance
              </div>
              {can(ctx, "reports.view") ? (
                <NavLink href="/reports" label="Reports" icon={<BarChart3 size={18} aria-hidden />} />
              ) : null}
              {can(ctx, "tax.configure") ? (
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
