import { AlertCircle, AlertTriangle, CheckCircle2, Info, Lock } from "lucide-react";
import Link from "next/link";
import type { ReactNode } from "react";
import type { WorkslipStatus } from "@/domain/workslips";

export function PageHeader({
  title,
  subtitle,
  actions,
  crumbs,
}: {
  title: ReactNode;
  subtitle?: ReactNode;
  actions?: ReactNode;
  crumbs?: Array<{ href: string; label: string }>;
}) {
  return (
    <header className="page-header">
      <div>
        {crumbs?.length ? (
          <nav className="breadcrumbs" aria-label="Breadcrumb">
            {crumbs.map((c, i) => (
              <span key={c.href}>
                {i > 0 ? " / " : null}
                <Link href={c.href}>{c.label}</Link>
              </span>
            ))}
          </nav>
        ) : null}
        <h1>{title}</h1>
        {subtitle ? <p className="subtitle">{subtitle}</p> : null}
      </div>
      {actions ? <div className="actions">{actions}</div> : null}
    </header>
  );
}

/** An em dash for values that are not available (never a placeholder zero). */
export function Dash({ value, children }: { value?: ReactNode; children?: ReactNode }) {
  const v = children ?? value;
  if (v === null || v === undefined || v === "") {
    return (
      <span className="muted" aria-label="Not available">
        —
      </span>
    );
  }
  return <>{v}</>;
}

const STATUS_STYLE: Record<WorkslipStatus, { cls: string; label: string; symbol: string }> = {
  draft: { cls: "", label: "Draft", symbol: "○" },
  in_review: { cls: "warn", label: "In review", symbol: "◔" },
  needs_correction: { cls: "warn", label: "Needs correction", symbol: "!" },
  rejected: { cls: "err", label: "Rejected", symbol: "✕" },
  approved: { cls: "ok", label: "Approved", symbol: "✓" },
};

export function StatusBadge({ status }: { status: WorkslipStatus }) {
  const s = STATUS_STYLE[status];
  return (
    <span className={`badge ${s.cls}`}>
      <span aria-hidden>{s.symbol}</span>
      {s.label}
    </span>
  );
}

export function Badge({ tone, children }: { tone?: "ok" | "warn" | "err" | "info"; children: ReactNode }) {
  return <span className={`badge ${tone ?? ""}`}>{children}</span>;
}

export function Notice({
  tone = "info",
  title,
  children,
}: {
  tone?: "ok" | "warn" | "err" | "info" | "plain";
  title?: ReactNode;
  children?: ReactNode;
}) {
  const Icon = { ok: CheckCircle2, warn: AlertTriangle, err: AlertCircle, info: Info, plain: Info }[tone];
  return (
    <div className={`notice ${tone === "plain" ? "" : tone}`} role={tone === "err" ? "alert" : undefined}>
      <Icon size={18} aria-hidden />
      <div>
        {title ? <strong style={{ display: "block" }}>{title}</strong> : null}
        {children}
      </div>
    </div>
  );
}

export function EmptyState({
  title,
  children,
  action,
}: {
  title: string;
  children?: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className="empty">
      <strong>{title}</strong>
      {children ? <div>{children}</div> : null}
      {action}
    </div>
  );
}

export function Forbidden({ what = "this page" }: { what?: string }) {
  return (
    <div className="card" style={{ maxWidth: 640 }}>
      <div className="row">
        <Lock size={20} aria-hidden />
        <h1 style={{ fontSize: 22 }}>You do not have access to {what}</h1>
      </div>
      <p className="muted">
        Your role in this company does not include it. Ask an administrator to change your access in Settings
        → Users.
      </p>
      <div>
        <Link className="btn" href="/">
          Back to Overview
        </Link>
      </div>
    </div>
  );
}

export function Tabs({
  tabs,
  current,
}: {
  tabs: Array<{ key: string; label: string; href: string; count?: number }>;
  current: string;
}) {
  return (
    <nav className="tabs" aria-label="Sections">
      {tabs.map((t) => (
        <Link key={t.key} href={t.href} aria-current={t.key === current ? "page" : undefined} scroll={false}>
          {t.label}
          {t.count !== undefined ? <span className="tab-count">{t.count}</span> : null}
        </Link>
      ))}
    </nav>
  );
}

export function Stat({
  label,
  value,
  note,
  href,
}: {
  label: string;
  value: ReactNode;
  note?: ReactNode;
  href?: string;
}) {
  const body = (
    <>
      <span className="stat-label">{label}</span>
      <span className="stat-value">{value}</span>
      {note ? <span className="stat-note">{note}</span> : null}
    </>
  );
  return href ? (
    <Link href={href} className="card stat">
      {body}
    </Link>
  ) : (
    <div className="card stat">{body}</div>
  );
}

export function PayeeLabel({
  type,
  name,
}: {
  type: "drivered" | "brokered" | null | undefined;
  name: string | null | undefined;
}) {
  if (!name) return <Dash />;
  return (
    <span>
      {name}{" "}
      <span className="meta">{type === "brokered" ? "· Broker" : type === "drivered" ? "· Driver" : ""}</span>
    </span>
  );
}

/** Builds a URL from the current filters, replacing or removing some keys. */
export function withParams(
  path: string,
  current: Record<string, string | undefined>,
  changes: Record<string, string | null | undefined>,
) {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries({ ...current, ...changes })) {
    if (v !== null && v !== undefined && v !== "") p.set(k, v);
  }
  const s = p.toString();
  return s ? `${path}?${s}` : path;
}

export function SortHeader({
  label,
  sortKey,
  path,
  params,
  className,
}: {
  label: string;
  sortKey: string;
  path: string;
  params: Record<string, string | undefined>;
  className?: string;
}) {
  const active = params.sort === sortKey;
  const nextDir = active && params.dir !== "asc" ? "asc" : "desc";
  return (
    <th
      className={className}
      aria-sort={active ? (params.dir === "asc" ? "ascending" : "descending") : undefined}
      scope="col"
    >
      <Link className="sort" href={withParams(path, params, { sort: sortKey, dir: nextDir })} scroll={false}>
        {label}
        {active ? <span aria-hidden>{params.dir === "asc" ? "↑" : "↓"}</span> : null}
      </Link>
    </th>
  );
}
