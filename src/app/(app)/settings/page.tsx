import {
  Archive,
  Boxes,
  Building2,
  Download,
  FileUp,
  Rocket,
  DollarSign,
  FileText,
  HandCoins,
  History,
  KeyRound,
  MapPin,
  Palette,
  Receipt,
  Ruler,
  ScanLine,
  Truck,
  Users,
  Briefcase,
  Plus,
  Wallet,
} from "lucide-react";
import Link from "next/link";
import type { ReactNode } from "react";
import { PageHeader } from "@/components/ui";
import { can, type Ctx } from "@/server/context";
import type { Permission } from "@/server/permissions";
import { requireCtx, requireViewer } from "@/server/session";

export const metadata = { title: "Settings" };

interface Item {
  href: string;
  title: string;
  description: string;
  icon: ReactNode;
  permission?: Permission;
  /** Shown only to people allowed to create companies. */
  createsCompany?: boolean;
}

const GROUPS: Array<{ title: string; items: Item[] }> = [
  {
    title: "Company",
    items: [
      {
        href: "/settings/company",
        title: "Company details",
        description: "Legal and operating name, address, time zone. Ontario, CAD.",
        icon: <Building2 size={20} aria-hidden />,
        permission: "company.configure",
      },
      {
        href: "/settings/users",
        title: "Users and roles",
        description: "Who can sign in, and what each person can do.",
        icon: <Users size={20} aria-hidden />,
        permission: "company.configure",
      },
      {
        href: "/settings/gst-hst",
        title: "GST/HST",
        description:
          "Account number, method, filing frequency, reporting periods, rates and how long to keep records.",
        icon: <Receipt size={20} aria-hidden />,
        permission: "tax.configure",
      },
      {
        href: "/settings/invoicing",
        title: "Invoicing",
        description: "Invoice and credit note numbering, default payment terms, a note on every invoice.",
        icon: <FileText size={20} aria-hidden />,
        permission: "invoice.manage",
      },
      {
        href: "/settings/receipts",
        title: "Receipts",
        description: "Payment methods, receipt numbering and who may reverse or move posted money.",
        icon: <Wallet size={20} aria-hidden />,
        permission: "receipt.post",
      },
      {
        href: "/settings/bills",
        title: "Driver and broker bills",
        description: "Pay periods, payee terms, bill numbering and who may approve bills or record payments.",
        icon: <HandCoins size={20} aria-hidden />,
        permission: "bill.manage",
      },
      {
        href: "/settings/history",
        title: "Change history",
        description: "Every change made in this company, by whom and when. Filter to settings changes only.",
        icon: <History size={20} aria-hidden />,
        permission: "audit.view",
      },
      {
        href: "/settings/exports",
        title: "Exports",
        description: "Who may download financial files, and a dated copy of every record of this company.",
        icon: <Download size={20} aria-hidden />,
        permission: "company.configure",
      },
      {
        href: "/companies/new",
        title: "New company",
        description: "Set up another company. Its records are kept separate from this one.",
        icon: <Plus size={20} aria-hidden />,
        createsCompany: true,
      },
    ],
  },
  {
    title: "Launch",
    items: [
      {
        href: "/settings/launch",
        title: "Launch",
        description: "Cutover date, readiness checks, sign-offs, owners, going live and the daily check.",
        icon: <Rocket size={20} aria-hidden />,
        permission: "company.configure",
      },
      {
        href: "/settings/launch/opening",
        title: "Opening balances",
        description: "Unpaid invoices, unapplied money and driver or broker pay from your previous system.",
        icon: <FileUp size={20} aria-hidden />,
        permission: "company.configure",
      },
      {
        href: "/settings/imports",
        title: "Imports",
        description: "Customers, drivers, brokers, sites, jobs and rates from spreadsheets.",
        icon: <FileUp size={20} aria-hidden />,
        permission: "directory.manage",
      },
      {
        href: "/settings/backups",
        title: "Backups and restore",
        description: "Backup status, restore checks, how to restore and how to roll back an update.",
        icon: <Archive size={20} aria-hidden />,
        permission: "company.configure",
      },
    ],
  },
  {
    title: "Operations",
    items: [
      {
        href: "/settings/fleet",
        title: "Fleet",
        description: "My trucks and brokered trucks, unit numbers and assignments.",
        icon: <Truck size={20} aria-hidden />,
      },
      {
        href: "/settings/jobs",
        title: "Jobs and projects",
        description: "Customer jobs used on workslips.",
        icon: <Briefcase size={20} aria-hidden />,
      },
      {
        href: "/settings/sites",
        title: "Sites",
        description: "Pits, plants and job sites for pickup and drop-off.",
        icon: <MapPin size={20} aria-hidden />,
      },
      {
        href: "/settings/materials",
        title: "Materials",
        description: "Gravel, sand, fill and other materials hauled.",
        icon: <Boxes size={20} aria-hidden />,
      },
      {
        href: "/settings/scanning",
        title: "Scanning",
        description: "AI reading of scanned tickets: on or off, how images are handled, monthly budget.",
        icon: <ScanLine size={20} aria-hidden />,
        permission: "company.configure",
      },
      {
        href: "/settings/units",
        title: "Units",
        description: "Hours, tonnes, short tons, loads and how they convert.",
        icon: <Ruler size={20} aria-hidden />,
      },
      {
        href: "/settings/rates",
        title: "Rates",
        description: "Effective-dated customer prices and driver or broker pay rates.",
        icon: <DollarSign size={20} aria-hidden />,
        permission: "rates.view",
      },
    ],
  },
  {
    title: "You",
    items: [
      {
        href: "/settings/appearance",
        title: "Appearance",
        description: "Light, Dark or System colours, saved to your account.",
        icon: <Palette size={20} aria-hidden />,
      },
      {
        href: "/account/password",
        title: "Change password",
        description: "Change the password you sign in with.",
        icon: <KeyRound size={20} aria-hidden />,
      },
    ],
  },
];

function visible(ctx: Ctx, canCreateCompanies: boolean, item: Item) {
  if (item.createsCompany) return canCreateCompanies;
  return !item.permission || can(ctx, item.permission);
}

export default async function SettingsPage() {
  const ctx = await requireCtx();
  const viewer = await requireViewer();
  return (
    <>
      <PageHeader
        title="Settings"
        subtitle={`Settings for ${ctx.companyName}. You only see what your role allows.`}
      />
      {GROUPS.map((g) => {
        const items = g.items.filter((i) => visible(ctx, viewer.canCreateCompanies, i));
        if (!items.length) return null;
        return (
          <section key={g.title} className="stack" aria-labelledby={`g-${g.title}`}>
            <h2 id={`g-${g.title}`}>{g.title}</h2>
            <div className="grid grid-3 grid-tiles">
              {items.map((i) => (
                <Link key={i.href} href={i.href} className="card" style={{ color: "var(--text)" }}>
                  <div className="row" style={{ gap: 10 }}>
                    <span style={{ color: "var(--nav-fg)" }}>{i.icon}</span>
                    <h3>{i.title}</h3>
                  </div>
                  <p className="muted small">{i.description}</p>
                </Link>
              ))}
            </div>
          </section>
        );
      })}
    </>
  );
}
