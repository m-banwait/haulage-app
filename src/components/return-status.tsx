import { Lock } from "lucide-react";
import { compareDates, formatDate } from "@/lib/dates";
import { formatCents } from "@/lib/money";
import { Badge } from "@/components/ui";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "Mar 2026" for a month, "Jan–Mar 2026" for a quarter, "Apr 2025–Mar 2026" across years. */
export function periodLabel(start: string, end: string): string {
  const [sy, sm] = start.split("-").map(Number);
  const [ey, em] = end.split("-").map(Number);
  if (sy === ey && sm === em) return `${MONTHS[sm! - 1]} ${sy}`;
  if (sy === ey) return `${MONTHS[sm! - 1]}–${MONTHS[em! - 1]} ${ey}`;
  return `${MONTHS[sm! - 1]} ${sy}–${MONTHS[em! - 1]} ${ey}`;
}

export function periodRange(start: string, end: string): string {
  return `${formatDate(start)} – ${formatDate(end)}`;
}

/** Line 113C in words: a refund, an amount owing or nil. */
export function balanceText(c: number): string {
  if (c < 0) return `Refund ${formatCents(-c)}`;
  if (c > 0) return `Owing ${formatCents(c)}`;
  return "Nil";
}

export interface StatusFacts {
  status: "open" | "locked";
  end_date: string;
  filing_due_date: string;
  version: number | null;
  filed_on: string | null;
}

/** Open, to close, locked (approved version) or filed, with "overdue" once the return due date has passed. */
export function ReturnStatusBadge({ p, today }: { p: StatusFacts; today: string }) {
  const overdue = !p.filed_on && compareDates(p.filing_due_date, today) < 0;
  if (p.filed_on) {
    return (
      <Badge tone="ok">
        <span aria-hidden>✓</span> Filed {formatDate(p.filed_on)}
      </Badge>
    );
  }
  const main =
    p.status === "locked" ? (
      <Badge tone="info">
        <Lock size={12} aria-hidden /> Approved v{p.version ?? 1}, not filed
      </Badge>
    ) : compareDates(p.end_date, today) < 0 ? (
      <Badge tone="warn">
        <span aria-hidden>!</span> To close
      </Badge>
    ) : (
      <Badge>
        <span aria-hidden>○</span> Current
      </Badge>
    );
  return overdue ? (
    <span className="badge-row">
      {main}
      <Badge tone="err">
        <span aria-hidden>✕</span> Overdue
      </Badge>
    </span>
  ) : (
    main
  );
}
